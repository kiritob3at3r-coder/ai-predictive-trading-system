/**
 * THE CREATION TRANSACTION — fetch, and decode the launch payload.  (OWNER_RULES 3.21, 6.6a-6.6c)
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Everything the launch-time scam score needs is in ONE place and it is not the database:
 *
 *   - `contract_creations.deployer` is the ZERO ADDRESS on 657,505 of 771,430 rows (85.23%),
 *     so the stored deployer is unusable as a primary source (OWNER_RULES 6.6b).
 *   - `contract_creations` has no `to` field, so the LAUNCHER is not stored at all.
 *   - The ETH sent to the cluster wallets and the tokens airdropped at birth are *internal*
 *     transfers. This node has no trace API, so they appear in no collection.
 *
 * But `contract_creations.tx_hash` is present on 100% of rows, and
 * `eth_getTransactionByHash` returns `from` (the deployer), `to` (the launcher) and `input`
 * (the funding and airdrop arrays). No trace API is required. VERIFIED on goon
 * `0x10a752eb…66f0`, creation tx `0xe66252a8…3d55`:
 *   from 0x7c86f61d…41b9, to 0x1cbaf24d…a149, selector 0x7422a284, input 19,492 bytes.
 *
 * WHAT THIS DECODER WILL NOT DO
 * -----------------------------
 * It does NOT hardcode `0x7422a284`, and it does not trust a selector to tell it a layout.
 * A selector is a 4-byte hash: two launchers can share one, and one launcher can change its
 * ABI between versions. Instead the payload is scanned STRUCTURALLY for `(address[], uint256[])`
 * pairs, and an ETH-funding pair is only accepted when **the amounts sum to exactly `tx.value`**.
 * That equality is the proof, and it is what separates a decode from a guess.
 *
 * AF rail, owner: *"Never invent a caller. A disperse tx whose input cannot be decoded records
 * `unknown`, not a guess."* So every return carries an explicit `decoded` flag and a `why`.
 * A payload we cannot account for yields `funded: null` — **never an empty array**, because an
 * empty array reads as "nobody was funded", which is a fabricated zero (OWNER_RULES 6.7a).
 *
 * THE ONE EXCEPTION, and it is a real zero rather than an unknown: when `tx.value == 0` there
 * is no ETH to distribute, so "no wallets were funded with ETH in this transaction" is a FACT,
 * not a gap.
 */

/** Disperse, and the three selectors the owner gave for reference (task AF §5). */
export const DISPERSE_ADDRESS = '0xef57ff79e0577b2e835614478fccec5a49e17f2c';
export const DISPERSE_SELECTORS = Object.freeze({
  '0xe63d38ed': 'disperseEther',
  '0xc73a2d60': 'disperseToken',
  '0x51ba162c': 'disperseTokenSimple',
});

export const BURN_ADDRESSES = Object.freeze([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
]);

const ZERO12 = '000000000000000000000000';

export class CreationTxError extends Error {
  constructor(msg) { super(msg); this.name = 'CreationTxError'; this.code = 'APTS_CREATION_TX'; }
}

/* ------------------------------------------------------------------ word helpers */

/** The 4-byte selector, or null for a payload too short to have one. */
export function selectorOf(input) {
  if (typeof input !== 'string' || !input.startsWith('0x') || input.length < 10) return null;
  return input.slice(0, 10).toLowerCase();
}

/** Split an ABI payload (selector stripped) into 32-byte hex words. Trailing partial word dropped. */
export function toWords(input) {
  if (typeof input !== 'string') throw new CreationTxError('toWords: input must be a hex string');
  const body = input.startsWith('0x') ? input.slice(2) : input;
  const payload = body.length >= 8 ? body.slice(8) : '';      // strip the selector
  const words = [];
  for (let i = 0; i + 64 <= payload.length; i += 64) words.push(payload.slice(i, i + 64).toLowerCase());
  return words;
}

/** A word that is a left-padded 20-byte address, and not zero. */
function asAddress(w) {
  if (typeof w !== 'string' || w.length !== 64) return null;
  if (!w.startsWith(ZERO12)) return null;
  const a = '0x' + w.slice(24);
  if (a === '0x0000000000000000000000000000000000000000') return null;
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  return a;
}

/**
 * The discriminator that stops an AMOUNT being read as an ADDRESS.
 *
 * This is not a nicety; without it the goon decode fails. A wei amount like 0.16 ETH is
 * 0x0238_6f26_fc10_0000 — eight bytes — so its 32-byte word carries **24 leading zero bytes** and
 * satisfies the left-padded-address test perfectly. The consequence, VERIFIED before this filter
 * existed: the scan matched a 128-long "address array" spanning goon's 53 recipients AND their 53
 * amounts, which swallowed the real 53-element array and left `eth_funded: null`.
 *
 * A real 20-byte address has a nonzero top byte 255/256 of the time. An amount small enough to be
 * a plausible wei value never does. So: an entry is address-like when its value is >= 2^152.
 */
const ADDRESS_LIKE_MIN = 1n << 152n;
function addressLikeFraction(words, start, len) {
  let n = 0;
  for (let k = 0; k < len; k++) if (BigInt('0x' + words[start + k]) >= ADDRESS_LIKE_MIN) n++;
  return n / len;
}

/** Exact, as a BigInt. Never a Number — these are wei and token amounts (OWNER_RULES 6.4). */
function asUint(w) { return BigInt('0x' + w); }

/* ------------------------------------------------------------------ structural scan */

/**
 * Every `address[]` in the payload, found structurally: a length word `n` followed by exactly
 * `n` address-shaped words.
 *
 * Scanning for the SHAPE rather than resolving ABI head offsets is deliberate. The arrays we want
 * are nested inside a struct, so their offsets are relative to the struct's base, not to the
 * payload — resolving that correctly needs the ABI, which we do not have. The shape is
 * unambiguous enough to be checked, and every candidate is later confirmed against `tx.value`.
 *
 * `minLen` is 2 because a one-element "array" is indistinguishable from an ordinary
 * (uint, address) argument pair and would produce false positives on nearly every payload.
 */
export function findAddressArrays(words, { minLen = 2, maxLen = 5000, minAddressLike = 0.75 } = {}) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const n = Number(asUint(words[i]));
    if (!Number.isSafeInteger(n) || n < minLen || n > maxLen) continue;
    if (i + n >= words.length) continue;
    const addrs = [];
    let ok = true;
    for (let k = 1; k <= n; k++) {
      const a = asAddress(words[i + k]);
      if (a === null) { ok = false; break; }
      addrs.push(a);
    }
    if (!ok) continue;
    // Reject runs that are mostly amounts wearing an address's padding (see ADDRESS_LIKE_MIN).
    if (addressLikeFraction(words, i + 1, n) < minAddressLike) continue;
    out.push({ lengthWord: i, start: i + 1, len: n, addresses: addrs });
  }
  // Keep only maximal runs: a 53-address array also matches at its 2nd..52nd element if those
  // happen to be preceded by a suitable length word. Prefer the longest at the earliest start.
  // This runs AFTER the plausibility filter, so a spurious superset can no longer hide a real array.
  out.sort((a, b) => (a.start - b.start) || (b.len - a.len));
  const kept = [];
  for (const c of out) {
    if (kept.some((k) => c.start >= k.start && c.start + c.len <= k.start + k.len)) continue;
    kept.push(c);
  }
  return kept;
}

/** A `uint256[]` of exactly `len` entries whose length word sits at `lengthWord`. */
function readUintArrayAt(words, lengthWord, len) {
  if (lengthWord < 0 || lengthWord >= words.length) return null;
  if (Number(asUint(words[lengthWord])) !== len) return null;
  if (lengthWord + len >= words.length) return null;
  const vals = [];
  for (let k = 1; k <= len; k++) vals.push(asUint(words[lengthWord + k]));
  return vals;
}

/**
 * Pair each address array with the `uint256[]` of the same length that follows it.
 *
 * Solidity lays a struct's dynamic members out in declaration order, so the amounts array for a
 * recipients array sits immediately after it in practice. We do not rely on that: the pairing is
 * only ACCEPTED when the caller's validator (the `tx.value` equality, below) agrees.
 */
export function pairWithAmounts(words, arr) {
  const candidates = [];
  const after = arr.start + arr.len;                       // first word past the addresses
  for (let lw = after; lw < Math.min(after + 4, words.length); lw++) {
    const vals = readUintArrayAt(words, lw, arr.len);
    if (vals) { candidates.push({ lengthWord: lw, amounts: vals }); break; }
  }
  // also allow the amounts to PRECEDE the addresses
  for (let lw = Math.max(0, arr.lengthWord - arr.len - 2); lw < arr.lengthWord; lw++) {
    const vals = readUintArrayAt(words, lw, arr.len);
    if (vals && lw + arr.len < arr.lengthWord) candidates.push({ lengthWord: lw, amounts: vals });
  }
  return candidates;
}

/* ------------------------------------------------------------------ the decode */

/**
 * Decode a launch transaction's funding and airdrop arrays.
 *
 * @param {{input:string, value:string|bigint, from:string, to:string|null}} tx
 * @param {{totalSupplyRaw?: bigint|null}} opts
 * @returns {{
 *   decoded: boolean,
 *   selector: string|null,
 *   eth_funded: Array<{address:string, wei:bigint}>|null,   // null == UNKNOWN, never a silent []
 *   eth_funded_why: string,
 *   airdrop: Array<{address:string, amount:bigint}>|null,
 *   airdrop_why: string,
 * }}
 */
export function decodeLaunchPayload(tx, opts = {}) {
  if (!tx || typeof tx !== 'object') throw new CreationTxError('decodeLaunchPayload: tx object required');
  const selector = selectorOf(tx.input || '0x');
  const value = typeof tx.value === 'bigint' ? tx.value
    : (typeof tx.value === 'string' ? BigInt(tx.value) : 0n);

  if (!tx.input || tx.input.length < 10) {
    return { decoded: true, selector, eth_funded: value === 0n ? [] : null,
      eth_funded_why: value === 0n ? 'tx.value is 0: no ETH could have been distributed' : 'no input data to decode',
      airdrop: null, airdrop_why: 'no input data to decode' };
  }

  const words = toWords(tx.input);
  const arrays = findAddressArrays(words);

  // --- ETH funding: the pair whose amounts sum to EXACTLY tx.value. That equality is the proof.
  let ethFunded = null, ethWhy = '';
  if (value === 0n) {
    ethFunded = [];
    ethWhy = 'tx.value is 0: no ETH could have been distributed (a real zero, not an unknown)';
  } else {
    for (const arr of arrays) {
      for (const cand of pairWithAmounts(words, arr)) {
        const sum = cand.amounts.reduce((a, b) => a + b, 0n);
        if (sum === value) {
          ethFunded = arr.addresses.map((address, i) => ({ address, wei: cand.amounts[i] }));
          ethWhy = `${arr.len} recipients whose amounts sum to exactly tx.value (${value} wei)`;
          break;
        }
      }
      if (ethFunded) break;
    }
    if (!ethFunded) ethWhy = `tx.value is ${value} wei but no (address[],uint256[]) pair in the input sums to it — UNKNOWN, not zero`;
  }

  // --- the airdrop: an address[] paired with amounts that is NOT the ETH array.
  let airdrop = null, airWhy = '';
  const ethStart = ethFunded && ethFunded.length ? arrays.find((a) => a.addresses[0] === ethFunded[0].address) : null;
  const supply = opts.totalSupplyRaw ?? null;
  for (const arr of arrays) {
    if (ethStart && arr.start === ethStart.start) continue;
    for (const cand of pairWithAmounts(words, arr)) {
      const sum = cand.amounts.reduce((a, b) => a + b, 0n);
      if (sum === 0n) continue;
      if (supply !== null && sum > supply) continue;           // cannot distribute more than exists
      airdrop = arr.addresses.map((address, i) => ({ address, amount: cand.amounts[i] }));
      airWhy = supply === null
        ? `${arr.len} recipients with amounts summing to ${sum} (total supply not supplied, so the share is unknown)`
        : `${arr.len} recipients with amounts summing to ${sum} of a ${supply} supply`;
      break;
    }
    if (airdrop) break;
  }
  if (!airdrop) airWhy = 'no second (address[],uint256[]) pair found — UNKNOWN, not zero';

  return {
    decoded: ethFunded !== null || airdrop !== null,
    selector,
    eth_funded: ethFunded, eth_funded_why: ethWhy,
    airdrop, airdrop_why: airWhy,
  };
}

/**
 * Disperse (`0xef57ff…7f2c`) and any contract carrying its selectors.
 *
 * The AF finding this serves: `funding_edges` already records **the Disperse contract itself** as
 * the funder on 171 edges, and OWNER_RULES 5.8 then discards every one of them because a funder
 * must be an EOA. The coordination is dropped by a rule that is right for the wrong reason.
 * **The caller is the funder** — `tx.from` — and this returns the edges under that name.
 */
export function decodeDisperse(tx) {
  const selector = selectorOf(tx.input || '0x');
  const kind = DISPERSE_SELECTORS[selector] || null;
  if (!kind) return { decoded: false, kind: null, funder: null, edges: null, why: `selector ${selector} is not a known Disperse selector` };

  const funder = (tx.from || '').toLowerCase() || null;
  const words = toWords(tx.input);
  const value = typeof tx.value === 'bigint' ? tx.value : BigInt(tx.value || 0);
  const arrays = findAddressArrays(words);

  for (const arr of arrays) {
    for (const cand of pairWithAmounts(words, arr)) {
      const sum = cand.amounts.reduce((a, b) => a + b, 0n);
      // disperseEther must account for tx.value; the token variants carry no value to check against
      if (kind === 'disperseEther' && sum !== value) continue;
      return { decoded: true, kind, funder,
        edges: arr.addresses.map((address, i) => ({ funder, recipient: address, amount: cand.amounts[i] })),
        why: `${kind}: ${arr.len} recipients, caller ${funder} is the funder (not the contract)` };
    }
  }
  return { decoded: false, kind, funder, edges: null,
    why: `${kind}: input could not be decoded into (address[],uint256[]) — records UNKNOWN, never a guessed caller` };
}

/* ------------------------------------------------------------------ the node */

/** Minimal JSON-RPC. No trace API is used, and none is needed (OWNER_RULES 6.6b). */
export function makeRpc(url, { fetchImpl = fetch } = {}) {
  let id = 0;
  return async function rpc(method, params) {
    const res = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const j = await res.json();
    if (j.error) throw new CreationTxError(`${method}: ${j.error.message}`);
    return j.result;
  };
}

/**
 * Fetch a creation transaction and normalise it.
 * Returns null when the node does not have it — **null, not a fabricated shell**.
 */
export async function fetchCreationTx(rpc, txHash) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash || ''))) throw new CreationTxError(`fetchCreationTx: not a tx hash: ${txHash}`);
  const tx = await rpc('eth_getTransactionByHash', [txHash]);
  if (!tx) return null;
  return {
    hash: tx.hash,
    from: (tx.from || '').toLowerCase() || null,
    to: tx.to ? tx.to.toLowerCase() : null,          // null == a bare CREATE, no launcher contract
    input: tx.input || '0x',
    value: BigInt(tx.value || '0x0'),
    block: tx.blockNumber === null || tx.blockNumber === undefined ? null : Number(BigInt(tx.blockNumber)),
  };
}

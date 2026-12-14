/**
 * ONE deployer resolution, shared by training extraction and by serving.  (OWNER_RULES 3.15.5)
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Training read `tokens.probable_deployer`; serving read the `token_deployed` signal's
 * `state_snapshot.deploy`. Task AI measured the two sides disagreeing on 2.9 % of tokens. Task AL's
 * census (status/AL-deployer-resolution.md §2) found the two sides disagree on the ADDRESS in
 * **0 of 287,682** tokens — the 2.9 % is training holding *no* deployer where serving holds one,
 * because `tokens.probable_deployer` is null on 6,451 tokens whose deployer the chain states
 * outright. VERIFIED on the node for 11/11 of the exact tokens AI flagged.
 *
 * So the fix is not "pick a winner". It is: **both sides resolve from the same block-bounded
 * evidence, through this function, and nothing else.**
 *
 * THE PRECEDENCE, and the evidence for it
 * ---------------------------------------
 *  1. `contract_creations` row for THIS token with `creation_kind: 'top_level'` — the creator named
 *     by the creation transaction. VERIFIED against the node on 15/15 sampled tokens: the receipt's
 *     `contractAddress` is the token and its `from` is this address. This is a FACT, and it is the
 *     only source here that is one. → source `creation_tx`, confidence `chain_fact`.
 *  1b. **the creation TRANSACTION's sender**, fetched from the node with
 *     `eth_getTransactionByHash(contract_creations.tx_hash)`. (OWNER_RULES 6.6a/6.6b/6.6c.)
 *     This step was added because the function above **FAILED the acceptance test**: for `goon`
 *     `0x10a752eb…66f0` it returned `{address: null, source: 'none'}` — the `contract_creations`
 *     row exists but is `creation_kind: 'detected_late'` carrying deployer `0x000…0`, so step 1
 *     correctly refused it and nothing else could answer. **Refusing to return `0x0` was right;
 *     resolving nothing was wrong, because the answer is knowable.**
 *     `tx.from` IS the deployer by definition (6.6a) and it is a chain fact. It is block-stamped
 *     at `tx.blockNumber`, which for a creation transaction is the creation block, so it carries
 *     **no look-ahead** and needs no exception to 6.5.
 *     VERIFIED on goon: `eth_getTransactionByHash(0xe66252a8…3d55).from` =
 *     `0x7c86f61db9ed72384c0f3cb4c580b84c881b41b9`, which equals the owner's lookup and equals
 *     `tokens.probable_deployer` — agreeing with a source this function is forbidden to read.
 *     → source `creation_tx_sender`, confidence `chain_fact`.
 *  2. the deploy signal's `state_snapshot.deploy.deployer` — the same fact carried in the snapshot
 *     (populated on only 462 of 294,133 signals, all `top_level_creation`).
 *     → source `signal_deployer`, confidence `chain_fact`.
 *  3. the deploy signal's `state_snapshot.deploy.probable_deployer` — the indexer's heuristic, in
 *     practice `mint_tx_initiator`: the EOA that sent the mint transaction. That is a DIFFERENT
 *     ACTOR from (1) — on the 141 tokens where both exist they differ, and both are chain-real.
 *     → source `signal_probable_deployer`, confidence `heuristic`.
 *  4. nothing → `{ address: null, source: 'none', confidence: 'unknown' }`.
 *     **A null stays a null** (OWNER_RULES 6.6). It is never filled with a guess, and callers must
 *     treat it as unknown, never as zero.
 *
 * WHAT THIS FUNCTION WILL NOT READ, AND WHY
 * -----------------------------------------
 * `tokens.probable_deployer`, `tokens.deployer`, `tokens.first_seen_initiator`. Those fields carry
 * **no block**. They are stamped with `probable_deployer_lookup_ts` / `deployer_lookup_ts`, which are
 * the indexer's wall-clock lookup times, not chain state, so a training row that reads them is
 * reading a value that may not have existed at its own reference block. `passing a tokens document
 * into this function THROWS` (see `UnboundedFieldError`) — that is the anti-drift guard, and
 * test/deployer-resolution.test.js proves it fires.
 *
 * BLOCK, NEVER TIMESTAMP (OWNER_RULES 6.5). ~10 blocks share one timestamp second on chain 4663, so
 * a `ts` bound silently sees the future. Everything here bounds on `block`.
 *
 * BSON Longs arrive already normalised by src/db/readonly.js (OWNER_RULES 6.4); `toNum()` below is a
 * belt for callers that hand in a raw driver document.
 */

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** The only `creation_kind` in `contract_creations` whose `deployer` is a fact. */
export const CREATION_KIND_FACT = 'top_level';

/** The only signal type that carries a `state_snapshot.deploy` block. */
export const DEPLOY_SIGNAL_TYPE = 'token_deployed';

export const SOURCES = Object.freeze({
  CREATION_TX: 'creation_tx',
  CREATION_TX_SENDER: 'creation_tx_sender',
  SIGNAL_DEPLOYER: 'signal_deployer',
  SIGNAL_PROBABLE: 'signal_probable_deployer',
  NONE: 'none',
});

export class DeployerResolutionError extends Error {
  constructor(msg) { super(msg); this.name = 'DeployerResolutionError'; this.code = 'APTS_DEPLOYER_RESOLUTION'; }
}
/** A document that could not have been known at `asOf.block`. */
export class DeployerLookaheadError extends DeployerResolutionError {
  constructor(msg) { super(msg); this.name = 'DeployerLookaheadError'; this.code = 'APTS_DEPLOYER_LOOKAHEAD'; }
}
/** A field with no block stamp was offered as evidence. */
export class UnboundedFieldError extends DeployerResolutionError {
  constructor(msg) { super(msg); this.name = 'UnboundedFieldError'; this.code = 'APTS_DEPLOYER_UNBOUNDED'; }
}

/** Fields that exist on a `tokens` document and carry no block. Offering any of them throws. */
export const UNBOUNDED_FIELDS = Object.freeze([
  'probable_deployer', 'probable_deployer_source', 'probable_deployer_ts', 'probable_deployer_lookup_ts',
  'probable_deployer_evidence', 'deployer_lookup_ts', 'first_seen_initiator',
]);

const HEX40 = /^0x[0-9a-f]{40}$/;

function toNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();   // BSON Long
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * One address in, one canonical address out.
 *
 * Lower-casing is load-bearing, not tidiness: `deployerBuyShare()` compares the deployer against
 * `TokenState.buyers` keys, which are lower-case. A checksummed address would compare unequal to
 * every buyer and publish a deployer buy share of 0 — a number, not a null — for a deployer that
 * had in fact bought. Anything that is not 20 hex bytes THROWS rather than being coerced.
 */
export function normAddress(v, where = 'address') {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new DeployerResolutionError(`${where}: expected a string address, got ${typeof v}`);
  const s = v.trim().toLowerCase();
  if (s === '') return null;
  if (!HEX40.test(s)) throw new DeployerResolutionError(`${where}: not a 20-byte hex address: ${JSON.stringify(v)}`);
  if (s === ZERO_ADDRESS) return null;             // the zero address is a placeholder, never a deployer
  return s;
}

/** `deployer` is a plain string on some signals and `{address, source}` on others. */
function addrOf(v, where) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return normAddress(v, where);
  if (typeof v === 'object' && 'address' in v) return normAddress(v.address, where);
  return null;
}
function srcOf(v) {
  if (v && typeof v === 'object' && typeof v.source === 'string') return v.source;
  return null;
}

function assertAsOf(asOf) {
  if (!asOf || typeof asOf !== 'object' || !Number.isFinite(toNum(asOf.block))) {
    throw new DeployerResolutionError('resolveDeployer: an as-of {block} is required (OWNER_RULES 6.5)');
  }
  return toNum(asOf.block);
}

/**
 * Resolve the deployer from block-bounded evidence.
 *
 * @param {object}  evidence
 * @param {object?} evidence.creation  a `contract_creations` document for THIS token, or null
 * @param {object?} evidence.signal    the earliest `token_deployed` signal at/before asOf, or null
 * @param {string?} evidence.token     the token address, for error messages only
 * @param {{block:number}} asOf
 * @returns {{address:string|null, source:string, confidence:string, why:string,
 *            refusals:string[], signal_source:string|null}}
 */
export function resolveDeployer(evidence, asOf) {
  if (!evidence || typeof evidence !== 'object') throw new DeployerResolutionError('resolveDeployer: evidence object required');
  const block = assertAsOf(asOf);
  const refusals = [];

  // --- anti-drift guard: no unbounded `tokens` field may be used as evidence -------------------
  for (const k of UNBOUNDED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(evidence, k)) {
      throw new UnboundedFieldError(
        `resolveDeployer: '${k}' carries no block and must not decide a deployer — `
        + 'training reading it while serving reads the signal is exactly the drift this function exists to stop '
        + '(OWNER_RULES 3.15.5, 6.5, 6.6)');
    }
  }
  if (evidence.tokenDoc) {
    throw new UnboundedFieldError('resolveDeployer: a `tokens` document is not block-bounded evidence; pass {creation, signal}');
  }

  // --- 1. the creation transaction --------------------------------------------------------------
  const c = evidence.creation;
  if (c) {
    const cb = toNum(c.block);
    if (cb !== null && cb > block) {
      throw new DeployerLookaheadError(
        `resolveDeployer: contract_creations row for ${evidence.token ?? '?'} is at block ${cb} > asOf ${block}`);
    }
    if (c.creation_kind !== CREATION_KIND_FACT) {
      // `detected_late` rows carry deployer 0x000…0 as a placeholder — 654,782 of 768,087 rows,
      // VERIFIED. Reading one would hand back the zero address for 85 % of contracts.
      refusals.push(`creation_kind=${JSON.stringify(c.creation_kind ?? null)} is not '${CREATION_KIND_FACT}'`);
    } else {
      const a = normAddress(c.deployer, 'contract_creations.deployer');
      if (a === null) refusals.push('contract_creations.deployer is null or the zero address');
      else return { address: a, source: SOURCES.CREATION_TX, confidence: 'chain_fact',
        why: `contract_creations ${CREATION_KIND_FACT} at block ${cb}`, refusals, signal_source: null };
    }
  } else {
    refusals.push('no contract_creations row');
  }

  // --- 1b. the creation transaction's sender (OWNER_RULES 6.6a-6.6c) ----------------------------
  // The zero address never survives `normAddress`, so a node that answers `from: 0x0` — which it
  // cannot for a signed transaction — still cannot produce a `0x0` deployer here.
  const ctx = evidence.creationTx;
  if (ctx) {
    const cb = toNum(ctx.block ?? ctx.blockNumber);
    if (cb !== null && cb > block) {
      throw new DeployerLookaheadError(
        `resolveDeployer: creation tx for ${evidence.token ?? '?'} is at block ${cb} > asOf ${block}`);
    }
    if (c && toNum(c.tx_hash ? 1 : 0) !== null && c.tx_hash && ctx.hash
        && String(ctx.hash).toLowerCase() !== String(c.tx_hash).toLowerCase()) {
      throw new DeployerResolutionError(
        `resolveDeployer: creationTx hash ${ctx.hash} is not contract_creations.tx_hash ${c.tx_hash}`);
    }
    const a = normAddress(ctx.from, 'creationTx.from');
    if (a === null) refusals.push('creation tx has no sender (or it is the zero address)');
    else return { address: a, source: SOURCES.CREATION_TX_SENDER, confidence: 'chain_fact',
      why: `eth_getTransactionByHash(${ctx.hash ?? c?.tx_hash ?? '?'}).from at block ${cb}`,
      refusals, signal_source: null, launcher: ctx.to ?? null };
  } else {
    refusals.push('no creation transaction supplied');
  }

  // --- 2 & 3. the deploy signal -----------------------------------------------------------------
  const s = evidence.signal;
  if (!s) {
    refusals.push('no token_deployed signal');
    return { address: null, source: SOURCES.NONE, confidence: 'unknown', why: refusals.join('; '), refusals, signal_source: null };
  }
  if (s.type !== undefined && s.type !== DEPLOY_SIGNAL_TYPE) {
    // The defect in task AI's probe: a fallback `findOne({token})` returns a cluster_buy or
    // large_swap signal whose snapshot has no `deploy` block at all, and the null it yields reads
    // as a mismatch. Refuse it loudly instead.
    throw new DeployerResolutionError(
      `resolveDeployer: signal type '${s.type}' is not '${DEPLOY_SIGNAL_TYPE}' and carries no deploy snapshot`);
  }
  const sts = toNum(s.ts);
  const asOfTs = toNum(asOf.ts);
  if (sts !== null && asOfTs !== null && sts > asOfTs) {
    throw new DeployerLookaheadError(`resolveDeployer: signal ts ${sts} > asOf ts ${asOfTs}`);
  }
  const dep = (s.state_snapshot && s.state_snapshot.deploy) || null;
  if (!dep) {
    refusals.push('signal has no state_snapshot.deploy');
    return { address: null, source: SOURCES.NONE, confidence: 'unknown', why: refusals.join('; '), refusals, signal_source: null };
  }

  const hard = addrOf(dep.deployer, 'signal.state_snapshot.deploy.deployer');
  if (hard) {
    return { address: hard, source: SOURCES.SIGNAL_DEPLOYER, confidence: 'chain_fact',
      why: `deploy signal deployer (${srcOf(dep.deployer) ?? 'string'})`, refusals,
      signal_source: srcOf(dep.deployer) };
  }
  refusals.push('signal deploy.deployer is null');

  const prob = addrOf(dep.probable_deployer, 'signal.state_snapshot.deploy.probable_deployer');
  if (prob) {
    return { address: prob, source: SOURCES.SIGNAL_PROBABLE, confidence: 'heuristic',
      why: `deploy signal probable_deployer (${srcOf(dep.probable_deployer) ?? 'string'})`, refusals,
      signal_source: srcOf(dep.probable_deployer) };
  }
  refusals.push('signal deploy.probable_deployer is null');
  return { address: null, source: SOURCES.NONE, confidence: 'unknown', why: refusals.join('; '), refusals, signal_source: null };
}

/**
 * The block-bounded reads, done once, so serving and training fetch the SAME documents.
 *
 * `reader` is an `IndexerReader` (engine/src/source/indexer.js). Both collections are declared
 * `kind: 'block'` in its BOUNDS table, so both queries carry `block <= asOf.block`.
 */
export async function readDeployerEvidence(reader, token, asOf, { fetchTx = null } = {}) {
  assertAsOf(asOf);
  const [creation, signal] = await Promise.all([
    reader.findOne('contract_creations', { _id: token }, asOf).catch(() => null),
    reader.findOne('signals', { token, type: DEPLOY_SIGNAL_TYPE }, asOf, { sort: { ts: 1 } }).catch(() => null),
  ]);
  // The node round-trip is only worth making when the stored evidence cannot already answer, so
  // serving pays for it exactly on the rows where it is the difference between an address and a
  // null — 85.23% of `contract_creations` rows carry `0x0` (OWNER_RULES 6.6b).
  let creationTx = null;
  const needTx = fetchTx && creation && creation.tx_hash
    && (creation.creation_kind !== CREATION_KIND_FACT
        || normAddress(creation.deployer, 'contract_creations.deployer') === null);
  if (needTx) creationTx = await fetchTx(creation.tx_hash).catch(() => null);
  return { token, creation, signal, creationTx };
}

/** Convenience: read the evidence and resolve it. Used by the serving path. */
export async function resolveDeployerFor(reader, token, asOf, opts = {}) {
  return resolveDeployer(await readDeployerEvidence(reader, token, asOf, opts), asOf);
}

/**
 * Parity assertion — the thing that stops the two sides drifting again.
 * Throws unless two resolutions are the same address from the same source.
 */
export function assertSameResolution(a, b, where = 'train/serve') {
  if (!a || !b) throw new DeployerResolutionError(`${where}: a resolution is missing`);
  if (a.address !== b.address || a.source !== b.source) {
    throw new DeployerResolutionError(
      `${where}: deployer resolution differs — ${a.address}/${a.source} vs ${b.address}/${b.source}`);
  }
  return true;
}

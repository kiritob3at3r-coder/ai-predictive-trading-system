/**
 * Chain reads (task M section 6): `totalSupply()` and `decimals()` straight from the node at
 * CONFIG.CHAIN_RPC_URL, cached per token, refreshed when a mint or burn transfer is seen.
 *
 * WHY THIS EXISTS. The engine used to derive supply from the deploy signal's `mint_amount_raw`.
 * That reconciles on the launchpad tokens that were checked (three live tokens all read exactly
 * 1,000,000,000 from the chain, and HUNT's displayed market cap reproduces exactly), but it is
 * NOT universal: Agrippa's real `totalSupply()` is 100,000,000,000, and `raw_swaps.token_decimals`
 * is null on all 43,499 of its swaps. Under the standing rule a value that can be read is read.
 *
 * A read that fails leaves the value **null**, and everything computed from it stays null. The
 * mint amount is kept only as an explicitly labelled fallback (`supply_source`), never silently.
 */
import { CONFIG } from '../../config.js';

const SEL_TOTAL_SUPPLY = '0x18160ddd';   // totalSupply()
const SEL_DECIMALS = '0x313ce567';       // decimals()
/*
 * OWNER RULING 3.2 §1.1 — "Read name() and symbol() from the token contract the first time the
 * token is seen." They are added to THIS reader rather than a new one, because a second chain
 * reader for the same contracts is the drift the deployer resolver's own header warns about.
 */
const SEL_NAME = '0x06fdde03';           // name()
const SEL_SYMBOL = '0x95d89b41';         // symbol()

/**
 * An ERC-20 string return, which comes in two shapes on this chain and both are real:
 *   - the ABI shape: offset, length, then the bytes (what a modern token returns);
 *   - a bare bytes32, padded with zeros (what some older tokens return).
 * Anything else, or a revert, is null — never a guessed name.
 */
function decodeErc20String(hex) {
  if (typeof hex !== 'string') return null;
  const h = hex.replace(/^0x/, '');
  if (!h || !/^[0-9a-fA-F]*$/.test(h)) return null;
  const bytesOf = (s) => {
    const m = s.match(/../g) || [];
    return Uint8Array.from(m.map((x) => parseInt(x, 16)));
  };
  const clean = (str) => {
    /* keep printable characters only: a name is shown to a reader, and a control byte in it is
     * either a decode error or a token trying to break the page */
    const out = str.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return out.length ? out.slice(0, 64) : null;
  };
  if (h.length >= 128) {
    const off = Number(BigInt('0x' + h.slice(0, 64)));
    if (off === 32 && h.length >= 128) {
      const len = Number(BigInt('0x' + h.slice(64, 128)));
      if (Number.isFinite(len) && len > 0 && len <= 256 && h.length >= 128 + len * 2) {
        try { return clean(new TextDecoder().decode(bytesOf(h.slice(128, 128 + len * 2)))); }
        catch { return null; }
      }
      if (len === 0) return null;
    }
  }
  if (h.length === 64) {
    try { return clean(new TextDecoder().decode(bytesOf(h))); } catch { return null; }
  }
  return null;
}
export { decodeErc20String };

export class ChainReader {
  constructor({ url = CONFIG.CHAIN_RPC_URL, timeoutMs = CONFIG.CHAIN_RPC_TIMEOUT_MS } = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();   // token -> { decimals, supply_raw, supply, at_block, read_ts, ok }
    this.stats = { calls: 0, batches: 0, errors: 0, hits: 0, misses: 0, refreshes: 0 };
    this._id = 0;
  }

  /** One JSON-RPC batch. Returns an array of results (null for any entry that failed). */
  async #batch(calls) {
    if (!calls.length) return [];
    const body = calls.map((c) => ({ jsonrpc: '2.0', id: ++this._id, method: c.method, params: c.params }));
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: ctl.signal,
      });
      this.stats.batches++; this.stats.calls += calls.length;
      if (!res.ok) { this.stats.errors++; return calls.map(() => null); }
      const out = await res.json();
      const rows = Array.isArray(out) ? out : [out];
      const byId = new Map(rows.map((r) => [r.id, r]));
      return body.map((b) => {
        const r = byId.get(b.id);
        if (!r || r.error || typeof r.result !== 'string') return null;
        return r.result;
      });
    } catch {
      this.stats.errors++;
      return calls.map(() => null);
    } finally { clearTimeout(t); }
  }

  /**
   * `decimals()` and `totalSupply()` for one token, from the chain. Cached; `force` re-reads.
   * Returns { decimals, supply_raw, supply, source } — any field the node would not answer is null.
   */
  async tokenFacts(token, { force = false, block = null } = {}) {
    const hit = this.cache.get(token);
    if (hit && !force) { this.stats.hits++; return hit; }
    this.stats.misses++;
    if (force && hit) this.stats.refreshes++;
    const tag = 'latest';
    const [decHex, supHex] = await this.#batch([
      { method: 'eth_call', params: [{ to: token, data: SEL_DECIMALS }, tag] },
      { method: 'eth_call', params: [{ to: token, data: SEL_TOTAL_SUPPLY }, tag] },
    ]);
    const decimals = hexToInt(decHex);
    const supply_raw = hexToBigInt(supHex);
    const supply = (supply_raw !== null && decimals !== null)
      ? Number(supply_raw) / Math.pow(10, decimals)
      : null;
    const rec = {
      decimals, supply_raw: supply_raw === null ? null : supply_raw.toString(), supply,
      source: (decimals !== null && supply_raw !== null) ? 'eth_call' : 'eth_call_failed',
      at_block: block, read_ts: Math.floor(Date.now() / 1000),
    };
    this.cache.set(token, rec);
    if (this.cache.size > CONFIG.CHAIN_CACHE_MAX) {
      // oldest insertion first — Map preserves insertion order
      this.cache.delete(this.cache.keys().next().value);
    }
    return rec;
  }

  /**
   * `name()` and `symbol()` for one token, from the chain.  (owner ruling 3.2 §1.1)
   *
   * Cached separately from `tokenFacts`, because a name cannot change and a supply can. A call the
   * node will not answer leaves the field null and the caller retries on the ruling's schedule —
   * three attempts ten seconds apart, then every five minutes. A null is never filled with a
   * placeholder: the page shows the short address instead, which is a fact.
   */
  async tokenNames(token, { force = false } = {}) {
    if (!this.nameCache) this.nameCache = new Map();
    const hit = this.nameCache.get(token);
    if (hit && !force && (hit.name !== null || hit.symbol !== null)) { this.stats.hits++; return hit; }
    this.stats.misses++;
    const [nmHex, syHex] = await this.#batch([
      { method: 'eth_call', params: [{ to: token, data: SEL_NAME }, 'latest'] },
      { method: 'eth_call', params: [{ to: token, data: SEL_SYMBOL }, 'latest'] },
    ]);
    const rec = {
      name: decodeErc20String(nmHex),
      symbol: decodeErc20String(syHex),
      source: 'eth_call',
      read_ts: Math.floor(Date.now() / 1000),
    };
    this.nameCache.set(token, rec);
    if (this.nameCache.size > CONFIG.CHAIN_CACHE_MAX) {
      this.nameCache.delete(this.nameCache.keys().next().value);
    }
    return rec;
  }

  /** Drop a token's cached facts so the next read goes back to the chain. */
  invalidate(token) { this.cache.delete(token); if (this.nameCache) this.nameCache.delete(token); }

  /**
   * TASK AP / OWNER_RULES 6.17 — the chain timestamp of ONE block, read from the node.
   *
   * `#batch` cannot serve this: it keeps only string results, and `eth_getBlockByNumber`
   * answers with an object. So this is its own request, deliberately minimal:
   * `false` for the second parameter asks for transaction HASHES, not bodies, which keeps a
   * full block off the wire when all we want is one integer.
   *
   * A failure returns **null**, and 6.17's reading treats null as STALE, never as fresh —
   * the node being unable to answer is one of the conditions the check exists to catch, so
   * it must not be the condition that silences it.
   */
  async blockTs(block) {
    if (!Number.isFinite(block) || block < 0) return null;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this._id, method: 'eth_getBlockByNumber', params: [`0x${block.toString(16)}`, false] }),
        signal: ctl.signal,
      });
      this.stats.batches++; this.stats.calls++;
      if (!res.ok) { this.stats.errors++; return null; }
      const out = await res.json();
      const ts = hexToInt(out && out.result && out.result.timestamp);
      if (ts === null) this.stats.errors++;
      return ts;
    } catch {
      this.stats.errors++;
      return null;
    } finally { clearTimeout(t); }
  }
}

export function hexToInt(h) {
  if (typeof h !== 'string' || !h.startsWith('0x') || h.length < 3) return null;
  const v = Number(BigInt(h));
  return Number.isFinite(v) ? v : null;
}

/** Exact — never through a float. Returns a BigInt or null. */
export function hexToBigInt(h) {
  if (typeof h !== 'string' || !h.startsWith('0x') || h.length < 3) return null;
  try { return BigInt(h); } catch { return null; }
}

/** True when this raw_transfers row is a mint or a burn, i.e. supply changed. */
export function isSupplyChange(doc, ZERO) {
  return doc && (doc.from === ZERO || doc.to === ZERO);
}

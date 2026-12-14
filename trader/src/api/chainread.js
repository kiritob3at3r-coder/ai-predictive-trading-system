'use strict';
/**
 * READ-ONLY JSON-RPC to the local node, for the facts OWNER_RULES 6.1 says must be READ and
 * never defaulted: a token's `decimals` and its `totalSupply`, and (task N) the deployed
 * bytecode of a bonding-curve contract, which carries the curve's fee as an immutable.
 *
 * HARD RULE (mirrors src/db/readonly.js for Mongo): this is the ONLY file in the trader
 * that may open a connection to the node, and it can only ever issue the two READ methods
 * `eth_call` (with a `data` field drawn from an allowlist of constant selectors) and
 * `eth_getCode`. Anything else throws ChainWriteViolation, so a mistake is a loud crash and
 * never a transaction.
 *
 *   - the RPC method name is the constant `eth_call` in this file and nowhere else; no caller
 *     can choose it, so no transaction-submitting or signing method can be formed at all
 *   - no `from`, `value`, `gas` or `gasPrice` is ever put on the call object
 *   - `send()` exists only to refuse: every other method name throws
 *
 * test/chainread.test.js proves the guard FIRES (REPORTING_RULES rule 7).
 */
const { config } = require('../config');

class ChainWriteViolation extends Error {
  constructor(what) {
    super(`ChainWriteViolation: '${what}' is forbidden. APTS may only eth_call totalSupply()/decimals() and eth_getCode on the node.`);
    this.name = 'ChainWriteViolation';
    this.what = what;
  }
}

// keccak256("totalSupply()")[0..4] and keccak256("decimals()")[0..4]
const SELECTORS = Object.freeze({ totalSupply: '0x18160ddd', decimals: '0x313ce567' });
const ALLOWED_DATA = new Set(Object.values(SELECTORS));

const ADDR = /^0x[0-9a-fA-F]{40}$/;
let nextId = 1;

/** The ONLY request this module can make. */
async function ethCall(to, data, timeoutMs) {
  if (!ADDR.test(to || '')) throw new ChainWriteViolation('eth_call to a non-address');
  if (!ALLOWED_DATA.has(data)) throw new ChainWriteViolation('eth_call with data ' + String(data));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs || config.chain.timeoutMs);
  try {
    const r = await fetch(config.chain.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'eth_call', params: [{ to, data }, 'latest'] }),
      signal: ac.signal
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.error || typeof j.result !== 'string') return null;
    return j.result;
  } catch (e) {
    return null;                 // an unreachable node is UNKNOWN, never a default
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deployed bytecode, as a hex string without the 0x, or null when it cannot be read.
 * READ ONLY: `eth_getCode` cannot change state and cannot carry a transaction; the method name
 * is a constant here, exactly as `eth_call` is above, so no caller can choose it.
 */
async function getCode(address, timeoutMs) {
  if (!ADDR.test(address || '')) throw new ChainWriteViolation('eth_getCode for a non-address');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs || config.chain.timeoutMs);
  try {
    const r = await fetch(config.chain.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'eth_getCode', params: [address, 'latest'] }),
      signal: ac.signal
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.error || typeof j.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(j.result)) return null;
    return j.result.slice(2);
  } catch (e) {
    return null;                 // an unreachable node is UNKNOWN, never a default
  } finally {
    clearTimeout(timer);
  }
}

/** Any other RPC method is refused before it can be formed. */
function send(method) { throw new ChainWriteViolation(method); }

const hexToBigInt = (h) => {
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]*$/.test(h) || h === '0x') return null;
  try { return BigInt(h); } catch (e) { return null; }
};

/**
 * { decimals, supply_raw, supply, source } — every field null when it could not be read.
 * `supply` is a Number only when it is exactly representable; the exact integer always
 * stays in `supply_raw` as a decimal string (OWNER_RULES 6.4).
 */
async function tokenFacts(token) {
  const to = String(token || '').toLowerCase();
  const [dHex, sHex] = await Promise.all([ethCall(to, SELECTORS.decimals), ethCall(to, SELECTORS.totalSupply)]);
  const dRaw = hexToBigInt(dHex);
  const decimals = dRaw === null || dRaw > 36n ? null : Number(dRaw);
  const supplyRaw = hexToBigInt(sHex);
  let supply = null;
  if (supplyRaw !== null && decimals !== null) {
    const v = Number(supplyRaw) / Math.pow(10, decimals);
    supply = Number.isFinite(v) ? v : null;
  }
  return {
    decimals,
    supply_raw: supplyRaw === null ? null : supplyRaw.toString(),
    supply,
    source: supplyRaw === null ? null : 'eth_call'
  };
}

module.exports = { tokenFacts, ethCall, getCode, send, SELECTORS, ALLOWED_DATA, ChainWriteViolation };

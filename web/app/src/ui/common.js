// Shared rendering pieces. Markup and copy are the approved design's; only the
// data behind them has changed.
import { CONFIG } from '../config.js';
import { S, statusOf, probOf, posOf, closedOf, mcapOf } from '../store.js';
import { esc, has, clamp } from '../util.js';
import { short, url } from '../links.js';

export const $ = (id) => document.getElementById(id);

export const AG = {
  scout: ['Scout', '--scout'], crew: ['Crew', '--crew'], wal: ['Wallets', '--wal'],
  flow: ['Flow', '--flow'], sim: ['Simulation', '--model'], trader: ['Trader', '--up']
};
export const AGENT_WHAT = {
  scout: 'Reads every launch and its deployer', crew: 'Spots wallets that buy together',
  wal: "Looks up every buyer's record", flow: 'Measures buy and sell pressure',
  sim: 'Re-runs 2,000 futures on every trade', trader: 'Buys only when every rule is green'
};
/* OWNER RULING 2026-10-10, ITEM 5 — the indexer's five old wallet classes are gone from the pages.
 * The trades table labelled almost every row "Unscored", which reads as a finding about the wallet
 * when it only meant the old scorer had nothing. Rows now carry the buyer kinds of section 2.3,
 * from the same grouping the rings are drawn from, so a row and a ring cannot disagree.
 *
 * `crewName` stays: the Crews page is out of the navigation but its code is kept, and it names a
 * crew from its id without any of the class machinery. */
export const crewName = (id) => (!id ? null : 'Crew ' + String(id).replace(/^crew_/, '').slice(0, 4).toUpperCase());
export const tip = (title, body, src) => ' data-tip="' + esc(title + '|' + body + (src ? '|' + src : '')) + '"';

// ---- task L group F: a symbol does not identify a token -------------------
// Two live tokens carried the symbol NOSH on 2026-09-23, and the owner saw REN and
// REN! side by side. Everywhere a symbol is printed it is followed by the first four
// characters of the token address: the four hex characters AFTER the `0x`, because
// every address on this chain starts with `0x` and those two characters carry no
// information. Without an address there is no tag — never an invented one.
export const addr4 = (addr) => (typeof addr === 'string' && /^0x[0-9a-fA-F]{4}/.test(addr) ? addr.slice(2, 6).toLowerCase() : null);

/**
 * OWNER RULING 3.1 §4.1 — "Tokens are always shown with name and symbol plus the short address
 * (0x1234…abcd), never a bare '·167a'."
 *
 * The old tag was the symbol, a middle dot, and four characters from the middle of the address —
 * "ROLLCALL·a474". It existed because two live tokens can share a symbol, and it did disambiguate
 * them, but `a474` is not something a reader can look up, paste or compare: it is four characters
 * from the middle of a 42-character string, and it reads like a version number. The short address
 * is the same length on screen and is the actual beginning and end of the address.
 */
export const shortAddr = (addr) => (typeof addr === 'string' && /^0x[0-9a-fA-F]{8}/.test(addr)
  ? addr.slice(0, 6) + '\u2026' + addr.slice(-4) : null);

/** Plain text, for tooltips, aria-labels and canvases: "NOSH 0x1234…abcd". */
export function symText(sym, addr) {
  const s = sym || EMPTY;
  const f = shortAddr(addr);
  return f ? s + ' ' + f : s;
}
/**
 * The same thing as HTML, with the address in its own element so a narrow name column truncates
 * the SYMBOL and never the address.
 * `sym` and `addr` are escaped here; callers must not escape them again.
 */
export function symHtml(sym, addr) {
  const f = shortAddr(addr);
  return '<span class="tksy">' + esc(sym || EMPTY) + '</span>'
    + (f ? '<span class="tkid">' + esc(f) + '</span>' : '');
}
/** Convenience for a store token object. */
export const symOf = (t) => (t ? symHtml(t.sym, t.token) : EMPTY);
export const symTextOf = (t) => (t ? symText(t.sym, t.token) : EMPTY);

// ---- task L group C: observe-only was invisible ---------------------------
// The banner is rendered ONLY when the backend says the mode is not trading. `S.mode`
// is null until /api/state has been read, and null renders nothing: "we have not been
// told" is not "trading", and it is not "off" either.
export const OBSERVE_LINE = 'Trading is off; forecasts are being graded';
export function observeOnly() { return S.mode === 'observe_only'; }

/**
 * TASK Y §2 — THE PUBLIC BANNER SAYS ONE SENTENCE AND NOTHING ELSE.  (owner, 2026-09-23)
 *
 * It used to append `/api/state.mode_info.reason` verbatim, and that sentence names the
 * internals: the environment variable `APTS_TRADING_ENABLED`, the calibration sample count
 * (`n=3263`) and the model version (`v1.0-trader`). Anyone loading the page read all three.
 * The public text is exactly OBSERVE_LINE.
 *
 * The fields are NOT removed from the wire — `mode_info` is still served in full, with its
 * conditions, counts and detail, for the admin surface and for anyone debugging why the trader
 * is not trading. What changed is that the PAGE stopped rendering them to everyone. `modeReason`
 * stays exported for that admin use; nothing on a public view may call it.
 */
export function modeReason() {
  const r = S.modeInfo && S.modeInfo.reason;
  return typeof r === 'string' && r ? r : null;
}
export function bannerHtml() {
  if (!observeOnly()) return '';
  return '<div class="obanner" role="status"><i aria-hidden="true"></i>' + esc(OBSERVE_LINE) + '</div>';
}
export const EMPTY = CONFIG.EMPTY;
/**
 * RULING 3.0 SECTION 1.6 — ONE WAY TO PRINT A TOKEN.
 *
 * "Token addresses are shown with the token's name and symbol, shortened (0x1234...abcd), with copy
 * and gmgn links."
 *
 * This REPLACES the earlier rule that addresses print in full (1.3). A 42-character address was the
 * widest thing on the site and it forced the tables to scroll sideways on a phone, which section
 * 7.2 now forbids; the copy button is what the full string was for, and it does that job without
 * taking a column. Where a name or a symbol is not known it is left out - never invented, and never
 * replaced with a placeholder that reads like one.
 *
 * `name` and `sym` are escaped here. Callers pass raw values.
 */
export function tokenIdHtml(tok) {
  if (!tok) return EMPTY;
  const addr = typeof tok === 'string' ? tok : (tok.token || tok.address || '');
  const name = typeof tok === 'string' ? '' : (tok.name || '');
  const sym = typeof tok === 'string' ? '' : (tok.sym || tok.symbol || '');
  if (!addr) return EMPTY;
  const g = url('gmgnToken', addr);
  const shortAddr = esc(short(addr, 6, 4));
  let h = '<span class="tkid-box">';
  if (name) h += '<b class="tkid-name">' + esc(name) + '</b>';
  if (sym) h += '<span class="tksy">' + esc(sym) + '</span>';
  h += g
    ? '<a class="lk mono" href="' + esc(g) + '" target="_blank" rel="noopener noreferrer"'
      + ' title="Open on gmgn">' + shortAddr + '</a>'
    : '<span class="mono">' + shortAddr + '</span>';
  h += '<button type="button" class="copybtn" data-copy="' + esc(addr) + '"'
    + ' aria-label="Copy the full token address" title="Copy the full address">copy</button>';
  return h + '</span>';
}

export const waiting = (what) => '<p class="muted" style="margin:14px 0 0">' + esc(what || CONFIG.WAITING) + '</p>';

export let COL = {};
export function readColors() {
  const cs = getComputedStyle(document.documentElement);
  ['bg', 'bg2', 'bg3', 'ink', 'ink2', 'ink3', 'up', 'down', 'model', 'wait', 'scout', 'crew', 'wal', 'flow', 'line', 'line2']
    .forEach((k) => (COL[k] = cs.getPropertyValue('--' + k).trim()));
  COL.dark = isDark();
}
export function isDark() {
  const a = document.documentElement.getAttribute('data-theme');
  return a ? a === 'dark' : !matchMedia('(prefers-color-scheme: light)').matches;
}

export function ring(p, col) {
  const r = 9, c = 2 * Math.PI * r, f = has(p) ? clamp(p, 0, 1) : 0;
  return '<svg class="ring" viewBox="0 0 22 22" aria-hidden="true">'
    + '<circle cx="11" cy="11" r="' + r + '" fill="none" stroke="var(--line2)" stroke-width="3"/>'
    + '<circle cx="11" cy="11" r="' + r + '" fill="none" stroke="var(' + col + ')" stroke-width="3" stroke-linecap="round" '
    + 'stroke-dasharray="' + (c * f).toFixed(1) + ' ' + c.toFixed(1) + '" transform="rotate(-90 11 11)"/></svg>';
}
export const pcTxt = (p) => (has(p) ? Math.round(p * 100) + '%' : EMPTY);

export const stWordOf = (t) => ({ watch: 'watching', buying: 'buying now', in: 'holding', closed: 'sold', dropped: 'passed' }[statusOf(t)]);
export const stColOf = (t) => ({ watch: '--model', buying: '--model', in: '--up', closed: '--ink3', dropped: '--down' }[statusOf(t)]);

// tabsHTML() lived here and rendered ONE CHIP PER TOKEN IN S.tokens — the ~140-chip wall
// task R §1 removes. The Token page now renders src/ui/token.js chipsHTML(), which is a
// slice of the SAME orderedTokens() the Live watchlist uses, max 10. There is one list.

// The feed. CONTRACT v1.1: the trader emits its own `feed` lines with agent
// "trader" (verified on a running apts-trader), so there is nothing to derive
// client-side any more — task D's derivation from order/call fields is gone.
export function mergedFeed(limit) {
  const all = S.feed.filter((f) => f && f.text);
  all.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return limit ? all.slice(0, limit) : all;
}
export const lastSayOf = (agent) => mergedFeed(60).find((f) => f.agent === agent) || null;

// v1.1: position.entry_mcap_usd is emitted. mcap/mult is kept only as the fallback.
export function entryMcapOf(p) {
  if (!p) return null;
  if (has(p.entry_mcap_usd) && p.entry_mcap_usd > 0) return p.entry_mcap_usd;
  const t = S.byAddr.get(p.token);
  const m = t ? mcapOf(t) : null;
  if (has(m) && has(p.mult) && p.mult > 0) return m / p.mult;
  return null;
}
export { posOf, closedOf };

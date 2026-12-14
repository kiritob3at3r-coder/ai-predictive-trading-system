// APTS web app — entry point.
// The design is /home/apts/web/mockup/index.html, unchanged. This file wires it
// to CONTRACT v1 data: GET /api/state for first paint, then wss://<host>/ws.
import { CONFIG } from './config.js';
import { S, setFocus, setConn, nowTs, applyMsg, focusTok, setPin, clearPin, isAddress,
  topTokens, recentTokens, walletsOf, crowdViolation, outsideTraining, withheldReason, withheldLabel, shownProb } from './store.js';
import { $, readColors, isDark, COL } from './ui/common.js';
import { esc, num, usd, has, clamp } from './util.js';
import * as source from './net/source.js';
import { paintTicks, fitWatchlistRows } from './ui/live.js';
/* ruling 3.1 §3 — Live is rendered from /api/livefeed now, not from the old forecaster's store */
import { renderLiveFeed, loadLive, oddsShown } from './ui/livefeed.js';
import { renderToken, renderSearch } from './ui/token.js';
import { renderTrader } from './ui/trader.js';
import { renderAccuracy } from './ui/accuracy.js';
import { renderCrews, setCrew } from './ui/crews.js';
import { renderLaunchpads } from './ui/launchpads.js';
import { renderScams2 } from './ui/scams2.js';
import { renderWallets2 } from './ui/wallets2.js';
import { renderPaper2 } from './ui/paper2.js';
import { renderHowItWorks } from './ui/howitworks.js';
import { renderOwner, onOwnerChange } from './ui/owner.js';
import { loadOddsList } from './ui/odds.js';
import { mountFeedback } from './ui/feedback.js';
import { drawShoal, RM } from './canvas/shoal.js';
import { drawMinis } from './canvas/minis.js';
import { drawCrowd, setScrub, startReplay } from './canvas/crowd.js';
import { drawCharts } from './canvas/charts.js';

// ---- top bar --------------------------------------------------------------
function renderTop() {
  const live = S.conn === 'live' || S.conn === 'mock' || S.conn === 'fixture';
  const suffix = S.conn === 'mock' ? ' · mock' : S.conn === 'fixture' ? ' · fixture' : '';
  const base = live
    ? (has(S.block) ? 'block ' + num(S.block) : 'connected') + suffix
    : S.conn === 'reconnecting' ? 'reconnecting…' : 'connecting…';
  /* TASK AP — OWNER_RULES 6.17. THE CHAIN PILL SAYS HOW OLD THE DATA IS.
   *
   * "block 71,165,477" is a true sentence about a 27-minute-old block. It was on this pill
   * for the whole of a 37-minute backlog on 2026-09-23/24 and it never once looked wrong,
   * because a block number carries no clock — which is exactly 6.15's complaint: the model
   * was not wrong, the display's claim about freshness was.
   *
   * So above 30 s the pill READS "data N min behind", beside the block rather than instead
   * of it: the block number is still the thing a reader checks against an explorer, and
   * removing it would trade one missing fact for another.
   *
   * The page decides NOTHING here. `stale` and `label` are the backend's, and a `chainHealth`
   * we have not been given yet prints nothing at all — an unknown age is not a fresh one, and
   * the honest rendering of "we have not been told" is silence, not a reassurance. */
  const ch = S.chainHealth;
  const stale = !!(ch && ch.stale);
  $('blk').innerHTML = stale
    ? esc(base) + ' · <b class="down">' + esc(ch.label || 'chain data age unknown') + '</b>'
    : esc(base);
  const dot = document.querySelector('.top .dot');
  if (dot) dot.style.background = stale ? 'var(--down)' : live ? 'var(--up)' : 'var(--model)';
  /* Ruling 3.0 section 1.3: the agent count and the bankroll left the header. The bankroll itself
   * is not hidden data - it is on the Strategy lab, next to the trades that produced it, which is
   * the only place it means anything. There is no #eqTop to write to any more. */
}

// ---- routing --------------------------------------------------------------
let page = 'live';
/* Ruling 3.0 section 1.2 removed Trader and Crews from the navigation and KEPT their code, so both
 * stay routable by direct link; they are simply no longer offered to a reader. */
const PAGES = ['live', 'token', 'trader', 'accuracy', 'crews', 'launchpads', 'scams', 'wallets', 'wallet', 'paper', 'howitworks', 'owner'];

/**
 * TASK R §4 and §8 — deep links and the pin.
 *
 * `#/token/0x…` opens that token, tracked or not. Opening it PINS it for as long as the page
 * is showing it: while pinned it keeps its live data (through GET /api/token/:address once
 * the watchlist has let it go), it says "not in watchlist", and it never disappears and never
 * switches under the reader. Leaving the page releases the pin.
 *
 * Arriving at `#/token` with no address pins the head of the list and rewrites the URL to the
 * deep link, so the page the reader is looking at always has an address and always stays on
 * the token it settled on — the watchlist turns over in seconds (OWNER_RULES 2.1), so without
 * this the page would jump to another token about a minute after it was opened.
 */
function syncPin() {
  if (page !== 'token') { clearPin(); return; }
  const arg = (location.hash.replace('#/', '').split('/')[1] || '').trim().toLowerCase();
  if (isAddress(arg)) { setPin(arg); return; }
  // A bare `#/token` pins the token the reader was LOOKING AT — focusTok(), which is the Live
  // hero's own choice — and only falls back to the head of the list when nothing is focused.
  // It used to pin the head outright; with the watchlist rows focusing instead of navigating
  // (OWNER_RULES 2.8) that would open a different token from the one on screen.
  const head = focusTok() || topTokens(1)[0] || null;
  if (!head) { clearPin(); return; }
  setPin(head.token);
  history.replaceState(null, '', '#/token/' + head.token);
}

/* ruling 3.0 section 1.4: the gate opening is a render trigger like any other */
mountFeedback();
onOwnerChange(() => render());

/* Ruling 3.0 section 1.6 - the copy button, delegated at the document so every table that is
 * rewritten on a tick keeps working without re-attaching a handler. */
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-copy]');
  if (!b) return;
  ev.preventDefault();
  const v = b.dataset.copy || '';
  const done = () => { const o = b.textContent; b.textContent = 'copied'; setTimeout(() => { b.textContent = o; }, 1200); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(v).then(done, () => { b.textContent = 'press ctrl+c'; });
  else {
    /* a browser without the clipboard API still has to give the reader the string */
    const ta = document.createElement('textarea');
    ta.value = v; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch { b.textContent = 'press ctrl+c'; }
    ta.remove();
  }
});

function route() {
  const h = (location.hash.replace('#/', '') || 'live').split('/')[0];
  page = PAGES.includes(h) ? h : 'live';
  /*
   * OWNER DECISION ON REVIEW 2 PART 2, §7 — THE LIVE COCKPIT IS LIVE NOW.
   *
   * The cockpit is a standalone document with its own CSS, deliberately so: its class names are the
   * mockup's and would collide with this app's in both directions. Rather than merge the two
   * stylesheets, the Live route hands over to it. Every other page of this app is untouched, and
   * /live-next/ stays as staging.
   */
  if (page === 'live') { location.replace('/live/'); return; }
  syncPin();
  /* PG-2 is reached as /#/wallet/<address> but lives in the same section as PG-1, so a deep link
   * shows the Wallets page with that wallet already open (ui/wallets.js reads the hash). */
  const section = page === 'wallet' ? 'wallets' : page;
  /* the active page on the root element, so page-specific chrome can be hidden in CSS rather than
   * by reaching into the header from each page's renderer */
  document.documentElement.setAttribute('data-page', section);
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('on', s.id === 'p-' + section));
  document.querySelectorAll('.nav a').forEach((a) => {
    if (a.dataset.page === section) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  /*
   * OWNER RULING 3.0.14 ITEM 4 — THE STRAY WATCHLIST TEXT IN THE FOOTER.
   *
   * The owner found "… is watching / We have not described this token yet" sitting at the bottom of
   * the Scams page. It is this element: #tip is one floating tooltip at the end of the document,
   * carrying whatever was last hovered — and on the Token page that is a watchlist chip, whose
   * tooltip says exactly those words.
   *
   * It hides on `mouseover` with no target under the pointer. A TAP never produces that event: on a
   * touch screen the tooltip opens and nothing ever closes it, so it survives the navigation and
   * reappears wherever #tip lands in the new page's flow — the footer. Changing page clears it now,
   * content and all, so no page can show a sentence belonging to another.
   */
  hideTip();
  render();
  if (!['live','launchpads','scams','wallets','wallet','paper','howitworks','owner'].includes(page)) drawCharts(page);
  window.scrollTo({ top: 0 });
}
function render() {
  renderTop();
  /* OWNER RULING 2026-10-10, ITEM 3: the watchlist and the chips carry historical odds, so one
   * request keeps every row current. The loader throttles itself; calling it per render is how it
   * stays fresh without a request per row. */
  loadOddsList(() => { if (page === 'token') renderToken(); });
  if (page === 'live') { loadLive(() => { if (page === 'live') renderLiveFeed(S.focus); }); renderLiveFeed(S.focus); }
  else if (page === 'token') renderToken();
  else if (page === 'trader') renderTrader();
  else if (page === 'accuracy') renderAccuracy();
  else if (page === 'crews') renderCrews();
  else if (page === 'launchpads') renderLaunchpads();
  else if (page === 'scams') renderScams2();
  else if (page === 'wallets' || page === 'wallet') renderWallets2();
  else if (page === 'paper') renderPaper2();
  else if (page === 'howitworks') renderHowItWorks();
  else if (page === 'owner') renderOwner();
}

// ---- tooltips (unchanged behaviour) ---------------------------------------
const tipEl = $('tip');
let tipFor = null;
/** Put the tooltip away and forget what it said. */
function hideTip() {
  if (!tipEl) return;
  tipEl.classList.remove('on');
  tipEl.innerHTML = '';
  tipFor = null;
}
function showTip(el) {
  const [a, b, c] = el.getAttribute('data-tip').split('|');
  tipEl.innerHTML = '<b>' + esc(a) + '</b>' + esc(b || '') + (c ? '<span class="src">From ' + esc(c) + '</span>' : '');
  const r = el.getBoundingClientRect();
  tipEl.classList.add('on');
  const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
  const left = clamp(r.left + r.width / 2 - tw / 2, 10, innerWidth - tw - 10);
  let top = r.bottom + 10;
  if (top + th > innerHeight - 10) top = r.top - th - 10;
  tipEl.style.left = left + 'px'; tipEl.style.top = top + 'px';
  tipFor = el;
}
document.addEventListener('mouseover', (e) => {
  const el = e.target.closest('[data-tip]');
  if (el && el !== tipFor) showTip(el);
  else if (!el && tipFor) { tipEl.classList.remove('on'); tipFor = null; }
});
document.addEventListener('focusin', (e) => { const el = e.target.closest('[data-tip]'); if (el) showTip(el); });
document.addEventListener('focusout', hideTip);
/* a touch screen sends no mouse-out, so a tap away is the only signal that the tooltip is done */
document.addEventListener('touchstart', (e) => { if (!e.target.closest('[data-tip]')) hideTip(); }, { passive: true });
window.addEventListener('scroll', () => { if (tipFor) hideTip(); }, { passive: true });

// ---- interaction ----------------------------------------------------------
document.addEventListener('click', (e) => {
  if (e.target.closest('a.lk')) return;          // outbound links behave normally
  const f = e.target.closest('[data-focus]');
  if (f) { setFocus(f.dataset.focus); render(); }
  /* ruling 3.0 section 3: the rule-proposal panel is gone with the forecaster it approved rules
   * for, so there is no proposal to decide on. */
  const cr = e.target.closest('[data-crew]');
  if (cr) { setCrew(cr.dataset.crew); render(); }
  // task R §3 — Watchlist / Recent
  const tb = e.target.closest('[data-toktab]');
  if (tb) { S.tab = tb.dataset.toktab; S.rev++; render(); }
  // task R §2 — a search result closes the list behind it
  const sg = e.target.closest('[data-openaddr]');
  if (sg) { const q = $('tokQ'); if (q) q.value = ''; renderSearch(''); }
});

// ---- task R §2: search ----------------------------------------------------
const tokQ = $('tokQ');
if (tokQ) {
  tokQ.addEventListener('input', () => renderSearch(tokQ.value));
  tokQ.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { tokQ.value = ''; renderSearch(''); return; }
    if (e.key !== 'Enter') return;
    const v = tokQ.value.trim();
    // A pasted address goes straight through, tracked or not (§2). A symbol goes to the
    // first match this page knows about; an unknown symbol resolves to nothing, and the
    // suggestion box says so rather than guessing an address.
    const hit = document.querySelector('#tokSug a[data-openaddr]');
    const first = isAddress(v) ? v.toLowerCase() : (hit ? hit.dataset.openaddr : null);
    if (!first) return;
    tokQ.value = ''; renderSearch('');
    location.hash = '#/token/' + first;
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.tsearch')) renderSearch(''); });
}

// ---- theme ----------------------------------------------------------------
function setThemeIcon() {
  const d = isDark();
  $('themeIcon').setAttribute('d', d
    ? 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z'
    : 'M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z');
  $('themeBtn').setAttribute('aria-label', d ? 'Switch to light theme' : 'Switch to dark theme');
}
$('themeBtn').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('apts-theme', next); } catch (e) {}
  readColors(); setThemeIcon(); render(); if (page !== 'live') drawCharts(page);
});
try {
  const s = localStorage.getItem('apts-theme');
  if (s) document.documentElement.setAttribute('data-theme', s);
  else document.documentElement.removeAttribute('data-theme');
} catch (e) { document.documentElement.removeAttribute('data-theme'); }
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { readColors(); setThemeIcon(); render(); });

const scrub = $('scrub'); if (scrub) scrub.addEventListener('input', (e) => setScrub(Number(e.target.value)));
const replayBtn = $('replayBtn'); if (replayBtn) replayBtn.addEventListener('click', () => startReplay(performance.now()));

// ---- boot -----------------------------------------------------------------
readColors(); setThemeIcon();
source.start();
source.loadSideData().then(() => { render(); if (page !== 'live') drawCharts(page); });
source.startSideRefresh();
window.addEventListener('hashchange', route);
route();

let last = performance.now(), chartT = 0, uiT = 0, pathT = 0, pinT = 99, lastRev = -1;
function frame(now) {
  const dt = clamp((now - last) / 1000, 0, 0.25);
  last = now;
  if (!document.hidden) {                     // canvases pause with the tab
    /*
     * §3.3 — THE ANIMATIONS THAT STAYED, AND THE ONE THAT IS CONDITIONAL.
     *
     * The buyer rings keep drawing on Live as well as on Token, because they are made of real trades
     * landing and have nothing to do with the retired forecaster. The odds line and the per-row
     * minis ARE the odds, so they are drawn only while the gate of §2.3 is open — a picture of a
     * number we are not allowed to print is the same claim in another medium.
     */
    if (page === 'live') {
      drawCrowd(now, 'crowdLive');
      if (oddsShown()) { drawShoal(now); drawMinis(now); }
    } else if (page === 'token') drawCrowd(now);
    // Task M §3b: every `trade` carries mcap_usd and price_usd, and the market cap
    // on screen follows it on the NEXT FRAME, not on the next half-second render.
    // paintTicks() rewrites only the numbers a trade moves, so this costs a handful
    // of text writes however fast the trades arrive.
    if (S.rev !== lastRev) { lastRev = S.rev; paintTicks(); }
    uiT += dt;
    if (uiT > 0.5) {
      uiT = 0;
      S.tick = (S.tick || 0) + 1;
      render();
      lastRev = S.rev;
    }
    chartT += dt;
    if (chartT > 1 && page !== 'live') { chartT = 0; drawCharts(page); }
    // The Shoal wants ~120 lines (OWNER_RULES 4.2.5) and /api/state carries 40 per token, so
    // the full set is fetched for the ONE token on screen. loadFocusPaths() is a no-op unless
    // that token's forecast id has actually changed.
    // TASK R §8 — the pinned token is kept alive from GET /api/token/:address.
    //
    // While it is listed the socket feeds it and this asks for nothing. The moment the
    // watchlist lets it go (60 s of quiet, OWNER_RULES 2.1) the socket stops forwarding its
    // trades, and this is the only thing standing between the reader and a frozen page. It
    // also runs when a listed token has no trade history at all, which is what made the
    // crowd print "No buyers seen yet" beside a live Flow score (OWNER_RULES 2.6).
    // The page can be opened before the first token has arrived, in which case there was
    // nothing to pin yet. Pin the head of the list as soon as there is one.
    if (page === 'token' && !S.pin) syncPin();
    pinT += dt;
    if (page === 'token' && S.pin && pinT > 5) {
      pinT = 0;
      const pt = S.byAddr.get(S.pin);
      if (pt && (pt.listed === false || pt.pinnedOnly || !pt.trades.length)) source.loadTokenView(S.pin).catch(() => {});
    }
    pathT += dt;
    if (pathT > 0.6) {
      pathT = 0;
      const ft = focusTok();
      if (ft && ft.fc && ft.fc.id) source.loadFocusPaths(ft.token, ft.fc.id).catch(() => {});
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
document.addEventListener('visibilitychange', () => { last = performance.now(); });
window.addEventListener('resize', () => { if (page === 'live') fitWatchlistRows(S.tokens.length); else drawCharts(page); });

// a hand-hold for task E, and the handle the acceptance checks drive the page with:
// applyMsg lets tools/watchlist-check.mjs push one real CONTRACT `trade` message and
// time how long the market cap on screen takes to follow it (task M §3b).
window.APTS = { S, CONFIG, source, render, applyMsg, paintTicks,
  // task R — the handles tools/token-page-check.mjs and tools/crowd-invariant.mjs drive the
  // page with. They are the page's OWN functions, so a tool cannot pass a check the page fails.
  focusTok, topTokens, recentTokens, walletsOf, crowdViolation, outsideTraining, withheldReason, withheldLabel, shownProb,
  setPin, clearPin, renderSearch, page: () => page };

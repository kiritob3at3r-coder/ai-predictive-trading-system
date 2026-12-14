// Token page: who is in, grouped by the wallet class the indexer gave them.
import { S, focusTok, nowTs, expectedArrivals, walletsOf } from '../store.js';
import { has, clockStr, alpha } from '../util.js';
import { $, COL } from '../ui/common.js';
import { buyerKindOf } from '../ui/odds.js';
import { fit } from './shoal.js';

export let scrubV = 1000, replaying = false, replayStart = 0;
export function setScrub(v) { scrubV = v; replaying = false; }
export function startReplay(now) { replaying = true; replayStart = now; }

/*
 * OWNER RULING 2026-10-10 — THE RINGS ARE GROUPED BY WHAT WE KNOW ABOUT A BUYER, NOT BY THE OLD
 * WALLET CLASSES.
 *
 * They used to be the indexer's five: Crew, Tier-3, Fresh, Fast flipper and "Unscored" - and the
 * last of those took most of the wallets, which told a reader nothing while looking like a finding.
 * These are the kinds of ruling 3.0 section 2.3, from the SAME grouping the trades table labels its
 * rows with, so a ring and a row can never disagree.
 *
 * A wallet the server has not placed yet goes to `unknown`, which is drawn and named as exactly
 * that. It is not a type.
 */
const SLOT = {
  known_scammer: [-0.70, -0.58], dev_group: [0.70, -0.58], coordinated: [-0.78, 0.18],
  shared_scam_funder: [0.78, 0.18], bot_contract: [-0.52, 0.76], sniper: [0.52, 0.76],
  good_trader: [0, -0.82], new_wallet: [0, 0.86], other: [-0.95, -0.12], unknown: [0.95, -0.12],
};
const LABEL = {
  known_scammer: 'Known scammers', dev_group: 'Dev group', coordinated: 'Coordinated group',
  shared_scam_funder: 'Shared funder with a scam launcher', bot_contract: 'Bot contracts',
  sniper: 'Snipers', good_trader: 'Good traders', new_wallet: 'New wallets',
  other: 'Ordinary wallets', unknown: 'Not placed yet',
};
const KIND_COL = {
  known_scammer: 'down', dev_group: 'down', coordinated: 'down', shared_scam_funder: 'down',
  bot_contract: 'flow', sniper: 'wait', good_trader: 'up', new_wallet: 'ink3',
  other: 'ink2', unknown: 'line2',
};

/**
 * @param id  which canvas to draw on. Live and Token each have their own, because two elements
 *            cannot share an id: `$('crowd')` would return whichever came first in the document,
 *            and on Live that is the hidden one on the Token page — so the rings simply never drew.
 */
export function drawCrowd(now, id = 'crowd') {
  const cv = $(id); if (!cv || !cv.offsetParent) return;
  const [x, W, H] = fit(cv);
  x.clearRect(0, 0, W, H);
  const t = focusTok(); if (!t) return;
  const tNow = nowTs();
  // Task R §7 / OWNER_RULES 2.6 — the crowd is filled from the token's TRADE HISTORY, the
  // same array the trades list renders. It used to read a `t.wallets` array maintained
  // separately in the trade handler; there is now one source, so the two cannot disagree,
  // and a token whose trades arrived from GET /api/token/:address draws exactly the same.
  const WS = walletsOf(t), wl = WS.list;
  const t0 = t.bornTs !== null ? t.bornTs : (wl.length ? Math.min(...wl.map((w) => w.t || tNow)) : tNow);
  const span = Math.max(1, tNow - t0);
  if (replaying) { scrubV = Math.min(1000, (now - replayStart) / 9); const el = $('scrub'); if (el) el.value = scrubV; if (scrubV >= 1000) replaying = false; }
  const T = t0 + span * scrubV / 1000, live = scrubV >= 999;
  const lbl = $('scrubLbl');
  if (lbl) lbl.textContent = live ? 'Live' : clockStr(T) + ', ' + wl.filter((w) => (w.t || 0) <= T).length + ' wallets';
  const cx = W / 2, cy = H / 2 + 6, R = Math.min(W, H) * 0.4, sp = 10;
  const colr = Object.fromEntries(Object.keys(SLOT).map((k) => [k, COL[KIND_COL[k]] || COL.ink3]));
  x.save(); if (COL.dark) { x.shadowColor = COL.model; x.shadowBlur = 24; }
  x.fillStyle = COL.bg2; x.beginPath(); x.arc(cx, cy, 30, 0, 7); x.fill();
  x.lineWidth = 2; x.strokeStyle = COL.model; x.stroke(); x.restore();
  x.fillStyle = COL.ink; x.font = '700 13px "Bricolage Grotesque", sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(t.sym || '', cx, cy);
  if (!wl.length) {
    x.fillStyle = COL.ink3; x.font = '13px "Instrument Sans", sans-serif';
    x.fillText('No buyers seen yet', cx, cy + 70);
    return;
  }
  const groups = {};
  wl.forEach((w) => {
    const bk = buyerKindOf(t.token, w.wallet);
    const k = bk && SLOT[bk.kind] ? bk.kind : 'unknown';
    (groups[k] = groups[k] || []).push(w);
  });
  /* OWNER RULING 2026-10-10 / 3.0 section 2.3: the dashed "expected arrivals" are gone. They were
   * wallets a simulation drew as about to buy, and there is no simulation behind them. Every ring
   * on this canvas is a wallet that actually bought. */
  const waiting = [];
  Object.keys(SLOT).forEach((k) => {
    const gx = cx + SLOT[k][0] * R, gy = cy + SLOT[k][1] * R, list = groups[k] || [];

    x.fillStyle = COL.ink2; x.font = '600 12px "Instrument Sans", sans-serif';
    const nHere = list.filter((w) => (w.t || 0) <= T).length;
    if (nHere) x.fillText(LABEL[k] + ' ' + nHere, gx, gy + (SLOT[k][1] < 0 ? -66 : 66));
    list.forEach((w, i) => {
      if ((w.t || 0) > T) return;
      const a = i * 2.39996, rr = sp * Math.sqrt(i + 0.7);
      const X = gx + Math.cos(a) * rr, Y = gy + Math.sin(a) * rr;
      const fresh = live && tNow - (w.t || 0) < 1.2;
      x.strokeStyle = alpha(colr[k], 0.12); x.lineWidth = 1;
      x.beginPath(); x.moveTo(X, Y); x.lineTo(cx, cy); x.stroke();
      x.save(); if (COL.dark) { x.shadowColor = colr[k]; x.shadowBlur = fresh ? 18 : 4; }
      x.fillStyle = colr[k]; x.beginPath(); x.arc(X, Y, fresh ? 7 : 4.8, 0, 7); x.fill(); x.restore();
    });
    // the dashed rings the design calls "wallets the simulation expects to arrive"
    if (k === 'tier3' && live && waiting.length) {
      waiting.forEach((e, j) => {
        const i = list.length + j, a = i * 2.39996, rr = sp * Math.sqrt(i + 0.7);
        const X = gx + Math.cos(a) * rr, Y = gy + Math.sin(a) * rr;
        x.strokeStyle = alpha(COL.model, 0.5 + 0.4 * Math.sin(now / 300));
        x.setLineDash([3, 3]); x.lineWidth = 1.5;
        x.beginPath(); x.arc(X, Y, 6, 0, 7); x.stroke(); x.setLineDash([]);
      });
    }
  });
  if (live && waiting.length) {
    x.fillStyle = COL.model; x.font = '600 12px "Instrument Sans", sans-serif'; x.textAlign = 'center';
    x.fillText(waiting.length + ' more expected', cx + SLOT.tier3[0] * R, cy + SLOT.tier3[1] * R + 52);
  }
}

/**
 * OWNER RULING 3.1 §3 — LIVE, ON THE NEW SYSTEM.
 *
 * §3.1 took the old forecaster off this page: the Agents panel (Scout, Crew, Wallets, Flow,
 * Simulation), "Trader / buys only when every rule is green", the paper bankroll, "Accuracy v2.2",
 * "Edge", "Vetoed", the crew lists, the AUC text and every message from the old fate system.
 *
 * §3.2 says what a row carries instead: name and symbol, age, market cap, the APTS status in the
 * same three words the Scams page uses, the safety checks as "passed x of y", the historical odds
 * only while they pass the gate, and any danger-bot alert or pre-rug warning. Clicking a row opens
 * Token check.
 *
 * ALL OF IT ARRIVES IN ONE REQUEST, from /api/livefeed. The old page made a request per row for the
 * odds alone and still had no status, no checks and no alerts.
 *
 * §3.3's animations are kept and they are driven by data, not by decoration: a row that has just
 * appeared flashes once, a row whose safety line has just changed pulses, the buyer rings keep
 * drawing from the live trade feed, and the odds line is drawn only while the gate is open.
 */
import { esc } from '../util.js';
import { $ } from './common.js';

const POLL_MS = 6000;
let DATA = null, loading = false, lastAt = 0;
/* what each token looked like on the previous tick, so a change can be animated rather than guessed */
const seen = new Map();
let mounted = false;

export const oddsShown = () => Boolean(DATA && DATA.odds_shown);
export const liveTokens = () => (DATA && DATA.tokens) || [];

const VERDICT_COL = {
  scam_found: 'var(--down)',
  no_scam_found: 'var(--up)',
  not_analysed_yet: 'var(--wait)',
};
const usd0 = (v) => (v === null || v === undefined ? null : '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 }));

export async function loadLive(onDone) {
  if (loading || Date.now() - lastAt < POLL_MS) return;
  loading = true;
  try {
    const r = await fetch('/api/livefeed?limit=40');
    DATA = r.ok ? await r.json() : { error: `the live feed answered ${r.status}` };
  } catch { DATA = { error: 'the live feed could not be reached' }; }
  finally { loading = false; lastAt = Date.now(); if (onDone) onDone(); }
}

/** §4.1 — name and symbol plus the short address, never a bare fragment of one */
function nameHtml(t) {
  const sym = t.symbol ? '<b>' + esc(t.symbol) + '</b>' : '<b class="muted">no name yet</b>';
  const nm = t.name && t.name !== t.symbol ? ' <span class="muted">' + esc(t.name) + '</span>' : '';
  return sym + nm + '<br><span class="mono muted">' + esc(t.short) + '</span>';
}

function statusChip(t) {
  const s = t.status || {};
  return '<span class="chip" style="color:' + (VERDICT_COL[s.verdict] || 'var(--ink2)') + '">'
    + esc(s.headline || '—') + '</span>';
}

function rowHtml(t) {
  const prev = seen.get(t.token);
  const isNew = !prev;
  const checksMoved = prev && prev.safety !== (t.safety && t.safety.words);
  const bot = t.bot;
  const botLine = bot && bot.fired
    ? '<div class="wbot" style="color:var(--down)">' + esc(bot.name || 'the danger-alert bot fired') + '</div>'
    : (bot && bot.pre_rug_warning
      ? '<div class="wbot" style="color:var(--wait)">warned before launch</div>' : '');
  /*
   * A HIGH EXIT COST IS THE FINDING, SO IT IS NOT HIDDEN IN A DETAIL PANEL.
   *
   * Measured on this chain: 165,248 of 1,004,787 V4 pools carry a fee of 50% or more, and all 20
   * tokens from the owner's honeypot fingerprint cost 80% to 82% to leave. Those tokens pass every
   * other check on the site — real liquidity, nothing removed, no scam history — so "can be sold"
   * on its own is the most misleading true sentence available. The number travels with it, and once
   * it crosses half the position it is coloured like the warning it is.
   */
  const sell = t.sell_check;
  const sellLine = sell && sell.tested
    ? '<div class="wsell">' + (sell.can_sell
      ? (sell.loss_pct === null
        ? 'can be sold'
        : (sell.loss_pct >= 50
          ? '<b style="color:var(--down)">getting out costs ' + esc(String(sell.loss_pct)) + '%</b>'
          : 'can be sold, getting out costs ' + esc(String(sell.loss_pct)) + '%'))
      : (sell.no_tokens_delivered
        ? '<b style="color:var(--down)">the buy gives you nothing</b>'
        : '<b style="color:var(--down)">cannot be sold</b>')) + '</div>'
    : '';
  return '<a class="wrowb' + (isNew ? ' justin' : '') + (checksMoved ? ' moved' : '')
    + '" href="#/token/' + esc(t.token) + '" data-focus="' + esc(t.token) + '">'
    + '<div class="wname">' + nameHtml(t) + '</div>'
    + '<div class="wmid">' + statusChip(t)
    + '<div class="wsafe" data-safe="' + esc(t.token) + '">' + esc((t.safety && t.safety.words) || '') + '</div>'
    + botLine + sellLine + '</div>'
    + '<div class="wright"><div class="wcap">' + esc(usd0(t.market_cap_usd) || 'no market cap yet') + '</div>'
    + '<div class="wage muted">' + esc(t.age_words || '') + '</div></div>'
    + '</a>';
}

/** the panel beside the hero: everything we hold on the token in focus */
function detailHtml(t) {
  if (!t) return '<h2>The token in focus</h2><p class="muted">Pick a token on the left.</p>';
  const s = t.status || {};
  const rows = [];
  rows.push(['what we make of it', '<b style="color:' + (VERDICT_COL[s.verdict] || 'var(--ink2)') + '">'
    + esc(s.headline) + '</b>' + (s.why ? ' <span class="muted">— ' + esc(s.why) + '</span>' : '')]);
  if (s.found_by && s.found_by.length) rows.push(['found by', esc(s.found_by.join(' and '))]);
  rows.push(['age', esc(t.age_words || 'not known yet')]);
  rows.push(['market cap', esc(usd0(t.market_cap_usd) || 'not known yet')
    + ' <span class="muted">— ' + esc(t.market_cap_note || '') + '</span>']);
  if (t.safety) {
    rows.push(['safety checks', esc(t.safety.words)
      + (t.safety.worst ? ' <span style="color:var(--down)">— ' + esc(t.safety.worst) + '</span>' : '')
      + (t.safety.unresolved ? ' <span class="muted">(' + t.safety.unresolved + ' could not be measured)</span>' : '')]);
  }
  if (t.sell_check) {
    const sc = t.sell_check;
    const dear = sc.loss_pct !== null && sc.loss_pct >= 50;
    rows.push(['could the position be sold again', sc.tested
      ? (sc.can_sell
        ? '<b style="color:' + (dear ? 'var(--down)' : 'var(--up)') + '">'
          + (dear ? 'yes, but it costs ' + esc(String(sc.loss_pct)) + '% to get out' : 'yes') + '</b>'
          + ' <span class="muted">— a simulated $' + esc(String(sc.stake_usd))
          + ' position bought and sold straight back'
          + (sc.loss_pct === null ? '' : ' loses ' + esc(String(sc.loss_pct)) + '% of itself')
          + '</span>'
          + (dear ? '<br><span class="muted">the pool\'s own fee takes most of that, and every'
            + ' other check on this token can still pass</span>' : '')
        : (sc.no_tokens_delivered
          ? '<b style="color:var(--down)">no — a buy is taken in full and delivers no tokens at all,'
            + ' so there is never a position to sell</b>'
          : '<b style="color:var(--down)">no — the sell was refused</b>'))
      : '<span class="muted">not tested — ' + esc(sc.why || 'we could not test this token') + '</span>']);
  }
  if (t.bot) {
    if (t.bot.fired) {
      rows.push(['the danger-alert bot', '<b style="color:var(--down)">' + esc(t.bot.name || 'fired') + '</b>']);
    }
    if (t.bot.pre_rug_warning) {
      rows.push(['warned before anything happened', esc(t.bot.pre_rug_warning.reason || 'a warning was sent')]);
    }
  }
  const o = t.odds;
  if (o && o.enough && !o.recalibrating && o.in_words) {
    rows.push(['of past tokens like this one', Object.values(o.in_words).map(esc).join('<br>')
      + '<br><span class="muted">' + esc(o.from_how_many || '') + '</span>']);
  } else if (o && o.recalibrating) {
    rows.push(['historical odds', '<span style="color:var(--wait)">' + esc(o.words) + '</span>'
      + (o.why ? ' <span class="muted">— ' + esc(o.why) + '</span>' : '')]);
  }
  return '<div class="phead"><h2>The token in focus</h2><span class="sub">click it on the left to open its full check</span></div>'
    + '<div class="tblwrap"><table class="sc-kv">'
    + rows.map((r) => '<tr><th>' + esc(r[0]) + '</th><td>' + r[1] + '</td></tr>').join('')
    + '</table></div>'
    + '<p class="sub">' + esc((DATA && DATA.real_money_off) || '') + '</p>';
}

export function renderLiveFeed(focusToken) {
  if (!$('wlRows')) return;
  if (DATA === null) {
    $('wlRows').innerHTML = '<p class="muted" style="padding:10px">reading the live feed…</p>';
    loadLive(() => renderLiveFeed(focusToken));
    return;
  }
  if (DATA.error) {
    $('wlRows').innerHTML = '<p class="warn" style="padding:10px">' + esc(DATA.error) + '</p>';
    return;
  }
  const list = DATA.tokens || [];
  const focus = list.find((t) => t.token === focusToken) || list[0] || null;

  $('wlRows').innerHTML = list.map(rowHtml).join('');
  for (const t of list) seen.set(t.token, { safety: t.safety && t.safety.words });
  /* the flash is removed on the next frame so it plays once per arrival, not on every tick */
  requestAnimationFrame(() => {
    $('wlRows') && $('wlRows').querySelectorAll('.justin,.moved').forEach((el) => {
      el.classList.remove('justin'); el.classList.remove('moved');
    });
  });

  const n = list.length;
  if ($('wlCount')) {
    $('wlCount').textContent = n + (n === 1 ? ' token' : ' tokens') + ' trading now'
      + (DATA.odds_shown ? '' : ' · ' + (DATA.odds_withheld_words || ''));
  }
  if ($('livedetail')) $('livedetail').innerHTML = detailHtml(focus);
  if (focus && $('tokhead')) {
    $('tokhead').innerHTML = '<div class="sym">' + (focus.symbol ? esc(focus.symbol) : 'no name yet')
      + '</div><div class="meta">' + esc(focus.short) + ' · ' + esc(focus.age_words || '')
      + (focus.market_cap_usd ? ' · ' + esc(usd0(focus.market_cap_usd)) + ' market cap' : '') + '</div>';
  }
  if ($('chance')) {
    const o = focus && focus.odds;
    if (o && o.enough && !o.recalibrating && o.shares_pct) {
      $('chance').innerHTML = '<div class="big" style="color:var(--up)">' + esc(String(o.shares_pct.doubled))
        + '%</div><div class="cap">of past tokens like this one reached +100% within 24 hours</div>';
    } else {
      $('chance').innerHTML = '<div class="cap" style="color:var(--wait)">'
        + esc((DATA.odds_withheld_words || 'Odds are being recalibrated'))
        + '</div><div class="cap" style="color:var(--ink2)">'
        + esc(DATA.odds_withheld_why || 'the safety checks below are unaffected') + '</div>';
    }
  }
  if ($('stamp')) $('stamp').innerHTML = DATA.odds_shown && focus && focus.odds && focus.odds.from_how_many
    ? esc(focus.odds.from_how_many) : '';
  mounted = true;
  void mounted;
}

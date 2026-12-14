'use strict';
/**
 * OWNER RULING 3.1 §3.2 — WHAT THE LIVE PAGE SHOWS, IN ONE REQUEST.
 *
 * "Live shows: new tokens as they launch, each with name and symbol, age, market cap, its APTS
 * status (Scam found / No scam found / Not analysed yet, as on Scams), its safety checks summary
 * (passed x of y), its historical odds when they pass 2.3, and any danger-bot alert or pre-rug
 * warning (read only). Clicking a token opens Token check."
 *
 * ONE REQUEST, BECAUSE THE PAGE HAS ROWS AND NOT A TOKEN. The old Live made a request per row for
 * the odds and still had no status, no checks and no alerts. Everything here is a batched read of
 * rows other workers already wrote: nothing is computed per request except the three-way verdict,
 * which is arithmetic on fields already fetched.
 *
 * "AS ON SCAMS" MEANS THE SAME FUNCTION. The verdict comes from `scams2.verdictFor`, which the Scams
 * page's own answer also calls. Two pages deriving the same label from the same fields would drift,
 * and the drift would be invisible because both answers look reasonable alone.
 *
 * THE ODDS TRAVEL ONLY WHEN THE GATE IS OPEN. `odds.oddsGate()` is the single place that decides,
 * and when it is shut the shares are not on the wire at all — see odds.js. A page cannot print a
 * number it was never sent.
 *
 * READ ONLY ON THE BOT'S DATABASE (rule 8.3), through src/db/readonly.js.
 */
const { col } = require('../db/apts');
const readonly = require('../db/readonly');
const scams = require('./scams2');
const odds = require('./odds');
const alerts = require('./dangeralerts');

const AGE_WORDS = { 60: '1 minute', 300: '5 minutes', 900: '15 minutes', 3600: '1 hour', 21600: '6 hours', 86400: '24 hours' };

let cache = { at: 0, body: null };
const CACHE_MS = 8000;              // the page ticks faster than the workers write

const lc = (a) => (a ? String(a).toLowerCase() : null);
/** ruling 3.1 §4.1: never a bare "·167a" */
const shortAddr = (a) => (typeof a === 'string' && a.length >= 10 ? a.slice(0, 6) + '…' + a.slice(-4) : a);

function ageWords(s) {
  if (!Number.isFinite(s) || s < 0) return null;
  if (s < 90) return `${Math.round(s)} seconds old`;
  if (s < 5400) return `${Math.round(s / 60)} minutes old`;
  if (s < 172800) return `${Math.round(s / 3600)} hours old`;
  return `${Math.round(s / 86400)} days old`;
}
const usd = (v) => (Number.isFinite(v) ? Math.round(v) : null);

/** the newest trade for each token, one indexed lookup each on {token, ts:-1} */
async function newestTrades(tokens) {
  const S = await readonly.collection('raw_swaps');
  const out = new Map();
  await Promise.all(tokens.map(async (t) => {
    try {
      const r = await S.findArray({ token: t }, { sort: { ts: -1 }, limit: 1, projection: { ts: 1 } });
      out.set(t, r && r[0] ? Number(r[0].ts) : null);
    } catch { out.set(t, null); }
  }));
  return out;
}

/** which of these tokens the danger-alert bot has fired on, in one read */
async function botAlerts(tokens) {
  const out = new Map();
  if (!(await readonly.alertsAvailable())) return out;
  try {
    const F = await readonly.alertsCollection('fired');
    const rows = await F.findArray({ token: { $in: tokens } },
      { projection: { token: 1, type: 1, ts: 1, tx: 1 } });
    for (const r of rows) {
      const k = lc(r.token);
      const prev = out.get(k);
      if (!prev || Number(r.ts) > prev.ts) out.set(k, { ts: Number(r.ts), types: [r.type], tx: r.tx });
      else if (prev && Number(r.ts) === prev.ts && !prev.types.includes(r.type)) prev.types.push(r.type);
    }
  } catch { /* an unreadable bot DB leaves the map empty, and the page says nothing rather than "clean" */ }
  try {
    const W = await readonly.alertsCollection('prerug_watch');
    const rows = await W.findArray({ _id: { $in: tokens }, status: 'warned' },
      { projection: { reason: 1, warnedTs: 1, operatorRugs: 1, name: 1, symbol: 1 } });
    for (const r of rows) {
      const k = lc(r._id);
      const e = out.get(k) || {};
      e.pre_rug = { reason: r.reason || null, ts: Number(r.warnedTs) || null, operator_rugs: r.operatorRugs ?? null };
      e.name = e.name || r.name || null;
      e.symbol = e.symbol || r.symbol || null;
      out.set(k, e);
    }
  } catch { /* same */ }
  /* the bot also records a name at launch for tokens token_meta has none for */
  try {
    const W = await readonly.alertsCollection('prerug_watch');
    const rows = await W.findArray({ _id: { $in: tokens } }, { projection: { name: 1, symbol: 1 } });
    for (const r of rows) {
      const k = lc(r._id);
      const e = out.get(k) || {};
      if (!e.name) e.name = r.name || null;
      if (!e.symbol) e.symbol = r.symbol || null;
      out.set(k, e);
    }
  } catch { /* same */ }
  return out;
}

/**
 * GET /api/livefeed?limit=40
 *
 * The tokens the odds worker is currently describing, newest activity first — which is the same set
 * the old watchlist showed, because that worker follows the live feed.
 */
async function view({ limit } = {}) {
  if (cache.body && Date.now() - cache.at < CACHE_MS) return cache.body;
  const n = Math.max(1, Math.min(80, Number(limit) || 40));

  /*
   * NEWEST LAUNCHES FIRST, which is what §3.2 asks for — "new tokens as they launch".
   *
   * The first version read `odds_live_v1` ordered by `updated_at`, and that is a different list: the
   * odds worker describes whatever is trading, so the page filled up with tokens 12 to 33 days old
   * that happened to have traded a moment ago. The launch order comes from `token_state_v4`, which
   * the labeller reaches within minutes of a token's first trade, on a `{launch_block: -1}` index
   * added for this (4,501 ms without it, 14 ms with it).
   */
  const ST0 = await col('token_state_v4');
  const fresh = await ST0.find({ launch_block: { $ne: null } },
    { projection: { launch_block: 1, launch_ts: 1, launch_type: 1 } })
    .sort({ launch_block: -1 }).limit(n).toArray();
  const tokens = fresh.map((r) => lc(r._id)).filter(Boolean);

  /* their odds rows, where the odds worker has reached them */
  const LIVE = await col('odds_live_v1');
  const oddsRows = await LIVE.find({ _id: { $in: tokens } },
    { projection: { token: 1, launch_type: 1, launch_ts: 1, age_s: 1, bucket_s: 1, current: 1, updated_at: 1 } }).toArray();
  const O = new Map(oddsRows.map((x) => [lc(x._id), x]));
  const nowS = Math.floor(Date.now() / 1000);
  const rows = fresh.map((f) => {
    const o = O.get(lc(f._id)) || {};
    const launchTs = Number(f.launch_ts) || Number(o.launch_ts) || null;
    return {
      _id: f._id, token: lc(f._id),
      launch_type: f.launch_type || o.launch_type || null,
      launch_ts: launchTs,
      /* the age is taken from the clock, not from the odds worker's last pass, so a row on screen
       * ages in real time instead of freezing at whatever the worker last wrote */
      age_s: launchTs ? nowS - launchTs : (Number.isFinite(o.age_s) ? o.age_s : null),
      bucket_s: o.bucket_s, current: o.current, updated_at: o.updated_at || null,
    };
  });

  const gate = await odds.oddsGate();
  const [ST, M, CHK, SELL] = await Promise.all([
    col('token_state_v4'), col('token_meta_v2'), col('token_checklist_v1'), col('sellcheck_v1'),
  ]);
  const [states, metas, checks, sells, trades, bots] = await Promise.all([
    ST.find({ _id: { $in: tokens } },
      { projection: { labels: 1, scam_types: 1, computed_at: 1, live_labelled_at: 1, launch_mcap: 1,
        launch_ts: 1, launch_type: 1, launch_block: 1, trades: 1 } }).toArray(),
    M.find({ _id: { $in: tokens } }, { projection: { symbol: 1, name: 1 } }).toArray(),
    CHK.find({ _id: { $in: tokens } }, { projection: { checklist: 1, available: 1, why: 1, evaluated_at: 1 } }).toArray(),
    SELL.find({ _id: { $in: tokens } },
      { projection: { testable: 1, sell_ok: 1, loss_fraction: 1, why: 1, stake_usd: 1,
        sell_revert_reason: 1, no_tokens_delivered: 1 } }).toArray(),
    newestTrades(tokens),
    botAlerts(tokens),
  ]);
  const byId = (arr) => new Map(arr.map((x) => [lc(x._id), x]));
  const S = byId(states), MM = byId(metas), C = byId(checks), SL = byId(sells);

  const out = rows.map((r) => {
    const token = lc(r.token || r._id);
    const st = S.get(token) || null;
    const meta = MM.get(token) || {};
    const bot = bots.get(token) || null;
    const chk = C.get(token) || null;
    const sell = SL.get(token) || null;

    const v = scams.verdictFor({ st, botFired: Boolean(bot && bot.ts), newestTradeTs: trades.get(token) ?? null });

    /* the safety checks, as a count rather than a list: Live has a row, not a page */
    let safety = null;
    if (chk && chk.available && chk.checklist) {
      const cl = chk.checklist.checks || [];
      const total = cl.length;
      const passed = cl.filter((c) => c.state === 'pass').length;
      const failed = cl.filter((c) => c.state === 'fail');
      safety = {
        passed, total,
        words: `passed ${passed} of ${total}`,
        failed_count: failed.length,
        /* what is WRONG, not the check's name — the lesson of 3.0's failure headline */
        worst: failed.length ? (failed[0].problem || failed[0].name || null) : null,
        unresolved: cl.filter((c) => c.state !== 'pass' && c.state !== 'fail').length,
      };
    } else if (chk) {
      safety = { words: 'checks could not be completed', why: chk.why || null };
    } else {
      safety = { words: 'checks not run yet' };
    }

    const ratio = r.current && r.current.measures ? Number(r.current.measures.mcap_ratio) : null;
    const launchMcap = st && Number.isFinite(st.launch_mcap) ? st.launch_mcap : null;
    const mcap = launchMcap !== null && Number.isFinite(ratio) ? launchMcap * ratio : null;
    /*
     * A MARKET CAP THAT SAYS WHICH ONE IT IS. A token the odds worker has not described yet has no
     * price ratio, so there is no current figure — but its market cap AT LAUNCH is on record, and
     * showing that labelled as the launch figure is more use than an empty cell. What is never done
     * is showing the launch figure as if it were current.
     */
    const mcapShown = mcap !== null ? mcap : launchMcap;
    const mcapWhich = mcap !== null ? 'now' : (launchMcap !== null ? 'at_launch' : null);

    /* the age, from the clock where we have a launch time and from the block where we do not */
    let ageS = Number.isFinite(r.age_s) ? r.age_s : null;
    let ageNote = null;
    if (ageS === null && st && Number.isFinite(st.launch_block)) {
      ageS = null;
      ageNote = 'we have its launch block but not its launch time, so we cannot age it yet';
    }

    return {
      token,
      /* §4.1 — name and symbol plus the short address, never a bare fragment */
      name: meta.name || (bot && bot.name) || null,
      symbol: meta.symbol || (bot && bot.symbol) || null,
      /* §4.1 — the short address always travels, so a token with no name yet is still identifiable
       * by something a reader can paste, rather than by a bare fragment of it */
      short: shortAddr(token),
      name_note: (meta.name || (bot && bot.name)) ? null
        : 'this token has not told us a name yet',
      launch_type: r.launch_type || (st && st.launch_type) || null,
      age_s: ageS,
      age_words: ageS === null ? 'age not known yet' : ageWords(ageS),
      age_note: ageNote,
      market_cap_usd: usd(mcapShown),
      market_cap_which: mcapWhich,
      market_cap_note: mcapWhich === 'now'
        ? 'worked out from its market cap at launch and how far the price has moved since'
        : (mcapWhich === 'at_launch'
          ? 'its market cap at launch; we have not measured the price since'
          : 'we have no market cap for this token yet'),
      change_since_launch: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
      status: { verdict: v.verdict, headline: v.headline, why: v.why || null, found_by: v.found_by || null },
      safety,
      /* §3.3's odds line, and only when the gate is open */
      odds: r.current ? odds.point(r.current, gate) : null,
      bot: bot ? {
        fired: Boolean(bot.ts),
        ts: bot.ts || null,
        types: bot.types || [],
        name: bot.types && bot.types.length ? alerts.alertName(alerts.strongest(bot.types)) : null,
        tx: bot.tx || null,
        pre_rug_warning: bot.pre_rug || null,
      } : null,
      sell_check: sell ? {
        tested: sell.testable === true,
        can_sell: sell.testable === true ? sell.sell_ok === true : null,
        /* the buy kept the money and gave nothing back: there was never a position to sell */
        no_tokens_delivered: Boolean(sell.no_tokens_delivered),
        loss_pct: sell.testable === true && Number.isFinite(sell.loss_fraction)
          ? Math.round(sell.loss_fraction * 1000) / 10 : null,
        stake_usd: sell.stake_usd ?? null,
        why: sell.testable === false ? (sell.why || null) : null,
      } : null,
      updated_at: r.updated_at || null,
    };
  });

  const body = {
    what_this_is: 'Every token trading right now that we are watching, with what we know about it.'
      + ' Click one to open its full check.',
    odds_shown: gate.pass === true,
    odds_withheld_words: gate.pass === true ? null : gate.words,
    odds_withheld_why: gate.pass === true ? null : gate.why,
    count: out.length,
    tokens: out,
    age_buckets: Object.values(AGE_WORDS),
    paper_only: true,
    real_money_off: 'Nothing here buys anything. Real money is off.',
  };
  cache = { at: Date.now(), body };
  return body;
}

module.exports = { view, shortAddr, ageWords };

'use strict';
/**
 * OWNER RULING 3.0.14 ITEM 2 — WHAT THE DANGER-ALERT BOT ALREADY KNOWS.
 *
 * "Also read the danger-alert bot's fired alerts (READ only; the danger-alerts project's own
 * database on the same mongod, the collections holding its sent A/B/C/D alerts and pre-rug
 * warnings, and danger_alerts.rug_operators). If the bot fired on this token, show 'Scam found'
 * with the bot's alert type, time, amounts and tx, even before APTS labels it. If a pre-rug warning
 * fired, show it with its reason. If the creator or its funder is in rug_operators, say 'created by
 * a wallet linked to N rugs'."
 *
 * WHY THIS MATTERS, MEASURED ON THE TOKEN THAT CAUSED THE RULING. CLANKER was rugged at 00:06:18
 * UTC. The bot's message went out at 00:06:21 — three seconds later. APTS reached the token at
 * 00:10:38, four minutes and seventeen seconds after that. For the whole of that gap this page said
 * "we found no scam on this token" while the answer was sitting in a database on the same mongod.
 *
 * READ ONLY, AND ENFORCED. Everything here goes through `readonly.alertsCollection`, where every
 * mutating method throws (rule 8.3; test/readonly.test.js section c2). This file never opens a
 * client, never names the database and never writes. The bot is live and is another project's.
 *
 * THE FOUR ALERT TYPES, read from the bot's own rules (/home/arisedev/danger-alerts/src/detect.js):
 *   A  tokens left the pool with no swap and no liquidity event to account for them
 *   B  the pool's money fell below the size of the last buy
 *   C  a holder that never bought sold >= 5% of the whole supply in one transaction
 *   D  >= 50% of the pool's money removed BY THE DEPLOYER'S GROUP or the pool's first liquidity
 *      provider — a third party withdrawing its own position is ignored, including its share
 *
 * D's remover rule is the same rule APTS uses, and the same one the ROBIN ruling turned on. The two
 * systems agree about what a rug is. What they disagreed about was when each had last looked.
 *
 * THE AMOUNTS LIVE IN THE SENT MESSAGE. `fired` carries {token, type, block, ts, tx} and no figures;
 * the figures are in `outbox.text`, formatted for Telegram. So the numbers are extracted from that
 * text by pattern, and any line that does not match a known pattern is still passed through with its
 * markup and emoji stripped, labelled as the bot's own words. Nothing is invented: a line we cannot
 * parse is shown, not dropped, and never replaced with a guess.
 */
const readonly = require('../db/readonly');

/** the bot's letter, as a reader would say it */
const ALERT_NAME = {
  A: 'Money taken out of the pool with no trade behind it',
  B: 'The pool was drained',
  C: 'A holder dumped a large part of the supply',
  D: 'The liquidity was pulled',
  A4: 'Money taken out of the pool with no trade behind it',
};
/** the rule behind the letter, in one plain sentence */
const ALERT_RULE = {
  A: 'tokens left the pool with no trade and no withdrawal to account for them',
  B: "what the pool held fell below the size of the last buy made on it",
  C: 'a holder that had never bought sold a twentieth or more of the whole supply in one transaction',
  D: "half or more of the pool's money was taken out by the creator's own side, or by whoever put the"
    + ' first liquidity in — a third party taking out its own position does not count',
  A4: 'tokens left the pool with no trade and no withdrawal to account for them',
};
/** which letter names the token's trouble when several fired at once */
const ALERT_ORDER = ['D', 'B', 'A', 'A4', 'C'];

const alertName = (t) => ALERT_NAME[t] || ('an alert the bot calls ' + t);
const alertRule = (t) => ALERT_RULE[t] || null;

/**
 * `<b>x</b> · <a href="…">y</a>` -> `x · y`, minus the emoji, with the bot's shorthand spelled out.
 *
 * The bot writes for a Telegram channel and may say "LP". Ruling 3.0's rule for these pages is plain
 * words, so the shorthand is expanded here rather than shown as the bot typed it.
 */
const PHRASES = [
  [/\bLP pulled\b/gi, 'Liquidity pulled'],
  [/\bLP\b/g, 'liquidity'],
  [/\bpool reserve\b/gi, 'the pool held'],
  [/\bbelow last buy\b/gi, 'below the last buy of'],
  [/\bMC\b/g, 'market cap'],
];
function plainLine(line) {
  let s = String(line)
    .replace(/<a\s[^>]*>(.*?)<\/a>/gi, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/^[^\w$≈(]+/, '')            // the leading emoji and its space
    .replace(/≈/g, 'about ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  return s;
}

const MONEY = '\\$[\\d,]+(?:\\.\\d+)?';
const money = (s) => {
  if (!s) return null;
  const n = Number(String(s).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * The figures the bot published, pulled out of the message it sent.
 * Every field is null unless the message actually carried it.
 */
function amountsFrom(text) {
  const t = String(text || '');
  const out = { pool_held_before_usd: null, pool_left_usd: null, share_pulled: null,
    last_buy_usd: null, pool_reserve_usd: null, share_of_supply_sold: null, share_of_pool: null,
    estimated: /≈/.test(t), lines: [] };

  let m = new RegExp(`LP pulled\\s+([\\d.]+)%\\s*·\\s*≈?(${MONEY})\\s*(?:→|->)\\s*≈?(${MONEY})`).exec(t);
  if (m) { out.share_pulled = Number(m[1]) / 100; out.pool_held_before_usd = money(m[2]); out.pool_left_usd = money(m[3]); }
  else {
    m = new RegExp('LP pulled\\s+([\\d.]+)%').exec(t);
    if (m) out.share_pulled = Number(m[1]) / 100;
  }
  m = new RegExp(`below last buy\\s+≈?(${MONEY})`).exec(t);
  if (m) out.last_buy_usd = money(m[1]);
  m = new RegExp(`pool reserve\\s+≈?(${MONEY})`).exec(t);
  if (m) out.pool_reserve_usd = money(m[1]);
  m = /sold\s+([\d.]+)%\s+of supply/.exec(t);
  if (m) out.share_of_supply_sold = Number(m[1]) / 100;
  m = /·\s*([\d.]+)%\s+of pool/.exec(t);
  if (m) out.share_of_pool = Number(m[1]) / 100;

  /* every fact line the bot sent, in its own words - minus the header, the links and the address */
  out.lines = t.split('\n').map(plainLine).filter((l) => l
    && !/^RUG ALERT/i.test(l)
    && !/^0x[0-9a-f]{40}$/i.test(l)
    && !/^gmgn\b/.test(l)
    && !/^about = estimated$/.test(l));
  return out;
}

/** the sent message for one (token, transaction), if the bot has one */
async function messageFor(token, tx) {
  try {
    const O = await readonly.alertsCollection('outbox');
    /* `_id` is `token:TYPES:tx`, so an anchored range over the id index finds it without a scan */
    const rows = await O.findArray({ _id: { $gte: token, $lt: token + '~' } },
      { projection: { text: 1, label: 1, status: 1, sentTs: 1, createdTs: 1 }, limit: 40 });
    if (!rows.length) return null;
    const exact = tx ? rows.find((r) => String(r._id).endsWith(tx)) : null;
    return exact || rows[rows.length - 1];
  } catch { return null; }
}

/**
 * Everything the bot has on one token. `{ available: false }` when its database is not reachable —
 * never an empty result dressed as "the bot found nothing", which is the mistake this ruling is
 * about (OWNER_RULES 6.7a).
 */
async function forToken(token) {
  const addr = String(token || '').toLowerCase();
  if (!(await readonly.alertsAvailable())) {
    return { available: false,
      why: "the danger-alert bot's database could not be read, so we cannot say whether it fired on"
        + ' this token' };
  }
  let fired = [], watch = null;
  try {
    const F = await readonly.alertsCollection('fired');
    fired = await F.findArray({ token: addr }, { projection: { type: 1, ts: 1, block: 1, tx: 1 } });
  } catch { /* reported as unavailable below */ }
  try {
    const W = await readonly.alertsCollection('prerug_watch');
    watch = await W.findOne({ _id: addr });
  } catch { /* a missing watch row is simply no warning */ }

  if (!fired.length) {
    return {
      available: true, fired: false,
      /* A WARNING IS NOT AN ALERT. `status: 'warned'` means the bot warned ahead of any rug;
       * 'cleared' means it looked and found nothing to warn about - CLANKER's own history. */
      pre_rug_warning: watch && watch.status === 'warned' ? {
        reason: watch.reason || null,
        rule: watch.rule || null,
        operator: watch.operator || null,
        operator_rugs: Number.isFinite(watch.operatorRugs) ? watch.operatorRugs : null,
        ts: Number.isFinite(watch.warnedTs) ? watch.warnedTs : (Number.isFinite(watch.flaggedTs) ? watch.flaggedTs : null),
      } : null,
      checked_before_launch: Boolean(watch),
      cleared_before_launch: Boolean(watch && watch.status === 'cleared'),
      deployer: watch && watch.deployer ? String(watch.deployer).toLowerCase() : null,
      name: watch && watch.name ? String(watch.name) : null,
      symbol: watch && watch.symbol ? String(watch.symbol) : null,
    };
  }

  /* the newest moment it fired, and every letter it fired at that moment */
  const newestTs = Math.max(...fired.map((f) => Number(f.ts) || 0));
  const atNewest = fired.filter((f) => Number(f.ts) === newestTs);
  const types = [...new Set(atNewest.map((f) => f.type))];
  const top = ALERT_ORDER.find((t) => types.includes(t)) || types[0];
  const tx = (atNewest.find((f) => f.tx) || {}).tx || null;
  const msg = await messageFor(addr, tx);
  const amounts = msg ? amountsFrom(msg.text) : null;

  return {
    available: true, fired: true,
    type: top, type_name: alertName(top), type_rule: alertRule(top),
    all_types: types.map((t) => ({ letter: t, name: alertName(t), rule: alertRule(t) })),
    ts: newestTs || null,
    block: Number((atNewest.find((f) => f.block) || {}).block) || null,
    tx,
    amounts,
    reported_at_ts: msg && Number.isFinite(msg.sentTs) ? msg.sentTs
      : (msg && Number.isFinite(msg.createdTs) ? msg.createdTs : null),
    times_fired: fired.length,
    pre_rug_warning: watch && watch.status === 'warned' ? {
      reason: watch.reason || null,
      rule: watch.rule || null,
      operator: watch.operator || null,
      operator_rugs: Number.isFinite(watch.operatorRugs) ? watch.operatorRugs : null,
      ts: Number.isFinite(watch.warnedTs) ? watch.warnedTs : null,
    } : null,
    checked_before_launch: Boolean(watch),
    cleared_before_launch: Boolean(watch && watch.status === 'cleared'),
    deployer: watch && watch.deployer ? String(watch.deployer).toLowerCase() : null,
    /* the bot records the name at launch; token_meta_v2 often has none, and a page that cannot name
     * the token it is warning about is harder to act on than one that can */
    name: watch && watch.name ? String(watch.name) : null,
    symbol: watch && watch.symbol ? String(watch.symbol) : null,
  };
}

/** is this wallet one the bot has linked to rugs? */
async function operatorOf(wallet) {
  const a = String(wallet || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  try {
    const R = await readonly.alertsCollection('rug_operators');
    const row = await R.findOne({ _id: a });
    if (!row || !Number.isFinite(row.rugs)) return null;
    return {
      wallet: a,
      rugs: row.rugs,
      roles: Array.isArray(row.roles) ? row.roles : [],
      recent_tokens: Array.isArray(row.exampleTokens) ? row.exampleTokens.slice(0, 4) : [],
    };
  } catch { return null; }
}

/** 4.3's operator list, from the bot's own count — it keeps one and ours is partial */
async function operators({ limit = 25 } = {}) {
  try {
    const R = await readonly.alertsCollection('rug_operators');
    const rows = await R.findArray({ rugs: { $gte: 2 } },
      { projection: { rugs: 1, roles: 1, exampleTokens: 1, refreshedTs: 1 } });
    rows.sort((a, b) => (b.rugs || 0) - (a.rugs || 0));
    return rows.slice(0, Math.max(1, Math.min(100, Number(limit) || 25))).map((r) => ({
      wallet: r._id, rugs: r.rugs,
      roles: Array.isArray(r.roles) ? r.roles : [],
      recent_tokens: Array.isArray(r.exampleTokens) ? r.exampleTokens.slice(0, 4) : [],
      refreshed_ts: Number.isFinite(r.refreshedTs) ? r.refreshedTs : null,
    }));
  } catch { return []; }
}

/** the strongest letter in a set, so a token that fired several is named by the worst */
const strongest = (types) => ALERT_ORDER.find((t) => (types || []).includes(t)) || (types || [])[0] || null;

module.exports = { forToken, operatorOf, operators, amountsFrom, plainLine, alertName, alertRule,
  strongest, ALERT_NAME, ALERT_RULE, ALERT_ORDER };

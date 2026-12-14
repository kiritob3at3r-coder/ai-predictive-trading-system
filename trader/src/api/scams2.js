'use strict';
/**
 * RULING 3.0 SECTION 4 — THE SCAMS PAGE, as amended by owner ruling 3.0.14.
 *
 * 4.1 a search box: paste a token address and get scam or not, the type in plain words, when, how
 *     much was drained, the deployer and its funder, and the evidence transaction.
 * 4.2 recent scams, with the type in plain words.
 * 4.3 known rug operators: wallets linked to 2 or more rugs, with their count and recent tokens.
 * 4.4 small stats: scams today, this week, the most common type.
 *
 * ================================================================================================
 * WHAT 3.0.14 CHANGED, AND THE DEFECT THAT CAUSED IT
 * ================================================================================================
 * The owner checked CLANKER `0xbb1b5810…07ca`. This page said "we found no scam on this token". It
 * had been rugged four minutes earlier and the danger-alert bot had already said so. The page was
 * not lying about the label — there was no label yet. It was answering a question it had not been
 * asked: it treated "no finding on record" as "we looked and it is clean".
 *
 * The timestamps, for the record. The rug landed at 00:06:18 UTC. The bot's message went out at
 * 00:06:21 — three seconds later. APTS's own `computed_at` for the token is 00:10:38, four minutes
 * and seventeen seconds after the bot. The owner looked inside that gap.
 *
 * SO THERE ARE NOW THREE ANSWERS AND THEY ARE NEVER CONFUSED:
 *
 *   scam_found        a finding exists — from our labels, or from the bot, or both. It carries the
 *                     type, the moment, the amount and the transaction.
 *   no_scam_found     ONLY when the labeller has evaluated this token AFTER its latest trade. That
 *                     is the owner's test, and it is the only one that makes the sentence true: a
 *                     check made before the token's last trade cannot clear what happened since.
 *   not_analysed_yet  everything else, with a plain sentence saying which of the two it is — we
 *                     have not reached this token, or we reached it and it has traded since.
 *
 * THE EVALUATION MOMENT IS `computed_at`, NOT `as_of_block`. `as_of_block` is the run's constant and
 * identical on every row; reading it as a per-token moment is what printed a rug date for ROBIN, a
 * token that never rugged (3.0.10). `computed_at` is per token and present on 781,730 of 781,731
 * rows — one carries a Date instead of epoch seconds and one has none, so `evaluatedAt` normalises
 * both shapes and an unreadable stamp counts as "not analysed", never as a pass.
 *
 * THE BOT IS READ, AND IT CAN SPEAK FIRST. If it fired, the verdict is "scam found" even with no
 * APTS label, because it is usually minutes ahead and it was right here. Its database is another
 * project's and READ ONLY, enforced in src/db/readonly.js (rule 8.3).
 *
 * THE RECENT LIST AND THE COUNTS COME FROM `scam_index_v1` (phase2/A5-scam-index.mjs), one row per
 * scam token carrying the moment the scam HAPPENED. This page used to sort them by launch block,
 * which is a different question: one token launched at block 85,178,893 and was rugged 31 hours
 * later, so "most recent" buried it. Computing that moment live costs 4,695 ms over the scam subset,
 * which is the same mistake as the 8.1 s endpoint this module replaced — so it is precomputed and
 * indexed, and read here in one indexed query.
 *
 * THE CREATOR COMES FROM `deployer_v1` (phase2/A4-deployer-table.mjs), which runs the SHARED
 * resolver of engine/src/model/deployer.js. This page used to apologise that "reading the creating
 * transaction itself is not something this page is allowed to do". That was false, the owner struck
 * it, and it is gone: the resolver reads exactly that transaction, and it now names a creator for
 * 100% of scam-labelled tokens where the old text claimed 85.5%.
 */
const { col } = require('../db/apts');
/* the module exports its functions directly - destructuring `readonly` off it yields
 * undefined, which silently made every time window empty and the page report 0 scams. */
const readonly = require('../db/readonly');
const alerts = require('./dangeralerts');

const BLOCK_S = 0.1005;

/** the type, as a reader would say it (4.2) */
const TYPE_WORDS = {
  RUG: 'Rug pull: liquidity removed',
  CLUSTER_DUMP: 'Dev group dumped its supply',
  MINT_DUMP: 'Minted new supply and dumped it',
  LAUNCHER: 'Came from a launcher that makes scams',
};
const typeWords = (t) => TYPE_WORDS[t] || String(t || '').toLowerCase().replace(/_/g, ' ');
/** the strongest type first, so a token that is several things is named by the worst */
const TYPE_ORDER = ['RUG', 'MINT_DUMP', 'CLUSTER_DUMP', 'LAUNCHER'];
const mainType = (types) => TYPE_ORDER.find((t) => (types || []).includes(t)) || (types || [])[0] || null;

/**
 * WHAT ELSE WE FOUND, WHICH IS NOT A SCAM AND IS NOT NOTHING.
 *
 * "No scam found" is true of a token that died on launch and of a token still trading well, and a
 * reader who is told only the first half will read it as "this one is fine". The other labels are
 * not scam types and do not change the verdict — they are stated beside it, in plain words.
 */
const OTHER_LABELS = {
  DEAD_ON_LAUNCH: 'almost nobody bought it',
  DUMPED: 'its price collapsed after launch',
  WINNER: 'it reached ten times its launch price',
};
const otherLabels = (labels) => (Array.isArray(labels) ? labels : [])
  .filter((l) => OTHER_LABELS[l])
  .map((l) => ({ label: l, words: OTHER_LABELS[l] }));

/** the three answers, and the words on the page for each */
const VERDICTS = {
  scam_found: 'Scam found',
  no_scam_found: 'No scam found',
  not_analysed_yet: 'Not analysed yet',
};

let cache = { at: 0, body: null };
let tipError = null;
const CACHE_MS = 60000;

async function tipBlock() {
  try {
    const S = await readonly.collection('raw_swaps');
    const row = await S.findArray({}, { sort: { block: -1 }, limit: 1, projection: { block: 1, ts: 1 } });
    if (row && row[0]) return { block: Number(row[0].block), ts: Number(row[0].ts) };
  } catch (e) {
    /* A FAILURE HERE USED TO BE SILENT, and silence became "0 scams today" on the page - which is a
     * claim, not an absence. It is reported now, and the caller says it could not read the clock. */
    tipError = e && e.message ? e.message : 'the chain tip could not be read';
  }
  return null;
}

/**
 * WHEN THE LABELLER LAST EVALUATED THIS TOKEN. The whole of item 1 rests on this one number, so it
 * is read defensively: 781,730 rows carry it as epoch seconds, one as a Date, one not at all, and
 * anything outside a believable range is treated as unreadable rather than as a pass.
 */
function evaluatedAt(st) {
  const v = st && st.computed_at;
  if (v !== null && v !== undefined) {
    if (v instanceof Date) return Math.floor(v.getTime() / 1000);
    const n = Number(v);
    if (Number.isFinite(n)) {
      if (n > 1e12) return Math.floor(n / 1000);
      if (n > 1e9 && n < 4e9) return n;
    }
  }
  /* the live labeller also stamps an ISO string; it is a fallback, not the primary */
  if (st && typeof st.live_labelled_at === 'string') {
    const t = Date.parse(st.live_labelled_at);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  return null;
}

/** the newest trade we can see for this token — one indexed lookup on {token, ts:-1} */
async function newestTrade(addr) {
  try {
    const S = await readonly.collection('raw_swaps');
    const r = await S.findArray({ token: addr },
      { sort: { ts: -1 }, limit: 1, projection: { ts: 1, block: 1 } });
    if (r && r[0]) return { ts: Number(r[0].ts), block: Number(r[0].block) };
  } catch { /* unknown, and treated as unknown below */ }
  return null;
}

/** the moment the scam itself happened, from the evidence of the findings actually made */
function scamBlockOf(st) {
  const types = Array.isArray(st.scam_types) ? st.scam_types : [];
  const ev = st.evidence || {};
  let best = null;
  for (const t of types) {
    const b = Number(ev[t] && ev[t].as_of_block);
    if (Number.isFinite(b) && (best === null || b > best)) best = b;
  }
  return best;
}

/** how much the pool held before the removal, and what was left (4.1) */
function drained(ev) {
  if (!ev) return null;
  const before = Number(ev.reserve_before_usd ?? ev.main_pair_usd_before);
  const after = Number(ev.reserve_usd);
  if (!Number.isFinite(before)) return null;
  const left = Number.isFinite(after) ? after : null;
  return {
    pool_held_before_usd: Math.round(before * 100) / 100,
    pool_left_usd: left === null ? null : Math.round(left * 100) / 100,
    taken_usd: left === null ? null : Math.round(Math.max(0, before - left) * 100) / 100,
  };
}

const shortHash = (s) => String(s).replace(/0x[0-9a-fA-F]{12}[0-9a-fA-F]+/g,
  (m) => m.slice(0, 6) + '…' + m.slice(-4));
const plain = (s) => shortHash(String(s).replace(/\s*\((?:owner\s+)?ruling[^)]*\)/gi, '')).trim();
/* cents below $10, because "more than $0" is a comparison that says nothing — the figure it was
 * rounding away was $0.45 */
const dollars = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return '$' + (Math.abs(v) < 10
    ? v.toFixed(2)
    : Math.round(v).toLocaleString('en-US'));
};

/**
 * WHY WE DID NOT CALL IT A RUG, IN WORDS A READER OWNS.
 *
 * `rug_result.why` is written for whoever is auditing the rule, and it shows: "removals exist on the
 * main pair, but no limb of (b) held or (c) did not fire", "$11344.24 of quote", "so no history scan
 * is needed". Ruling 3.0's rule for these pages is plain words only, so the shapes the rule actually
 * produces are translated here. Anything unrecognised is still SHOWN, with the ruling reference and
 * the long hashes trimmed — never dropped, because a sentence we cannot phrase is still evidence.
 */
function plainWhyClean(why) {
  const w = String(why || '').trim();
  if (!w) return null;

  let m = /still holds \$([\d.]+) of quote right now, more than the token's last buy of \$([\d.]+)/.exec(w);
  if (m) {
    /* the rule's figure is the LAST buy, not the largest; naming it "largest" would overstate it */
    return `its pool still holds ${dollars(m[1])} of the money it is paired with — more than the`
      + ` last buy made on it (${dollars(m[2])}), so there is nothing to have been pulled`;
  }
  if (/^no liquidity removal on any of its pools$/i.test(w)) {
    return 'nobody has taken liquidity out of any of its pools';
  }
  if (/^the token has no pool at all$/i.test(w)) {
    return 'it has no trading pool at all, so there is no liquidity anyone could pull';
  }
  if (/removals exist on the main pair, but no limb of/i.test(w)) {
    return "liquidity has been taken out of its main pool, but not by the wallet that created it,"
      + " not by the one that put the first liquidity in, and not enough of it to count";
  }
  return plain(w);
}

/**
 * WHO CREATED IT, AND WHO FUNDED THEM (item 3).
 *
 * `deployer_v1` is the shared resolver's answer, precomputed. `token_meta_v2.deployer` and the
 * state row are read as well, because the table is filled scam-first and a token it has not reached
 * yet may still be answerable from what is already stored. The bot's own pre-rug record is a fourth
 * witness and it agreed with the node on CLANKER.
 *
 * A creator that cannot be found says "creator not found" and nothing else — the owner struck the
 * paragraph that used to stand here.
 */
async function whoMade({ addr, st, meta, bot }) {
  let row = null;
  try {
    const D = await col('deployer_v1');
    row = await D.findOne({ _id: addr });
  } catch { /* the table may not have been built yet */ }

  const creator = (row && row.deployer)
    || (meta && meta.deployer ? String(meta.deployer).toLowerCase() : null)
    || (st && st.deployer ? String(st.deployer).toLowerCase() : null)
    || (bot && bot.deployer ? String(bot.deployer).toLowerCase() : null)
    || null;

  let funder = row && row.funder ? row.funder : null;
  if (creator && !funder) {
    try {
      const L = await col('r4_wallet_labels');
      const r = await L.findOne({ _id: creator }, { projection: { funders: 1 } });
      if (r && Array.isArray(r.funders) && r.funders.length) funder = String(r.funders[0]).toLowerCase();
    } catch { /* a missing funder is reported as unknown, never guessed */ }
  }

  /* is either of them a wallet the bot has already linked to rugs? (item 2) */
  const [creatorOp, funderOp] = await Promise.all([
    creator ? alerts.operatorOf(creator) : null,
    funder ? alerts.operatorOf(funder) : null,
  ]);

  const HOW = {
    creation_tx_sender: 'from the creating transaction itself: the wallet that sent it',
    creation_tx: 'named by the creation record of the contract',
    signal_deployer: "named by the indexer's record of the deployment",
    signal_probable_deployer: "the indexer's best guess at the wallet behind the deployment",
  };

  /*
   * "CREATOR NOT FOUND" IS A RESULT, NOT A DEFAULT. The owner's words are "if the creator truly
   * cannot be found, say only 'creator not found'" — so that sentence is reserved for a token the
   * resolver has actually been run on and failed to answer. A token it has not reached yet says so
   * instead. Confusing "we have not looked" with "there is nothing to find" is the same mistake
   * this whole ruling is about, one field over.
   */
  let creatorNote;
  if (creator) creatorNote = (row && HOW[row.source]) ? HOW[row.source] : null;
  else if (row) creatorNote = 'creator not found';
  else creatorNote = 'we have not looked up who created this token yet';

  return {
    creator,
    creator_note: creatorNote,
    creator_looked_up: Boolean(row),
    creator_linked_to_rugs: creatorOp ? creatorOp.rugs : null,
    funder,
    funder_note: funder ? 'the wallet that put the creator in funds, one hop back'
      : (creator ? 'we have no funding record for the creator' : null),
    funder_linked_to_rugs: funderOp ? funderOp.rugs : null,
  };
}

/**
 * THE THREE VERDICTS, IN ONE FUNCTION.
 *
 * Owner ruling 3.1 §3.2 puts the same answer on Live — "its APTS status (Scam found / No scam found
 * / Not analysed yet, as on Scams)". "As on Scams" has to mean the same rule and not a second copy
 * of it, so the rule lives here and both pages call it. A page that re-derived it would eventually
 * drift, and the drift would be invisible: both answers look reasonable on their own.
 *
 * @param st            the token_state_v4 row, or null
 * @param botFired      true when the danger-alert bot has fired on this token
 * @param newestTradeTs the newest trade we can see, or null
 */
function verdictFor({ st, botFired, newestTradeTs }) {
  const types = st && Array.isArray(st.scam_types) ? st.scam_types : [];
  const aptsScam = Boolean(st && ((st.labels || []).includes('SCAM') || types.length > 0));
  if (aptsScam || botFired) {
    return { verdict: 'scam_found', headline: VERDICTS.scam_found, is_scam: true,
      found_by: [aptsScam ? 'our own checks' : null, botFired ? 'the danger-alert bot' : null].filter(Boolean) };
  }
  if (!st) {
    return { verdict: 'not_analysed_yet', headline: VERDICTS.not_analysed_yet, is_scam: null,
      why: 'we hold no record of this token yet' };
  }
  const evAt = evaluatedAt(st);
  /* the owner's test: the check has to be newer than the token's latest trade */
  const current = evAt !== null && (newestTradeTs === null || evAt >= newestTradeTs);
  if (current) {
    return { verdict: 'no_scam_found', headline: VERDICTS.no_scam_found, is_scam: false,
      evaluated_at: evAt, newest_trade_ts: newestTradeTs };
  }
  return { verdict: 'not_analysed_yet', headline: VERDICTS.not_analysed_yet, is_scam: null,
    why: evAt === null
      ? 'we have not finished checking this token'
      : 'it has traded since we last checked it',
    evaluated_at: evAt, newest_trade_ts: newestTradeTs };
}

/** 4.1 — one token, answered in full, with one of exactly three verdicts */
async function check({ token } = {}) {
  const addr = String(token || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return { ok: false, why: 'that is not a token address. Paste the 42-character address that starts with 0x.' };
  }
  const ST = await col('token_state_v4');
  const M = await col('token_meta_v2');
  const [st, meta, bot, trade, tip] = await Promise.all([
    ST.findOne({ _id: addr }),
    M.findOne({ _id: addr }, { projection: { symbol: 1, name: 1, deployer: 1 } }),
    alerts.forToken(addr),
    newestTrade(addr),
    tipBlock(),
  ]);
  /* the bot's launch record names tokens `token_meta_v2` has no name for — CLANKER is one */
  const ident = {
    token: addr,
    symbol: (meta && meta.symbol) || (bot && bot.symbol) || null,
    name: (meta && meta.name) || (bot && bot.name) || null,
  };
  const blockTs = (b) => (tip && Number.isFinite(b) ? Math.round(tip.ts - (tip.block - b) * BLOCK_S) : null);
  const who = await whoMade({ addr, st, meta, bot });

  const types = st && Array.isArray(st.scam_types) ? st.scam_types : [];
  const botScam = Boolean(bot && bot.fired);
  const tradeTs = trade ? trade.ts : null;
  /* THE DECISION ITSELF COMES FROM `verdictFor`, the same function Live calls (ruling 3.1 §3.2).
   * Everything below is presentation; the rule is in one place. */
  const v = verdictFor({ st, botFired: botScam, newestTradeTs: tradeTs });
  const aptsScam = Boolean(st && ((st.labels || []).includes('SCAM') || types.length > 0));
  const top = mainType(types);
  const ev = st && st.evidence && top ? st.evidence[top] : null;

  /* the warning the bot may have sent BEFORE anything happened (item 2) */
  const preRug = bot && bot.pre_rug_warning ? {
    reason: bot.pre_rug_warning.reason ? plain(bot.pre_rug_warning.reason) : null,
    operator: bot.pre_rug_warning.operator || null,
    operator_rugs: bot.pre_rug_warning.operator_rugs,
    ts: bot.pre_rug_warning.ts,
    what: 'the danger-alert bot warned about this token before any money was taken',
  } : null;

  const base = { ok: true, ...ident, who, pre_rug_warning: preRug, paper_only: true };

  /* ---------------------------------------------------------------- 1. a scam was found */
  if (v.verdict === 'scam_found') {
    const found = [];
    if (aptsScam) found.push('our own checks');
    if (botScam) found.push('the danger-alert bot');

    /* the moment. OUR evidence block, or the bot's — and when both have one, the EARLIER, because
     * both are watching the same event and the first to see it saw it happen. */
    const ourBlock = st ? scamBlockOf(st) : null;
    const ourTs = ourBlock === null ? null : blockTs(ourBlock);
    const botTs = botScam && Number.isFinite(bot.ts) ? bot.ts : null;
    let when = null;
    if (ourTs !== null && botTs !== null) {
      when = botTs <= ourTs
        ? { ts: botTs, block: bot.block, from: 'the danger-alert bot' }
        : { ts: ourTs, block: ourBlock, from: 'our own checks' };
    } else if (botTs !== null) when = { ts: botTs, block: bot.block, from: 'the danger-alert bot' };
    else if (ourTs !== null) when = { ts: ourTs, block: ourBlock, from: 'our own checks' };

    return {
      ...base,
      verdict: 'scam_found', headline: VERDICTS.scam_found, is_scam: true,
      found_by: found,
      type: top || (botScam ? 'RUG' : null),
      type_words: top ? typeWords(top)
        : (botScam ? bot.type_name : null),
      all_types: types.map((t) => ({ type: t, words: typeWords(t) })),
      when,
      when_note: when
        ? (when.block ? 'the time is worked out from the block it happened in, because the finding'
          + ' itself carries no clock' : null)
        : 'we hold no moment for this finding',
      drained: drained(ev) || (botScam && bot.amounts && bot.amounts.pool_held_before_usd !== null ? {
        pool_held_before_usd: bot.amounts.pool_held_before_usd,
        pool_left_usd: bot.amounts.pool_left_usd,
        taken_usd: bot.amounts.pool_held_before_usd !== null && bot.amounts.pool_left_usd !== null
          ? Math.round(Math.max(0, bot.amounts.pool_held_before_usd - bot.amounts.pool_left_usd) * 100) / 100
          : null,
        estimated: Boolean(bot.amounts.estimated),
      } : null),
      evidence_tx: (ev && ev.removal_tx) || (botScam ? bot.tx : null) || null,
      matched_because: ev && ev.limb ? plain(ev.limb) : (botScam ? bot.type_rule : null),
      remover: ev && ev.remover ? ev.remover : null,
      remover_note: ev && ev.remover ? 'the wallet that took the liquidity out' : null,
      /* THE BOT'S OWN REPORT, shown whether or not we had reached the token (item 2) */
      bot_alert: botScam ? {
        letter: bot.type, name: bot.type_name, rule: bot.type_rule,
        all: bot.all_types, ts: bot.ts, tx: bot.tx,
        reported_at_ts: bot.reported_at_ts,
        lines: bot.amounts ? bot.amounts.lines : [],
        estimated: Boolean(bot.amounts && bot.amounts.estimated),
        ahead_by_s: botScam && Number.isFinite(bot.ts) && st && evaluatedAt(st) !== null
          ? Math.max(0, evaluatedAt(st) - bot.ts) : null,
      } : null,
      bot_only: botScam && !aptsScam,
      bot_only_note: botScam && !aptsScam
        ? 'the danger-alert bot found this and our own checks have not reached the token yet. The'
          + ' bot is shown on its own rather than waited for.'
        : null,
      checked: { evaluated_at: st ? evaluatedAt(st) : null, newest_trade_ts: trade ? trade.ts : null },
    };
  }

  /* ---------------------------------------------------------- 2. nothing is on record at all */
  if (!st) {
    return {
      ...base,
      verdict: 'not_analysed_yet', headline: VERDICTS.not_analysed_yet, is_scam: null,
      why: 'we hold no record of this token yet. It may be minutes old, or it may never have traded'
        + ' on a pool we watch. Either way we have not checked it, and we will not call it clean.',
      checked: { evaluated_at: null, newest_trade_ts: trade ? trade.ts : null },
      bot_alert: null,
      bot_checked: Boolean(bot && bot.available),
      bot_note: bot && bot.available
        ? 'the danger-alert bot has not fired on this token either'
        : (bot && bot.why) || null,
    };
  }

  /* -------------------------------------------- 3. we looked, and whether we looked late enough */
  const evAt = evaluatedAt(st);

  if (v.verdict === 'no_scam_found') {
    return {
      ...base,
      verdict: 'no_scam_found', headline: VERDICTS.no_scam_found, is_scam: false,
      why: 'we checked this token after its most recent trade and found none of the things we look'
        + ' for.',
      checked: {
        evaluated_at: evAt,
        newest_trade_ts: tradeTs,
        trades: Number.isFinite(st.trades) ? st.trades : null,
        never_traded: tradeTs === null,
      },
      what_we_looked_for: ['liquidity being pulled', 'the dev group dumping its supply',
        'new supply minted and dumped', 'a launcher that makes scams'],
      /* not a scam is not the same as not a loss */
      also_found: otherLabels(st.labels),
      not_scam_note: st.rug_result && st.rug_result.why ? plainWhyClean(st.rug_result.why) : null,
      bot_alert: null,
      bot_checked: Boolean(bot && bot.available),
      bot_note: bot && bot.available
        ? 'the danger-alert bot has not fired on this token either'
        : (bot && bot.why) || null,
      /* 3.0.12: no real money while the sell simulation is missing, and the page must say so */
      honeypot_unchecked: st.honeypot_result && /PENDING/i.test(String(st.honeypot_result.verdict || ''))
        ? 'whether the token can be sold again has not been simulated yet, so this is not a promise'
          + ' that you could get out'
        : null,
    };
  }

  const ago = (a, b) => {
    const s = Math.max(0, Math.round(b - a));
    if (s < 90) return `${s} seconds`;
    if (s < 5400) return `${Math.round(s / 60)} minutes`;
    if (s < 172800) return `${Math.round(s / 3600)} hours`;
    return `${Math.round(s / 86400)} days`;
  };
  let why;
  if (evAt === null) {
    why = 'we have a record of this token but have not finished checking it, so we cannot say'
      + ' either way.';
  } else if (tradeTs !== null) {
    why = `we last checked this token ${ago(evAt, tradeTs)} before its most recent trade, so our`
      + ' check is older than the token. A check from before the latest trade cannot clear what'
      + ' happened since.';
  } else {
    why = 'we have not finished checking this token.';
  }
  return {
    ...base,
    verdict: 'not_analysed_yet', headline: VERDICTS.not_analysed_yet, is_scam: null,
    why,
    checked: {
      evaluated_at: evAt, newest_trade_ts: tradeTs,
      trades: Number.isFinite(st.trades) ? st.trades : null,
      behind_by_s: evAt !== null && tradeTs !== null ? Math.max(0, tradeTs - evAt) : null,
    },
    bot_alert: null,
    bot_checked: Boolean(bot && bot.available),
    bot_note: bot && bot.available
      ? 'the danger-alert bot has not fired on this token either, which is a second pair of eyes'
        + ' rather than a clean bill of health'
      : (bot && bot.why) || null,
  };
}

/** 4.2, 4.3, 4.4 */
async function view({ limit } = {}) {
  if (cache.body && Date.now() - cache.at < CACHE_MS) return cache.body;
  const IDX = await col('scam_index_v1');
  const M = await col('token_meta_v2');
  const tip = await tipBlock();
  const n = Math.max(1, Math.min(100, Number(limit) || 25));
  const now = tip ? tip.ts : Math.floor(Date.now() / 1000);

  /* 4.2 — THE MOST RECENT SCAMS, newest first BY THE TIME OF THE SCAM (3.0.14 item 4).
   * One indexed read on {scam_ts:-1}; the moment was computed by phase2/A5-scam-index.mjs. */
  let recent = [];
  let indexMissing = null;
  try {
    recent = await IDX.find({ scam_ts: { $ne: null } },
      { projection: { types: 1, type: 1, scam_ts: 1, scam_block: 1, moment_source: 1, drained: 1,
        evidence_tx: 1, creator: 1, creator_funder: 1, apts_labelled: 1, bot_fired: 1, bot_types: 1,
        launch_ts: 1, launch_type: 1, name: 1, symbol: 1 } })
      .sort({ scam_ts: -1 }).limit(n).toArray();
  } catch (e) { indexMissing = e && e.message ? e.message : 'the scam index could not be read'; }

  const ids = recent.map((r) => r._id);
  const metas = ids.length
    ? await M.find({ _id: { $in: ids } }, { projection: { symbol: 1, name: 1 } }).toArray() : [];
  const byId = new Map(metas.map((m) => [m._id, m]));
  const rows = recent.map((r) => ({
    token: r._id,
    /* the bot's launch record names tokens token_meta_v2 has no row for */
    symbol: (byId.get(r._id) || {}).symbol || r.symbol || null,
    name: (byId.get(r._id) || {}).name || r.name || null,
    type: r.type, type_words: r.type ? typeWords(r.type)
      /* the strongest letter names it, the same precedence the single-token answer uses: a token
       * that fired both B and D had its liquidity pulled, which is the fact worth reading */
      : (r.bot_fired ? alerts.alertName(alerts.strongest(r.bot_types)) : null),
    scam_ts: r.scam_ts, scam_block: r.scam_block,
    moment_from: r.moment_source === 'danger_alert_bot' ? 'the danger-alert bot' : 'our own checks',
    minutes_after_launch: r.launch_ts && r.scam_ts ? Math.round((r.scam_ts - r.launch_ts) / 60) : null,
    drained: r.drained || null,
    evidence_tx: r.evidence_tx || null,
    creator: r.creator || null,
    found_by: [r.apts_labelled ? 'our own checks' : null, r.bot_fired ? 'the danger-alert bot' : null].filter(Boolean),
    bot_only: Boolean(r.bot_fired && !r.apts_labelled),
  }));

  /*
   * 4.4 — THE COUNTS, on a real per-scam moment rather than a block window over launches.
   *
   * The two windows are counted live, because "today" has to mean today and the index is indexed on
   * `scam_ts` (14 ms). The breakdown by type is read from the rollup the worker writes: counting it
   * here cost 509 ms, and this module exists because the endpoint it replaced took 8.1 s.
   */
  let today = null, week = null, byType = [], noMoment = 0, botOnly = 0;
  try {
    const [t, w, stats] = await Promise.all([
      IDX.countDocuments({ scam_ts: { $gte: now - 86400 } }),
      IDX.countDocuments({ scam_ts: { $gte: now - 7 * 86400 } }),
      (await col('scam_stats_v1')).findOne({ _id: 'latest' }),
    ]);
    today = t; week = w;
    if (stats) {
      byType = (stats.by_type || []).map((x) => ({ _id: x.type, n: x.tokens }));
      noMoment = stats.no_moment_on_record || 0;
      botOnly = stats.found_by_the_bot_only || 0;
    }
  } catch (e) { indexMissing = indexMissing || (e && e.message) || 'the scam index could not be read'; }
  const commonest = byType.length ? byType[0] : null;

  /* 4.3 — WALLETS BEHIND TWO OR MORE RUGS. Ours, from the creator table, merged with the bot's own
   * operator list, which it keeps independently and which reaches wallets we have not resolved. */
  let opRows = [];
  try {
    const OPS = await col('scam_operators_v1');
    const ours = await OPS.find({}, { projection: { wallet: 1, rugs: 1, recent_tokens: 1, newest_ts: 1 } })
      .sort({ rugs: -1, newest_ts: -1 }).limit(40).toArray();
    const botOps = await alerts.operators({ limit: 40 });
    const merged = new Map();
    for (const o of ours) {
      merged.set(o._id, { wallet: o.wallet || o._id, rugs: o.rugs,
        recent_tokens: o.recent_tokens || [], newest_ts: o.newest_ts || null,
        counted_by: ['our own checks'] });
    }
    for (const b of botOps) {
      const have = merged.get(b.wallet);
      if (have) {
        have.counted_by.push('the danger-alert bot');
        have.bot_rugs = b.rugs;
        if (b.rugs > have.rugs) { have.rugs = b.rugs; have.rugs_from = 'the danger-alert bot'; }
      } else {
        merged.set(b.wallet, { wallet: b.wallet, rugs: b.rugs, bot_rugs: b.rugs,
          recent_tokens: b.recent_tokens, newest_ts: null, counted_by: ['the danger-alert bot'] });
      }
    }
    opRows = [...merged.values()].sort((a, b) => b.rugs - a.rugs).slice(0, 25);
  } catch { /* reported as unknown below */ }

  const body = {
    stats: {
      scams_in_the_last_day: today,
      scams_in_the_last_week: week,
      window_unknown: today === null ? ('we could not read the scam index, so "today" and "this week"'
        + ' have no window to count in' + (indexMissing ? ': ' + indexMissing : '')) : null,
      most_common_type: commonest ? typeWords(commonest._id) : null,
      most_common_type_count: commonest ? commonest.n : null,
      by_type: byType.map((t) => ({ type: t._id, words: typeWords(t._id), tokens: t.n })),
      found_by_the_bot_only: botOnly || 0,
      found_by_the_bot_only_note: botOnly
        ? `${botOnly.toLocaleString()} of these were reported by the danger-alert bot and our own`
          + ' checks have not labelled them yet. They are counted here rather than waited for.'
        : null,
      no_moment_on_record: noMoment || 0,
      no_moment_note: noMoment
        ? `${noMoment.toLocaleString()} more scams are on record with no moment stored, so they`
          + ' cannot be placed in a window and are left out of these two counts rather than given a'
          + ' date they do not have.'
        : null,
      note: 'Each scam is counted at the moment it happened, worked out from the block it happened'
        + ' in. The list below is in that order, newest first.',
    },
    recent: rows,
    recent_note: 'Ordered by when the scam happened, not by when the token launched: a token can'
      + ' launch one day and be rugged the next.',
    rug_operators: opRows,
    rug_operators_note: 'Wallets that created two or more tokens found to be rugs. The creator is'
      + ' resolved from the creating transaction itself, so it is now on record for every'
      + ' scam-labelled token; counts marked as the bot\'s come from its own independent list.',
    index_unavailable: indexMissing,
    paper_only: true,
  };
  cache = { at: Date.now(), body };
  return body;
}

module.exports = { view, check, typeWords, TYPE_WORDS, VERDICTS, evaluatedAt, scamBlockOf,
  newestTrade, plainWhyClean, otherLabels, OTHER_LABELS, verdictFor };

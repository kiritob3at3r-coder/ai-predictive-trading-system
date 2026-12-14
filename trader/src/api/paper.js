'use strict';
/* ruling 3.1 §4.3 — the one source for what each safety check looks for, shared with the
 * checklist library so a check cannot be called two things on two pages */
const CHECK_NAMES_JSON = require('../../../phase2/check-names.json');
const CHECK_CLAUSES = CHECK_NAMES_JSON.clause;
/* the noun form, for an F-number that reaches a stored sentence we did not write */
const CHECK_LIST = CHECK_NAMES_JSON.list;
/**
 * PHASE 2 SECTION 8.1 / RULING 2.3 — the CANDIDATE rule's live paper picks and results, server side.
 *
 * THIS IS NOT A FORECAST AND NOT ADVICE, and it is no longer even a rule that passed its test.
 * Ruling 2.2 corrected the dates on every label (a label's as_of_block is the block its own rule
 * names, not the block of the pass that wrote it). Re-evaluated unchanged on the corrected
 * snapshots, this rule selects 21 TEST tokens instead of 52 and NO exit's 95% CI clears zero any
 * more: it did not pass the final test. It keeps running on paper by the owner's decision, to be
 * judged against a bar fixed in advance (ruling 2.3) rather than against a held-out number that no
 * longer holds. Every response says so in the payload itself.
 *
 * Reads ONLY apts.phase2_paper_positions, apts.phase2_paper_state, apts.phase2_paper_bar and
 * apts.phase2_paper_decisions (for ruling 2.6's refusals per filter), through
 * the same apts accessor every other page uses. Writes nothing. Computes nothing in the browser
 * (1.30.1): every number and every "unknown (reason)" string is produced here, and addresses print
 * IN FULL (1.3).
 *
 * TWO ARMS, kept apart everywhere. `arm: 'rule'` is the candidate; `arm: 'baseline'` is the
 * all-eligible baseline of Section 6.4 run live - every eligible DIRECT token, by no rule - which is
 * what the bar measures the rule against. Folding them into one set of results would read as the
 * rule having made hundreds of picks, so the grouping filters on the arm and the baseline gets its
 * own block. Positions written before the arms existed carry no `arm` field; the book was empty when
 * they were introduced, so there are none, and the filter does not have to guess.
 *
 * WHAT IS DELIBERATELY SHOWN rather than hidden:
 *   - `snapshot_staleness_days` per pick: the GOOD-score feature comes from a daily wallet
 *     snapshot, and a pick made against an older one is marked, not dropped;
 *   - `baseline_at_pick`: what the live baseline's resolved mean was at the moment of each pick, so
 *     the comparison cannot be reconstructed afterwards with a window chosen to suit the answer;
 *   - positions that never reached an exit condition are `unresolved` with the reason, and are
 *     counted separately from wins and losses rather than folded into either;
 *   - the sample size, beside every mean, and the distance still to go before the bar can be read.
 */
const { col } = require('../db/apts');

const LABEL = 'candidate rule: did not pass the final test on corrected data; live paper evaluation';

const RULE_TEXT = 'DIRECT launch; the best GOOD-wallet score among its launch-window buyers above '
  + '77.16 (measured from the wallet snapshot of that day, never later); its market cap up more than '
  + '1.75x inside the 300 s window; more than 24 buys in the window';

/*
 * RULING 2.6 §5: the filters and their thresholds, stated on the page. The numbers are the T-38..T-41
 * thresholds of lib-safe-entry.mjs; they are repeated here rather than imported because this is the
 * web process and that is a worker module, and a mismatch would be a reported bug, not a silent one.
 */
const SAFE_FILTERS = [
  { id: 'F-1', name: 'Enough liquidity to trade',
    plain: 'A $40 buy must not move the price by more than 2%. If the token is too thin to take that '
      + 'without shifting the price, it is refused.',
    internal: 'price impact of the $40 stake on the venue\'s measured depth at the decision block; '
      + 'refused above 2.00% (T-38). V2 pools use the exact Sync reserves at that block; V3 and V4 use '
      + 'the depth implied by the token\'s own recent buys. Fewer than 5 measurable buys is refused '
      + 'separately as "depth unmeasurable", never as "too thin".' },
  { id: 'F-2', name: 'No liquidity removed',
    plain: 'Nobody has pulled money out of the pool before now - no burn, and no balance that fell '
      + 'without a trade to explain it.',
    internal: 'liquidity removed before the decision (a burn or a pool balance that fell without a '
      + 'swap); refused if any such event exists' },
  { id: 'F-3', name: 'The dev group holds under 20%',
    plain: 'The creator and everyone connected to it - its funder, the wallets in the creating '
      + 'transaction, and anyone handed tokens without buying them - together hold less than a fifth '
      + 'of the supply.',
    internal: 'the supply held by the deployer\'s group - the deployer, its funder, the addresses in '
      + 'the creation transaction, and every wallet that received the token without ever buying it; '
      + 'refused above 20% (T-39)' },
  { id: 'F-4', name: 'No coordinated wallets',
    plain: 'The buyers are not one person behind several wallets: fewer than three of them were funded '
      + 'by the same wallet, and no single funder\'s wallets hold a fifth of the supply between them. '
      + 'An exchange that funds thousands of wallets does not count as coordination, but it is still '
      + 'refused if that much supply sits behind it.',
    internal: 'coordinated funding, in two independent tests: how many of the token\'s buyers and '
      + 'holders share one hop-1 funder, and how much of the supply the wallets behind any single '
      + 'funder hold. Refused at 3 or more wallets on one funder (T-42), whatever share of the supply '
      + 'they hold; AND refused if the wallets behind any single funder hold 20% or more of the supply '
      + '(T-39). Hubs and infrastructure are never a shared funder (W-10). A funder of 1,000 or more '
      + 'distinct wallets is exchange-like fan-out (T-43), which exempts it from the COUNT test only - '
      + 'never from the share cap, because that much supply moving together is the risk the cap is for.' },
  { id: 'F-5', name: 'Not part of a launch wave',
    plain: 'The same creator, or its funder, has not launched more than two other tokens in the day '
      + 'before this one - and this creator was not itself funded by someone who had just launched a '
      + 'token.',
    internal: 'batch launches: other tokens by the same deployer or the same funder in the 24 h before '
      + 'the pool, and launch chains (a deployer funded by a wallet that had itself deployed a token in '
      + 'the 24 h before that funding); refused above 2 sibling tokens (T-40), or on any launch chain' },
  { id: 'F-6', name: 'No scam history',
    plain: 'The launchpad this token came from was not already known to produce scams, and neither the '
      + 'creator nor its funder has launched a token we have found to be a scam.',
    internal: 'scam history: the daily check status of the token\'s factory on the decision day, and '
      + 'any SCAM-labelled token deployed by the deployer or its funder before the decision; refused on '
      + 'a SCAM factory or any such token' },
  { id: 'F-7', name: 'Could the position be sold again',
    plain: 'THIS CHECK DOES NOT EXIST YET. We have not tested whether the tokens could actually be sold '
      + 'back out, so every decision on this page records that it went unchecked.',
    internal: 'a sell simulation - could the stake actually be sold back out. NOT BUILT AND NOT '
      + 'EVALUATED. Every decision records that it was not evaluated.' },
];


/**
 * RULING 3.0 SECTION 6.1 — ONE SCOREBOARD ROW PER STRATEGY, WITH ITS PLAIN NAME.
 *
 * The four arms live in four differently-shaped places in this payload: the rule arm in `results`
 * with its bar in `live_bar_standing`, the baseline in `live_all_eligible_baseline`, and the two
 * launchpad arms inside `launchpad.arms` with a `standing` of their own. Asking the page to stitch
 * those together is how a page comes to disagree with itself, so the stitching happens here and
 * the page renders rows.
 *
 * THE STATUS IS THE RULING'S OWN LADDER: not enough trades / losing / break-even / winning but not
 * proven / passed. It is read off the 95% interval, never off the mean - a mean above zero on an
 * interval that straddles it is not a winning strategy, it is a strategy we cannot call yet, and
 * the whole point of the bar is to say so.
 */
/*
 * OWNER RULING 3.1 §4.2 — THE EXIT RULES IN PLAIN WORDS.
 *
 * "Exit names in plain words: 'Sell at +50% or -30%, within 4 hours'; 'Sell at +100% or -50%,
 * within 24 hours'. Stakes as '$40' / '$20'." The internal names are `tp100_sl50_24h` and
 * `tp50_sl30_4h`, and they were reaching the page inside the `configuration` string.
 *
 * The map is not a lookup table of two strings: any `tpN_slM_Xh` or `hold_Xh` is parsed, so a new
 * exit rule gets plain words the day it appears instead of leaking its id onto the page while
 * somebody remembers to add it here.
 */
const EXIT_WORDS = {
  tp100_sl50_24h: 'Sell at +100% or \u221250%, within 24 hours',
  tp50_sl30_4h: 'Sell at +50% or \u221230%, within 4 hours',
  hold_1h: 'Hold for 1 hour, then sell',
};
function exitWords(id) {
  if (!id || typeof id !== 'string') return null;
  if (EXIT_WORDS[id]) return EXIT_WORDS[id];
  let m = /^tp(\d+)_sl(\d+)_(\d+)h$/.exec(id);
  if (m) return `Sell at +${m[1]}% or \u2212${m[2]}%, within ${m[3]} hour${m[3] === '1' ? '' : 's'}`;
  m = /^hold_(\d+)h$/.exec(id);
  if (m) return `Hold for ${m[1]} hour${m[1] === '1' ? '' : 's'}, then sell`;
  return null;
}
/** "$40 tp100_sl50_24h" -> "$40, sell at +100% or -50%, within 24 hours" */
function configWords(cfg) {
  if (typeof cfg !== 'string') return cfg;
  return cfg.replace(/(tp\d+_sl\d+_\d+h|hold_\d+h)/g, (id) => {
    const w = exitWords(id);
    return w ? w.charAt(0).toLowerCase() + w.slice(1) : id;
  }).replace(/^(\$\d+)\s+/, '$1, ');
}

const PLAIN_ARM_NAMES = {
  rule: 'Good-wallet picks',
  baseline: 'All safe direct tokens',
  launchpad_safe: 'Launchpad filtered',
  launchpad_unfiltered: 'Launchpad everything',
};
const TRADES_FOR_A_VERDICT = 50;

function statusOf(trades, ci, passesBar) {
  if (!Number.isFinite(trades) || trades < TRADES_FOR_A_VERDICT) {
    return { key: 'not_enough', words: 'not enough trades yet' };
  }
  const lo = ci && Number.isFinite(ci[0]) ? ci[0] : null;
  const hi = ci && Number.isFinite(ci[1]) ? ci[1] : null;
  if (lo === null || hi === null) return { key: 'unknown', words: 'no interval to judge it by' };
  if (hi < 0) return { key: 'losing', words: 'losing money' };
  if (lo <= 0 && hi >= 0) return { key: 'break_even', words: 'break-even so far' };
  if (passesBar) return { key: 'passed', words: 'passed its bar' };
  return { key: 'winning_unproven', words: 'winning, but not proven yet' };
}

function scoreRow(arm, rows, standingConfigs, passesBar, what) {
  const configs = (rows || []).map((r) => {
    const st = (standingConfigs || []).find((c) => {
      const label = configWords(c.configuration || (c.stake && c.exit_rule ? `$${c.stake} ${c.exit_rule}` : null));
      return label === r.configuration;
    }) || null;
    const ci = r.mean_95_ci_usd || (st ? st.ci95_usd : null) || null;
    const trades = Number.isFinite(r.trades) ? r.trades : (st ? st.trades : null);
    const status = statusOf(trades, ci, Boolean(passesBar));
    return {
      configuration: configWords(r.configuration),
      configuration_internal: r.configuration,
      resolved_trades: trades,
      trades_needed: TRADES_FOR_A_VERDICT,
      progress_pct: Number.isFinite(trades)
        ? Math.min(100, Math.round((trades / TRADES_FOR_A_VERDICT) * 100)) : null,
      win_rate_pct: Number.isFinite(r.win_rate) ? r.win_rate
        : (st && Number.isFinite(st.win_rate_percent) ? st.win_rate_percent : null),
      mean_pnl_usd: Number.isFinite(r.mean_pnl_usd) ? r.mean_pnl_usd : null,
      mean_95_ci_usd: ci,
      status: status.key, status_words: status.words,
    };
  });
  return {
    /* the arm's own description is a user-facing sentence: "every launchpad token that passes F-1,
     * F-3, F-4, F-5 and F-6" shipped past a green check because the checker's banned list had no
     * F-numbers in it. Both ends are fixed - this translates, and the checker now looks. */
    arm, name: PLAIN_ARM_NAMES[arm] || arm, what: plainify(what) || null,
    configurations: configs,
    resolved_trades: configs.reduce((a, c) => a + (c.resolved_trades || 0), 0),
  };
}


/**
 * RULING 3.0 SECTION 6.2 — ONE ROW PER TOKEN, NOT FOUR.
 *
 * Every token a strategy takes produces FOUR positions: two stake sizes times two exit rules. The
 * page listed all four as separate rows, so one token appeared four times and a reader counting
 * rows counted four times the trades. This pivots them: one row per token, the four results beside
 * each other, and how it ended said in words.
 *
 * The four cells are the configurations, not the arms - a token is in one arm's universe, never in
 * several, because the direct and launchpad universes are disjoint by definition.
 */
/*
 * HOW IT ENDED, IN PLAIN WORDS (6.2). `exit_label` is set only for the dramatic endings - rugged,
 * drained, a total loss with no cause established - and is null on 1,087 of 2,174 closed baseline
 * positions. The mechanical reason lives in `exit_why` ("stop loss"), which is accurate and not
 * English. So the label is preferred where it exists, and otherwise the mechanical reason is said
 * the way a reader would say it. A position with neither says so rather than showing a blank.
 */
const ENDED_WORDS = {
  'stop loss': 'it fell to the stop and was sold',
  'take profit': 'it reached the target and was sold',
  'time limit': 'the time ran out and it was sold',
  rugged: 'the liquidity was pulled and it returned nothing',
  drained: 'the pool was drained and it returned nothing',
};
const endedWords = (label, why) => {
  if (label && ENDED_WORDS[label]) return ENDED_WORDS[label];
  if (label) return label;                      /* e.g. "scam: CLUSTER_DUMP" - already informative */
  if (why && ENDED_WORDS[why]) return ENDED_WORDS[why];
  if (why) return why;
  return null;
};

function pivotByToken(positions) {
  const byToken = new Map();
  for (const p of positions || []) {
    if (!p || !p.token) continue;
    let row = byToken.get(p.token);
    if (!row) {
      row = {
        token: p.token, token_link: p.token_link || null, gmgn: p.gmgn || null,
        entry_time: p.entry_time || null,
        period: p.period || null,
        why_picked: p.why_picked || null,
        excluded_from_bar: Boolean(p.excluded_from_bar),
        excluded_reason: p.excluded_from_bar_reason || null,
        results: [],
      };
      byToken.set(p.token, row);
    }
    /* the earliest entry is the token's entry: the four configurations enter together, but a
     * payload that disagrees should show the first moment rather than the last one read */
    if (p.entry_time && (!row.entry_time || p.entry_time < row.entry_time)) row.entry_time = p.entry_time;
    row.results.push({
      configuration: configWords(`$${p.stake_usd} ${p.exit_rule}`),
      stake_usd: p.stake_usd,
      /* §4.2 — the words the page prints; the id stays for our own joins, never for display */
      exit_words: exitWords(p.exit_rule),
      exit_rule_internal: p.exit_rule,
      status: p.status,
      pnl_usd: Number.isFinite(p.pnl_usd) ? p.pnl_usd : null,
      ended: endedWords(p.exit_label, p.exit_why),
      ended_why: p.exit_label_reason || p.exit_reason || null,
      ended_unknown: !p.exit_label && !p.exit_why && p.status === 'closed'
        ? 'this position closed but we did not record why' : null,
      held_seconds: Number.isFinite(p.held_seconds) ? p.held_seconds : null,
      unresolved_reason: p.unresolved_reason || null,
    });
  }
  for (const row of byToken.values()) {
    row.results.sort((a, b) => (b.stake_usd - a.stake_usd) || String(a.exit_rule).localeCompare(b.exit_rule));
    const closed = row.results.filter((r) => Number.isFinite(r.pnl_usd));
    row.configurations = row.results.length;
    row.resolved = closed.length;
    /* "how it ended" is one sentence for the token, taken from the configurations that agree; where
     * they ended differently that is said, because two exits CAN end a trade differently and
     * flattening them into one word would be a claim we cannot support */
    const endings = [...new Set(closed.map((r) => r.ended).filter(Boolean))];
    row.ended = endings.length === 1 ? endings[0]
      : (endings.length > 1 ? 'differently on different exit rules' : null);
    row.ended_detail = endings.length > 1 ? endings.join(' · ') : null;
  }
  return [...byToken.values()].sort((a, b) => String(b.entry_time || '').localeCompare(String(a.entry_time || '')));
}


/**
 * RULING 3.0 SECTIONS 6.4 AND 6.5 — WHAT WE LEARNED, AND ONE HISTORY SECTION.
 *
 * 6.4 asks for a box of the clear NEGATIVE results, and names two of them: buying at minute five
 * does not work, tested on 2,583 tokens; and the 1-hour exits were rugs counted as wins. A negative
 * result that is never written down gets rediscovered, usually expensively, so these are on the
 * page rather than in a report.
 *
 * 6.5 asks for the archives, the quarantines and the period changes collapsed into ONE "History and
 * corrections" section. They were three separate blocks saying related things, which invited a
 * reader to take any one of them as the whole story.
 *
 * THE STORED SENTENCES ARE TRANSLATED HERE. A quarantine reason and a per-position F-7 note were
 * written for us and name thresholds by their codes and rulings by their numbers; 197 stored rows do.
 * Section 1.1 keeps those off a user page, and they are stored evidence we do not rewrite, so they
 * are translated at this edge instead.
 */
const plainify = (t) => (typeof t === 'string' && t
  ? t.replace(/\s*\((?:owner\s+)?(?:ruling|decision)[^)]*\)/gi, '')
    /* "T-39 (20%)" must become "20%", not "the limit (20%)": where the code is followed by the
     * value it names, the value is the useful half and the code is the half a reader cannot read. */
    .replace(/\bT-\d{2,3}'?s?\s*\(([^)]{1,24})\)/g, '$1')
    .replace(/\bT-\d{2,3}'?s?\b/g, 'the limit')
    .replace(/\bW-\d+[a-z]?\b/g, 'the rule')
    /* §4.3 — NAME THE CHECK, DO NOT NUMBER IT. This used to produce "every launchpad token that
     * passes safety check 1, safety check 3, safety check 4", which tells a reader nothing at all.
     * The words come from phase2/check-names.json, the same file the checklist reads. */
    .replace(/\bF-(\d)\b/g, (m0, n) => CHECK_LIST[`F-${n}`] || CHECK_CLAUSES[`F-${n}`] || `safety check ${n}`)
    .replace(/\btoken_state_v\d\b/g, 'our stored token record')
    .replace(/\bhop-1 funder\b/g, 'wallet that funded them')
    .replace(/\bhop-1\b/g, 'direct')
    .replace(/0x[0-9a-fA-F]{12}[0-9a-fA-F]+/g, (m) => m.slice(0, 6) + '\u2026' + m.slice(-4))
    .replace(/\s{2,}/g, ' ')
    .trim()
  : t);

function whatWeLearned(research) {
  const out = [];
  const lp = research && research.launchpad_minute_five;
  if (lp) {
    out.push({
      finding: 'Buying a launchpad token five minutes after it starts trading does not work.',
      detail: plainify(lp.verdict || ''),
      tested_on: lp.tokens ? `${lp.tokens.toLocaleString('en-US')} tokens` : null,
    });
  }
  const eg = research && research.exit_grid;
  if (eg) {
    out.push({
      finding: 'Most exit rules that look profitable are counting rugs as wins.',
      detail: 'A long hold on a token that was rugged books the last good price as a sale, which is '
        + 'money nobody could have taken. Once a rug ends the trade at what the pool actually '
        + 'returns, those apparent winners disappear. '
        + plainify(eg.verdict || eg.what || ''),
      tested_on: eg.candidates_tried
        ? `${eg.candidates_tried} candidate rules, ${eg.with_enough_trades || 0} with enough trades`
        : null,
    });
  }
  out.push({
    finding: 'A take profit fills at its threshold, not at the spike that crossed it.',
    detail: 'Booking the spike made one exit rule report a mean of +$1,271 on a $40 stake, which is '
      + 'impossible: that rule cannot make more than twice the stake. Every resolved position was '
      + 'graded again with the corrected rule and each strategy’s results moved.',
    tested_on: null,
  });
  return out;
}

/*
 * OWNER RULINGS 3.0.12 AND 3.1 §1 AND §1.4 — THE SELL CHECK EXISTS NOW, AND IT IS STILL NOT ARMED.
 *
 * This used to read "One safety check has never been built… REAL MONEY CAN NEVER BE CONSIDERED WHILE
 * THAT CHECK IS MISSING", and the same sentence was repeated on three pages. It is no longer true:
 * the simulation is built and proven both ways on a local fork
 * (proofs/out/f7-fork-both-sides.txt), and every token page shows its answer.
 *
 * What IS still true is narrower, and §1.4 says to say it once instead of four times: the check is
 * display only. No strategy's eligibility reads it, and the owner has to say so before one does.
 * Real money stays off regardless, which ruling 3.1 §0.3 makes a standing rule rather than a
 * consequence of this check.
 */
const F7_NOTE = 'The sell check — whether a position could be sold back out again — now runs and is '
  + 'shown on each token, but it is NOT part of any strategy\'s eligibility here. The owner has to '
  + 'say so before it becomes one. Real money is off in every case.';
/** the per-position record, for entries taken before the check existed */
const F7_NOT_MEASURED = 'this position was taken before the sell check existed, so it was not '
  + 'measured on it';

const usd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? null : Math.round(Number(v) * 1000) / 1000);
const when = (ts) => (ts === null || ts === undefined ? null : new Date(Number(ts) * 1000).toISOString());
const isRuleArm = { $or: [{ arm: 'rule' }, { arm: { $exists: false } }] };

function group(rows) {
  const groups = {};
  for (const p of rows) {
    const k = `$${p.stake} ${p.exit_rule}`;
    const g = groups[k] ?? (groups[k] = { n: 0, wins: 0, sum: 0, pnls: [] });
    g.n++; if (Number(p.pnl) > 0) g.wins++; g.sum += Number(p.pnl) || 0; g.pnls.push(Number(p.pnl) || 0);
  }
  return Object.entries(groups).map(([k, g]) => {
    const s = g.pnls.slice().sort((a, b) => a - b);
    const m = g.sum / g.n;
    const sd = g.n > 1 ? Math.sqrt(g.pnls.reduce((t, x) => t + (x - m) ** 2, 0) / (g.n - 1)) : null;
    const h = sd === null ? null : 1.959963985 * sd / Math.sqrt(g.n);
    const med = s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
    return { configuration: configWords(k), configuration_internal: k, trades: g.n, wins: g.wins,
      win_rate: g.n ? Math.round(1000 * g.wins / g.n) / 10 : null,
      mean_pnl_usd: usd(m), median_pnl_usd: usd(med), total_pnl_usd: usd(g.sum),
      mean_95_ci_usd: h === null ? null : [usd(m - h), usd(m + h)],
      note: g.n < 20 ? `only ${g.n} resolved trade(s): too few to mean anything yet` : null };
  }).sort((a, b) => b.trades - a.trades);
}

async function view(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const POS = await col('phase2_paper_positions');
  const STATE = await col('phase2_paper_state');
  const BARC = await col('phase2_paper_bar');
  const DEC = await col('phase2_paper_decisions');
  const LPDEC = await col('phase2_launchpad_decisions');
  const state = await STATE.findOne({ _id: 'state' });
  const bar = await BARC.findOne({ _id: 'bar' });
  const barResult = await BARC.findOne({ _id: 'result' });

  /*
   * RULING 2.6 §3.3: the page shows the CURRENT period where the bar is read, and the archived v0
   * period in its own block. The bar document is the authority on which period counts, so the page
   * and the bar can never disagree about it.
   */
  const PER = bar && bar.counts_period ? { period: bar.counts_period } : {};

  const open = await POS.find({ ...PER, ...isRuleArm, status: 'open' }).sort({ entry_ts: -1 }).limit(limit).toArray();
  const closed = await POS.find({ ...PER, ...isRuleArm, status: 'closed' }).sort({ exit_ts: -1 }).limit(limit).toArray();
  const unresolvedN = await POS.countDocuments({ ...PER, ...isRuleArm, status: 'unresolved' });

  /* results per (stake, exit rule), each with its own n: a mean without its n is not a result */
  const NOTEXCL = { excluded_from_bar: { $ne: true } };
  const results = group(await POS.find({ ...PER, ...NOTEXCL, ...isRuleArm, status: 'closed' },
    { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray());
  const baselineResults = group(await POS.find({ ...PER, ...NOTEXCL, arm: 'baseline', status: 'closed' },
    { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray());

  /* RULING 2.8: the quarantine, reported as its own block so it is visible and never counted */
  const quarantine = async (flag, label, what) => {
    const rows = await POS.find({ [flag]: true }, { projection: { token: 1, arm: 1, stake: 1,
      exit_rule: 1, status: 1, pnl: 1, excluded_from_bar_reason: 1, cost_model_error_reason: 1,
      depth_usd_at_entry: 1, exit_label: 1 } }).toArray();
    const closed = rows.filter((r) => r.status === 'closed');
    const total = closed.reduce((t, r) => t + Number(r.pnl), 0);
    const dead = closed.filter((r) => (r.stake + Number(r.pnl)) / r.stake < 0.05).length;
    return {
      label, what,
      positions: rows.length, closed: closed.length,
      tokens: new Set(rows.map((r) => r.token)).size,
      total_pnl_usd: usd(total),
      mean_pnl_usd: closed.length ? usd(total / closed.length) : null,
      returned_under_5_percent: dead,
      counted_in_any_bar: false,
      arms: [...new Set(rows.map((r) => r.arm))],
      reason: rows[0]?.excluded_from_bar_reason ?? rows[0]?.cost_model_error_reason ?? null,
      examples: rows.slice(0, 12).map((r) => ({ token: r.token, gmgn: `https://gmgn.ai/robinhood/token/${r.token}`,
        arm: r.arm, stake_usd: r.stake, exit_rule: r.exit_rule, status: r.status,
        pnl_usd: usd(r.pnl), depth_usd_at_entry: usd(r.depth_usd_at_entry), exit_label: r.exit_label ?? null })),
    };
  };

  /* ruling 2.6 §5: refusals per filter over the last 24 h, counted from the decision rows */
  const since24 = Math.floor(Date.now() / 1000) - 86400;
  const refusals = await DEC.aggregate([
    { $match: { decided_ts: { $gte: since24 }, safe_entry_refused_by: { $nin: [null] } } },
    { $group: { _id: '$safe_entry_refused_by', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
  ]).toArray();
  const decided24 = await DEC.countDocuments({ decided_ts: { $gte: since24 } });
  const evaluated24 = await DEC.countDocuments({ decided_ts: { $gte: since24 }, safe_entry_pass: { $exists: true } });
  const kept24 = await DEC.countDocuments({ decided_ts: { $gte: since24 }, safe_entry_pass: true });

  const row = (p) => ({
    token: p.token, token_link: `https://robin.etherscan.io/token/${p.token}`,
    gmgn: `https://gmgn.ai/robinhood/token/${p.token}`,
    stake_usd: p.stake, exit_rule: p.exit_rule, venue: p.venue, venue_kind: p.venue_kind,
    fee_percent: p.fee === null || p.fee === undefined ? null : Math.round(p.fee * 1e6) / 1e4,
    depth_usd_at_entry: usd(p.depth_usd_at_entry),
    entry_time: when(p.entry_ts), entry_price: p.entry_price, effective_entry_price: p.effective_entry_price,
    exit_time: when(p.exit_ts), effective_exit_price: p.effective_exit_price ?? null,
    exit_reason: p.exit_why ?? null, held_seconds: p.held_s ?? null,
    exit_why: p.exit_why ?? null,
    pnl_usd: usd(p.pnl), status: p.status,
    decision_latency_s: p.decision_latency_s ?? null, entry_latency_s: p.entry_latency_s ?? null,
    decision_path: p.decision_path ?? null,
    unresolved_reason: p.unresolved_reason ?? null,
    why_picked: p.rule ? {
      best_good_wallet_score: p.rule.good_score_max_asof === null ? null : Math.round(p.rule.good_score_max_asof * 100) / 100,
      market_cap_rise_in_window: p.rule.mcap_rise_in_window === null ? null : Math.round(p.rule.mcap_rise_in_window * 100) / 100,
      buys_in_window: p.rule.buys,
    } : null,
    /* ruling 2.3: the live baseline as it stood when this pick was taken */
    live_baseline_at_pick: p.baseline_at_pick
      ? Object.fromEntries(Object.entries(p.baseline_at_pick).map(([k, v]) => [k, { trades: v.n, mean_pnl_usd: usd(v.mean_pnl_usd) }]))
      : null,
    live_baseline_at_pick_note: p.baseline_at_pick
      ? 'the all-eligible baseline\'s resolved mean per configuration at the moment of this pick'
      : 'no baseline trade had resolved yet when this pick was taken, so there was nothing to compare it to',
    /*
     * RULING 2.8: a position the system would not have taken had it been working is SHOWN, flagged,
     * and left out of the bar. Hiding it would be the same mistake as calling a drain a stop loss.
     */
    excluded_from_bar: p.excluded_from_bar === true,
    excluded_from_bar_reason: p.excluded_from_bar_reason ?? null,
    entered_by_f5_cache_bug: p.entered_by_f5_cache_bug === true,
    cost_model_error: p.cost_model_error === true,
    cost_model_error_reason: p.cost_model_error_reason ?? null,
    /* ruling 2.8 §1.4: what actually happened, not "stop loss" */
    exit_label: p.exit_label ?? null,
    exit_label_reason: p.exit_label_reason ?? null,
    exit_label_evidence_tx: p.exit_label_evidence_tx ?? null,
    exit_why_original: p.exit_why_original ?? null,
    /* ruling 2.7: a launchpad position carries its venue kind and the launchpad's own fees */
    venue_is: p.venue_kind === 'curve' ? 'bonding curve' : (p.venue_kind ? 'pool' : null),
    exit_venue_is: p.exit_venue_kind === 'pool' ? 'pool (it migrated while open)'
      : (p.exit_venue_kind === 'curve' ? 'bonding curve' : null),
    fees_paid: p.fee_total_bps === undefined || p.fee_total_bps === null ? null : {
      total_percent: Math.round(p.fee_total_bps) / 100,
      platform_percent: p.platform_bps === null || p.platform_bps === undefined ? null : p.platform_bps / 100,
      creator_tax_percent: p.creator_bps === null || p.creator_bps === undefined ? null : p.creator_bps / 100,
      snipe_tax_percent: p.snipe_bps === null || p.snipe_bps === undefined ? null : p.snipe_bps / 100,
    },
    official_by: p.official_by ?? null,
    /* ruling 2.6 §5: what the filters measured on this token, on the position itself */
    period: p.period ?? null,
    period_note: p.period_note ?? null,
    safe_entry: p.safe_entry ? {
      depth_usd: usd(p.safe_entry.depth_usd),
      depth_method: p.safe_entry.depth_method,
      price_impact_at_entry_percent: p.safe_entry.price_impact_at_entry === null
        || p.safe_entry.price_impact_at_entry === undefined
        ? null : Math.round(Number(p.safe_entry.price_impact_at_entry) * 1e6) / 1e4,
      deployer_group_supply_share_percent: p.safe_entry.deployer_group_supply_share === null
        || p.safe_entry.deployer_group_supply_share === undefined
        ? null : Math.round(Number(p.safe_entry.deployer_group_supply_share) * 1e6) / 1e4,
      /*
       * F-4 was amended (ruling 2.6, T-42) to count WALLETS on one hop-1 funder rather than measure
       * a supply share. Both are served: the count is what the filter decides on, the share is
       * context. Positions entered before the amendment have a share and no count.
       */
      coordinated_wallets: p.safe_entry.coordinated_wallets ?? null,
      exchange_like_funders_excluded: p.safe_entry.exchange_like_funders_excluded ?? null,
      largest_cluster_supply_share_percent: p.safe_entry.largest_cluster_supply_share === null
        || p.safe_entry.largest_cluster_supply_share === undefined
        ? null : Math.round(Number(p.safe_entry.largest_cluster_supply_share) * 1e6) / 1e4,
      deployer: p.safe_entry.deployer ?? null,
      funder: p.safe_entry.funder ?? null,
      f7: p.safe_entry.f7 ?? F7_NOT_MEASURED,
    } : (p.period === 'v0_before_safe_entry'
      ? { note: 'entered before the safe-entry filters existed, so none of them were measured on it' }
      : null),
    snapshot_day_used: p.snapshot_day_used ?? null,
    snapshot_staleness_days: p.snapshot_staleness_days ?? null,
    snapshot_note: p.snapshot_staleness_days
      ? `the GOOD-score feature came from a wallet snapshot ${p.snapshot_staleness_days} day(s) older than this pick`
      : null,
  });

  /* ---- RULING 2.7 §6: the launchpad section ---- */
  const lpBar = await BARC.findOne({ _id: 'bar_launchpad' });
  const lpResult = await BARC.findOne({ _id: 'result_launchpad' });
  const lpSince = Math.floor(Date.now() / 1000) - 86400;
  const lpRefusals = await LPDEC.aggregate([
    { $match: { decided_ts: { $gte: lpSince }, refused_by: { $nin: [null] } } },
    { $group: { _id: '$refused_by', n: { $sum: 1 } } }, { $sort: { n: -1 } },
  ]).toArray();
  const lpSkips = await LPDEC.aggregate([
    { $match: { decided_ts: { $gte: lpSince }, skip: { $nin: [null] } } },
    { $group: { _id: '$skip', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 8 },
  ]).toArray();
  const lpArmBlock = async (arm) => ({
    arm,
    what: arm === 'launchpad_safe'
      /* §4.3 — the checks are named, not numbered. Written out here rather than left to the
        * F-number translation, because a list reads differently from a subject and a regex cannot
        * know which it is looking at. */
      ? 'every launchpad token with enough liquidity to trade, a dev group holding under 20%, no'
        + ' coordinated wallets, no sign of a launch wave and no scam history'
      : 'every launchpad token with enough liquidity to trade and nothing else required, so what the'
        + ' other checks add can be measured',
    results: group(await POS.find({ arm, status: 'closed' },
      { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray()),
    open_positions: await POS.countDocuments({ arm, status: 'open' }),
    unresolved_positions: await POS.countDocuments({ arm, status: 'unresolved' }),
    open: (await POS.find({ arm, status: 'open' }).sort({ entry_ts: -1 }).limit(limit).toArray()).map(row),
    closed: (await POS.find({ arm, status: 'closed' }).sort({ exit_ts: -1 }).limit(limit).toArray()).map(row),
    standing: lpResult && lpResult.arms ? lpResult.arms[arm] ?? null : null,
  });
  const launchpad = lpBar ? {
    universe: lpBar.universe,
    why: lpBar.why_this_universe,
    costs: lpBar.costs,
    filters: lpBar.filters,
    f2_f7: 'The liquidity-removal check and the sell check are recorded as NOT APPLICABLE on an '
      + 'official launchpad: there is no pool to pull and the token code is standard. If a liquidity '
      + 'removal is ever seen on one it is recorded and '
      + 'alerted, because it would mean the OFFICIAL status is wrong.',
    bar: {
      fixed_at: when(lpBar.written_ts), set_by: lpBar.set_by,
      min_resolved_trades: lpBar.min_resolved_trades, counted: lpBar.min_resolved_trades_counted,
      configurations: lpBar.configurations.map((c) => `$${c.stake} ${c.exit_rule}`),
      requires: lpBar.requires, comparison: lpBar.comparison,
      eligible_for_what: lpBar.eligible_for_what,
      books_when_fixed: lpBar.book_at_writing, fixed_with_empty_books: lpBar.written_with_empty_books === true,
    },
    measured_at: lpResult ? when(lpResult.updated_ts) : null,
    arms: [await lpArmBlock('launchpad_safe'), await lpArmBlock('launchpad_unfiltered')],
    last_24h: {
      decisions: await LPDEC.countDocuments({ decided_ts: { $gte: lpSince } }),
      refusals_per_filter: lpRefusals.map((r) => ({ filter: r._id, refused: r.n })),
      not_decided: lpSkips.map((r) => ({ reason: r._id, tokens: r.n })),
    },
    real_money: false,
  } : null;

  /* the baseline's positions, served once and used by both the list and the per-token pivot, so the
   * two cannot disagree about what the baseline took */
  const baselineRows = [
    ...(await POS.find({ ...PER, arm: 'baseline', status: 'open' }).sort({ entry_ts: -1 }).limit(limit).toArray()),
    ...(await POS.find({ ...PER, arm: 'baseline', status: 'closed' }).sort({ exit_ts: -1 }).limit(limit).toArray()),
  ].map(row);

  /* hoisted so section 6.4's "What we learned" box can read the same object the page is served,
   * rather than a second copy of the same sentences */
  const researchBlock = {
      exit_grid: {
        what: 'take profit 20/30/50/100%, stop 15/20/30/50%, time limit 1/4/24 h, at $40 and $20, over '
          + 'both universes, with every cost and with rule 3.29 (a rug ends the trade at nothing).',
        candidates_tried: 192,
        with_enough_trades: 128,
        method: 'split strictly by decision time: the older half chooses, the newer half confirms. A '
          + 'candidate qualifies only if its newer-half mean net P&L has a 95% CI entirely above zero.',
        qualified: 0,
        verdict: 'NO exit in the grid qualified, in either universe. An earlier run appeared to find '
          + 'thirteen winners on the DIRECT universe; every one of them was an artefact of the sweep '
          + 'not applying rule 3.29, which turned rugged tokens into time-limit exits at the last good '
          + 'price. With the rule applied the best DIRECT candidate goes from +$11.83 to -$21.22 on the '
          + 'newer half. Nothing was deployed.',
        multiplicity_note: 'at a 5% test about 10 of 192 would clear zero by chance, which is why a '
          + 'survivor would have needed live paper trading as its out-of-sample test rather than being '
          + 'treated as proof.',
      },
      launchpad_minute_five: {
        what: 'buying every OFFICIAL-launchpad token 300 s after its first trade, over 7 days',
        tokens: 2583,
        verdict: 'NO exit in the grid makes buy-at-minute-5 profitable on this universe. All 96 '
          + 'launchpad candidates fail, and not marginally: every newer-half interval lies entirely '
          + 'BELOW zero, the best at -$1.46 a trade.',
        traction: 'traction at the decision - curve fill, distinct non-dust buyers, net quote bought - '
          + 'sorts the WIN RATE monotonically from about 4% to about 30%, and leaves the mean negative '
          + 'in every bucket but the smallest. It predicts how often you win, not whether you profit.',
        existing_arms: 'the two launchpad arms keep running unchanged; nothing new was built for this universe.',
      },
    };

  const body = {
    label: LABEL,
    /*
     * OWNER RULING 3.1 §4.4 — "the old rule's failure text moves into 'History and corrections';
     * the page opens with the scoreboard."
     *
     * The banner used to carry the whole story of how the first rule failed its held-out test: the
     * 21-of-52 selection, the confidence intervals that did not clear zero, the corrected label
     * dates. All of that is true and worth keeping, but it was the first thing a reader met on a
     * page whose subject is which strategies are working NOW — so it reads as the answer when it is
     * the history. The banner says what it has to say and the story moves down to its own section.
     */
    disclaimer: 'PAPER ONLY. No money is at risk and no order is ever placed. These strategies are'
      + ' running live on paper to be judged against a bar set in advance. Nothing here is advice and'
      + ' nothing here is a forecast.',
    /* kept verbatim, one section down */
    old_rule_failure: 'The rule this page started with DID NOT PASS the final held-out test once the'
      + ' label dates were corrected: on the corrected data it picks 21 of the test set instead of'
      + ' 52, and no exit\'s 95% confidence interval clears zero.',
    rule: RULE_TEXT,
    /* RULING 3.0 SECTION 6.1 */
    /* RULING 3.0 SECTION 6.4 */
    what_we_learned: whatWeLearned(researchBlock),
    what_we_learned_note: 'Negative results, kept on the page. A finding that is never written down '
      + 'gets rediscovered, usually expensively.',
    /* RULING 3.0 SECTION 6.2 — one row per token, for every arm */
    by_token: {
      rule: pivotByToken([...open, ...closed].map(row)),
      baseline: pivotByToken(baselineRows),
    },
    scoreboard: [
      scoreRow('rule', results,
        barResult && Array.isArray(barResult.per_configuration) ? barResult.per_configuration : [],
        barResult && barResult.passes_bar === true, RULE_TEXT),
      scoreRow('baseline', baselineResults, [], false,
        'every safe direct token, taken by no rule at all - what the rule is measured against'),
      /* the two launchpad arms keep their results and their bar inside the launchpad block, so they
       * are read from there rather than recomputed - one source per number. */
      ...((launchpad && Array.isArray(launchpad.arms) ? launchpad.arms : []).map((a) => scoreRow(
        a.arm, a.results || [],
        a.standing && Array.isArray(a.standing.configs) ? a.standing.configs : [],
        Boolean(a.standing && a.standing.passes_bar), a.what))),
    ],
    /* RULING 2.6: the safe-entry filters, applied to BOTH arms, and what they refused */
    safe_entry: {
      what: 'before any strategy enters, the token is put through every safety check below, at the '
        + 'moment the decision was made. The same checks apply to the strategy being tested AND to '
        + 'the plain comparison it is measured against, so the comparison stays fair.',
      live_since: bar && bar.eligibility_amended_at ? when(bar.eligibility_amended_at) : null,
      filters: SAFE_FILTERS,
      /* the check is built; what the page says now is that it is not armed */
      f7_missing: false,
      f7_note: F7_NOTE,
      real_money: false,
      last_24h: {
        decisions: decided24,
        checked_by_the_filters: evaluated24,
        kept: kept24,
        refused: Math.max(0, evaluated24 - kept24),
        refusals_per_filter: refusals.map((r) => ({ filter: r._id, refused: r.n })),
        note: evaluated24 < decided24
          ? `${decided24 - evaluated24} of the last 24 h of decisions were recorded before the filters went `
            + 'live, or were not enterable at all, so no filter ran on them'
          : null,
      },
    },
    /*
     * The exit-fill correction (owner ruling, 2026-10-10), per arm, so the size of the change to every
     * arm's recorded results is visible rather than implied.
     */
    exit_fill_correction: await (async () => {
      const arms = ['rule', 'baseline', 'launchpad_safe', 'launchpad_unfiltered'];
      const out = [];
      for (const arm of arms) {
        const rows = await POS.find({ arm, status: 'closed' },
          { projection: { pnl: 1, pnl_before_exit_fill_fix: 1 } }).toArray();
        if (!rows.length) continue;
        const after = rows.reduce((t, r) => t + Number(r.pnl), 0) / rows.length;
        const before = rows.reduce((t, r) => t + Number(r.pnl_before_exit_fill_fix ?? r.pnl), 0) / rows.length;
        const regraded = rows.filter((r) => r.pnl_before_exit_fill_fix !== undefined && r.pnl_before_exit_fill_fix !== null).length;
        out.push({ arm, resolved: rows.length, take_profits_regraded: regraded,
          mean_pnl_before_usd: usd(before), mean_pnl_after_usd: usd(after), change_usd: usd(after - before) });
      }
      return {
        what: 'a take profit fills AT its threshold level - the effective entry price times (1 + TP) - '
          + 'not at the spike that crossed it. A limit order to sell at +100% fills at +100%, not at '
          + 'whatever a single thin-book print reached.',
        and_the_stop: 'a stop still fills at the first trade AT OR BELOW it, at that trade\'s price. '
          + 'That asymmetry is deliberate: a stop is not a limit, and a gap straight through it is a '
          + 'real loss the holder actually takes.',
        scope: 'only the fill price of a take profit changed. Entries, filters, bars and periods were '
          + 'not touched, and every re-graded position keeps its old value beside the new one.',
        per_arm: out,
      };
    })(),
    /*
     * The research that did NOT produce an arm, on the page because a negative result that only
     * lives in a log gets re-discovered at cost. 192 exit configurations were tried; none survived.
     */
    research: researchBlock,
    /* RULING 2.8: trades the system would not have taken had it been working - shown, not counted */
    excluded_from_the_bars: {
      why: 'a filter that was silenced by a defect, or a cost computed from the wrong price, produces '
        + 'trades the strategy never actually chose. Counting them would measure the defect. They are '
        + 'excluded from every bar and shown here in full.',
      f5_cache_bug: await quarantine('entered_by_f5_cache_bug',
        'taken while the launch-wave check was broken',
        'the check that refuses a token launched in a wave was reading a stale cache, so it counted '
        + 'fewer sibling launches than there really were at that moment. A working check would never '
        + 'have let these through.'),
      grader_decimals_bug: await quarantine('grader_decimals_bug',
        'graded against the wrong decimal places',
        'our stored record of how many decimal places the token uses disagreed with the chain, so the '
        + 'buy and the sale were priced on different scales and the trade recorded a total loss within '
        + 'seconds. One piece of code now answers that question everywhere, and refuses rather than '
        + 'guessing when it cannot establish the answer.'),
      cost_model_error: await quarantine('cost_model_error',
        'cost model error',
        'the curve\'s quote asset was assumed to be native ETH instead of read from the curve, so the '
        + 'depth and the entry size were computed from the wrong price. They are not recomputed: a '
        + 'position entered at the wrong size is not the same trade re-priced.'),
    },
    /* RULING 2.7: the launchpad arms, their own universe and their own bar */
    launchpad,
    stakes_usd: [40, 20],
    /* §4.2 — the owner's exact wording for these two */
    exit_rules: [EXIT_WORDS.tp100_sl50_24h, EXIT_WORDS.tp50_sl30_4h],
    /* ruling 2.3, written before any live result existed */
    live_bar: bar ? {
      fixed_at: when(bar.written_ts), set_by: bar.set_by,
      min_resolved_trades: bar.min_resolved_trades,
      counted: bar.min_resolved_trades_counted,
      configurations: bar.configurations.map((c) => `$${c.stake} ${c.exit_rule}`),
      requires: bar.requires, baseline: bar.baseline,
      /* ruling 2.6 §3.2: the eligibility amendment, with its reason and the book when it was made */
      eligibility: bar.eligibility ?? null,
      eligibility_amended_at: when(bar.eligibility_amended_at),
      eligibility_amended_by: bar.eligibility_amended_by ?? null,
      eligibility_amendment_reason: bar.eligibility_amendment_reason ?? null,
      rule_trades_resolved_when_amended: bar.book_at_eligibility_amendment
        ? bar.book_at_eligibility_amendment.rule_closed : null,
      rule_trades_open_when_amended: bar.book_at_eligibility_amendment
        ? bar.book_at_eligibility_amendment.rule_open : null,
      counts_only_period: bar.counts_period ?? null,
      counts_only_period_note: bar.counts_period
        ? 'the bar counts only trades entered from the safe-entry change onward; everything before it is '
          + 'in period_v0_archive and is never mixed in'
        : null,
      eligible_for_what: bar.eligible_for_what, real_money: false,
    } : { note: 'the bar document has not been written yet: apts-p2-paper writes it at boot' },
    live_bar_standing: barResult ? {
      measured_at: when(barResult.updated_ts),
      trade_count_met: barResult.threshold_met === true,
      passes_bar: barResult.passes_bar === true,
      verdict: barResult.verdict,
      first_reported_at: when(barResult.first_reported_ts),
      per_configuration: (barResult.configs ?? []).map((c) => ({
        configuration: configWords(`$${c.stake} ${c.exit_rule}`),
        configuration_internal: `$${c.stake} ${c.exit_rule}`,
        trades: c.trades, trades_needed: c.trades_needed, threshold_met: c.threshold_met,
        win_rate: c.win_rate_percent, mean_pnl_usd: usd(c.mean_pnl_usd),
        mean_95_ci_usd: c.ci95_usd ? [usd(c.ci95_usd[0]), usd(c.ci95_usd[1])] : null,
        live_all_eligible_baseline_mean_usd: usd(c.live_all_eligible_baseline?.mean_pnl_usd),
        live_all_eligible_baseline_trades: c.live_all_eligible_baseline?.n ?? 0,
        baseline_period: c.live_all_eligible_baseline?.period_from
          ? `${c.live_all_eligible_baseline.period_from} to ${c.live_all_eligible_baseline.period_to}` : null,
        ci_above_zero: c.ci_above_zero, ci_above_live_baseline: c.ci_above_live_baseline,
        passes: c.passes,
      })),
      real_money: false,
    } : { note: 'apts-p2-paper-bar has not reported a cycle yet' },
    /* the live baseline's own results, kept apart from the rule's */
    live_all_eligible_baseline: {
      what: 'the Section 6.4 all-eligible baseline, run live: every eligible DIRECT token paper-traded '
        + 'at the same stakes, exits and costs, selected by no rule at all. This is what the bar '
        + 'measures the rule against.',
      results: baselineResults,
      /* the CURRENT period only, like every other number beside the bar; v0 is period_v0_archive */
      open_positions: await POS.countDocuments({ ...PER, arm: 'baseline', status: 'open' }),
      unresolved_positions: await POS.countDocuments({ ...PER, arm: 'baseline', status: 'unresolved' }),
      /*
       * The baseline's positions are LISTED, not just counted. Its results are the half of the bar
       * the rule is measured against, so a reader who cannot see which tokens it entered cannot
       * check the comparison at all - and for weeks the only question about this page has been
       * whether it is entering anything.
       */
      open: baselineRows.filter((r) => r.status === 'open'),
      closed: baselineRows.filter((r) => r.status === 'closed'),
    },
    /*
     * EVERY archived period, not just the first one. The bar's eligibility has now moved twice - the
     * safe-entry filters, then F-4's share cap - and a page that only showed the oldest archive would
     * silently drop the period in between.
     */
    archived_periods: bar && bar.counts_period ? await Promise.all(
      (bar.archived_periods ?? []).filter((p) => p !== bar.counts_period).map(async (period) => ({
        period,
        label: period === 'v0_before_safe_entry' ? 'period v0 (before safe entry)'
          : period === 'v1_safe_entry'
            ? 'period v1 (safe entry, before the coordinated-wallets check gained its share cap)'
            : period,
        counted_in_the_bar: false,
        rule_results: group(await POS.find({ period, ...NOTEXCL, ...isRuleArm, status: 'closed' },
          { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray()),
        baseline_results: group(await POS.find({ period, ...NOTEXCL, arm: 'baseline', status: 'closed' },
          { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray()),
        rule_positions: await POS.countDocuments({ period, ...isRuleArm }),
        baseline_positions: await POS.countDocuments({ period, arm: 'baseline' }),
        still_open: await POS.countDocuments({ period, status: 'open' }),
      })),
    ) : null,
    why_the_period_moved: bar && bar.f4_share_cap ? {
      set_by: bar.f4_share_cap.set_by,
      reason: bar.f4_share_cap.reason,
      arms_affected: bar.f4_share_cap.arms_affected,
      arms_untouched: bar.f4_share_cap.arms_untouched,
      resolved_trades_when_made: bar.f4_share_cap.resolved_trades_when_made,
    } : null,
    /* RULING 2.6 §3.3: the archived period, shown separately and never mixed into the bar */
    period_v0_archive: bar && bar.counts_period ? {
      label: 'period v0 (before safe entry)',
      what: 'positions entered BEFORE the safe-entry filters existed. They are kept and shown because '
        + 'deleting them would hide what the trader did, and they are excluded from the bar because the '
        + 'tokens were not chosen under the eligibility the bar now names.',
      counted_in_the_bar: false,
      rule_results: group(await POS.find({ period: 'v0_before_safe_entry', ...isRuleArm, status: 'closed' },
        { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray()),
      baseline_results: group(await POS.find({ period: 'v0_before_safe_entry', arm: 'baseline', status: 'closed' },
        { projection: { stake: 1, exit_rule: 1, pnl: 1 } }).toArray()),
      rule_positions: await POS.countDocuments({ period: 'v0_before_safe_entry', ...isRuleArm }),
      baseline_positions: await POS.countDocuments({ period: 'v0_before_safe_entry', arm: 'baseline' }),
      /* v0 positions that are still open: they will keep resolving into the ARCHIVE, not the bar */
      still_open: await POS.countDocuments({ period: 'v0_before_safe_entry', status: 'open' }),
      still_open_note: 'these were entered before the filters existed and are still running; as they '
        + 'resolve they are added to this archive and never to the bar',
      closed: (await POS.find({ period: 'v0_before_safe_entry', status: 'closed' })
        .sort({ exit_ts: -1 }).limit(limit).toArray()).map(row),
    } : null,
    final_test_on_corrected_data: {
      split: 'the held-out final test, re-read once after the label dates were corrected',
      what_changed: 'a label\'s as_of_block is the block its own rule names; 546,923 rows had carried '
        + 'the block of the pass that wrote them instead, and 584,958 were re-dated from their own '
        + 'evidence. Nothing about the rule was changed: no threshold moved and no feature was '
        + 're-selected.',
      tokens_selected_before: 52, tokens_selected_after: 21, dropped: 31, added: 0,
      best_configuration: '$40, take profit +100% / stop -50% within 24 h',
      before: { trades: 49, win_rate_percent: 61.2, mean_pnl_usd: 13.036, mean_95_ci_usd: [2.996, 23.075] },
      after: { trades: 18, win_rate_percent: 55.6, mean_pnl_usd: 9.595, mean_95_ci_usd: [-6.654, 25.843] },
      verdict: 'DID NOT PASS. On the corrected data no exit\'s 95% CI clears zero at either stake, '
        + 'though all of them still beat both simulated baselines. 31 of the 52 tokens it used to '
        + 'pick were picked on a GOOD score that only looked good because rug labels were dated to '
        + 'the future.',
      why_it_still_runs: 'the owner\'s decision: judge it on live results gathered after a bar was '
        + 'fixed in advance, rather than on a held-out number that no longer holds.',
    },
    /* the refusal is part of the service's state, not a log line: a trader that is deliberately
     * abstaining looks exactly like a broken one unless it says so where the results are read */
    /*
     * PER ARM (owner instruction, 2026-10-09). A stale wallet snapshot blocks only the arms that read
     * wallet scores - the DIRECT rule arm - so the reason is shown against that arm and nowhere else.
     * Showing it against the service read as "the trader has stopped", which was never true: the
     * baselines and the launchpad arms do not read a score and keep trading.
     */
    arms: state && state.arms ? Object.entries(state.arms).map(([name, a]) => ({
      arm: name,
      picking: a.picking !== false,
      uses_wallet_scores: a.uses_wallet_scores === true,
      refusing_reason: a.refusing_reason ?? null,
      blocked_this_cycle: a.blocked_this_cycle ?? null,
    })) : null,
    arms_note: 'a stale wallet snapshot blocks only the arms that read wallet scores. The DIRECT rule '
      + 'arm reads one (the best as-of GOOD score among the window\'s buyers); the all-eligible '
      + 'baseline and both launchpad arms read none and keep trading.',
    service: state ? {
      picking: state.picking !== false,
      refusing_reason: state.refusing_reason ?? null,
      snapshot_age_hours: state.snapshot_age_hours ?? null,
      snapshot_age_limit_hours: 26,
      open_positions: state.open ?? null, closed_positions: state.closed ?? null,
      rule_closed_positions: state.rule_closed ?? null,
      baseline_closed_positions: state.baseline_closed ?? null,
      unresolved_positions: unresolvedN,
      latest_wallet_snapshot_day: state.latest_snapshot_day ?? null,
      last_cycle: when(state.updated_ts), real_money: false,
    } : { note: 'the paper trader has not reported a cycle yet' },
    results,
    open: open.map(row),
    closed: closed.map(row),
  };

  /*
   * RULING 3.0 SECTION 6.5 — ARCHIVES, QUARANTINES AND PERIOD CHANGES IN ONE SECTION.
   *
   * They were three separate blocks saying related things, which let a reader take any one of them
   * as the whole story. This is assembled from the finished payload rather than from four hoisted
   * variables, so there is one source for each number and no second copy to drift.
   *
   * THE STORED SENTENCES ARE TRANSLATED HERE. A quarantine reason and a per-position note were
   * written for us and name thresholds by their codes and rulings by their numbers - 197 stored
   * rows do - and section 1.1 keeps those off a user page. They are stored evidence, so they are
   * translated at this edge rather than rewritten where they live.
   */
  body.history_and_corrections = {
    what: 'Everything that changed how these numbers are counted, in one place: the counting periods '
      + 'that restarted, the trades held out of the bars because our own code produced them, and the '
      + 'corrections applied to results already recorded.',
    periods: {
      why_it_restarts: 'When a change to the safety checks changes which tokens a strategy would '
        + 'have taken, its old results stop being comparable to its new ones. Rather than mixing '
        + 'them, the old run is archived and counting starts again.',
      moved_because: body.why_the_period_moved
        ? plainify(body.why_the_period_moved.reason || body.why_the_period_moved.why || null) : null,
      archived: (Array.isArray(body.archived_periods) ? body.archived_periods : []).map((a) => ({
        period: a.period, label: plainify(a.label),
        counted_in_the_bar: a.counted_in_the_bar === true,
        configurations_recorded: (Array.isArray(a.rule_results) ? a.rule_results.length : 0)
          + (Array.isArray(a.baseline_results) ? a.baseline_results.length : 0),
      })),
    },
    held_out_of_the_bars: body.excluded_from_the_bars ? {
      why: plainify(body.excluded_from_the_bars.why),
      flags: Object.keys(body.excluded_from_the_bars)
        .filter((k) => k !== 'why' && body.excluded_from_the_bars[k] && typeof body.excluded_from_the_bars[k] === 'object')
        .map((k) => {
          const x = body.excluded_from_the_bars[k];
          return { flag: k, label: plainify(x.label), what_went_wrong: plainify(x.what),
            positions: x.positions ?? null, net_usd: x.total_pnl_usd ?? null };
        }),
    } : null,
    corrections: body.exit_fill_correction ? [{
      what: plainify(body.exit_fill_correction.what),
      and_the_stop: plainify(body.exit_fill_correction.and_the_stop),
      per_strategy: body.exit_fill_correction.per_arm || null,
    }] : [],
  };

  return body;
}

module.exports = { view, RULE_TEXT, LABEL };

/**
 * Engine configuration. Canonical secrets live in /home/apts/.env and are never printed.
 * Override any value with an environment variable of the same name.
 */
import fs from 'node:fs';
import path from 'node:path';

const ENV_FILE = process.env.APTS_ENV_FILE || '/home/apts/.env';

function readEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

const fileEnv = readEnvFile(ENV_FILE);
const pick = (k, dflt) => process.env[k] ?? fileEnv[k] ?? dflt;
const num = (k, dflt) => { const v = pick(k, null); return v === null ? dflt : Number(v); };
const bool = (k, dflt) => { const v = pick(k, null); return v === null ? dflt : /^(1|true|yes|on)$/i.test(String(v)); };

export const CONFIG = {
  // --- indexer database (READ-ONLY, see src/db/readonly.js) ---
  INDEXER_MONGO_URL: pick('INDEXER_MONGO_URL', 'mongodb://127.0.0.1:28017'),
  INDEXER_MONGO_DB: pick('INDEXER_MONGO_DB', 'rhintel'),
  INDEXER_POOL_SIZE: num('APTS_INDEXER_POOL_SIZE', 6),

  // --- APTS own database (separate client; the engine only reads calibration_maps from it) ---
  APTS_MONGO_DB: pick('APTS_MONGO_DB', 'apts'),
  // same mongod as the indexer on this box, but a different database and a different client
  APTS_MONGO_URL: pick('APTS_MONGO_URL', pick('INDEXER_MONGO_URL', 'mongodb://127.0.0.1:28017')),

  // --- engine identity / output ---
  // v2 — the forecaster from task G. The probability comes from the logistic over the four
  // evidences the corrected audit cleared (status/F-signal-test.md, F.4 PRIMARY), not from the
  // simulation. The simulation still draws the paths and the stop/timeout split.
  MODEL_VERSION: pick('APTS_MODEL_VERSION', 'v2'),
  WS_HOST: pick('APTS_ENGINE_WS_HOST', '127.0.0.1'),
  WS_PORT: num('APTS_ENGINE_WS_PORT', 7811),

  // --- task B derived collections: 'auto' | 'on' | 'off' (rule 5: a flag, not a rewrite) ---
  DERIVED_MODE: pick('APTS_DERIVED_MODE', 'auto'),
  DERIVED_FIXTURES: bool('APTS_DERIVED_FIXTURES', false), // load fixtures/ instead of Mongo (tests/demo)
  DERIVED_RECHECK_MS: num('APTS_DERIVED_RECHECK_MS', 60_000),
  COLL: {
    crews: pick('APTS_COLL_CREWS', 'crews'),
    crew_launches: pick('APTS_COLL_CREW_LAUNCHES', 'crew_launches'),
    follow_edges: pick('APTS_COLL_FOLLOW_EDGES', 'follow_edges'),
    token_outcomes: pick('APTS_COLL_TOKEN_OUTCOMES', 'token_outcomes'),
  },

  /* TASK BG / OWNER_RULES 1.13.3 + 8.15 — the engine persists the exact feature vector it served,
   * and the flag that controls it lives in the committed config rather than only in an environment,
   * so a restart cannot silently change whether the record exists.
   *
   * ON by default: 1.13.3 requires the record, and a recorder that defaults to off is a recorder
   * nobody has. `test/run-all.js` turns it OFF for the suite, because a test harness spinning up a
   * real Engine would otherwise write its own vectors — computed under a TEST artifact — into the
   * same collection a parity run reads. Every row carries its `artifact` path for exactly that
   * reason, so provenance stays checkable either way. */
  SERVED_FEATURES: bool('APTS_SERVED_FEATURES', true),

  // --- live tailing ---
  POLL_MS: num('APTS_POLL_MS', 250),
  // signals carry no top-level `block` today (DATA_FACTS gap 2 / task A). Tail them by ts
  // until A lands, then flip this to true without touching the code path.
  SIGNALS_HAVE_BLOCK: bool('APTS_SIGNALS_HAVE_BLOCK', false),
  // `ingest_state.updated_ts` runs AHEAD of the newest token_deployed signal (measured: up to
  // ~40 s), so a cursor that jumps to the tip each poll skips launches that are written a
  // moment later. Deploys are therefore re-scanned over a sliding window and de-duplicated by
  // token, which cannot skip anything however far the signal writer lags.
  SIGNAL_RESCAN_S: num('APTS_SIGNAL_RESCAN_S', 300),
  SIGNAL_POLL_MS: num('APTS_SIGNAL_POLL_MS', 1000),
  BLOCKS_PER_SECOND: num('APTS_BLOCKS_PER_SECOND', 10),

  // --- chain node (task M section 6: supply and decimals are READ, never assumed) ---
  CHAIN_RPC_URL: pick('APTS_CHAIN_RPC_URL', 'http://127.0.0.1:8547'),
  CHAIN_RPC_TIMEOUT_MS: num('APTS_CHAIN_RPC_TIMEOUT_MS', 2500),
  CHAIN_CACHE_MAX: num('APTS_CHAIN_CACHE_MAX', 5000),

  // --- membership: 15 s in, 60 s out (task M section 2, owner 2026-09-23) ---
  // A token ENTERS the moment it has at least one trade inside the last ENTER_WINDOW_S seconds
  // of chain time, whatever its age. It LEAVES after QUIET_EVICT_S seconds with no trade, and
  // leaves /api/state with it. This is the ONLY membership rule: it replaces the 15-minute age
  // eviction, the earlier five-minute rule and task H-A's 90-second quiet rule. It is NOT task
  // J's fate `stale` = 30 minutes — different purpose, different threshold, kept separate.
  ENTER_WINDOW_S: num('APTS_ENTER_WINDOW_S', 15),
  QUIET_EVICT_S: num('APTS_QUIET_EVICT_S', 60),
  // --- TOKEN FATE (task AG; OWNER_RULES 5.6/5.7/5.12/5.13) ---
  // The DISPLAY pointer, and only the display pointer. `state/fate-model-active.json` is the
  // MODEL's (v2.2's rug-derived inputs, pinned to fate v2 until the next retrain) and nothing in
  // the engine may read it: 5.12 makes repointing a graded model's labels a retrain-only action,
  // so the two must not be reachable through one setting. The collection NAMES are never
  // configured here — they come from the pointer file, which is what makes 5.7's atomic switch
  // work without a restart.
  FATE_POINTER: pick('APTS_FATE_POINTER', '/home/rhInteligenceIndexer/derived/apts/state/fate-active.json'),
  // How often the tracked set is checked against the fate log. `apts-fate` writes on a 60 s
  // loop, so anything much under that is asking a question whose answer cannot have changed;
  // 5 s keeps the removal prompt against the 60 s quiet rule it has to beat.
  FATE_SCAN_MS: num('APTS_FATE_SCAN_MS', 5000),
  // --- THE LISTING WINDOW (OWNER_RULES 2.2, owner 2026-09-23, task S) ---
  // A token is listed only if it has a `token_deployed` signal in the last LISTING_MAX_AGE_S
  // seconds AND passes the hype rule above. BOTH conditions, not either. Nothing older is ever
  // listed; it stays reachable via search only (tasks/R §2). This is what excludes tokenized
  // stocks, WETH and USDG BY DEFINITION — there is no classifier and OWNER_RULES 2.3 forbids
  // building one. Supply measured on the server: 1,237 deploy signals in the last 7,200 s
  // against a 25-token list.
  LISTING_MAX_AGE_S: num('APTS_LISTING_MAX_AGE_S', 7200),
  // --- THE FORECAST WINDOW (OWNER_RULES 3.1 / 3.15.3) — NARROWER, never conflated with the
  // listing window above. ~~FORECAST_MAX_AGE_S: num('APTS_FORECAST_MAX_AGE_S', 1800)~~ REMOVED
  // by task AJ.
  //
  // The owner replaced the single maximum with a PER-BAND gate read from the model artifact
  // (3.15.3), and 3.15.4 says the band set "lives in the model artifact and nowhere else...
  // There is no band list in code. A band set that lives in two places will disagree in exactly
  // the way AB's `[60]` and 3.13's set already disagreed." A constant here is the second place,
  // so there is no constant here. `engine/src/engine.js forecastable()` asks the loaded
  // artifact (`V2Model.producesAge`); `engine/src/index.js` logs it at start-up and refuses
  // quietly ignoring a stale `APTS_FORECAST_MAX_AGE_S` in the environment.
  // --- pre-enrichment tail (task S §1a) ---
  // Resolve `token: null` rows from their pool instead of waiting for rh-enrich. 0 disables it
  // and the engine falls back to the enrich_seq tail alone.
  PREENRICH_TAIL: bool('APTS_PREENRICH_TAIL', true),
  PREENRICH_MAX_BLOCKS: num('APTS_PREENRICH_MAX_BLOCKS', 3000),
  PREENRICH_BATCH_MAX: num('APTS_PREENRICH_BATCH_MAX', 4000),
  POOL_CACHE_MAX: num('APTS_POOL_CACHE_MAX', 20000),
  QUOTE_REFRESH_MS: num('APTS_QUOTE_REFRESH_MS', 60_000),
  // Ceiling on tokens held in memory. Measured on three live 60 s windows (blocks
  // 70,162,194-70,163,994): 2,651-2,820 swaps over 248-363 distinct tokens, so the set of
  // tokens with a trade in the last 60 s is ~250-360. 500 is a safety valve above that, not
  // the selector; when it binds, the token with the OLDEST LAST TRADE goes first.
  MAX_TRACKED_TOKENS: num('APTS_MAX_TRACKED', 500),
  // At most this many admissions per tick, so a catch-up cannot fire hundreds of identity,
  // signal, eth_call and backfill reads at once. The rest are admitted on the following ticks.
  MAX_ADMITS_PER_TICK: num('APTS_MAX_ADMITS_PER_TICK', 8),
  // How many already-enriched swap rows the tail rewinds over at start-up, so the first
  // membership decision sees a real 15-second window instead of an empty one. ~4,400
  // swaps/min measured on chain, so 4,000 rows is about a minute of flow.
  TAIL_WARMUP_ROWS: num('APTS_TAIL_WARMUP_ROWS', 4000),
  TAIL_BATCH_MAX: num('APTS_TAIL_BATCH_MAX', 4000),
  // A token's gate is re-evaluated at most this often. Without it, 300 tracked tokens x 4
  // ticks/s would be over a thousand funder and holder queries a second.
  GATE_MIN_INTERVAL_MS: num('APTS_GATE_MIN_INTERVAL_MS', 3000),

  // --- pre-gate (ARCHITECTURE step 1) ---
  PREGATE_WINDOW_S: num('APTS_PREGATE_WINDOW_S', 120),
  PREGATE_MIN_BUYERS: num('APTS_PREGATE_MIN_BUYERS', 3),
  WASH_MIN_SHARED_FUNDER: num('APTS_WASH_MIN_SHARED_FUNDER', 5),

  // --- simulation ---
  HORIZON_S: num('APTS_HORIZON_S', 300),
  STEP_S: num('APTS_STEP_S', 0.1),
  RUNS_FINAL: num('APTS_RUNS_FINAL', 2000),
  RUNS_ATTRIB: num('APTS_RUNS_ATTRIB', 500),
  // v2 draws the picture, not the probability: the pressure-ratio search that makes the
  // simulation's own target rate agree with the model's (see src/forecast.js). 9 x 150 runs
  // plus two bracket probes is well under the 5 x 500 attribution runs v1 spent; the search
  // only has to land in the right bracket, the final 2,000-run draw decides the shapes.
  RUNS_PATH_SEARCH: num('APTS_RUNS_PATH_SEARCH', 150),
  PATH_SEARCH_ITERS: num('APTS_PATH_SEARCH_ITERS', 9),
  PATHS_SAMPLED: num('APTS_PATHS_SAMPLED', 220),
  MAX_EXPECTED_ARRIVALS: num('APTS_MAX_EXPECTED_ARRIVALS', 50),
  PATH_POINTS: num('APTS_PATH_POINTS', 21),          // 0,15,…,300
  TARGET_MULT: num('APTS_TARGET_MULT', 1.5),
  STOP_MULT: num('APTS_STOP_MULT', 0.5),

  // --- scheduling / budget ---
  // task AH §11 — wallets re-read per tick to keep the prior record current. Off the
  // forecast path; a wallet not yet re-read is UNKNOWN, never stale.
  WALLET_PRIOR_REFRESH_MAX: num('APTS_WALLET_PRIOR_REFRESH_MAX', 480),
  // TASK AI — v2.2 candidate (a). Tokens whose v4 LP prefix sums are advanced per tick, and the
  // row cap per read. A read that hits the cap makes the feature UNKNOWN, never a partial sum.
  LP_REFRESH_MAX_TOKENS: num('APTS_LP_REFRESH_MAX_TOKENS', 25),
  LP_BATCH_MAX: num('APTS_LP_BATCH_MAX', 20000),
  // TASK AK / OWNER_RULES 3.15.2 — "a forecast at block b is produced only once
  // `liquidity_events` has folded to at least block b, waiting up to N s. If it has not caught
  // up by then, NO FORECAST is produced." This is that N, in milliseconds. It is a DEADLINE,
  // never a sleep: the tick never blocks on it (see Engine.runDueForecasts).
  //
  // ~~3000~~ -> 4000.  OWNER_RULES 3.17.5 (owner, 2026-09-24), task AM §3. 3.15.2's 3 s was set
  // against AI's "flat 7 blocks" of fold lag, which AK measured and found wrong: the real lag is
  // min 4 / p50 19 / MAX 47 blocks (4.72 s), and `rh-analytics-liquidity` advances in jumps. At
  // 3 s, 85 of 155 timeouts on AK's shadow (4.4% of ALL forecast moments) were
  // `expired_but_folded` — the data had arrived, just after the deadline. The owner raised the
  // budget to 4 s; the deadline is still read strictly, and a fold that arrives after it still
  // produces NO forecast.
  LP_FOLD_WAIT_MS: num('APTS_LP_FOLD_WAIT_MS', 4000),
  MAX_WATCHED_TOKENS: num('APTS_MAX_WATCHED', 25),
  FORECAST_MIN_INTERVAL_MS: num('APTS_FORECAST_MIN_INTERVAL_MS', 1000),
  CPU_BUDGET_MS: num('APTS_CPU_BUDGET_MS', 150),
  AGENT_STATS_MS: num('APTS_AGENT_STATS_MS', 5000),
  FEED_POINT_DELTA: num('APTS_FEED_POINT_DELTA', 0.02),

  ENV_FILE,
};

/** Safe to log: never contains a secret. */
export function safeConfigSummary() {
  const url = CONFIG.INDEXER_MONGO_URL.replace(/\/\/[^@]*@/, '//<redacted>@');
  return {
    indexer_url: url, indexer_db: CONFIG.INDEXER_MONGO_DB,
    model_version: CONFIG.MODEL_VERSION, ws: `ws://${CONFIG.WS_HOST}:${CONFIG.WS_PORT}`,
    derived_mode: CONFIG.DERIVED_MODE, runs_final: CONFIG.RUNS_FINAL,
  };
}

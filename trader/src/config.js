'use strict';
// Single place that resolves configuration. Secrets come ONLY from /home/apts/.env
// and are never logged or serialised into any response.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = process.env.APTS_ENV_FILE || '/home/apts/.env';

function readEnvFile(file) {
  const out = {};
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return out; }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return out;
}

const env = readEnvFile(ENV_FILE);
const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

// process.env may override the mode for a one-off run (task E may prefer editing config.json).
const engineMode = process.env.APTS_ENGINE_MODE || file.engine.mode;
const outcomeMode = process.env.APTS_OUTCOME_MODE || file.outcome.mode;

/**
 * TASK O — THE TRADING AUTHORITY SWITCH.  (OWNER_RULES 1.1, 1.2)
 *
 * `APTS_TRADING_ENABLED` answers one question and one only: *may this system place trades at
 * all right now?* That is an AUTHORITY question and only the owner answers it. It is deliberately
 * NOT the same question as *is the model calibrated enough to be worth trading?*, which the
 * calibrator answers with `calibration.minSamples`. Trading requires BOTH; see
 * `src/trader/trader.js` `get observeOnly()`.
 *
 * Why it exists: observe-only used to be gated on the calibration map alone, so when v2's
 * calibrator loaded its 90,043-row map after a restart the trader granted itself trading mode.
 * Tying authority to a modelling threshold means any improvement to the model silently grants
 * permission. It cannot now.
 *
 * Deliberate properties, each of which is a rule 3 ("default off on every path") requirement:
 *   - DEFAULT FALSE. Absent, empty, or any non-affirmative value is OFF.
 *   - `process.env` ONLY. Not config.json, and not /home/apts/.env — one source, and a source a
 *     config edit or a config reload cannot reach. A file that is read at runtime could grant
 *     permission without anyone restarting deliberately; an env var cannot.
 *   - Resolved ONCE, here, at process start, and frozen. Nothing recomputes it on reconnect,
 *     on refit, or on reload, so there is no later moment at which it can flip to true.
 *   - A RESTART CANNOT GRANT IT: a restart re-runs exactly this code against exactly this
 *     environment, and an unset variable stays unset.
 * Turning it on is an explicit act by the lead/owner on the process's command line.
 */
const AFFIRMATIVE = new Set(['1', 'true', 'yes', 'on', 'enabled']);
function resolveTradingFlag(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { enabled: false, detail: `${name} is not set — trading authority has not been granted` };
  }
  const v = String(raw).trim().toLowerCase();
  if (AFFIRMATIVE.has(v)) return { enabled: true, detail: `${name}=${String(raw).trim()} — trading authority granted in the environment` };
  return { enabled: false, detail: `${name}=${JSON.stringify(String(raw))} is not an affirmative value, so it counts as OFF` };
}
const tradingFlag = resolveTradingFlag('APTS_TRADING_ENABLED');

/**
 * TASK Y — WHAT THE ONE FORECAST-VISIBILITY FUNCTION IS GIVEN.
 *
 * Two values, and neither of them is assumed (REPORTING_RULES 2):
 *
 * `trainingWindowS` — the validated range, OWNER_RULES 3.1. It is READ, in this order:
 *   1. `APTS_FORECAST_MAX_AGE_S` — the same variable the engine's production gate uses, so a
 *      lead who moves one moves both;
 *   2. `training_window_s` in the engine's live model artifact (`engine/model/v2.json`), which
 *      OWNER_RULES 3.1 names as the measured truth;
 *   3. `forecastDisplay.trainingWindowS` in config.json.
 * If none can be read the window is **null = unknown**, and the visibility function fails
 * closed on unknown. It is never defaulted to a number.
 *
 * `withhold` — THE ONE SWITCH (owner, 2026-09-23, after task V). While it is on, no probability
 * is published on any public surface, in band or out of it, because v2 scores -9.8% to -31.8%
 * skill on the watchlist population even inside 120 s and its ranking inverts past 5 minutes.
 * It is flipped back with `APTS_SHOW_FORECASTS=1` (or `forecastDisplay.withhold: false`) once a
 * model with measured out-of-sample skill is installed; nothing else anywhere decides this.
 * (It used to say "the v2.1 install flips it back". v2.1 was never installed and is known
 * anchor-mismatched with corrupt K1/K2 — task AB §1a. The model that qualifies is v2.2 under
 * OWNER_RULES 3.13, and it serves per BAND, which is what `bands` below carries.) **The engine keeps producing and grading**: this
 * switch withholds the DISPLAY, never the measurement (OWNER_RULES 1.5(a) needs live skill to
 * keep being measured).
 */
function resolveForecastDisplay(fileBlock) {
  const f = fileBlock || {};
  let trainingWindowS = null;
  let windowSource = 'unknown — no readable source';
  /* TASK AI — the served set can have a HOLE in it.
   * OWNER_RULES 3.13's launch set is 0–60, 120–300, 300–600, 1800–7200 s: 60–120 s is
   * deliberately withheld while the bands on either side of it are served. A single maximum age
   * cannot express that, and used as one it would publish the withheld band. `bands` is READ
   * from the model artifact's `forecast_bands_s`, exactly as `trainingWindowS` is read from its
   * `training_window_s`; when the artifact declares no bands this stays null and the single
   * window governs, so v2 behaves exactly as before. */
  let bands = null;
  let bandsSource = 'none — the artifact declares no bands; the single training window governs';
  const envWin = process.env.APTS_FORECAST_MAX_AGE_S;
  /* TASK AJ — A DEFECT THAT WOULD HAVE SPLIT THE BAND SET IN TWO ON THE FIRST INSTALL.
   * The engine reads its artifact from `APTS_V2_MODEL` (engine/src/model/v2.js MODEL_PATH);
   * this file read `APTS_MODEL_FILE`. Two names for one thing. Setting only the engine's — which
   * is exactly what AI's prepared install line does — would have left the engine serving v2.2's
   * bands while the trader read v2.json, found no `forecast_bands_s`, and published the single
   * 120 s window instead. That is OWNER_RULES 3.15.4's "a band set that lives in two places will
   * disagree", arriving through the environment rather than through the code. `APTS_V2_MODEL`
   * is read FIRST, so one variable moves both processes; `APTS_MODEL_FILE` is kept only so an
   * existing environment that sets it does not silently change meaning. */
  const modelFile = process.env.APTS_V2_MODEL || process.env.APTS_MODEL_FILE
    || '/home/apts/engine/model/v2.json';
  let artifact = null;
  try { artifact = JSON.parse(fs.readFileSync(modelFile, 'utf8')); } catch (e) { /* unknown stays unknown */ }
  if (artifact && Array.isArray(artifact.forecast_bands_s) && artifact.forecast_bands_s.length
      && Array.isArray(artifact.forecast_bands_s[0])) {
    const b = artifact.forecast_bands_s
      .filter((x) => Array.isArray(x) && x.length === 2 && Number.isFinite(Number(x[0])) && Number.isFinite(Number(x[1])))
      .map((x) => [Number(x[0]), Number(x[1])]);
    if (b.length) { bands = b; bandsSource = modelFile + ' forecast_bands_s'; }
  }
  /* TASK AJ — THE ARTIFACT IS THE AUTHORITY, not the environment.
   * OWNER_RULES 3.15.3 removed the single-maximum env gate from the engine and 3.15.4 puts the
   * band set in the artifact. If this file went on preferring `APTS_FORECAST_MAX_AGE_S`, a
   * stale `=120` left on `apts-trader` would withhold every band the artifact serves above
   * 120 s while the engine produced them — the same two-places disagreement, one process apart.
   * The env value is read only when the artifact declares neither bands nor a window, and it
   * says so in `windowSource`. It is NOT verified here that the number was ever measured, which
   * is the other reason it cannot outrank a measured artifact. */
  if (bands) {
    // The bands decide; the single window is not consulted at all (forecastvisibility.js §bands).
    // It is still reported, as the widest served age, so the admin view has one number to show.
    trainingWindowS = Math.max(...bands.map(([, hi]) => hi));
    windowSource = modelFile + ' forecast_bands_s';
  } else if (artifact && Number.isFinite(artifact.training_window_s)) {
    trainingWindowS = Number(artifact.training_window_s);
    windowSource = modelFile + ' training_window_s';
  } else if (envWin !== undefined && String(envWin).trim() !== '' && Number.isFinite(Number(envWin))) {
    trainingWindowS = Number(envWin);
    windowSource = 'env APTS_FORECAST_MAX_AGE_S (the artifact declares no range — this is a fallback, not a measurement)';
  }
  if (trainingWindowS === null && Number.isFinite(f.trainingWindowS)) {
    trainingWindowS = Number(f.trainingWindowS);
    windowSource = 'config.json forecastDisplay.trainingWindowS';
  }
  // Default is WITHHELD. Absent, empty or non-affirmative APTS_SHOW_FORECASTS keeps it withheld;
  // config.json can only turn it off by saying so explicitly.
  const show = process.env.APTS_SHOW_FORECASTS;
  let withhold = f.withhold === false ? false : true;
  let withholdSource = f.withhold === false ? 'config.json forecastDisplay.withhold=false' : 'default (owner, after task V)';
  if (show !== undefined && String(show).trim() !== '') {
    withhold = !AFFIRMATIVE.has(String(show).trim().toLowerCase());
    withholdSource = `env APTS_SHOW_FORECASTS=${JSON.stringify(String(show).trim())}`;
  }
  // How often the stream re-asks the one function for every listed token (task Y §1b). The
  // page's own clock is not consulted: the crossing is an event the SERVER sends.
  const sweepMs = Number.isFinite(Number(process.env.APTS_VISIBILITY_SWEEP_MS))
    && String(process.env.APTS_VISIBILITY_SWEEP_MS || '').trim() !== ''
    ? Number(process.env.APTS_VISIBILITY_SWEEP_MS)
    : (Number.isFinite(f.sweepMs) ? Number(f.sweepMs) : 2000);
  return Object.freeze({
    withhold,
    withholdSource,
    sweepMs,
    // Configurable so a maintenance window need not mislabel WHY forecasts are withheld.
    // Defaults unchanged; config.json overrides. OWNER_RULES 3.8: the public label must not
    // name an internal version or variable.
    reason: (typeof f.reason === 'string' && f.reason.trim()) ? f.reason.trim() : 'model_update',
    label: (typeof f.label === 'string' && f.label.trim()) ? f.label.trim()
           : 'no forecast: model update in progress',
    trainingWindowS,
    windowSource,
    bands,
    bandsSource,
    /* TASK AI, at the lead's instruction. This string is served on a PUBLIC surface
     * (`/api/state.forecast_display.note`) and it used to read
     *   "... Set APTS_SHOW_FORECASTS=1 when v2.1 is installed."
     * Two things were wrong with it. It names an INTERNAL VERSION and an internal environment
     * variable on a public surface, against OWNER_RULES 3.8 ("No internal names on a public
     * surface — not APTS_TRADING_ENABLED, not n=2853, not v1.0-trader"). And it was not true:
     * v2.1 was never installed, and it is known anchor-mismatched with corrupt K1/K2 (task AB
     * reproduced 255,327 training rows carrying a negative hit rate), so the condition it named
     * can never be met. It is replaced by what is actually the case, in the words OWNER_RULES
     * 3.8 allows on a public surface. */
    note: 'Trading is off; forecasts are being graded. A probability is published only for the '
      + 'token ages where the current model has measured, out-of-sample skill; at every other '
      + 'age the page says so instead of showing a number. Forecasts go on being produced and '
      + 'graded either way — this withholds the display, not the measurement.'
  });
}

/* TASK AM — OWNER_RULES 3.13a. The ages that may be TRADED, from the environment and nowhere
 * else, so that there is no band list in code (3.15.4's principle, applied to the other gate).
 * Absent, empty or unparseable => null, and null means NO BAND HAS BEEN CLEARED TO TRADE.
 * Unknown refuses; it never means "all of them". */
const tradeableBandsRaw = process.env.APTS_TRADEABLE_BANDS;
let tradeableBands = null;
let tradeableBandsSource = 'no band has been cleared to trade (APTS_TRADEABLE_BANDS is not set) — OWNER_RULES 3.13a: a band trades only once its edge survives fees and realistic fills in the replay';
if (tradeableBandsRaw !== undefined && String(tradeableBandsRaw).trim() !== '') {
  let v = null;
  try { v = JSON.parse(tradeableBandsRaw); } catch (e) { v = null; }
  const good = Array.isArray(v) && v.length
    && v.every((b) => Array.isArray(b) && b.length === 2 && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[1] > b[0]);
  if (good) { tradeableBands = v; tradeableBandsSource = 'env APTS_TRADEABLE_BANDS'; }
  else tradeableBandsSource = 'APTS_TRADEABLE_BANDS is set but is not an array of [lo,hi] pairs — it is IGNORED and no band is tradeable';
}

const config = {
  root: ROOT,
  modelVersion: file.modelVersion,

  // Task O — the owner's authority switch. See resolveTradingFlag() above. Frozen: no module may
  // write to it at runtime, so the only way this is true is that the variable was set before the
  // process started.
  trading: Object.freeze({
    enabled: tradingFlag.enabled,
    env: 'APTS_TRADING_ENABLED',
    source: 'process.env only — never config.json, never /home/apts/.env',
    detail: tradingFlag.detail,
    /* TASK AM — OWNER_RULES 3.13a / 3.17.4: WHICH TOKEN AGES MAY BE TRADED, which is a DIFFERENT
     * question from which may be shown.
     *
     *   "A band passing 3.13 may be SHOWN. For TRADING a band must also have its edge survive
     *    fees and realistic fills in the replay (task N, rerun on v2.2)... No band trades on
     *    3.13 alone."  — and 3.17.4 makes 1800–7200 s DISPLAY ONLY in terms.
     *
     * The display set lives in the artifact because it is a property of the model. This is not:
     * it is a property of an ECONOMIC measurement (fees, fills) that has not been made yet. So
     * it is **null by default — no band has been cleared to trade** — and null REFUSES, at the
     * one place a decision becomes a pending fill. It is inert today (trading is off, and
     * `observeOnly` returns before the order path is reached), which is exactly when a
     * fail-closed default should be installed rather than after it is load-bearing.
     * Set `APTS_TRADEABLE_BANDS='[[lo,hi],…]'` when, and only when, the replay has cleared them. */
    bands: tradeableBands,
    bandsEnv: 'APTS_TRADEABLE_BANDS',
    bandsSource: tradeableBandsSource
  }),

  indexer: {
    url: env.INDEXER_MONGO_URL || 'mongodb://127.0.0.1:28017',
    db: env.INDEXER_MONGO_DB || 'rhintel'
  },
  apts: {
    // process.env override exists so tests can run against a throwaway db; the indexer URL/db
    // are deliberately NOT overridable from process.env.
    url: env.APTS_MONGO_URL || env.INDEXER_MONGO_URL || 'mongodb://127.0.0.1:28017',
    db: process.env.APTS_MONGO_DB || env.APTS_MONGO_DB || 'apts'
  },

  /*
   * THE DANGER-ALERT BOT'S OWN DATABASE (owner ruling 3.0.14 item 2) — ANOTHER PROJECT'S DATA,
   * READ ONLY. It sits on the same mongod as the indexer and APTS, and it belongs to
   * /home/arisedev/danger-alerts, which rule 8.3 forbids us to touch. So it is reached through
   * src/db/readonly.js — the one file allowed to open a read-only database — and every mutating
   * method throws there, exactly as it does for the indexer. Not overridable from process.env, for
   * the same reason the indexer is not.
   */
  dangerAlerts: {
    url: env.INDEXER_MONGO_URL || 'mongodb://127.0.0.1:28017',
    db: env.DANGER_ALERTS_MONGO_DB || 'danger_alerts'
  },

  engine: {
    mode: engineMode,
    url: process.env.APTS_ENGINE_URL || (engineMode === 'real' ? file.engine.realUrl : file.engine.mockUrl),
    reconnectMs: file.engine.reconnectMs
  },
  outcome: {
    mode: outcomeMode,
    baseUrl: process.env.APTS_OUTCOME_URL || (outcomeMode === 'real' ? file.outcome.realUrl : file.outcome.mockUrl),
    path: file.outcome.path,
    timeoutMs: file.outcome.timeoutMs
  },

  http: { host: file.http.host, port: Number(process.env.APTS_PORT) || file.http.port },
  // Task R §2 — GET /api/token/:address must read `decimals` and `totalSupply` from the
  // chain rather than default them (OWNER_RULES 6.1). The node URL is the engine's
  // (engine/config.js RPC_URL). Read-only: src/api/chainread.js can only ever eth_call
  // the two constant selectors. Set here, not in config.json, so the deliberate
  // `calibration.minSamples` hold in that file is not disturbed (OWNER_RULES 1.3).
  chain: Object.assign({ url: env.RH_RPC_URL || process.env.APTS_RPC_URL || 'http://127.0.0.1:8547', timeoutMs: 2500 }, file.chain || {}),
  // Task R §2/§8 — how much the on-demand token view reads and how long it is cached.
  // TASK AG — `fateEvents` caps the fate timeline the Token page is sent. The busiest token in
  // `token_fate_events_v3` carries far fewer transitions than this (the ladder only escalates,
  // and rung 0 flips between `alive` and `stale`), so the cap is a safety valve rather than the
  // selector; when it binds, the page shows the EARLIEST rows, because a timeline that starts
  // in the middle is not a timeline.
  tokenView: Object.assign({ trades: 60, cacheMs: 4000, historyS: 1800, fateEvents: 60 }, file.tokenView || {}),
  mock: file.mock,
  fill: file.fill,
  /* TASK AW — `curve` is GONE from this config on purpose. It carried
   * `virtualQuoteUsd 1800 / baseMcapUsd 3200 / source "config_default"`, and every paper fill in
   * the book was priced on it. The contracts say M0 = V and V is per pool (four orders of
   * magnitude apart), so there is no correct single value to put here: V is READ per contract in
   * src/trader/curveparams.js, and a pool whose V cannot be read is REFUSED rather than defaulted
   * (OWNER_RULES 6.1 / 6.7a / 3.30a). Do not reintroduce this key. */
  grading: file.grading,
  calibration: file.calibration,
  limits: file.limits,
  relay: { coalesceForecastMs: process.env.APTS_COALESCE_MS !== undefined ? Number(process.env.APTS_COALESCE_MS) : file.relay.coalesceForecastMs },
  persist: file.persist,
  // Task L group A — how much per-token history /api/state carries on first paint.
  // Task S §3 — `pathsPerToken` is how many of the engine's 220 paths each LISTED token's
  // forecast carries in that snapshot. The full set is one request away, per token, at
  // GET /api/forecast/:token. The default is set here rather than in config.json so the
  // deliberate `calibration.minSamples` hold in that file is not disturbed (OWNER_RULES 1.3).
  state: Object.assign({ historyS: 300, tradesPerToken: 60, forecastPointsPerToken: 60, includePaths: true, pathsPerToken: 40 }, file.state || {}),
  shadow: Object.assign({ windowS: 60 }, file.shadow || {}),
  // Task Y — what the ONE forecast-visibility function is given. See src/forecastvisibility.js.
  // Set here, not in config.json, so the deliberate `calibration.minSamples` line in that file
  // is not disturbed (OWNER_RULES 1.3) — the same reason `state` and `tokenView` live here.
  forecastDisplay: resolveForecastDisplay(file.forecastDisplay)
};

// Never printed, never returned by any route. Compared with timingSafeEqual only.
function adminToken() {
  return env.APTS_ADMIN_TOKEN || '';
}

// Safe view for logs / diagnostics: contains no secret.
function redacted() {
  const c = JSON.parse(JSON.stringify(config));
  c.adminTokenConfigured = Boolean(adminToken());
  return c;
}

module.exports = { config, adminToken, redacted, ROOT };

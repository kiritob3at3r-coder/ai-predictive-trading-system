#!/usr/bin/env node
/** apts-engine entry point. Started by pm2 as `apts-engine` (task E). */
import { Engine } from './engine.js';
import { CONFIG, safeConfigSummary } from '../config.js';
import { lpWhy, serveInert, MODEL_PATH } from './model/v2.js';
import { isReplicaSet } from './db/readonly.js';
import { chainHealthMessage, alertLine, ALERT_S } from './util/freshness.js';

// owner ruling 5 (2026-09-26): heap history for the plateau check on the heartbeat.
const heapHistory = [];
let heapWarned = false;

const log = (...a) => console.log(new Date().toISOString(), ...a);

const engine = new Engine();
const tip = await engine.init();
log('apts-engine starting', JSON.stringify(safeConfigSummary()));
log('indexer tip', JSON.stringify(tip), 'replica set:', await isReplicaSet(), '(false → polling by block, no change streams)');
log('derived collections available:', JSON.stringify(engine.derived.available));
log('forecaster:', engine.model.version, JSON.stringify(engine.model.a.measured_out_of_fold));
log('momentum-only model (OWNER_RULES 3.4, the shadow book\'s "Momentum trader"):',
  engine.momentum.available ? engine.momentum.version + ' ' + JSON.stringify(engine.momentum.a.measured_out_of_fold)
    : 'NOT BUILT — `p_momentum` will be null and the shadow book falls back to the base rate');
log('Shoal path library (OWNER_RULES 4.1, real history, no tilt):',
  engine.history.available
    ? JSON.stringify({ n: engine.history.n, built_at: engine.history.h.built_at,
        ref_block: [engine.history.h.ref_block_lo, engine.history.h.ref_block_hi], mix: engine.history.h.mix })
    : 'NOT BUILT — the Shoal will be honestly EMPTY. Build it with: node /home/apts/analysis/build-history-paths.mjs');
log(`membership: >=1 trade in the last ${CONFIG.ENTER_WINDOW_S}s to enter, ${CONFIG.QUIET_EVICT_S}s with no trade to leave; list capped at ${CONFIG.MAX_WATCHED_TOKENS} by calibrated p`);
log(`listing window (OWNER_RULES 2.2): token_deployed within ${CONFIG.LISTING_MAX_AGE_S}s AND the hype rule — both, not either. ${engine.deployTs.size} tokens in the window at start.`);
/* TASK AJ — OWNER_RULES 3.15.3/3.15.4. The forecast gate is per band and it is READ FROM THE
 * ARTIFACT. Both sets are printed because they are different things and conflating them is the
 * failure 3.13d names: PRODUCED is where the model can compute at all (it keeps 3.5/3.14/3.15.2
 * measurable), SERVED is where a probability may be PUBLISHED (`forecast_bands_s`). */
log(`forecast gate (OWNER_RULES 3.1/3.15.3), READ from ${MODEL_PATH}:`);
log(`  PRODUCED at ages ${JSON.stringify(engine.model.producedBands)} — narrower than the ${CONFIG.LISTING_MAX_AGE_S}s listing window; a listed token outside every band gets NO probability.`);
log(`  SERVED (published) at ages ${JSON.stringify(engine.model.servedBands)} — OWNER_RULES 3.15.4: this set lives in the artifact's forecast_bands_s and nowhere else.`);
if (String(process.env.APTS_FORECAST_MAX_AGE_S || '').trim() !== '') {
  log(`  WARNING: APTS_FORECAST_MAX_AGE_S=${process.env.APTS_FORECAST_MAX_AGE_S} is set in the environment and is IGNORED. `
    + 'It was the single-maximum gate OWNER_RULES 3.15.3 replaced. Unset it so the environment cannot look like it is deciding something it is not.');
}
log('quote-asset set read at runtime (never hardcoded):', JSON.stringify(engine.quotes.stats));
log(`pre-enrichment tail: ${CONFIG.PREENRICH_TAIL ? 'on' : 'off'} — token:null rows resolved from their pool`);
log(`chain freshness (OWNER_RULES 6.17): server clock vs the newest INGESTED block's timestamp, alert above ${ALERT_S}s, `
  + 'checked on every heartbeat and broadcast as `chain_health`. It JOINS the block-delta lag guards and outranks them: '
  + 'no combination of them can report healthy while the data is stale, and a head timestamp that cannot be read is stale, not silent.');
await engine.start();
log(`websocket listening on ws://${CONFIG.WS_HOST}:${CONFIG.WS_PORT}`);

/* TASK AP — one freshness reading IMMEDIATELY, before the first 30 s heartbeat.
 * The trader's /api/health is fail-closed on an absent reading, so a 30 s silence at start-up
 * would be indistinguishable from a real outage — and after an engine restart the page would
 * carry "chain data age unknown" for half a minute for no reason. The reading is real, not a
 * placeholder: if the chain really is stale at start-up, this says so. */
await (async () => {
  const lag0 = await engine.lagReport().catch((e) => ({ error: e && e.message ? e.message : String(e) }));
  const h0 = chainHealthMessage(lag0, Date.now() / 1000);
  const a0 = alertLine(lag0, h0);
  if (a0) log(a0);
  engine.ws.broadcast(h0);
  log('chain freshness at start-up:', JSON.stringify({ data_age_s: h0.data_age_s, head_block: h0.block,
    source: h0.head_ts_source, healthy: h0.healthy }));
})();

setInterval(async () => {
  const cpu = engine.cpuReport();
  // task AH §12 — where the lag actually is, by stage, instead of one number that conflated
  // "the engine is behind" with "the engine is level with an indexer that is behind".
  const lag = await engine.lagReport().catch((e) => ({ error: e && e.message ? e.message : String(e) }));
  /* TASK AP — OWNER_RULES 6.17. THE FRESHNESS ALERT, AND THE MESSAGE THAT CARRIES IT.
   *
   * Two things happen here and they are deliberately separate:
   *
   *  1. THE ALERT. A stale reading gets its OWN log line, prefixed `ALERT`, before the
   *     heartbeat. It is not a field buried in a 4 kB JSON blob — a 37-minute backlog was
   *     already sitting in that blob as `engine_lag_s: 2228` on 2026-09-23 and nobody saw
   *     it, because nothing in the line said anything was wrong. `ALERT` is the same word
   *     the indexer's own gap detector uses, so one grep finds both.
   *
   *  2. THE MESSAGE. `chain_health` is CONTRACT-additive (an unknown `type` is ignored by
   *     both the trader's client and the browser's store, verified by reading both). The
   *     page is TOLD the verdict and the wording rather than recomputing either, which is
   *     why `label` travels with it: OWNER_RULES 3.1's reason, applied to freshness — a
   *     rule written in two places is a rule that eventually disagrees with itself on the
   *     public page.
   */
  /* OWNER_RULES owner ruling 5 (2026-09-26) — HEAP ON THE HEARTBEAT, AND AN ALERT IF IT DOES NOT
   * PLATEAU. The cap was raised 512 -> 1024 MB after the engine was seen at 452 MB against the old
   * one. A cap is not a diagnosis: what matters is whether usage SETTLES. The last 30 heartbeats of
   * heap are kept, and it warns only when the mean rises in EVERY quarter of that window — monotone
   * growth rather than a sawtooth — and by enough to matter. Once, not on every beat. */
  const mu = process.memoryUsage();
  heapHistory.push(mu.heapUsed);
  if (heapHistory.length > 30) heapHistory.shift();
  let heapTrend = null;
  if (heapHistory.length === 30) {
    const q = (i) => heapHistory.slice(i * 7, i * 7 + 7).reduce((x, y) => x + y, 0) / 7;
    const means = [q(0), q(1), q(2), q(3)];
    const monotone = means.every((m, i) => i === 0 || m > means[i - 1]);
    const growthMb = (means[3] - means[0]) / 1048576;
    heapTrend = { monotone, growth_mb: +growthMb.toFixed(1) };
    if (monotone && growthMb > 50 && !heapWarned) {
      heapWarned = true;
      log(`ALERT heap is growing without plateauing: +${growthMb.toFixed(0)} MB across the last 30 `
        + `heartbeats (now ${(mu.heapUsed / 1048576).toFixed(0)} MB of a 1024 MB cap). `
        + `A cap is a backstop, not a fix.`);
    }
    if (!monotone) heapWarned = false;   // it settled; a later genuine climb may warn again
  }
  const health = chainHealthMessage(lag, Date.now() / 1000);
  const alert = alertLine(lag, health);
  if (alert) log(alert);
  engine.ws.broadcast(health);
  log('heartbeat', JSON.stringify({
    list: engine.watch.size, tracked: engine.tokens.size,
    clients: engine.ws.clients, chain: engine.chain.stats,
    ...engine.stats, cpu,
    heap_used_mb: +(mu.heapUsed / 1048576).toFixed(1),
    heap_total_mb: +(mu.heapTotal / 1048576).toFixed(1),
    rss_mb: +(mu.rss / 1048576).toFixed(1),
    heap_trend: heapTrend,
    deploy_window: engine.deployTs.size,
    preenrich_unknown_by_reason: Object.fromEntries(engine.preenrichUnknown),
    tail_lag_s: lag.engine_lag_s,          // unchanged name and meaning, so history stays comparable
    lag,                                   // …and the decomposition beside it
    wallet_prior: engine.walletPrior.available
      ? { ...engine.walletPrior.stats, dirty: engine.walletPrior.dirty.size,
          overlay: engine.walletPrior.overlay.size, observed_to: engine.walletPrior.observedTo }
      : null,
    // TASK AI — the feature budget, measured on the live path rather than hoped for, and how
    // often each feature was really MEASURED rather than imputed to its training median.
    v2_features: engine.featureTimingReport(),
    lp: { rows: engine.stats.lp_rows ?? 0, truncated: engine.stats.lp_truncated ?? 0, why: lpWhy },
    // TASK AK (OWNER_RULES 3.15.2) — how often the fold gate WAITED and how often it gave up.
    // The task asks for both counted and exposed; `timeout` is the count of forecasts that were
    // deliberately NOT produced, which is the number that says what the rule costs.
    lp_wait: engine.lpWaitReport(),
    // OWNER_RULES 3.17.3 (task AM) — features the artifact declares INERT at serve time, so the
    // served condition is the measured one. `forced` is how often the live value was NOT already
    // the measured value; it is expected to be near zero and a rise in it is the news.
    serve_inert: serveInert,
    /* TASK BG / OWNER_RULES 1.13.3 — the completeness of the served-vector record, on the
     * heartbeat, because it is the one number that says whether "what we served" is readable.
     * `computed` is every moment the engine built a feature vector for (blocked ones included);
     * `written` is how many of those reached `apts.served_features`. The two being equal is the
     * claim; a gap is a fact the lead can see rather than infer, which is precisely what was
     * missing when BF's reconstruction had to stand in for the engine and reproduced its own
     * published `p_raw` on 52.30% of moments. */
    served_features: engine.servedFeatures ? engine.servedFeatures.report() : null,
    // OWNER_RULES 6.12 (task AQ) — where the price and market cap on the page came from, for
    // the live list. `priced_from.fee_gt_10` must be 0; `would_have_priced_from` is the same
    // tokens under the old, feeless code, so the two are directly comparable.
    pricing: engine.pricingReport(),
    // OWNER_RULES 3.3 — max |base + Σpoints − p_target| since start-up, unrounded
    invariant_max_err: engine.invariantMaxErr ?? 0,
  }));
}, 30_000);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { log('stopping on', sig); await engine.stop(); process.exit(0); });
}

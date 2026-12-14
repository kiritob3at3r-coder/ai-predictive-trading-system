'use strict';
/**
 * THE BUG, ON PURPOSE — test scaffolding, loaded only by `node --require` from
 * test/forecastvisibility.test.js Part C. Nothing in src/ knows this file exists and no
 * production path can reach it.
 *
 * It replaces the one visibility function with the rule the system actually applied before task
 * Y: trust the `outside_training_range` the ENGINE stamped when the forecast was produced,
 * instead of recomputing the token's age at serve time. That is the fault the owner photographed
 * (grokcat, 3m04s old, 55%): a forecast computed legitimately at 52 s keeps saying
 * `outside_training_range: false` for ever, so it keeps being served as the token ages.
 *
 * Part C runs the ENTIRE Part B assertion set against a trader loaded with this, and requires
 * that run to FAIL. A rule-7 check that passes against the bug is not evidence of anything.
 */
const vis = require('../src/forecastvisibility.js');

vis.forecastVisibility = function inheritedVisibility(input) {
  const inp = input || {};
  const f = inp.forecast || null;
  // inherited, never recomputed — the whole point
  const oor = f && typeof f.outside_training_range === 'boolean' ? f.outside_training_range : null;
  const out = (show, reason) => ({
    show, reason: reason || null,
    label: reason ? (vis.LABELS[reason] || null) : null,
    outside_training_range: oor,
    age_s: null
  });
  if (inp.withhold) return out(false, 'model_update');
  if (!f) return out(false, 'no_forecast');
  if (oor === null) return out(false, 'training_range_unknown');
  if (oor) return out(false, 'outside_training_range');
  return out(true, null);
};

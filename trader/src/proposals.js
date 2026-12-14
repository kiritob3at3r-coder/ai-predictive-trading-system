'use strict';
/**
 * Proposals (task C2.2).
 *
 * A weekly job may PROPOSE exactly one tunable change, backed by a replay over the last 72 h of
 * stored forecasts plus a shadow run. A proposal never changes anything by itself. The ONLY way
 * the live rules move is POST /api/proposals/:id/decision with a valid admin token, and that path
 * calls store.activateVersion(). Locked values (size, bankroll, max entry, exits, paper-only)
 * are in code and cannot be proposed at all — rules.validateTunables() rejects them.
 * test/proposals.test.js proves both halves of that.
 */
const crypto = require('crypto');
const { validateTunables, TUNABLE_KEYS, DEFAULT_TUNABLES, entryGate, effectiveP } = require('./trader/rules');
const apts = require('./db/apts');

const WEEK_MS = 7 * 24 * 3600 * 1000;
const REPLAY_WINDOW_S = 72 * 3600;

class Proposals {
  constructor(opts) {
    this.store = opts.store;
    this.trader = opts.trader;
    this.timer = null;
    this.onShadow = opts.onShadow || null;     // start a rulebook equity series
    this.onDecided = opts.onDecided || null;   // stop it once the proposal is settled
  }

  start() {
    this.timer = setInterval(() => this.weeklyJob().catch(() => {}), WEEK_MS);
    if (this.timer.unref) this.timer.unref();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /** Replay the last 72 h of forecasts against a candidate tunable set, scored on graded calls. */
  async replay(patch) {
    validateTunables(patch);
    const since = Date.now() / 1000 - REPLAY_WINDOW_S;
    const forecasts = await (await apts.col('forecasts')).find({ ts: { $gte: since } }, { sort: { ts: 1 }, limit: 20000 }).toArray();
    const calls = await (await apts.col('calls')).find({ ts: { $gte: since }, graded: true }, { limit: 20000 }).toArray();
    const outcomeByToken = new Map();
    for (const c of calls) if (c.hit === 0 || c.hit === 1) outcomeByToken.set(c.token, c);

    const live = Object.assign({}, DEFAULT_TUNABLES, (this.trader && this.trader.tunables) || {});
    const cand = Object.assign({}, live, patch);

    const score = (tun) => {
      const taken = new Set();
      let n = 0, hits = 0, brier = 0, graded = 0;
      for (const f of forecasts) {
        if (taken.has(f.token)) continue;
        const g = entryGate({
          p_target: f.p_target, naive: f.naive,
          dev_share: f.dev_share === undefined ? 0 : f.dev_share,
          crew_exits: 0, mcap_usd: f.mcap_usd, open_positions: 0
        }, tun);
        if (!g.pass) continue;
        taken.add(f.token);
        n++;
        const o = outcomeByToken.get(f.token);
        if (o) { graded++; hits += o.hit; brier += Math.pow(effectiveP(f.p_target) - o.hit, 2); }
      }
      return { entries: n, graded, hit_rate: graded ? round(hits / graded, 4) : null, brier: graded ? round(brier / graded, 6) : null };
    };

    return {
      window_s: REPLAY_WINDOW_S,
      forecasts_considered: forecasts.length,
      graded_available: outcomeByToken.size,
      live: Object.assign({ tunables: live }, score(live)),
      candidate: Object.assign({ tunables: cand }, score(cand)),
      honest_note: outcomeByToken.size === 0
        ? 'No graded outcomes in the window — the replay compares entry counts only and cannot claim an accuracy change.'
        : null
    };
  }

  /** Create one proposal. It is inert until an admin decides on it. */
  async propose(patch, source) {
    validateTunables(patch);
    const keys = Object.keys(patch);
    if (keys.length !== 1) throw new Error('a proposal may change exactly one tunable');
    const replay = await this.replay(patch);
    const id = 'prop_' + crypto.randomBytes(6).toString('hex');
    const version = 'v' + (Date.now() / 1000 | 0);
    const doc = {
      id, version, created_ts: Date.now() / 1000,
      source: source || 'weekly_job',
      status: 'open',                    // open -> approved | shadow | rejected
      change: patch,
      tunable_keys: TUNABLE_KEYS,
      replay,
      shadow: { enabled: false, started_ts: null, entries: 0 },
      decided_ts: null, decision: null
    };
    await this.store.saveProposal(doc);
    return doc;
  }

  /** The weekly job: one candidate, chosen from the gate knob that the replay likes best. */
  async weeklyJob() {
    const live = Object.assign({}, DEFAULT_TUNABLES, (this.trader && this.trader.tunables) || {});
    const candidates = [
      { gate_p: round(live.gate_p + 0.02, 4) },
      { gate_p: round(Math.max(0.5, live.gate_p - 0.02), 4) },
      { edge_min: round(live.edge_min + 0.02, 4) }
    ];
    let best = null;
    for (const c of candidates) {
      const r = await this.replay(c);
      const b = r.candidate.brier;
      if (b === null) continue;
      if (!best || b < best.brier) best = { patch: c, brier: b };
    }
    if (!best) return null;
    return this.propose(best.patch, 'weekly_job');
  }

  /**
   * Admin decision. Authentication happens in the route (constant-time token compare);
   * this function is only reachable from there.
   */
  async decide(id, decision) {
    if (!['approve', 'shadow', 'reject'].includes(decision)) {
      const e = new Error('decision must be approve, shadow or reject'); e.code = 'BAD_DECISION'; throw e;
    }
    const p = await this.store.getProposal(id);
    if (!p) { const e = new Error('proposal not found'); e.code = 'NOT_FOUND'; throw e; }
    if (p.status !== 'open' && p.status !== 'shadow') { const e = new Error(`proposal already ${p.status}`); e.code = 'ALREADY_DECIDED'; throw e; }

    const now = Date.now() / 1000;
    if (decision === 'reject') {
      Object.assign(p, { status: 'rejected', decision, decided_ts: now });
      await this.store.saveProposal(p);
      if (typeof this.onDecided === 'function') this.onDecided(p);
      return p;
    }
    if (decision === 'shadow') {
      Object.assign(p, { status: 'shadow', decision, decided_ts: now, shadow: { enabled: true, started_ts: now, entries: 0 } });
      await this.store.saveProposal(p);
      // start a rulebook book that trades this proposal's tunables in paper, for the live race
      if (typeof this.onShadow === 'function') this.onShadow(p);
      return p;
    }

    // approve: write a new versions document and make it the active one
    const current = await this.store.activeVersion();
    const tunables = Object.assign({}, DEFAULT_TUNABLES, (current && current.tunables) || {}, p.change);
    validateTunables(p.change);
    const versions = await apts.col('versions');
    await versions.updateOne({ version: p.version }, {
      $set: {
        version: p.version, active: false, created_ts: now, source: 'proposal:' + p.id,
        tunables, from_proposal: p.id, model_version: (current && current.model_version) || null
      }
    }, { upsert: true });
    const activated = await this.store.activateVersion(p.version);
    if (this.trader) this.trader.tunables = Object.assign({}, tunables);
    Object.assign(p, { status: 'approved', decision, decided_ts: now, activated_version: p.version });
    await this.store.saveProposal(p);
    if (typeof this.onDecided === 'function') this.onDecided(p);
    return Object.assign({}, p, { active_version: activated });
  }
}

const round = (x, d) => Math.round(x * Math.pow(10, d)) / Math.pow(10, d);

module.exports = { Proposals, REPLAY_WINDOW_S };

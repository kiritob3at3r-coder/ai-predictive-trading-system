/**
 * Task B's derived collections (CONTRACT §1): crews, crew_launches, follow_edges, token_outcomes.
 *
 * Rule 5: these may not exist yet. Switching to the real collections is a CONFIG flag
 * (APTS_DERIVED_MODE=auto|on|off), never a rewrite. While they are absent the engine runs
 * with empty crews / follow_edges and SAYS SO in every evidence line. Nothing is invented.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../../config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(HERE, '..', '..', 'fixtures');

export class DerivedSource {
  constructor(reader) {
    this.reader = reader;
    this.available = { crews: false, crew_launches: false, follow_edges: false, token_outcomes: false };
    this.mode = CONFIG.DERIVED_MODE;
    this.fixtures = CONFIG.DERIVED_FIXTURES ? loadFixtures() : null;
    this._lastCheck = 0;
  }

  /** Which of task B's collections actually exist right now. */
  async refresh(force = false) {
    if (this.fixtures) {
      for (const k of Object.keys(this.available)) this.available[k] = Boolean(this.fixtures[k]);
      return this.available;
    }
    if (this.mode === 'off') { for (const k of Object.keys(this.available)) this.available[k] = false; return this.available; }
    const now = Date.now();
    if (!force && now - this._lastCheck < CONFIG.DERIVED_RECHECK_MS) return this.available;
    this._lastCheck = now;
    const names = new Set();
    for await (const c of this.reader.db.listCollections({})) names.add(c.name);
    for (const [key, coll] of Object.entries(CONFIG.COLL)) {
      if (this.mode === 'on') { this.available[key] = true; continue; }
      // A collection that exists but is still empty is NOT available: task B creates the
      // collection before it fills it, and an empty crews table must not read as "no crews".
      this.available[key] = names.has(coll) && (await this.reader.c(coll).estimatedDocumentCount()) > 0;
    }
    return this.available;
  }

  /** One line the evidence templates can append when B has not landed yet. */
  missingNote() {
    const missing = Object.entries(this.available).filter(([, v]) => !v).map(([k]) => k);
    return missing.length ? `derived collections not available yet: ${missing.join(', ')}` : null;
  }

  // ------------- crews -------------
  /** Crews that contain any of these wallets. Empty (not fake) when `crews` is absent. */
  async crewsForWallets(wallets, asOf) {
    if (!this.available.crews || !wallets.length) return [];
    if (this.fixtures) return this.fixtures.crews.filter((c) => c.members.some((m) => wallets.includes(m)));
    return this.reader.find(CONFIG.COLL.crews, { members: { $in: wallets } }, asOf, { limit: 50 });
  }

  async crewLaunches(token, asOf) {
    if (!this.available.crew_launches) return [];
    if (this.fixtures) return (this.fixtures.crew_launches || []).filter((c) => c.token === token);
    return this.reader.find(CONFIG.COLL.crew_launches, { token }, asOf, { limit: 100 });
  }

  // ------------- follow_edges -------------
  /** Followers expected to arrive after these leaders. Empty when `follow_edges` is absent. */
  async followersOf(leaders, asOf) {
    if (!this.available.follow_edges || !leaders.length) return [];
    if (this.fixtures) return this.fixtures.follow_edges.filter((e) => leaders.includes(e.leader));
    return this.reader.find(CONFIG.COLL.follow_edges, { leader: { $in: leaders } }, asOf, { limit: 500 });
  }

  // ------------- token_outcomes -------------
  async outcome(token, refBlock, asOf) {
    if (!this.available.token_outcomes) return null;
    if (this.fixtures) return (this.fixtures.token_outcomes || []).find((o) => o.token === token && o.ref_block === refBlock) || null;
    return this.reader.findOne(CONFIG.COLL.token_outcomes, { _id: `${token}:${refBlock}` }, asOf);
  }

  /** Pre-gate moments in a block range, for the backtest. */
  async outcomesInRange(fromBlock, toBlock, refKind = 'pregate', limit = 5000) {
    if (!this.available.token_outcomes) return [];
    if (this.fixtures) {
      return (this.fixtures.token_outcomes || [])
        .filter((o) => o.ref_block > fromBlock && o.ref_block <= toBlock && (!refKind || o.ref_kind === refKind));
    }
    const asOf = { block: toBlock, ts: Number.MAX_SAFE_INTEGER / 4 };
    const f = refKind ? { ref_kind: refKind, ref_block: { $gt: fromBlock } } : { ref_block: { $gt: fromBlock } };
    return this.reader.find(CONFIG.COLL.token_outcomes, f, asOf, { sort: { ref_block: 1 }, limit });
  }

  /** Population priors fitted from crews/outcomes. null when B has not landed — never a made-up number. */
  async populationOutcomeRates() {
    if (!this.available.token_outcomes) return null;
    if (this.fixtures) {
      const rows = this.fixtures.token_outcomes || [];
      if (!rows.length) return null;
      const n = rows.length;
      const c = (o) => rows.filter((r) => r.outcome === o).length / n;
      return { target_first: c('T'), stop_first: c('S'), timeout: c('O'), n };
    }
    const coll = this.reader.c(CONFIG.COLL.token_outcomes);
    const rows = await coll.aggregate([
      { $match: { priced: true } },
      { $group: { _id: '$outcome', n: { $sum: 1 } } },
    ]).toArray();
    const total = rows.reduce((s, r) => s + r.n, 0);
    if (!total) return null;
    const get = (k) => (rows.find((r) => r._id === k)?.n || 0) / total;
    return { target_first: get('T'), stop_first: get('S'), timeout: get('O'), n: total };
  }
}

function loadFixtures() {
  const out = {};
  for (const name of ['crews', 'crew_launches', 'follow_edges', 'token_outcomes']) {
    const f = path.join(FIXTURE_DIR, `${name}.json`);
    if (fs.existsSync(f)) out[name] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  return out;
}

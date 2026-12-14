'use strict';
/**
 * REST API — CONTRACT v1 §3, exactly.
 *
 *   GET  /api/state
 *   GET  /api/forecast/:token             (task S §3 — the full path set for one token)
 *   GET  /api/token/:address              (task R §2/§8 — one token, listed or not, read-only)
 *   GET  /api/calls?limit=&before=
 *   GET  /api/orders?limit=
 *   GET  /api/equity?limit=&since=      (equity series: live, naive shadow, rulebooks)
 *   GET  /api/versions
 *   GET  /api/crews
 *   GET  /api/wallet/:address
 *   POST /api/proposals/:id/decision      body {"decision":"approve"|"shadow"|"reject"}
 *                                         header X-APTS-Admin: <token from /home/apts/.env>
 *
 * Operational extras (additive, not part of the contract): GET /api/health, GET /api/proposals.
 */
const crypto = require('crypto');
const { adminToken, config } = require('../config');
const views = require('./indexerviews');
const vis = require('../forecastvisibility');
const tokenview = require('./tokenview');
const { clientIp } = require('./ratelimit');
const launchpads = require('./launchpads');
const scams = require('./scams');
const wallets = require('./wallets');
const paper = require('./paper');
const odds = require('./odds');
const livefeed = require('./livefeed');
const live = require('./live');
const accuracy2 = require('./accuracy2');
const scams2 = require('./scams2');
const wallets2 = require('./wallets2');
const feedback = require('./feedback');

const ADMIN_HEADER = 'x-apts-admin';

function json(res, status, body, extraHeaders) {
  const s = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store'
  }, extraHeaders || {}));
  res.end(s);
}

/** Constant-time admin check. The token is never echoed, logged or returned. */
function isAdmin(req) {
  const given = req.headers[ADMIN_HEADER];
  const expected = adminToken();
  if (!expected || typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);        // keep the timing flat
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function readBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > maxBytes) { reject(new Error('body too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createRouter(ctx) {
  const { trader, store, hub, engine, grader, calibrator, proposals, restLimiter, startedTs, chainHealth } = ctx;

  return async function route(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const ip = clientIp(req);

    if (!p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });

    const rl = restLimiter.check(ip);
    const rlHeaders = { 'x-ratelimit-limit': String(rl.limit), 'x-ratelimit-remaining': String(rl.remaining) };
    if (!rl.allowed) return json(res, 429, { error: 'rate_limited', limit: rl.limit, retry_after_s: rl.resetS },
      Object.assign({ 'retry-after': String(rl.resetS) }, rlHeaders));

    try {
      if (req.method === 'GET' && p === '/api/state') {
        // ?paths=0 drops forecast.paths from the snapshot. It exists so the payload can be
        // MEASURED both ways (task L group A); the browser always asks for the full state.
        const paths = url.searchParams.get('paths') !== '0';
        /* TASK AJ — OWNER_RULES 3.8. `/api/state` is a PUBLIC surface and it was publishing
         * `forecast_display.training_window_source` as a server file path
         * ("/home/apts/engine/model/v2.json training_window_s") or an environment variable name
         * ("env APTS_FORECAST_MAX_AGE_S"). 3.8: "No internal names on a public surface — not
         * APTS_TRADING_ENABLED, not n=2853, not v1.0-trader. Condition names, sample counts and
         * model versions belong in the admin view." So the internal source is served only to a
         * request carrying a valid X-APTS-Admin header, and the public answer says what kind of
         * thing decided it without naming the file or the variable. */
        return json(res, 200, await ctx.state({ paths, admin: isAdmin(req) }), rlHeaders);
      }

      // Task S §3 — the FULL path set for one token, read-only.
      //
      // `/api/state` carries `config.state.pathsPerToken` paths per listed token so the minis
      // can draw; the page fetches this for the token it is focused on. It reads the trader's
      // in-memory latest forecast and touches nothing — no database write, no engine call, no
      // order path. A token the engine is not currently listing has no forecast here and the
      // answer is an honest 404, never an older one dressed up as current.
      if (req.method === 'GET' && p.startsWith('/api/forecast/')) {
        const raw = decodeURIComponent(p.slice('/api/forecast/'.length)).trim();
        if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return json(res, 400, { error: 'bad_token' }, rlHeaders);
        const f = trader.forecasts.get(raw) || trader.forecasts.get(raw.toLowerCase());
        if (!f) return json(res, 404, { error: 'not_found', token: raw, detail: 'no current forecast for this token' }, rlHeaders);
        // TASK Y — the paths ARE the probability, drawn. This is the same one function
        // /api/state, /api/token and the stream ask; a fourth door to the same number would
        // have made "no probability on any surface" untrue by 220 rows.
        const decision = ctx.visibilityOf ? ctx.visibilityOf(f.token, f) : { show: true, reason: null, label: null };
        if (!decision.show) {
          return json(res, 409, { error: 'forecast_withheld', token: f.token, reason: decision.reason,
            detail: decision.label || 'no forecast is published for this token' }, rlHeaders);
        }
        const { type, v, paths, ...rest } = f;
        const listed = trader.tokens.has(f.token) && trader.tokens.get(f.token).status === 'watch';
        return json(res, 200, {
          v: 1, ts: Date.now() / 1000, token: f.token, sym: f.sym || null, listed,
          forecast: rest,
          paths: paths || null,
          paths_n: paths && Array.isArray(paths.mult) ? paths.mult.length : 0
        }, rlHeaders);
      }

      // Task R §2/§8 — ONE token, listed or not, read-only.
      //
      // The watchlist can only answer for what it is currently listing, and the hype rule
      // evicts a token after 60 s of quiet (OWNER_RULES 2.1). This is how a pasted address
      // opens an untracked token (§2) and how an OPEN Token page keeps its data after the
      // list has moved on (§8). It never lists, admits or revives anything: `listed` is
      // reported straight from the trader's own map, and a forecast is served only from
      // inside the validated training range (OWNER_RULES 3.1). Reads only — the read-only
      // Mongo wrapper plus eth_call on two constant selectors.
      if (req.method === 'GET' && p.startsWith('/api/token/')) {
        const raw = decodeURIComponent(p.slice('/api/token/'.length)).trim();
        try { return json(res, 200, await tokenview.tokenView(raw, trader), rlHeaders); }
        catch (e) {
          if (e.code === 'BAD_ADDRESS') return json(res, 400, { error: 'bad_address', detail: 'address must be 0x + 40 hex' }, rlHeaders);
          throw e;
        }
      }

      if (req.method === 'GET' && p === '/api/calls') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 500);
        const before = url.searchParams.get('before');
        // OWNER_RULES 3.12 — an UNGRADED call carries `said`, which is the probability the
        // withhold exists to keep off the page. Over-fetch and then filter, so asking for 50
        // still yields up to 50 publishable rows instead of 50 rows of which most vanish.
        const rows = await store.recentCalls(withheld() ? Math.min(limit * 8, 500) : limit,
          before ? Number(before) : null);
        return json(res, 200, { calls: publicCalls(rows).slice(0, limit),
          limit, before: before ? Number(before) : null }, rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/orders') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 500);
        return json(res, 200, { orders: (await store.recentOrders(limit)).map(orderView), limit }, rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/equity') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 2000, 20000);
        const since = url.searchParams.get('since');
        const e = await ctx.equity(limit, since ? Number(since) : null);
        return json(res, 200, e, rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/versions') {
        const versions = await store.allVersions();
        const active = versions.find((v) => v.active) || null;
        return json(res, 200, {
          active_version: active ? active.version : null,
          model_version: config.modelVersion,
          tunables: active ? active.tunables : null,
          locked: require('../trader/rules').LOCKED,
          versions: versions.map(({ _id, ...v }) => v),
          proposals: (await store.listProposals(20)).map(proposalView)
        }, rlHeaders);
      }

      /* PG-6, the Launchpads page (apts-v2-rulings-R2b.md, OWNER_RULES 1.30).
       * Read routes are public like every other review view. The write route is protected by the
       * OWNER SECRET from a file outside the repository - not by the admin token, and the secret is
       * never echoed, logged or returned. */
      if (req.method === 'GET' && p === '/api/launchpads') {
        return json(res, 200, await launchpads.list(), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/launchpads/recompute') {
        return json(res, 200, await launchpads.recomputeStatus(), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/launchpads/search') {
        return json(res, 200, await launchpads.search(url.searchParams.get('address') || ''), rlHeaders);
      }
      if (req.method === 'GET' && p.startsWith('/api/launchpads/')) {
        const addr = decodeURIComponent(p.slice('/api/launchpads/'.length));
        return json(res, 200, await launchpads.detail(addr), rlHeaders);
      }
      if (req.method === 'POST' && p === '/api/launchpads/decision') {
        // The SECRET is checked before the body is even parsed, so an unauthenticated caller cannot
        // probe the JSON parser and always gets the same 401.
        if (!launchpads.secretOk(req.headers['x-owner-secret'])) return json(res, 401, { error: 'owner_secret_required' }, rlHeaders);
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'bad_json' }, rlHeaders); }
        const r = await launchpads.decide(body);
        return json(res, r.status, r.body, rlHeaders);
      }
      /* Does the page have an owner secret configured at all? It answers yes/no and NEVER the secret. */
      if (req.method === 'GET' && p === '/api/launchpads-owner-configured') {
        return json(res, 200, { configured: launchpads.secretOk(require('fs').existsSync(launchpads.SECRET_FILE)
          ? require('fs').readFileSync(launchpads.SECRET_FILE, 'utf8').trim() : '') }, rlHeaders);
      }

      /* PG-5, the Scams page (R3 ruling Section 7). Same shape as the Launchpads routes above and
       * the SAME owner secret file (7.2): read routes public, the verdict route behind the secret,
       * checked before the body is parsed. */
      if (req.method === 'GET' && p === '/api/scams') {
        return json(res, 200, await scams.list({ limit: url.searchParams.get('limit'),
          order: url.searchParams.get('order'), type: url.searchParams.get('type') }), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/scams/sample') {
        return json(res, 200, await scams.reviewSample({ seed: url.searchParams.get('seed') }), rlHeaders);
      }
      if (req.method === 'POST' && p === '/api/scams/verdict') {
        if (!scams.secretOk(req.headers['x-owner-secret'])) return json(res, 401, { error: 'owner_secret_required' }, rlHeaders);
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'bad_json' }, rlHeaders); }
        const r = await scams.verdict(body);
        return json(res, r.status, r.body, rlHeaders);
      }

      /* PG-1 and PG-2, the Wallets pages (R4 Section 4). Same shape and the SAME owner secret file
       * as the Launchpads and Scams routes: reads public, the verdict route behind the secret,
       * checked before the body is parsed. */
      /* Phase 2 Section 8.1: the experimental paper trader's picks and results. Research only -
       * the payload carries its own "experimental, paper" label and its own disclaimer, so the
       * numbers cannot be read without them. */
      /* Ruling 3.0 section 2: the historical odds. It computes nothing - the worker beside the
       * history pass does, with the same code the history was measured with. */
      /* Ruling 3.0 section 7.1: the feedback box. The only endpoint here that takes a write from
       * an unauthenticated reader, so it stores the message, the page, the token and the time and
       * nothing else - no address, no browser, no identifier of the person sending it. */
      if (req.method === 'POST' && p === '/api/feedback') {
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch { return json(res, 400, { ok: false, why: 'that was not readable' }, rlHeaders); }
        return json(res, 200, await feedback.submit(body), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/feedback') {
        /* the same secret file every other owner surface uses (1.4) */
        if (!scams.secretOk(req.headers['x-owner-secret'])) {
          return json(res, 401, { error: 'owner_secret_required' }, rlHeaders);
        }
        return json(res, 200, await feedback.list({ limit: url.searchParams.get('limit') }), rlHeaders);
      }
      /* Ruling 3.0 section 5: wallets ranked on what they made trading tokens they did not launch. */
      if (req.method === 'GET' && p === '/api/wallets2') {
        return json(res, 200, await wallets2.view({
          limit: url.searchParams.get('limit'),
          hideInactive: url.searchParams.get('hide_inactive') === '1',
          hideBots: url.searchParams.get('hide_bots') === '1',
          hideDevLinked: url.searchParams.get('hide_dev_linked') === '1',
        }), rlHeaders);
      }
      /* Ruling 3.0 section 4: the scams page, and its search box. */
      if (req.method === 'GET' && p === '/api/scams2') {
        return json(res, 200, await scams2.view({ limit: url.searchParams.get('limit') }), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/scamcheck') {
        return json(res, 200, await scams2.check({ token: url.searchParams.get('token') }), rlHeaders);
      }
      /* Ruling 3.0 section 3: does "30%" mean 30%? Graded readings only. */
      if (req.method === 'GET' && p === '/api/accuracy2') {
        return json(res, 200, await accuracy2.view({ limit: url.searchParams.get('limit') }), rlHeaders);
      }
      /*
       * Ruling 3.2 §9.1 — everything the Live cockpit at /live-next draws, in ONE response, polled
       * every two seconds. One endpoint rather than several because the limiter allows 60 requests a
       * minute per IP and a two-second poll of one endpoint is 30 of them. §9.1 says to check with
       * the owner before adding anything new to the server, so this is called out for approval in
       * the §10.6 report; it is read-only and changes no existing route.
       */
      if (req.method === 'GET' && p === '/api/live') {
        return json(res, 200, await live.view({
          focus: url.searchParams.get('focus'), arm: url.searchParams.get('arm'),
        }), rlHeaders);
      }
      /* ruling 3.1 §3.2 — everything the Live page shows, in one request */
      if (req.method === 'GET' && p === '/api/livefeed') {
        return json(res, 200, await livefeed.view({ limit: url.searchParams.get('limit') }), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/odds') {
        return json(res, 200, await odds.view({
          token: url.searchParams.get('token'), limit: url.searchParams.get('limit'),
        }), rlHeaders);
      }
      if (req.method === 'GET' && p === '/api/paper') {
        return json(res, 200, await paper.view({ limit: url.searchParams.get('limit') }), rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/wallets') {
        return json(res, 200, await wallets.list({ limit: url.searchParams.get('limit') }), rlHeaders);
      }
      if (req.method === 'POST' && p === '/api/wallets/verdict') {
        if (!wallets.secretOk(req.headers['x-owner-secret'])) return json(res, 401, { error: 'owner_secret_required' }, rlHeaders);
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'bad_json' }, rlHeaders); }
        const r = await wallets.verdict(body);
        return json(res, r.status, r.body, rlHeaders);
      }
      if (req.method === 'GET' && p.startsWith('/api/wallets/')) {
        const addr = decodeURIComponent(p.slice('/api/wallets/'.length));
        return json(res, 200, await wallets.detail(addr, { filter: url.searchParams.get('filter') }), rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/crews') {
        return json(res, 200, await views.crews(url.searchParams.get('limit'), url.searchParams.get('crew')), rlHeaders);
      }

      if (req.method === 'GET' && p.startsWith('/api/wallet/')) {
        const address = decodeURIComponent(p.slice('/api/wallet/'.length));
        try { return json(res, 200, await views.wallet(address), rlHeaders); }
        catch (e) { if (e.code === 'BAD_ADDRESS') return json(res, 400, { error: 'bad_address' }, rlHeaders); throw e; }
      }

      if (req.method === 'GET' && p === '/api/proposals') {
        return json(res, 200, { proposals: (await store.listProposals(50)).map(proposalView) }, rlHeaders);
      }

      if (req.method === 'GET' && p === '/api/health') {
        /* TASK AP — OWNER_RULES 6.17: "A LAGGING NODE MUST NOT READ AS HEALTHY."
         *
         * `ok` was the literal `true`. It was true while the chain data behind this service
         * was 2,228 seconds old (2026-09-23T23:22Z–2026-09-24T00:10Z, recorded in the engine's
         * own heartbeats), because nothing it reported was measured against a clock — every
         * lag number on this system is a delta between two stages that can be stale together.
         *
         * `ok` is now a CONJUNCTION, and the freshness term can veto it on its own. Silence
         * from the engine is not consent: src/chainhealth.js reports an absent or aged-out
         * reading as UNKNOWN, and unknown makes this false. That is the guard REFUSING
         * something concrete — a health endpoint declining to say ok — rather than logging a
         * condition (REPORTING_RULES 7).
         */
        const chain = chainHealth ? chainHealth.current(Math.floor(Date.now() / 1000)) : {
          stale: true, unknown: true, healthy: false, data_age_s: null, label: 'chain data age unknown',
          why: 'this process was built without a chain-freshness reader — unknown is not healthy',
        };
        /* The STATUS CODE stays 200 deliberately, and this is a judgement the owner may want
         * to reverse. A 503 is the conventional answer and it is one word away — but this
         * server's public page is proxied by a plain `proxy_pass` with no health probe
         * (deploy/nginx/ai.reaktor.fun.conf, VERIFIED), and an unknown monitor that pulls a
         * service out of rotation on a non-200 would turn a freshness WARNING into an outage
         * for the reader. The refusal is carried by `ok`, which is the field this endpoint's
         * only in-repo consumer reads. Flip the code here if the owner wants the stronger
         * signal. */
        return json(res, 200, {
          ok: chain.healthy === true,
          // NAMED, so "why is it not ok" is answerable from the response instead of the logs.
          not_ok_because: chain.healthy === true ? null : (chain.why || 'chain data is stale'),
          chain,
          service: 'apts-trader', model_version: config.modelVersion,
          uptime_s: Math.round(Date.now() / 1000 - startedTs),
          engine: { mode: config.engine.mode, url: config.engine.url, connected: engine.connected, messages: engine.stats.messages, by_type: engine.stats.byType },
          outcome: { mode: config.outcome.mode, base_url: config.outcome.baseUrl, stats: grader.stats },
          calibration: calibrator.stats,
          ws_clients: hub.count(),
          mode: ctx.trader.modeInfo(),
          books: [ctx.trader, ctx.shadow].filter(Boolean).map((b) => ({
            variant: b.variant, decides_on: b.decidesOn, rank_matched: Boolean(b.rankMatched),
            entry_decisions: b.entryIntents, entries: b.entriesQueued,
            equity: b.bankroll.equity, trades: b.bankroll.trades, started_ts: b.bankroll.started_ts,
            match: b.matchStats ? b.matchStats() : null
          })).concat([...(ctx.rulebooks || new Map()).values()].map((r) => ({
            variant: r.trader.variant, decides_on: r.trader.decidesOn,
            equity: r.trader.bankroll.equity, trades: r.trader.bankroll.trades,
            started_ts: r.trader.bankroll.started_ts
          }))),
          relay: {
            coalesce_forecast_ms: ctx.forecastRelay ? ctx.forecastRelay.intervalMs : null,
            forecasts: ctx.forecastRelay ? ctx.forecastRelay.stats : null,
            throughput: hub.throughput()
          },
          paper_only: true
        }, rlHeaders);
      }

      // ---------------- admin-only ----------------
      const m = p.match(/^\/api\/proposals\/([^/]+)\/decision$/);
      if (m) {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, rlHeaders);
        if (!isAdmin(req)) return json(res, 403, { error: 'forbidden', detail: 'a valid X-APTS-Admin header is required' }, rlHeaders);
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return json(res, 400, { error: 'bad_json' }, rlHeaders); }
        try {
          const out = await proposals.decide(decodeURIComponent(m[1]), body.decision);
          return json(res, 200, { ok: true, proposal: proposalView(out) }, rlHeaders);
        } catch (e) {
          const status = e.code === 'NOT_FOUND' ? 404 : e.code === 'ALREADY_DECIDED' ? 409 : 400;
          return json(res, status, { error: e.code || 'bad_request', detail: e.message }, rlHeaders);
        }
      }

      return json(res, 404, { error: 'not_found' }, rlHeaders);
    } catch (e) {
      return json(res, 500, { error: 'internal', detail: String(e && e.message || e) });
    }
  };
}

// ---- contract-shaped projections (extra fields are additive; contract fields always present) ----

/** The one switch, read the same way every surface reads it. */
function withheld() { return Boolean(config.forecastDisplay && config.forecastDisplay.withhold); }

/**
 * OWNER_RULES 3.12 — the public projection of a list of calls.
 *
 * ONE function, used by `/api/calls`, by `/api/state.calls` and by the stream, for the same
 * reason `forecastVisibility` is one function: three surfaces deciding this separately is three
 * chances for one of them to publish `said` on a claim nobody has resolved yet.
 */
function publicCalls(rows) {
  const out = [];
  for (const c of rows || []) {
    const d = vis.callVisibility({ call: c, withhold: withheld() });
    if (!d.show) continue;
    out.push(callView(c, d));
  }
  return out;
}

function callView(c, decision) {
  const d = decision || vis.callVisibility({ call: c, withhold: withheld() });
  const out = {
    id: c.id, token: c.token, sym: c.sym, ts: c.ts, said: c.said, naive: c.naive,
    out: c.out, would: c.would === undefined ? null : c.would,
    pnl_usd: c.pnl_usd === undefined ? null : c.pnl_usd,
    graded: Boolean(c.graded), hit: c.hit === undefined ? null : c.hit,
    ref_block: c.ref_block === undefined ? null : c.ref_block,
    model_version: c.model_version || null
  };
  // OWNER_RULES 3.11 — the FORECASTER's version, beside the trader's. Additive; null on rows
  // written before the field existed.
  out.engine_model_version = c.engine_model_version || null;
  // OWNER_RULES 3.12 — "internal model (not published)". Present only while the withhold is on.
  if (d.label) out.model_note = d.label;
  return out;
}
function orderView(o) {
  return {
    token: o.token, sym: o.sym, side: o.side, quote_usd: o.quote_usd, fill_usd: o.fill_usd,
    slippage: o.slippage, blocks: o.blocks, said: o.said,
    result: o.result === undefined ? null : o.result,
    pnl_usd: o.pnl_usd === undefined ? null : o.pnl_usd,
    ts: o.ts, fee_usd: o.fee_usd, fee_assumed: o.fee_assumed, fee_source: o.fee_source,
    replayed_swaps: o.replayed_swaps, swap_source: o.swap_source, curve_source: o.curve_source,
    model_version: o.model_version || null
  };
}
function proposalView(p) {
  if (!p) return null;
  const { _id, ...rest } = p;
  return rest;
}

module.exports = { createRouter, isAdmin, json, callView, publicCalls, orderView, proposalView, ADMIN_HEADER };

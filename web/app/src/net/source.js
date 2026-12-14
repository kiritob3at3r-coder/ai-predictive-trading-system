// Where the data comes from. Three sources, one interface, chosen by config:
//   live     GET /api/state then wss://<host>/ws   (CONTRACT §3)
//   mock     the design's engine, emitting the same messages (?mock=1)
//   fixture  a recorded /api/state + WS stream     (?fixture=1)
// Nothing above this file knows which one is in use.
import { CONFIG, wsUrl } from '../config.js';
import { S, applyMsg, applyState, applyEquity, setConn, pickProposal, applyTokenView, isAddress } from '../store.js';
import * as mock from '../mock/engine.js';

let stopMock = null;
let ws = null, retry = 0, retryTimer = null, pollTimer = null, closed = false;

export const isMock = () => CONFIG.MOCK;
export const isFixture = () => CONFIG.FIXTURE;

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(url + ' → HTTP ' + r.status);
  return r.json();
}

// GET on the REST API. Mock and fixture answer from their own data.
let fixtureWallets = null;
export async function apiGet(path) {
  if (CONFIG.MOCK) return mock.rest(path);
  if (CONFIG.FIXTURE) {
    // wallet records live in one recorded map, so a fixture run never fires a
    // request that cannot be served
    if (path.startsWith('/wallet/')) {
      if (fixtureWallets === null) {
        try { fixtureWallets = await getJson(CONFIG.FIXTURE_DIR + '/wallets.json'); } catch (e) { fixtureWallets = {}; }
      }
      return fixtureWallets[path.slice('/wallet/'.length).toLowerCase()] || null;
    }
    const name = path.replace(/^\//, '').split('?')[0].replace(/\//g, '_') || 'state';
    try { return await getJson(CONFIG.FIXTURE_DIR + '/' + name + '.json'); } catch (e) { return null; }
  }
  try { return await getJson(CONFIG.API_BASE + path); } catch (e) { return null; }
}

// POST /api/proposals/:id/decision needs the admin token from the owner's .env.
// It is never bundled; paste it once and it lives in this browser only.
export async function apiPost(path, body) {
  if (CONFIG.MOCK || CONFIG.FIXTURE) return { ok: true, mock: true };
  let token = '';
  try { token = localStorage.getItem('apts-admin') || ''; } catch (e) {}
  const r = await fetch(CONFIG.API_BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-APTS-Admin': token },
    body: JSON.stringify(body || {})
  });
  return { ok: r.ok, status: r.status };
}

/**
 * GET /api/state.
 *
 * `withPaths` is false for the keep-alive poll that runs while the socket is down.
 * Task L group A put the latest `forecast.paths` into the snapshot so the hero and the
 * watchlist minis have something to draw on first paint — measured, that is 862 kB of a
 * 1.24 MB payload (231 kB of 25 kB… compressed: 231 kB against 89 kB without). The page
 * already has those paths by the time it is polling, and every live forecast on the
 * socket replaces them, so the poll asks for the snapshot without them.
 */
async function firstPaint(withPaths = true) {
  const path = '/state' + (withPaths ? '' : '?paths=0');
  const st = CONFIG.FIXTURE ? await apiGet('/state') : await getJson(CONFIG.API_BASE + path);
  if (st) applyState(st);
  return !!st;
}

function scheduleRetry(why) {
  if (closed) return;
  const c = CONFIG.RECONNECT;
  const base = Math.min(c.maxDelayMs, c.firstDelayMs * Math.pow(c.factor, retry));
  const wait = base * (1 + (Math.random() * 2 - 1) * c.jitter);
  retry++;
  setConn('reconnecting', why || '');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(openSocket, wait);
  // keep the numbers moving from REST while the socket is down
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { firstPaint(false).catch(() => {}); }, CONFIG.POLL_MS);
}

function openSocket() {
  if (closed) return;
  let sock;
  try { sock = new WebSocket(wsUrl()); } catch (e) { scheduleRetry('socket refused'); return; }
  ws = sock;
  sock.onopen = () => { retry = 0; clearInterval(pollTimer); setConn('live'); };
  sock.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    if (Array.isArray(data)) data.forEach(applyMsg); else applyMsg(data);
  };
  sock.onclose = () => { if (ws === sock) scheduleRetry('stream dropped'); };
  sock.onerror = () => { try { sock.close(); } catch (e) {} };
}

// Replay a recorded stream file at its own pace (for ?fixture=1).
async function playFixtureStream() {
  let frames = null;
  try { frames = await getJson(CONFIG.FIXTURE_DIR + '/stream.json'); } catch (e) { return; }
  if (!Array.isArray(frames) || !frames.length) return;
  setConn('fixture');
  let i = 0;
  const tick = () => {
    if (closed) return;
    const f = frames[i % frames.length];
    (Array.isArray(f.messages) ? f.messages : [f]).forEach(applyMsg);
    i++;
    setTimeout(tick, Math.max(60, (f.after_ms || 250)));
  };
  tick();
}

export function start() {
  closed = false;
  if (CONFIG.MOCK) {
    setConn('mock');
    stopMock = mock.start(applyMsg);
    return;
  }
  if (CONFIG.FIXTURE) {
    firstPaint().catch(() => {}).then(playFixtureStream);
    return;
  }
  setConn('connecting');
  firstPaint()
    .then(() => openSocket())
    .catch((e) => { scheduleRetry('no /api/state'); openSocketLater(); });
}
function openSocketLater() { setTimeout(() => { if (!ws) openSocket(); }, 500); }

export function stop() {
  closed = true;
  clearTimeout(retryTimer); clearInterval(pollTimer); clearInterval(sideTimer);
  if (stopMock) stopMock();
  if (ws) { try { ws.close(); } catch (e) {} ws = null; }
}

// Anything the dashboard needs that is not on the socket. Shapes verified against a
// running apts-trader (see status/D2.md), not assumed:
//   GET /api/crews     -> { available, crews:[<CONTRACT §1 crews doc>], note? }
//   GET /api/versions  -> { active_version, model_version, tunables, locked, versions:[], proposals:[] }
//   GET /api/proposals -> { proposals:[] }
//   GET /api/equity    -> { started_ts, live:{series}, naive_shadow:{series}, rulebooks:[] }
export async function loadSideData() {
  const crews = await apiGet('/crews');
  if (crews) {
    S.crews = Array.isArray(crews.crews) ? crews.crews : (Array.isArray(crews) ? crews : null);
    S.crewsNote = crews.note || null;
    // the crews matrix has no endpoint of its own today; it draws only if one appears
    S.crewLaunches = crews.crew_launches || null;
    S.launchOutcomes = crews.launch_outcomes || null;
  }
  const versions = await apiGet('/versions');
  if (versions) {
    S.versions = Array.isArray(versions.versions) ? versions.versions : (Array.isArray(versions) ? versions : null);
    if (versions.active_version) S.activeVersion = versions.active_version;
    if (versions.tunables) S.tunables = versions.tunables;
    // the design's equity chart marks the starting bankroll; it is a locked rule, not a guess
    if (versions.locked && typeof versions.locked.bankroll_start_usd === 'number') S.equityStart = versions.locked.bankroll_start_usd;
    if (Array.isArray(versions.proposals) && versions.proposals.length) S.proposal = pickProposal(versions.proposals);
  }
  // GET /api/proposals is the real endpoint; it wins over the copy in /api/versions.
  const props = await apiGet('/proposals');
  if (props && Array.isArray(props.proposals)) S.proposal = pickProposal(props.proposals);
  await loadEquity();
  S.rev++;
}

// The equity books. `bankroll` messages extend the live line between refreshes; the
// naive and rulebook lines only change here, so they are re-read on a slow timer.
export async function loadEquity() {
  const e = await apiGet('/equity');
  if (e) applyEquity(e);
}
let sideTimer = null;
/**
 * The FULL path set for the token the page is focused on — task S §3's
 * `GET /api/forecast/:token`.
 *
 * `/api/state` carries only `pathsPerToken` (40) paths per listed token so the snapshot stays
 * small, but OWNER_RULES 4.2.5 wants ~120 lines in the Shoal. So the page asks for the full
 * set for the ONE token it is showing, and only when that token's forecast has changed.
 * Nothing is synthesised: if the request fails, 404s, or the answer carries no more paths than
 * the snapshot already has, the Shoal keeps drawing the 40 it has.
 */
let fullPathsFor = null;
export async function loadFocusPaths(addr, fcId) {
  if (!addr || CONFIG.MOCK || CONFIG.FIXTURE) return;
  const key = addr + ':' + (fcId || '');
  if (fullPathsFor === key) return;
  fullPathsFor = key;
  const r = await apiGet('/forecast/' + addr);
  const t = S.byAddr.get(addr);
  if (!r || !r.paths || !Array.isArray(r.paths.mult) || !t || !t.fc) return;
  if (t.fc.id !== fcId) return;                       // a newer forecast landed meanwhile
  const have = Array.isArray(t.fc.paths && t.fc.paths.mult) ? t.fc.paths.mult.length : 0;
  if (r.paths.mult.length <= have) return;
  t.fc = Object.assign({}, t.fc, { paths: r.paths });
}

export function startSideRefresh(ms = 60000) {
  clearInterval(sideTimer);
  sideTimer = setInterval(() => { loadSideData().catch(() => {}); }, ms);
}

export async function loadWallet(address) {
  if (!address) return null;
  if (S.wallets.has(address)) return S.wallets.get(address);
  S.wallets.set(address, null);           // do not ask twice
  const r = await apiGet('/wallet/' + address);
  const w = r ? (r.wallet || r) : null;
  S.wallets.set(address, w && (w.address || w.score || w.tier !== undefined) ? w : null);
  S.rev++;
  return S.wallets.get(address);
}

/**
 * GET /api/token/:address — task R §2 and §8.
 *
 * ONE token, listed or not, read-only. It is how a pasted address opens an untracked token
 * and how an open (pinned) Token page keeps its market cap, its fate and — the point of
 * OWNER_RULES 2.6 — its TRADE HISTORY, after the 60 s quiet rule has taken it off the list
 * and the socket has therefore stopped forwarding its trades.
 *
 * It never lists or revives anything, and it carries a forecast only when the backend
 * already had one inside the validated training range. A failure leaves the page exactly as
 * it was and records that the read failed; it never blanks a token and never fills a gap.
 */
export async function loadTokenView(addr) {
  if (!isAddress(addr)) return null;
  if (CONFIG.MOCK || CONFIG.FIXTURE) return null;
  const r = await apiGet('/token/' + addr);
  if (!r || !r.token) { S.pinError = 'unreachable'; S.rev++; return null; }
  applyTokenView(r);
  return r;
}

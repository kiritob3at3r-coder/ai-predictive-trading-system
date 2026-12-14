// APTS web — configuration.
//
// THE ONLY PLACE IN THIS APP WHERE A URL IS WRITTEN.
// Nothing else may contain a literal http(s):// address. Build every outbound
// link with src/links.js, which reads the templates below.
//
// Placeholders: {addr} = a token or wallet address, {hash} = a transaction hash.

const qs = new URLSearchParams(location.search);
const bool = (name, dflt) => {
  const v = qs.get(name);
  if (v === null) return dflt;
  return v !== '0' && v !== 'false' && v !== 'off';
};

export const CONFIG = {
  // ---- data source -------------------------------------------------------
  // ?mock=1 replays the approved design's own engine as CONTRACT v1 messages.
  // Default is live: GET /api/state for first paint, then the WebSocket.
  MOCK: bool('mock', false),
  API_BASE: '/api',
  WS_PATH: '/ws',
  // ?fixture=1 loads fixtures/state.json + fixtures/stream.json instead of the
  // network, to prove the live code path before the trader API exists.
  FIXTURE: bool('fixture', false),
  FIXTURE_DIR: 'fixtures',

  RECONNECT: { firstDelayMs: 800, maxDelayMs: 20000, factor: 1.8, jitter: 0.25 },
  POLL_MS: 15000,          // /api/state refresh while the socket is down

  // ---- outbound links ----------------------------------------------------
  // Flip `enabled` here and nowhere else. Query overrides (?explorer=0, ?gmgn=1,
  // ?gmgnaddr=1) exist so task E can check a template without a rebuild.
  LINKS: {
    explorer: {
      // VERIFIED 2026-09-22 by the owner's own browser, against real chain-4663 data:
      //   token   0x83a49b808f8d5e02cb2931cd2352988f498e5ba3 (Agrippa)
      //   address 0xf9d33da08b05e3a78b878ebbedc50485d6e49374
      //   tx      0x6ab733347a37df4a7d2ac2b0041d4cb4c4c6c2d88012d17f61e2538bc44a7436
      // This server cannot check them: robin.etherscan.io and gmgn.ai both answer a
      // Cloudflare 403 to this box, by curl and by headless Chrome alike. Do not add a
      // link-checker that runs here — it would report false failures. (status/D.md)
      name: 'RobinScan',
      enabled: bool('explorer', true),
      token: 'https://robin.etherscan.io/token/{addr}',
      address: 'https://robin.etherscan.io/address/{addr}',
      tx: 'https://robin.etherscan.io/tx/{hash}'
    },
    gmgn: {
      name: 'GMGN',
      // GMGN_TOKEN: VERIFIED 2026-09-22 in the owner's browser on Agrippa.
      // gmgn covers Robinhood Chain (4663) for both tokens and addresses.
      enabled: bool('gmgn', true),
      token: 'https://gmgn.ai/robinhood/token/{addr}',
      // GMGN_ADDR: VERIFIED 2026-09-22 — the owner opened it in their own browser
      // against wallet 0xf9d33da08b05e3a78b878ebbedc50485d6e49374 and it rendered.
      // Default ON. ?gmgnaddr=0 turns it off again without a rebuild.
      addressEnabled: bool('gmgnaddr', true),
      address: 'https://gmgn.ai/robinhood/address/{addr}'
    }
  },

  // ---- presentation ------------------------------------------------------
  EMPTY: '—',                                   // honest empty state, never a number
  WAITING: 'Waiting for the first forecast',
  MINI_PATHS: 40,                               // paths sampled per watchlist mini
  TRADER_RULES: { buyAt: 0.65, edge: 0.10 }     // drawn as the 65% gate line only
};

export const wsUrl = () =>
  (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + CONFIG.WS_PATH;

export default CONFIG;

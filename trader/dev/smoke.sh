#!/usr/bin/env bash
# One re-runnable end-to-end smoke test: starts the mock engine and apts-trader on the real
# port (127.0.0.1:7812), waits for a contract-shaped /api/state, prints it, and stops both.
# Writes only to the throwaway database apts_smoke. Starts nothing under pm2.
set -u
cd "$(dirname "$0")/.."
LOG=${LOG_DIR:-/tmp}/apts-smoke.$$

# If C1's real engine already holds 7811, run the mock on a spare port instead of fighting it.
free() { ! ss -ltn 2>/dev/null | grep -q "127.0.0.1:$1 "; }
EPORT=7811; OPORT=7920
free $EPORT || EPORT=7911
free $OPORT || OPORT=7920

MOCK_SPEED=${MOCK_SPEED:-20} MOCK_ENGINE_PORT=$EPORT MOCK_OUTCOME_PORT=$OPORT \
  node dev/mock-engine.js >"$LOG.engine" 2>&1 & ENGINE=$!
sleep 2
APTS_MONGO_DB=${APTS_MONGO_DB:-apts_smoke} \
  APTS_ENGINE_URL="ws://127.0.0.1:$EPORT" APTS_OUTCOME_URL="http://127.0.0.1:$OPORT" \
  node src/index.js >"$LOG.trader" 2>&1 & TRADER=$!
cleanup() { kill "$TRADER" "$ENGINE" 2>/dev/null; wait "$TRADER" "$ENGINE" 2>/dev/null; }
trap cleanup EXIT

for i in $(seq 1 40); do
  BODY=$(curl -s --max-time 2 http://127.0.0.1:7812/api/state || true)
  if [ -n "$BODY" ] && [ "$(printf '%s' "$BODY" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const s=JSON.parse(d);process.stdout.write(String(s.tokens&&s.tokens.length>0))}catch(e){process.stdout.write("false")}})')" = "true" ]; then
    printf '%s' "$BODY" | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
  const s=JSON.parse(d);
  const need=["tokens","forecasts","positions","bankroll","accuracy","feed","funnel"];
  const missing=need.filter(k=>!(k in s));
  console.log("GET /api/state 200 ·",
    "keys", missing.length?("MISSING "+missing.join(",")):"all present",
    "· tokens", s.tokens.length,
    "· forecasts", Object.keys(s.forecasts).length,
    "· positions", s.positions.length,
    "· bankroll.equity", s.bankroll.equity,
    "· accuracy.bins", s.accuracy.bins.length,
    "· engine.mode", s.engine.mode);
  process.exit(missing.length?1:0);
})'
    exit $?
  fi
  sleep 1
done
echo "SMOKE FAILED — /api/state never returned a token. Logs: $LOG.engine $LOG.trader"
exit 1

#!/usr/bin/env bash
# Shows the rank-matched naive shadow book taking the model's entry count, live, against the mock
# engine. Starts its own mock engine + apts-trader on SPARE ports (7971/7972/7981) and a throwaway
# database, prints the counts from /api/health, then stops both by their exact PIDs. It never
# touches 127.0.0.1:7812, never touches pm2, and never touches the apts database.
#
#   ./dev/shadow-demo.sh          live book observe-only (production's mode): decisions vs entries
#   SEED=1 ./dev/shadow-demo.sh   seeds 600 graded calls first, so the live book trades too and
#                                 BOTH books place real paper orders
set -u
cd "$(dirname "$0")/.."
EPORT=${EPORT:-7971}; APORT=${APORT:-7972}; OPORT=${OPORT:-7981}
DB=${DB:-apts_shadow_demo}
SECS=${SECS:-90}
LOG=${LOG_DIR:-/tmp}/apts-shadow-demo.$$

for p in $EPORT $APORT $OPORT; do
  if ss -ltn 2>/dev/null | grep -q "127.0.0.1:$p "; then echo "port $p is busy — set EPORT/APORT/OPORT and retry"; exit 1; fi
done

node -e '
const {MongoClient}=require("mongodb");const {config}=require("./src/config");
(async()=>{const c=new MongoClient(config.apts.url);await c.connect();await c.db(process.argv[1]).dropDatabase();await c.close();})();
' "$DB"
if [ "${SEED:-0}" = "1" ]; then
  TEST_APTS_DB=$DB node -e 'process.env.APTS_MONGO_DB=process.env.TEST_APTS_DB;require("./test/harness").seedGradedCalls(600).then(n=>console.log("seeded "+n+" graded calls so the live book leaves observe-only"))'
fi

MOCK_SPEED=${MOCK_SPEED:-40} MOCK_ENGINE_PORT=$EPORT MOCK_OUTCOME_PORT=$OPORT MOCK_SEED=4242 \
  node dev/mock-engine.js >"$LOG.engine" 2>&1 & ENGINE=$!
sleep 2
APTS_PORT=$APORT APTS_MONGO_DB=$DB APTS_ENGINE_URL="ws://127.0.0.1:$EPORT" APTS_OUTCOME_URL="http://127.0.0.1:$OPORT" \
  node src/index.js >"$LOG.trader" 2>&1 & TRADER=$!
cleanup() { kill "$TRADER" "$ENGINE" 2>/dev/null; wait "$TRADER" "$ENGINE" 2>/dev/null; }
trap cleanup EXIT

sleep "$SECS"
curl -s --max-time 3 "http://127.0.0.1:$APORT/api/health" | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
  const h=JSON.parse(d);
  const lv=h.books.find(b=>b.variant==="live"), sh=h.books.find(b=>b.variant==="naive_shadow");
  const m=sh.match;
  const sum=m.entries+m.gaps+m.shots_open;
  console.log(`live book (${h.mode.mode}): ${lv.entry_decisions} entry decisions, ${lv.entries} paper orders`);
  console.log(`naive shadow (rank-matched): ${m.entries} entries + ${m.gaps} gaps + ${m.shots_open} open = ${sum}` +
              `  ${sum===lv.entry_decisions?"== ":"!= "}${lv.entry_decisions} decisions   ${sum===lv.entry_decisions?"MATCHED":"MISMATCH"}`);
  console.log(`  gap reasons ${JSON.stringify(m.gap_reasons)} · window ${m.window_s}s · shadow equity ${sh.equity} · shadow closed trades ${sh.trades}`);
  process.exit(sum===lv.entry_decisions && m.entries>0 ? 0 : 1);
})'
RC=$?
[ $RC -ne 0 ] && echo "logs: $LOG.engine $LOG.trader"
exit $RC

# APTS architecture

```
RH node ──▶ RH indexer (existing, Mongo)                       server: same box
                │  read-only for APTS, plus new derived collections from task B
                ▼
   apts-engine  (engine/, task C1)   127.0.0.1:7811  internal WebSocket
     Scout · Crew · Wallets · Flow agents  →  Simulation core (2,000 runs, 5 min)
                │  forecast, trade, feed, agent_stats, funnel messages
                ▼
   apts-trader  (trader/, task C2)   127.0.0.1:7812  public API + WebSocket (via nginx)
     risk gate · paper Trader · fill model · grading · calibration · versions/proposals
     writes Mongo database `apts`
                ▼
   nginx  https://ai.reaktor.fun
     /          → web/app/dist (task D)   [web/mockup until task E switches it]
     /api/*     → 127.0.0.1:7812
     /ws        → 127.0.0.1:7812 (upgrade)
```

## How a forecast is made (engine)
1. **Pre-gate.** A token enters when it has ≥3 distinct buyers that are not background-crew members
   within its first 120 s, a priced pool, and no wash cluster (≥5 buyers sharing one funder via funded_by).
2. **Evidence agents** read one kind of data each:
   - Scout: deployer history (earlier tokens and how they ended), creation_kind, bytecode siblings, dev share.
   - Crew: crews present in the first blocks (from `crews`), background crews ignored, crew exits.
   - Wallets: every buyer's wallet_scores v2 record; expected followers from `follow_edges`.
   - Flow: raw_swaps over the last 60 s (tx count, buy share, net USD) and momentum.
3. **Simulation core** (the MiroFish-style part). Each current holder and each expected arrival becomes an
   actor with measured reflexes (hold time, sell multiple, follow lag). The price is moved through the
   curve/pool math. It runs 2,000 times for 300 s, and reports the share that reach +50% first, −50% first
   or neither, plus 220 sampled paths for the UI.
4. **Points per agent**, so the UI arithmetic is exact: the baseline ("naive") is the same simulation with
   every agent's evidence neutralized (average wallets, no crew or deployer knowledge). Evidence is then added in the
   fixed order Scout → Crew → Wallets → Flow; each agent's points = the change in p when its evidence is added.
   The sum is exact by construction. Use common random numbers (the same seeds) across the five runs so the differences
   are not noise. Final run 2,000 paths; attribution runs 500.
5. **Calibration.** Each cumulative p from step 4 is mapped through the current calibration map (fitted by task C2
   from graded forecasts); points are the differences of the calibrated values. The UI and the Trader use calibrated p.

## How the Trader decides (trader)
Buy $5 paper when: calibrated p ≥ 0.65, p − naive ≥ 0.10, dev share ≤ 15%, no crew exits,
mcap ≤ $30K, fewer than 3 open. Exit at +50%, −50%, 300 s, or p < 0.40. p above 0.80 is capped at 0.80.
The fill lands k = 3–6 blocks later, at the price after replaying the real swaps in those blocks, plus its own
impact, plus the launchpad fee each way (read the fee from the launchpad contract; do not assume 1%).
Every forecast is graded at +300 s from `token_outcomes`, including tokens that were passed on.
Rule changes are proposals. Nothing changes the live rules without the owner's approval.

## Non-negotiables
- Paper only. No keys, no signing, no transactions.
- The indexer DB is read-only (except task B's new collections). Never restart the ingest process.
- Shared box: batch heavy jobs, `nice` them, and never scan raw_transfers without an index.
- No external APIs and no LLM calls in the runtime path.

### Backtest — 14 days of real pre-gate moments (2026-09-22)

| metric | engine | naive | base rate |
|---|---|---|---|
| Brier | **0.385** | 0.2889 | 0.2477 |
| skill vs base rate | -0.5542 | -0.1664 | 0 |
| AUC | 0.561 | 0.3878 | 0.5 |

Scored 250 forecasts, observed target rate 0.452. Calibration map: `identity`.

| p bin | n | mean p | observed hit rate |
|---|---|---|---|
| 0.0–0.1 | 33 | 0.022 | 0.333 |
| 0.1–0.2 | 6 | 0.148 | 0.833 |
| 0.2–0.3 | 9 | 0.255 | 0.333 |
| 0.3–0.4 | 11 | 0.356 | 0.273 |
| 0.4–0.5 | 12 | 0.455 | 0.333 |
| 0.5–0.6 | 14 | 0.559 | 0.5 |
| 0.6–0.7 | 10 | 0.659 | 0.5 |
| 0.7–0.8 | 16 | 0.764 | 0.438 |
| 0.8–0.9 | 35 | 0.848 | 0.486 |
| 0.9–1.0 | 104 | 0.971 | 0.49 |

#### Held-out calibration test

Map fitted on one half of these forecasts, scored on the other half. Primary split and map
family were declared before any result was seen: chronological (fit the earlier half, score
the later half) with an isotonic map. The base-rate column uses the fit half's rate only.

| split | map | | n fit | n score | engine calibrated | engine raw | naive raw | naive calibrated | base rate | calibrated output range (distinct values) |
|---|---|---|---|---|---|---|---|---|---|---|
| chronological | isotonic | **primary** | 125 | 125 | **0.2552** | 0.3749 | 0.3013 | 0.255 | 0.255 | 0.1667–0.5714 (5) |
| chronological | platt | variant | 125 | 125 | **0.5533** | 0.3749 | 0.3013 | 0.2561 | 0.255 | 0–1 (4) |
| random | isotonic | variant | 125 | 125 | **0.2509** | 0.3468 | 0.3023 | 0.2566 | 0.2527 | 0.3585–0.625 (11) |
| random | platt | variant | 125 | 125 | **0.5853** | 0.3468 | 0.3023 | 0.2429 | 0.2527 | 0–1 (3) |

**Verdict (primary, 125 fitted / 125 held out):**
- vs naive raw: 0.2552 against 0.3013 — the calibrated engine beats naive.
- vs the base rate: 0.2552 against 0.255 — **no better than just predicting the base rate**.
- vs naive calibrated the same way: 0.2552 against 0.255 — **no better**.

Lookahead check over this run: 500 indexer queries recorded, 0 unbounded, 0 reaching past their ref block.

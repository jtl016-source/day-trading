# 1m scalp out-of-sample check

Data: 25,180 1m MES=F bars (Yahoo), 2026-11-22T23:10Z → 2026-12-18T21:59Z. Signals before 2026-10-08 (the calibration month) excluded. Frozen shipped config, pessimistic walk (same-bar TP+SL = loss). Run on the owner's PC (JL) 2026-12-19.

| Component | Closed | Days | Win % | Gross (pess) | Net @0.75 | Net @0.996 | Net @1.25 | Net/trade @0.996 | H1 / H2 @0.996 | @0.996 w/o best 3 days | Worst day @0.996 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1m scalp (frozen) | 83 | 18 | 54.2 | +46.0 | -16.3 | -36.7 | -57.8 | -0.4 | -24.8 / -11.8 | -64.7 | -22.0 |
| 5m (context) | 242 | 19 | 43.4 | +48.0 | -133.5 | -193.0 | -254.5 | -0.8 | -198.5 / +5.5 | -243.2 | -42.9 |
| 15m (context) | 90 | 19 | 21.1 | -76.0 | -143.5 | -165.6 | -188.5 | -1.8 | -84.8 / -80.8 | -201.7 | -30.0 |

**Verdict (bar: 1m scalp net > 0 at 0.996 pt/trade):** FAIL — net negative at 0.996 pt/trade on unseen data. The 1m scalp stays opt-in.

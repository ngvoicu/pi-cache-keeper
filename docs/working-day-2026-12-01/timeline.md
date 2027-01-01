# The working day, 2026-12-01 (11:00–20:10 EET, the plan shifted by 2 h 30 min): running cost per arm

Running total in dollars at list price (GPT-6.2 Astra, Sol), and the main session's context after that point.
Each total is what had been spent by that time. `report.md` adds the keep-warm refreshes and compactions that follow a
step to that step's own row, so a few of its totals are higher at the same hour.

| point (time) | A | N | K | KP |
|---|---|---|---|---|
| end of work 1 (12:09) | $2.78 (120k) | $2.76 (127k) | $2.94 (127k) | $2.79 (125k) |
| coffee 15 min, then the 10:00 message (12:30) | $2.88 (120k) | $2.87 (127k) | $3.05 (127k) | $2.90 (125k) |
| stand-up ~30 min, then work 2 starts (13:00) | $3.23 (122k) | $3.19 (129k) | $3.47 (129k) | $3.21 (127k) |
| end of work 2 (14:10) | $5.29 (144k) | $5.47 (155k) | $5.39 (35k) | $5.34 (38k) |
| bathroom 7 min, then work 3 (14:22) | $5.64 (146k) | $5.76 (156k) | $5.52 (38k) | $5.48 (40k) |
| end of work 3 (14:44) | $6.16 (148k) | $6.31 (158k) | $5.73 (41k) | $5.70 (43k) |
| lunch 2 h, back (17:00) | $7.66 (148k) | $6.74 (30k) | $5.82 (41k) | $6.15 (43k) |
| lunch recall (4 questions) (17:01) | $7.90 (148k) | $6.87 (31k) | $5.90 (42k) | $6.23 (44k) |
| teammate ~27 min, then work 5 (17:35) | $8.36 (150k) | $7.01 (33k) | $6.08 (44k) | $6.45 (47k) |
| side session (Sol), 3 turns (17:45) | $8.40 (11k) | $7.05 (11k) | $6.12 (11k) | $6.49 (11k) |
| end of work 5 (18:06) | $9.28 (154k) | $7.36 (38k) | $6.44 (48k) | $6.87 (52k) |
| client call ~54 min, back (19:00) | $11.00 (157k) | $7.82 (41k) | $6.58 (52k) | $7.49 (56k) |
| side session: /compact (refused: too small), one question (19:11) | $11.03 (12k) | $7.86 (12k) | $6.59 (12k) | $7.53 (12k) |
| end of work 6 (19:28) | $11.96 (162k) | $8.30 (50k) | $7.07 (58k) | $8.04 (64k) |
| end recall (5 questions), after ~18 min idle (19:50) | $12.30 (162k) | $8.41 (51k) | $7.20 (59k) | $8.71 (64k) |
| wrap-up, end (20:10) | $12.74 (164k) | $8.59 (52k) | $7.39 (60k) | $8.91 (66k) |

## The first message after each break: what it cost, and how long its first answer took

| break | A | N | K | KP |
|---|---|---|---|---|
| coffee 15 min | $0.102, 3.9 s | $0.108, 3.9 s | $0.108, 4.9 s | $0.106, 4.2 s |
| stand-up ~30 min | $0.351, 2.2 s | $0.318, 2.4 s | $0.368, 2.2 s | $0.309, 3.5 s |
| bathroom 7 min | $0.343, 3.2 s | $0.286, 9.5 s | $0.126, 3.5 s | $0.136, 3.2 s |
| lunch 2 h | $1.493, 8.5 s | $0.311, 4.1 s | $0.026, 4.7 s | $0.444, 8.5 s |
| teammate ~27 min | $0.134, 5.6 s | $0.075, 3.6 s | $0.073, 3.1 s | $0.109, 5.6 s |
| client call ~54 min | $1.716, 3.9 s | $0.459, 3.8 s | $0.110, 4.7 s | $0.623, 3.5 s |
| ~18 min idle before the end recall | $0.068, 2.2 s | $0.023, 2.4 s | $0.026, 2.2 s | $0.563, 1.5 s |

## Idle-time events (keep-warm refreshes, compactions)

- N 15:14:09 compaction (main): $0.125, read 158154, written 559, uncached 3, out 1397
- K 12:58:41 keep-warm: $0.052, read 127762, written 0, uncached 3, out 16
- K 13:36:28 compaction (main): $0.112, read 147117, written 692, uncached 3, out 1152
- K 15:12:45 keep-warm: $0.017, read 41596, written 0, uncached 3, out 16
- K 15:41:04 keep-warm: $0.017, read 41596, written 0, uncached 3, out 16
- K 16:09:36 keep-warm: $0.017, read 41596, written 0, uncached 3, out 16
- K 16:38:08 keep-warm: $0.017, read 41596, written 0, uncached 3, out 16
- K 18:13:33 keep-warm: $0.001, read 11437, written 0, uncached 3, out 8
- K 18:34:39 keep-warm: $0.020, read 48720, written 0, uncached 3, out 16
- K 18:42:02 keep-warm: $0.001, read 11437, written 0, uncached 3, out 8
- K 19:10:33 keep-warm: $0.001, read 11437, written 0, uncached 3, out 8
- K 19:39:36 keep-warm: $0.001, read 12587, written 0, uncached 3, out 16
- K 20:08:06 keep-warm: $0.001, read 12587, written 0, uncached 3, out 16
- KP 13:36:33 compaction (main): $0.115, read 147193, written 671, uncached 3, out 1242

- **A**: $12.74 for the day, 152 model requests; keep-warm $0.000 (0 refreshes); compactions 0
- **N**: $8.59 for the day, 156 model requests; keep-warm $0.000 (0 refreshes); compactions 1
- **K**: $7.39 for the day, 160 model requests; keep-warm $0.148 (11 refreshes); compactions 1
- **KP**: $8.91 for the day, 161 model requests; keep-warm $0.000 (0 refreshes); compactions 1

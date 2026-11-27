# vitest-cas across machines: 85/85 checks passed

Host: Apple M4 Pro, 12 cores, darwin 27.2.0. Started 2026-11-27T01:29:58.828Z.

| machine | hostname | node | platform | project dir | lockfile sha256 |
|---|---|---|---|---|---|
| A | machine-a | v24.22.3 | linux-arm64 | `/home/a/work/synth-500/proj` | 03c63a2ea915 |
| B | machine-b | v24.22.3 | linux-arm64 | `/srv/b/checkout-synth-500` | 03c63a2ea915 |

## setup: 6/6 passed

| | step | machine | expected run | actual run | exit (exp/act) | local/remote hits | wall | plain (oracle) |
|---|---|---|---:|---:|:---:|---:|---:|---:|
| PASS | plain base run (synth-500) on A | A | 500 | 500 | 0/0 | – | 6.05s | – |
| PASS | plain base run (synth-100) on A | A | 100 | 100 | 0/0 | – | 1.36s | – |
| PASS | plain base run (synth-500) on B | B | 500 | 500 | 0/0 | – | 6.02s | – |
| PASS | plain base run (synth-100) on B | B | 100 | 100 | 0/0 | – | 1.36s | – |
| PASS | A and B: same base commit, different roots | - | | | | | | |
| PASS | A and B: same node, platform, lockfile | - | | | | | | |

## M1: 26/26 passed

| | step | machine | expected run | actual run | exit (exp/act) | local/remote hits | wall | plain (oracle) |
|---|---|---|---:|---:|:---:|---:|---:|---:|
| PASS | A cold run, uploads (synth-500) | A | 500 | 500 | 0/0 | 0/0 | 6.12s | – |
| PASS | server holds 1000 blobs (result + manifest per file) after A (synth-500) | - | | | | | | |
| PASS | B, empty local store, same commit (synth-500) | B | 0 | 0 | 0/0 | 0/500 | 0.51s | 5.54s |
| PASS | B backfilled its local store from the remote (synth-500) | - | | | | | | |
| PASS | B again: all local hits (synth-500) | B | 0 | 0 | 0/0 | 500/0 | 0.39s | – |
| PASS | server unchanged by hit-only runs (synth-500) | - | | | | | | |
| PASS | plain vitest run (synth-500) (x3, benchmark) | B | 500 | 500 | 0/0 | – | 5.60s (median) | – |
| PASS | B all remote hits (local store emptied each time) (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 0.49s (median) | – |
| PASS | B all local hits, remote configured (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.40s (median) | – |
| PASS | B all local hits, no remote (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.24s (median) | – |
| PASS | A cold run + upload (server and local emptied each time) (synth-500) (x3, benchmark) | A | 500 | 500 | 0/0 | 0/0 | 6.17s (median) | – |
| PASS | A cold run, no remote (synth-500) (x3, benchmark) | A | 500 | 500 | 0/0 | 0/0 | 5.75s (median) | – |
| PASS | plain vitest run (synth-500) (x3, benchmark) | A | 500 | 500 | 0/0 | – | 5.52s (median) | – |
| PASS | A cold run, uploads (synth-100) | A | 100 | 100 | 0/0 | 0/0 | 1.34s | – |
| PASS | server holds 200 blobs (result + manifest per file) after A (synth-100) | - | | | | | | |
| PASS | B, empty local store, same commit (synth-100) | B | 0 | 0 | 0/0 | 0/100 | 0.23s | 1.18s |
| PASS | B backfilled its local store from the remote (synth-100) | - | | | | | | |
| PASS | B again: all local hits (synth-100) | B | 0 | 0 | 0/0 | 100/0 | 0.19s | – |
| PASS | server unchanged by hit-only runs (synth-100) | - | | | | | | |
| PASS | plain vitest run (synth-100) (x3, benchmark) | B | 100 | 100 | 0/0 | – | 1.14s (median) | – |
| PASS | B all remote hits (local store emptied each time) (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 0.23s (median) | – |
| PASS | B all local hits, remote configured (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.20s (median) | – |
| PASS | B all local hits, no remote (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.15s (median) | – |
| PASS | A cold run + upload (server and local emptied each time) (synth-100) (x3, benchmark) | A | 100 | 100 | 0/0 | 0/0 | 1.31s (median) | – |
| PASS | A cold run, no remote (synth-100) (x3, benchmark) | A | 100 | 100 | 0/0 | 0/0 | 1.21s (median) | – |
| PASS | plain vitest run (synth-100) (x3, benchmark) | A | 100 | 100 | 0/0 | – | 1.17s (median) | – |

## M6: 17/17 passed

| | step | machine | expected run | actual run | exit (exp/act) | local/remote hits | wall | plain (oracle) |
|---|---|---|---:|---:|:---:|---:|---:|---:|
| PASS | B cold, no remote configured (reference) (x3, benchmark) | B | 500 | 500 | 0/0 | 0/0 | 5.64s (median) | – |
| PASS | B all local hits, no remote configured (reference) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.23s (median) | – |
| PASS | server process stopped (ECONNREFUSED): B runs everything, exit 0 | B | 500 | 500 | 0/0 | 0/0 | 5.62s | – |
| PASS | B cold, server refusing connections (x3, benchmark) | B | 500 | 500 | 0/0 | 0/0 | 5.67s (median) | – |
| PASS | B all local hits, server refusing connections (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.27s (median) | – |
| PASS | server container stopped (name does not resolve): B runs everything, exit 0 | B | 500 | 500 | 0/0 | 0/0 | 5.72s | – |
| PASS | B cold, server name not resolving (x3, benchmark) | B | 500 | 500 | 0/0 | 0/0 | 5.59s (median) | – |
| PASS | B all local hits, server name not resolving (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.27s (median) | – |
| PASS | server killed while B runs the 202 dependents of src/core/c43.ts | B | 202 | 202 | 0/0 | 0/298 | 2.97s | – |
| PASS | B again, server still down: all local hits | B | 0 | 0 | 0/0 | 500/0 | 0.27s | – |
| PASS | server restarted with its storage; none of the killed run was uploaded | - | | | | | | |
| PASS | A applies B's edit: the dependents run on A (B's results never reached the server) | A | 202 | 202 | 0/0 | 298/0 | 3.01s | – |
| PASS | B pulls the base results | B | 0 | 0 | 0/0 | 0/500 | 0.49s | – |
| PASS | B all local hits, server blackholed (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 10.77s (median) | – |
| PASS | B cold, server blackholed (x3, benchmark) | B | 500 | 500 | 0/0 | 0/0 | 15.61s (median) | – |
| PASS | B pulls the base results | B | 0 | 0 | 0/0 | 0/500 | 0.47s | – |
| PASS | server blackholed, B edited src/features/f12/m8.ts: dependents run, rest local hits (10.75s) | B | 2 | 2 | 0/0 | 498/0 | 10.75s | – |

## M8: 36/36 passed

| | step | machine | expected run | actual run | exit (exp/act) | local/remote hits | wall | plain (oracle) |
|---|---|---|---:|---:|:---:|---:|---:|---:|
| PASS | B all remote hits, 0ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 0.49s (median) | – |
| PASS | B all local hits, remote configured, 0ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.39s (median) | – |
| PASS | B all remote hits, 10ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 1.17s (median) | – |
| PASS | B all local hits, remote configured, 10ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 0.72s (median) | – |
| PASS | B all remote hits, 20ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 2.19s (median) | – |
| PASS | B all local hits, remote configured, 20ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 1.16s (median) | – |
| PASS | B all remote hits, 50ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 4.34s (median) | – |
| PASS | B all local hits, remote configured, 50ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 2.50s (median) | – |
| PASS | B all remote hits, 100ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 7.89s (median) | – |
| PASS | B all local hits, remote configured, 100ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 4.33s (median) | – |
| PASS | B all remote hits, 200ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 14.19s (median) | – |
| PASS | B all local hits, remote configured, 200ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 7.69s (median) | – |
| PASS | B all remote hits, 300ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 20.82s (median) | – |
| PASS | B all local hits, remote configured, 300ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 10.98s (median) | – |
| PASS | B all remote hits, 500ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 33.94s (median) | – |
| PASS | B all local hits, remote configured, 500ms RTT (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 17.60s (median) | – |
| PASS | B all remote hits, 20ms RTT, 2% loss (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/500 | 2.56s (median) | – |
| PASS | B all local hits, remote configured, 20ms RTT, 2% loss (synth-500) (x3, benchmark) | B | 0 | 0 | 0/0 | 500/0 | 1.47s (median) | – |
| PASS | B all remote hits, 0ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 0.22s (median) | – |
| PASS | B all local hits, remote configured, 0ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.18s (median) | – |
| PASS | B all remote hits, 10ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 0.40s (median) | – |
| PASS | B all local hits, remote configured, 10ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.29s (median) | – |
| PASS | B all remote hits, 20ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 0.65s (median) | – |
| PASS | B all local hits, remote configured, 20ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.40s (median) | – |
| PASS | B all remote hits, 50ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 1.19s (median) | – |
| PASS | B all local hits, remote configured, 50ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.70s (median) | – |
| PASS | B all remote hits, 100ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 1.96s (median) | – |
| PASS | B all local hits, remote configured, 100ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 1.17s (median) | – |
| PASS | B all remote hits, 200ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 3.50s (median) | – |
| PASS | B all local hits, remote configured, 200ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 1.98s (median) | – |
| PASS | B all remote hits, 300ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 5.04s (median) | – |
| PASS | B all local hits, remote configured, 300ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 2.78s (median) | – |
| PASS | B all remote hits, 500ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 8.03s (median) | – |
| PASS | B all local hits, remote configured, 500ms RTT (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 4.38s (median) | – |
| PASS | B all remote hits, 20ms RTT, 2% loss (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 0/100 | 0.81s (median) | – |
| PASS | B all local hits, remote configured, 20ms RTT, 2% loss (synth-100) (x3, benchmark) | B | 0 | 0 | 0/0 | 100/0 | 0.46s (median) | – |

## Benchmarks (wall time measured inside the container)

| scenario | what | machine | project | median | min | max | n | checked |
|---|---|---|---|---:|---:|---:|---:|:---:|
| M1 | plain vitest run (synth-500) | B | synth-500 | 5.60s | 5.59s | 5.64s | 3 | PASS |
| M1 | B all remote hits (local store emptied each time) (synth-500) | B | synth-500 | 0.49s | 0.49s | 0.52s | 3 | PASS |
| M1 | B all local hits, remote configured (synth-500) | B | synth-500 | 0.40s | 0.40s | 0.40s | 3 | PASS |
| M1 | B all local hits, no remote (synth-500) | B | synth-500 | 0.24s | 0.24s | 0.25s | 3 | PASS |
| M1 | A cold run + upload (server and local emptied each time) (synth-500) | A | synth-500 | 6.17s | 6.16s | 6.30s | 3 | PASS |
| M1 | A cold run, no remote (synth-500) | A | synth-500 | 5.75s | 5.72s | 5.79s | 3 | PASS |
| M1 | plain vitest run (synth-500) | A | synth-500 | 5.52s | 5.50s | 5.62s | 3 | PASS |
| M1 | plain vitest run (synth-100) | B | synth-100 | 1.14s | 1.14s | 1.17s | 3 | PASS |
| M1 | B all remote hits (local store emptied each time) (synth-100) | B | synth-100 | 0.23s | 0.22s | 0.23s | 3 | PASS |
| M1 | B all local hits, remote configured (synth-100) | B | synth-100 | 0.20s | 0.19s | 0.20s | 3 | PASS |
| M1 | B all local hits, no remote (synth-100) | B | synth-100 | 0.15s | 0.15s | 0.15s | 3 | PASS |
| M1 | A cold run + upload (server and local emptied each time) (synth-100) | A | synth-100 | 1.31s | 1.31s | 1.33s | 3 | PASS |
| M1 | A cold run, no remote (synth-100) | A | synth-100 | 1.21s | 1.21s | 1.23s | 3 | PASS |
| M1 | plain vitest run (synth-100) | A | synth-100 | 1.17s | 1.14s | 1.18s | 3 | PASS |
| M6 | B cold, no remote configured (reference) | B | synth-500 | 5.64s | 5.56s | 5.65s | 3 | PASS |
| M6 | B all local hits, no remote configured (reference) | B | synth-500 | 0.23s | 0.23s | 0.24s | 3 | PASS |
| M6 | B cold, server refusing connections | B | synth-500 | 5.67s | 5.63s | 5.69s | 3 | PASS |
| M6 | B all local hits, server refusing connections | B | synth-500 | 0.27s | 0.27s | 0.28s | 3 | PASS |
| M6 | B cold, server name not resolving | B | synth-500 | 5.59s | 5.58s | 5.59s | 3 | PASS |
| M6 | B all local hits, server name not resolving | B | synth-500 | 0.27s | 0.26s | 0.28s | 3 | PASS |
| M6 | B all local hits, server blackholed | B | synth-500 | 10.77s | 10.76s | 10.79s | 3 | PASS |
| M6 | B cold, server blackholed | B | synth-500 | 15.61s | 15.60s | 15.64s | 3 | PASS |
| M8 | B all remote hits, 0ms RTT (synth-500) | B | synth-500 | 0.49s | 0.47s | 0.50s | 3 | PASS |
| M8 | B all local hits, remote configured, 0ms RTT (synth-500) | B | synth-500 | 0.39s | 0.39s | 0.40s | 3 | PASS |
| M8 | B all remote hits, 10ms RTT (synth-500) | B | synth-500 | 1.17s | 1.15s | 1.19s | 3 | PASS |
| M8 | B all local hits, remote configured, 10ms RTT (synth-500) | B | synth-500 | 0.72s | 0.70s | 0.73s | 3 | PASS |
| M8 | B all remote hits, 20ms RTT (synth-500) | B | synth-500 | 2.19s | 2.17s | 2.30s | 3 | PASS |
| M8 | B all local hits, remote configured, 20ms RTT (synth-500) | B | synth-500 | 1.16s | 1.12s | 1.16s | 3 | PASS |
| M8 | B all remote hits, 50ms RTT (synth-500) | B | synth-500 | 4.34s | 4.20s | 4.47s | 3 | PASS |
| M8 | B all local hits, remote configured, 50ms RTT (synth-500) | B | synth-500 | 2.50s | 2.50s | 2.52s | 3 | PASS |
| M8 | B all remote hits, 100ms RTT (synth-500) | B | synth-500 | 7.89s | 7.73s | 7.90s | 3 | PASS |
| M8 | B all local hits, remote configured, 100ms RTT (synth-500) | B | synth-500 | 4.33s | 4.32s | 4.35s | 3 | PASS |
| M8 | B all remote hits, 200ms RTT (synth-500) | B | synth-500 | 14.19s | 14.19s | 14.24s | 3 | PASS |
| M8 | B all local hits, remote configured, 200ms RTT (synth-500) | B | synth-500 | 7.69s | 7.58s | 7.71s | 3 | PASS |
| M8 | B all remote hits, 300ms RTT (synth-500) | B | synth-500 | 20.82s | 20.53s | 20.91s | 3 | PASS |
| M8 | B all local hits, remote configured, 300ms RTT (synth-500) | B | synth-500 | 10.98s | 10.93s | 10.98s | 3 | PASS |
| M8 | B all remote hits, 500ms RTT (synth-500) | B | synth-500 | 33.94s | 33.88s | 34.00s | 3 | PASS |
| M8 | B all local hits, remote configured, 500ms RTT (synth-500) | B | synth-500 | 17.60s | 17.55s | 17.61s | 3 | PASS |
| M8 | B all remote hits, 20ms RTT, 2% loss (synth-500) | B | synth-500 | 2.56s | 2.43s | 2.62s | 3 | PASS |
| M8 | B all local hits, remote configured, 20ms RTT, 2% loss (synth-500) | B | synth-500 | 1.47s | 1.38s | 1.55s | 3 | PASS |
| M8 | B all remote hits, 0ms RTT (synth-100) | B | synth-100 | 0.22s | 0.21s | 0.26s | 3 | PASS |
| M8 | B all local hits, remote configured, 0ms RTT (synth-100) | B | synth-100 | 0.18s | 0.18s | 0.18s | 3 | PASS |
| M8 | B all remote hits, 10ms RTT (synth-100) | B | synth-100 | 0.40s | 0.40s | 0.40s | 3 | PASS |
| M8 | B all local hits, remote configured, 10ms RTT (synth-100) | B | synth-100 | 0.29s | 0.29s | 0.29s | 3 | PASS |
| M8 | B all remote hits, 20ms RTT (synth-100) | B | synth-100 | 0.65s | 0.63s | 0.65s | 3 | PASS |
| M8 | B all local hits, remote configured, 20ms RTT (synth-100) | B | synth-100 | 0.40s | 0.39s | 0.40s | 3 | PASS |
| M8 | B all remote hits, 50ms RTT (synth-100) | B | synth-100 | 1.19s | 1.19s | 1.21s | 3 | PASS |
| M8 | B all local hits, remote configured, 50ms RTT (synth-100) | B | synth-100 | 0.70s | 0.70s | 0.71s | 3 | PASS |
| M8 | B all remote hits, 100ms RTT (synth-100) | B | synth-100 | 1.96s | 1.92s | 2.00s | 3 | PASS |
| M8 | B all local hits, remote configured, 100ms RTT (synth-100) | B | synth-100 | 1.17s | 1.15s | 1.18s | 3 | PASS |
| M8 | B all remote hits, 200ms RTT (synth-100) | B | synth-100 | 3.50s | 3.50s | 3.52s | 3 | PASS |
| M8 | B all local hits, remote configured, 200ms RTT (synth-100) | B | synth-100 | 1.98s | 1.95s | 1.99s | 3 | PASS |
| M8 | B all remote hits, 300ms RTT (synth-100) | B | synth-100 | 5.04s | 5.02s | 5.05s | 3 | PASS |
| M8 | B all local hits, remote configured, 300ms RTT (synth-100) | B | synth-100 | 2.78s | 2.76s | 2.79s | 3 | PASS |
| M8 | B all remote hits, 500ms RTT (synth-100) | B | synth-100 | 8.03s | 8.02s | 8.04s | 3 | PASS |
| M8 | B all local hits, remote configured, 500ms RTT (synth-100) | B | synth-100 | 4.38s | 4.34s | 4.40s | 3 | PASS |
| M8 | B all remote hits, 20ms RTT, 2% loss (synth-100) | B | synth-100 | 0.81s | 0.73s | 0.83s | 3 | PASS |
| M8 | B all local hits, remote configured, 20ms RTT, 2% loss (synth-100) | B | synth-100 | 0.46s | 0.40s | 0.55s | 3 | PASS |

### synth-500: 53/53 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 500 | 500 | 0/0 | 6.28s | 6.08s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.21s | 6.12s | 28.5× | yes |
| PASS | S2 | WT2 edits leaf src/features/f12/m8.ts [WT2] | 2 | 2 | 0/0 | 0.35s | 6.13s | 17.7× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.21s | 6.17s | 28.9× | yes |
| PASS | S3 | WT2 edits core src/core/c43.ts (202 dependents) [WT2] | 202 | 202 | 0/0 | 2.88s | 6.25s | 2.2× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.21s | 28.8× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 202 | 202 | 0/0 | 2.96s | 6.19s | 2.1× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.26s | 29.0× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.22s | 6.23s | 28.1× | yes |
| PASS | S7 | WT2 edits test file test/f0/t15.test.ts [WT2] | 1 | 1 | 0/0 | 0.34s | 6.26s | 18.2× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.22s | 6.21s | 28.0× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.21s | 28.5× | yes |
| PASS | S8 | WT2 adds test file test/f0/t_new.test.ts [WT2] | 1 | 1 | 0/0 | 0.29s | 6.08s | 20.6× |  |
| PASS | S8 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 27.9× |  |
| PASS | S8 | WT2 removes the new test file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.19s | 28.6× | yes |
| PASS | S8 | WT2 prime --no-cas-strict-dirs (all run) [WT2] | 500 | 500 | 0/0 | 6.49s | 6.08s | 0.9× |  |
| PASS | S8 | WT2 adds src/features/f12/bench_extra.ts, strict dirs: dependents of src/features/f12/ rerun [WT2] | 99 | 99 | 0/0 | 1.55s | 6.18s | 4.0× | yes |
| PASS | S8 | same, --no-cas-strict-dirs: nothing reruns [WT2] | 0 | 0 | 0/0 | 0.20s | 6.08s | 30.9× |  |
| PASS | S8 | WT2 removes it: all hits [WT2] | 0 | 0 | 0/0 | 0.21s | 6.08s | 28.6× |  |
| PASS | S9 | WT2 deletes src/features/f0/m16.ts (10 dependents, 79 of its dir) [WT2] | 79 | 79 | 1/1 | 1.26s | 5.99s | 4.8× | yes |
| PASS | S9 | WT2 re-run: failures were not cached [WT2] | 10 | 10 | 1/1 | 0.36s | 6.08s | 16.9× |  |
| PASS | S9 | WT1 unaffected [WT1] | 0 | 0 | 0/0 | 0.21s | 6.08s | 28.6× |  |
| PASS | S9 | WT2 restores the file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 27.6× |  |
| PASS | S10 | WT2 breaks src/features/f10/m1.ts (15 dependents) [WT2] | 15 | 15 | 1/1 | 0.40s | 5.99s | 15.0× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 15 | 15 | 1/1 | 0.41s | 6.08s | 14.7× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.2× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.21s | 6.08s | 28.6× |  |
| PASS | S11 | WT2 on a diverged branch (src/features/f12/m8.ts, src/features/f1/m15.ts) [WT2] | 7 | 7 | 0/0 | 0.37s | 6.00s | 16.4× | yes |
| PASS | S11 | WT2 back on the base commit [WT2] | 0 | 0 | 0/0 | 0.21s | 6.05s | 28.3× | yes |
| PASS | S11 | WT1 run [WT1] | 0 | 0 | 0/0 | 0.22s | 6.08s | 27.8× |  |
| PASS | S12 | WT2 changes vitest.config.ts [WT2] | 500 | 500 | 0/0 | 6.36s | 6.09s | 1.0× | yes |
| PASS | S12 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.08s | 27.9× |  |
| PASS | S12 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.21s | 6.08s | 28.6× |  |
| PASS | S13 | WT2 changes the lockfile [WT2] | 500 | 500 | 0/0 | 6.38s | 6.08s | 1.0× |  |
| PASS | S13 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.0× |  |
| PASS | S13 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.1× |  |
| PASS | S14 | WT1 with VITEST_CAS_ENV=BENCH_FLAG, BENCH_FLAG=a (new key: all run) [WT1] | 500 | 500 | 0/0 | 6.23s | 6.08s | 1.0× |  |
| PASS | S14 | WT2 with BENCH_FLAG=b: full miss [WT2] | 500 | 500 | 0/0 | 6.32s | 6.08s | 1.0× |  |
| PASS | S14 | WT2 with BENCH_FLAG=a: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.1× |  |
| PASS | S14 | WT2 with BENCH_FLAG unlisted: base results hit [WT2] | 0 | 0 | 0/0 | 0.23s | 6.08s | 26.9× |  |
| PASS | C1 | 2 worktrees cold at once (split 50/450) [WT1+WT2] | 500 | 500 | 0/0 | 6.35s | 11.48s¹ | 1.8× |  |
| PASS | C2 | 4 worktrees cold at once (split 478/0/0/22) [WT1+WT2+WT3+WT4] | 500 | 500 | 0/0 | 6.81s | 22.66s¹ | 3.3× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.23s | 11.50s | 49.6× | yes |
| PASS | C3 | WT2 edited src/core/c43.ts, concurrently with WT1 [WT2] | 202 | 202 | 0/0 | 2.80s | 11.57s | 4.1× | yes |
| PASS | C4 | WT1 edit A of src/core/c43.ts, concurrently [WT1] | 202 | 202 | 0/0 | 5.96s | 11.62s | 1.9× | yes |
| PASS | C4 | WT2 edit B of src/core/c43.ts, concurrently [WT2] | 202 | 202 | 0/0 | 3.10s | 11.63s | 3.8× | yes |
| PASS | C4 | WT1 re-run alone (edit A) [WT1] | 0 | 0 | 0/0 | 0.22s | 6.08s | 27.3× |  |
| PASS | C4 | WT2 re-run alone (edit B) [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.0× |  |
| PASS | C4 | WT1 again with --reporter=json (complete report) [WT1] | 202 | 202 | 0/0 | 5.11s | 6.08s | 1.2× |  |
| PASS | C4 | WT2 again with --reporter=json (complete report) [WT2] | 202 | 202 | 0/0 | 5.03s | 6.08s | 1.2× |  |
| PASS | C5 | WT2 run; src/core/c43.ts rewritten while it runs [WT2] | 202 | 202 | 0/0 | 2.76s | 6.08s | 2.2× |  |
| PASS | C5 | WT2 next run: those files execute again [WT2] | 202 | 202 | 0/0 | 2.80s | 6.08s | 2.2× |  |
| PASS | C5 | WT2 run after that: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.08s | 28.0× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### synth-2000: 9/9 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 2000 | 2000 | 0/0 | 25.99s | 24.90s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.45s | 24.97s | 54.9× | yes |
| PASS | S2 | WT2 edits leaf src/features/f10/m12.ts [WT2] | 3 | 3 | 0/0 | 0.61s | 24.93s | 41.0× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.49s | 25.19s | 51.3× | yes |
| PASS | S3 | WT2 edits core src/core/c22.ts (800 dependents) [WT2] | 800 | 800 | 0/0 | 11.35s | 25.04s | 2.2× | yes |
| PASS | C1 | 2 worktrees cold at once (split 1978/22) [WT1+WT2] | 2000 | 2000 | 0/0 | 27.72s | 48.14s¹ | 1.7× |  |
| PASS | C2 | 4 worktrees cold at once (split 134/0/1863/3) [WT1+WT2+WT3+WT4] | 2000 | 2000 | 0/0 | 30.72s | 93.70s¹ | 3.1× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.50s | 47.64s | 94.9× | yes |
| PASS | C3 | WT2 edited src/core/c22.ts, concurrently with WT1 [WT2] | 800 | 800 | 0/0 | 11.42s | 47.72s | 4.2× | yes |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### remeda: 17/17 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 195 | 195 | 0/0 | 3.51s | 3.40s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.19s | 3.38s | 17.8× | yes |
| PASS | S2 | WT2 edits leaf src/capitalize.ts [WT2] | 7 | 7 | 0/0 | 3.14s | 3.40s | 1.1× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.20s | 3.40s | 17.1× | yes |
| PASS | S3 | WT2 edits core src/internal/purryByArity.ts (98 dependents) [WT2] | 98 | 98 | 0/0 | 3.26s | 3.39s | 1.0× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.19s | 3.40s | 17.5× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 98 | 98 | 0/0 | 3.28s | 3.40s | 1.0× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.19s | 3.40s | 18.0× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.20s | 3.39s | 17.3× | yes |
| PASS | S7 | WT2 edits test file src/capitalize.test.ts [WT2] | 1 | 1 | 0/0 | 0.26s | 3.38s | 12.9× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.19s | 3.38s | 17.8× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.19s | 3.39s | 17.9× | yes |
| PASS | S10 | WT2 breaks src/capitalize.ts (7 dependents) [WT2] | 7 | 7 | 1/1 | 0.27s | 3.26s | 11.9× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 7 | 7 | 1/1 | 0.28s | 3.40s | 12.0× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.19s | 3.40s | 18.2× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.18s | 3.40s | 18.4× |  |
| PASS | C1 | 2 worktrees cold at once (split 39/156) [WT1+WT2] | 195 | 195 | 0/0 | 3.85s | 3.88s¹ | 1.0× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### synth-500: 63/63 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 500 | 500 | 0/0 | 6.30s | 6.04s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.22s | 6.10s | 27.4× | yes |
| PASS | S2 | WT2 edits leaf src/features/f12/m8.ts [WT2] | 2 | 2 | 0/0 | 0.35s | 6.15s | 17.3× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.22s | 6.18s | 27.9× | yes |
| PASS | S3 | WT2 edits core src/core/c43.ts (202 dependents) [WT2] | 202 | 202 | 0/0 | 2.91s | 6.24s | 2.1× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.22s | 28.0× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 202 | 202 | 0/0 | 2.95s | 6.28s | 2.1× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.34s | 28.7× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.23s | 6.42s | 28.0× | yes |
| PASS | S7 | WT2 edits test file test/f0/t15.test.ts [WT2] | 1 | 1 | 0/0 | 0.35s | 6.37s | 18.4× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.24s | 6.38s | 26.7× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.26s | 28.1× | yes |
| PASS | S8 | WT2 adds test file test/f0/t_new.test.ts [WT2] | 1 | 1 | 0/0 | 0.30s | 6.04s | 19.9× |  |
| PASS | S8 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.8× |  |
| PASS | S8 | WT2 removes the new test file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.17s | 27.6× | yes |
| PASS | S8 | WT2 prime --no-cas-strict-dirs (all run) [WT2] | 500 | 500 | 0/0 | 6.58s | 6.04s | 0.9× |  |
| PASS | S8 | WT2 adds src/features/f12/bench_extra.ts, strict dirs: dependents of src/features/f12/ rerun [WT2] | 99 | 99 | 0/0 | 1.57s | 6.19s | 3.9× | yes |
| PASS | S8 | same, --no-cas-strict-dirs: nothing reruns [WT2] | 0 | 0 | 0/0 | 0.21s | 6.04s | 29.4× |  |
| PASS | S8 | WT2 removes it: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.1× |  |
| PASS | S9 | WT2 deletes src/features/f0/m16.ts (10 dependents, 79 of its dir) [WT2] | 79 | 79 | 1/1 | 1.28s | 6.14s | 4.8× | yes |
| PASS | S9 | WT2 re-run: failures were not cached [WT2] | 10 | 10 | 1/1 | 0.36s | 6.04s | 16.6× |  |
| PASS | S9 | WT1 unaffected [WT1] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.1× |  |
| PASS | S9 | WT2 restores the file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.6× |  |
| PASS | S10 | WT2 breaks src/features/f10/m1.ts (15 dependents) [WT2] | 15 | 15 | 1/1 | 0.42s | 6.09s | 14.6× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 15 | 15 | 1/1 | 0.43s | 6.04s | 14.2× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.04s | 26.9× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.1× |  |
| PASS | S11 | WT2 on a diverged branch (src/features/f12/m8.ts, src/features/f1/m15.ts) [WT2] | 7 | 7 | 0/0 | 0.38s | 6.23s | 16.3× | yes |
| PASS | S11 | WT2 back on the base commit [WT2] | 0 | 0 | 0/0 | 0.23s | 6.35s | 28.0× | yes |
| PASS | S11 | WT1 run [WT1] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.3× |  |
| PASS | S12 | WT2 changes vitest.config.ts [WT2] | 500 | 500 | 0/0 | 6.66s | 6.35s | 1.0× | yes |
| PASS | S12 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.24s | 6.04s | 25.5× |  |
| PASS | S12 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.8× |  |
| PASS | S13 | WT1 --cas-lockfile=whole, base lockfile (separate key space: all run) [WT1] | 500 | 500 | 0/0 | 6.73s | 6.04s | 0.9× |  |
| PASS | S13 | WT2 adds a comment to the lockfile (no lock entry changes): all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.1× |  |
| PASS | S13 | same lockfile, --cas-lockfile=whole: everything reruns [WT2] | 500 | 500 | 0/0 | 6.49s | 6.04s | 0.9× |  |
| PASS | S13 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.04s | 26.9× |  |
| PASS | S13 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.2× |  |
| PASS | S13 | WT2 reverted, --cas-lockfile=whole: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.5× |  |
| PASS | S14 | WT1 with VITEST_CAS_ENV=BENCH_FLAG, BENCH_FLAG=a (new key: all run) [WT1] | 500 | 500 | 0/0 | 6.40s | 6.04s | 0.9× |  |
| PASS | S14 | WT2 with BENCH_FLAG=b: full miss [WT2] | 500 | 500 | 0/0 | 6.52s | 6.04s | 0.9× |  |
| PASS | S14 | WT2 with BENCH_FLAG=a: all hits [WT2] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.5× |  |
| PASS | S14 | WT2 with BENCH_FLAG unlisted: base results hit [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.2× |  |
| PASS | S15 | WT1 on a commit adding ms + left-pad to package.json (dependencies added: everything reruns) [WT1] | 500 | 500 | 0/0 | 7.07s | 6.00s | 0.8× |  |
| PASS | S15 | WT2 on the same commit: all hits [WT2] | 0 | 0 | 0/0 | 0.27s | 6.00s | 22.6× |  |
| PASS | S15 | WT2 bumps left-pad 1.2.0 -> 1.3.0 (imported by no test): all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.57s | 29.2× | yes |
| PASS | S15 | WT2 bumps ms 2.1.2 -> 2.1.3: exactly the 20 test files importing it rerun [WT2] | 20 | 20 | 0/0 | 0.66s | 6.84s | 10.4× | yes |
| PASS | S15 | WT1 (still ms 2.1.2): all hits [WT1] | 0 | 0 | 0/0 | 0.23s | 6.00s | 25.6× |  |
| PASS | S15 | WT2 bumps vitest 5.1.2 -> 5.1.1: everything reruns [WT2] | 500 | 500 | 0/0 | 6.90s | 6.11s | 0.9× | yes |
| PASS | S15 | WT2 back on the deps commit: all hits [WT2] | 0 | 0 | 0/0 | 0.25s | 6.00s | 23.8× |  |
| PASS | C1 | 2 worktrees cold at once (split 0/500) [WT1+WT2] | 500 | 500 | 0/0 | 7.11s | 12.41s¹ | 1.7× |  |
| PASS | C2 | 4 worktrees cold at once (split 495/0/0/5) [WT1+WT2+WT3+WT4] | 500 | 500 | 0/0 | 7.32s | 23.70s¹ | 3.2× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.24s | 11.77s | 48.5× | yes |
| PASS | C3 | WT2 edited src/core/c43.ts, concurrently with WT1 [WT2] | 202 | 202 | 0/0 | 3.00s | 11.79s | 3.9× | yes |
| PASS | C4 | WT1 edit A of src/core/c43.ts, concurrently [WT1] | 202 | 202 | 0/0 | 5.24s | 11.76s | 2.2× | yes |
| PASS | C4 | WT2 edit B of src/core/c43.ts, concurrently [WT2] | 202 | 202 | 0/0 | 5.19s | 11.71s | 2.3× | yes |
| PASS | C4 | WT1 re-run alone (edit A) [WT1] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.4× |  |
| PASS | C4 | WT2 re-run alone (edit B) [WT2] | 0 | 0 | 0/0 | 0.23s | 6.04s | 26.6× |  |
| PASS | C4 | WT1 again with --reporter=json (complete report) [WT1] | 202 | 202 | 0/0 | 5.29s | 6.04s | 1.1× |  |
| PASS | C4 | WT2 again with --reporter=json (complete report) [WT2] | 202 | 202 | 0/0 | 5.28s | 6.04s | 1.1× |  |
| PASS | C5 | WT2 run; src/core/c43.ts rewritten while it runs [WT2] | 202 | 202 | 0/0 | 2.84s | 6.04s | 2.1× |  |
| PASS | C5 | WT2 next run: those files execute again [WT2] | 202 | 202 | 0/0 | 2.91s | 6.04s | 2.1× |  |
| PASS | C5 | WT2 run after that: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.04s | 27.3× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).


### synth-2000: 9/9 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 2000 | 2000 | 0/0 | 26.55s | 25.34s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.47s | 25.33s | 54.4× | yes |
| PASS | S2 | WT2 edits leaf src/features/f10/m12.ts [WT2] | 3 | 3 | 0/0 | 0.62s | 25.15s | 40.5× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.46s | 25.12s | 54.2× | yes |
| PASS | S3 | WT2 edits core src/core/c22.ts (800 dependents) [WT2] | 800 | 800 | 0/0 | 11.41s | 25.14s | 2.2× | yes |
| PASS | C1 | 2 worktrees cold at once (split 1916/84) [WT1+WT2] | 2000 | 2000 | 0/0 | 27.78s | 48.08s¹ | 1.7× |  |
| PASS | C2 | 4 worktrees cold at once (split 48/1915/0/37) [WT1+WT2+WT3+WT4] | 2000 | 2000 | 0/0 | 31.02s | 94.01s¹ | 3.0× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.52s | 47.93s | 91.4× | yes |
| PASS | C3 | WT2 edited src/core/c22.ts, concurrently with WT1 [WT2] | 800 | 800 | 0/0 | 11.59s | 47.83s | 4.1× | yes |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### remeda: 17/17 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 195 | 195 | 0/0 | 3.56s | 3.40s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.21s | 3.38s | 16.1× | yes |
| PASS | S2 | WT2 edits leaf src/capitalize.ts [WT2] | 7 | 7 | 0/0 | 3.18s | 3.39s | 1.1× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.22s | 3.40s | 15.7× | yes |
| PASS | S3 | WT2 edits core src/internal/purryByArity.ts (98 dependents) [WT2] | 98 | 98 | 0/0 | 3.32s | 3.40s | 1.0× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.21s | 3.39s | 16.2× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 98 | 98 | 0/0 | 3.34s | 3.39s | 1.0× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.21s | 3.39s | 16.4× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.21s | 3.39s | 16.2× | yes |
| PASS | S7 | WT2 edits test file src/capitalize.test.ts [WT2] | 1 | 1 | 0/0 | 0.29s | 3.39s | 11.7× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.21s | 3.42s | 16.1× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.20s | 3.39s | 16.9× | yes |
| PASS | S10 | WT2 breaks src/capitalize.ts (7 dependents) [WT2] | 7 | 7 | 1/1 | 0.29s | 3.25s | 11.2× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 7 | 7 | 1/1 | 0.30s | 3.40s | 11.3× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.20s | 3.40s | 16.7× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.20s | 3.40s | 16.9× |  |
| PASS | C1 | 2 worktrees cold at once (split 0/195) [WT1+WT2] | 195 | 195 | 0/0 | 3.62s | 3.84s¹ | 1.1× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).


S15 rows: re-run of S15 alone (the first run's oracle after the vitest bump used a stale vitest path, a harness bug since fixed).

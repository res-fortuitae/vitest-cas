### synth-500: 63/63 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 500 | 500 | 0/0 | 6.39s | 6.12s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.22s | 6.15s | 27.7× | yes |
| PASS | S2 | WT2 edits leaf src/features/f12/m8.ts [WT2] | 2 | 2 | 0/0 | 0.38s | 6.26s | 16.4× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.22s | 6.24s | 28.2× | yes |
| PASS | S3 | WT2 edits core src/core/c43.ts (202 dependents) [WT2] | 202 | 202 | 0/0 | 2.95s | 6.26s | 2.1× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.25s | 27.9× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 202 | 202 | 0/0 | 2.96s | 6.25s | 2.1× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.23s | 6.32s | 27.6× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.23s | 6.28s | 27.6× | yes |
| PASS | S7 | WT2 edits test file test/f0/t15.test.ts [WT2] | 1 | 1 | 0/0 | 0.36s | 6.29s | 17.4× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.23s | 6.32s | 27.7× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.26s | 27.9× | yes |
| PASS | S8 | WT2 adds test file test/f0/t_new.test.ts [WT2] | 1 | 1 | 0/0 | 0.34s | 6.12s | 17.9× |  |
| PASS | S8 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.3× |  |
| PASS | S8 | WT2 removes the new test file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.20s | 27.9× | yes |
| PASS | S8 | WT2 prime --no-cas-strict-dirs (all run) [WT2] | 500 | 500 | 0/0 | 6.55s | 6.12s | 0.9× |  |
| PASS | S8 | WT2 adds src/features/f12/bench_extra.ts, strict dirs: dependents of src/features/f12/ rerun [WT2] | 99 | 99 | 0/0 | 1.57s | 6.19s | 3.9× | yes |
| PASS | S8 | same, --no-cas-strict-dirs: nothing reruns [WT2] | 0 | 0 | 0/0 | 0.20s | 6.12s | 29.9× |  |
| PASS | S8 | WT2 removes it: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.7× |  |
| PASS | S9 | WT2 deletes src/features/f0/m16.ts (10 dependents, 79 of its dir) [WT2] | 79 | 79 | 1/1 | 1.34s | 6.03s | 4.5× | yes |
| PASS | S9 | WT2 re-run: failures were not cached [WT2] | 10 | 10 | 1/1 | 0.37s | 6.12s | 16.7× |  |
| PASS | S9 | WT1 unaffected [WT1] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.8× |  |
| PASS | S9 | WT2 restores the file [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.8× |  |
| PASS | S10 | WT2 breaks src/features/f10/m1.ts (15 dependents) [WT2] | 15 | 15 | 1/1 | 0.42s | 6.04s | 14.3× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 15 | 15 | 1/1 | 0.42s | 6.12s | 14.7× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.5× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.5× |  |
| PASS | S11 | WT2 on a diverged branch (src/features/f12/m8.ts, src/features/f1/m15.ts) [WT2] | 7 | 7 | 0/0 | 0.38s | 6.04s | 15.7× | yes |
| PASS | S11 | WT2 back on the base commit [WT2] | 0 | 0 | 0/0 | 0.23s | 6.08s | 26.9× | yes |
| PASS | S11 | WT1 run [WT1] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.4× |  |
| PASS | S12 | WT2 changes vitest.config.ts [WT2] | 500 | 500 | 0/0 | 6.86s | 6.15s | 0.9× | yes |
| PASS | S12 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.23s | 6.12s | 26.6× |  |
| PASS | S12 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.23s | 6.12s | 27.1× |  |
| PASS | S13 | WT1 --cas-lockfile=whole, base lockfile (separate key space: all run) [WT1] | 500 | 500 | 0/0 | 6.41s | 6.12s | 1.0× |  |
| PASS | S13 | WT2 adds a comment to the lockfile (no lock entry changes): all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.4× |  |
| PASS | S13 | same lockfile, --cas-lockfile=whole: everything reruns [WT2] | 500 | 500 | 0/0 | 6.45s | 6.12s | 0.9× |  |
| PASS | S13 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.23s | 6.12s | 27.0× |  |
| PASS | S13 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.7× |  |
| PASS | S13 | WT2 reverted, --cas-lockfile=whole: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.7× |  |
| PASS | S14 | WT1 with VITEST_CAS_ENV=BENCH_FLAG, BENCH_FLAG=a (new key: all run) [WT1] | 500 | 500 | 0/0 | 6.34s | 6.12s | 1.0× |  |
| PASS | S14 | WT2 with BENCH_FLAG=b: full miss [WT2] | 500 | 500 | 0/0 | 6.41s | 6.12s | 1.0× |  |
| PASS | S14 | WT2 with BENCH_FLAG=a: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.7× |  |
| PASS | S14 | WT2 with BENCH_FLAG unlisted: base results hit [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 28.0× |  |
| PASS | S15 | WT1 on a commit adding ms + left-pad to package.json (dependencies added: everything reruns) [WT1] | 500 | 500 | 0/0 | 6.88s | 6.12s | 0.9× |  |
| PASS | S15 | WT2 on the same commit: all hits [WT2] | 0 | 0 | 0/0 | 0.28s | 6.12s | 22.0× |  |
| PASS | S15 | WT2 bumps left-pad 1.2.0 -> 1.3.0 (imported by no test): all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.48s | 29.0× | yes |
| PASS | S15 | WT2 bumps ms 2.1.2 -> 2.1.3: exactly the 20 test files importing it rerun [WT2] | 20 | 20 | 0/0 | 0.67s | 6.48s | 9.7× | yes |
| PASS | S15 | WT1 (still ms 2.1.2): all hits [WT1] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.3× |  |
| PASS | S15 | WT2 bumps vitest 5.1.2 -> 5.1.1: everything reruns [WT2] | 500 | 500 | 0/0 | 7.02s | 6.09s | 0.9× | yes |
| PASS | S15 | WT2 back on the deps commit: all hits [WT2] | 0 | 0 | 0/0 | 0.25s | 6.12s | 24.3× |  |
| PASS | C1 | 2 worktrees cold at once (split 0/500) [WT1+WT2] | 500 | 500 | 0/0 | 7.07s | 12.24s¹ | 1.7× |  |
| PASS | C2 | 4 worktrees cold at once (split 477/0/0/23) [WT1+WT2+WT3+WT4] | 500 | 500 | 0/0 | 6.97s | 22.90s¹ | 3.3× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.24s | 11.79s | 49.9× | yes |
| PASS | C3 | WT2 edited src/core/c43.ts, concurrently with WT1 [WT2] | 202 | 202 | 0/0 | 2.90s | 11.78s | 4.1× | yes |
| PASS | C4 | WT1 edit A of src/core/c43.ts, concurrently [WT1] | 202 | 202 | 0/0 | 5.32s | 11.71s | 2.2× | yes |
| PASS | C4 | WT2 edit B of src/core/c43.ts, concurrently [WT2] | 202 | 202 | 0/0 | 5.28s | 11.70s | 2.2× | yes |
| PASS | C4 | WT1 re-run alone (edit A) [WT1] | 0 | 0 | 0/0 | 0.23s | 6.12s | 27.1× |  |
| PASS | C4 | WT2 re-run alone (edit B) [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.6× |  |
| PASS | C4 | WT1 again with --reporter=json (complete report) [WT1] | 202 | 202 | 0/0 | 5.15s | 6.12s | 1.2× |  |
| PASS | C4 | WT2 again with --reporter=json (complete report) [WT2] | 202 | 202 | 0/0 | 5.15s | 6.12s | 1.2× |  |
| PASS | C5 | WT2 run; src/core/c43.ts rewritten while it runs [WT2] | 202 | 202 | 0/0 | 2.86s | 6.12s | 2.1× |  |
| PASS | C5 | WT2 next run: those files execute again [WT2] | 202 | 202 | 0/0 | 2.82s | 6.12s | 2.2× |  |
| PASS | C5 | WT2 run after that: all hits [WT2] | 0 | 0 | 0/0 | 0.22s | 6.12s | 27.6× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### synth-2000: 9/9 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 2000 | 2000 | 0/0 | 26.48s | 25.17s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.47s | 25.29s | 53.7× | yes |
| PASS | S2 | WT2 edits leaf src/features/f10/m12.ts [WT2] | 3 | 3 | 0/0 | 0.62s | 25.20s | 40.4× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.47s | 25.26s | 54.2× | yes |
| PASS | S3 | WT2 edits core src/core/c22.ts (800 dependents) [WT2] | 800 | 800 | 0/0 | 11.54s | 25.18s | 2.2× | yes |
| PASS | C1 | 2 worktrees cold at once (split 1992/8) [WT1+WT2] | 2000 | 2000 | 0/0 | 27.80s | 48.60s¹ | 1.7× |  |
| PASS | C2 | 4 worktrees cold at once (split 2000/0/0/0) [WT1+WT2+WT3+WT4] | 2000 | 2000 | 0/0 | 31.18s | 94.93s¹ | 3.0× |  |
| PASS | C3 | WT1 warm run, concurrently with WT2 [WT1] | 0 | 0 | 0/0 | 0.52s | 48.40s | 93.4× | yes |
| PASS | C3 | WT2 edited src/core/c22.ts, concurrently with WT1 [WT2] | 800 | 800 | 0/0 | 11.55s | 48.50s | 4.2× | yes |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

### remeda: 17/17 steps passed

| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |
|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|
| PASS | S1 | WT1 cold run [WT1] | 195 | 195 | 0/0 | 3.58s | 3.41s | 1.0× |  |
| PASS | S1 | WT2 run (same commit, shared store) [WT2] | 0 | 0 | 0/0 | 0.21s | 3.46s | 16.6× | yes |
| PASS | S2 | WT2 edits leaf src/capitalize.ts [WT2] | 7 | 7 | 0/0 | 3.19s | 3.39s | 1.1× | yes |
| PASS | S2 | WT1 run (unedited) [WT1] | 0 | 0 | 0/0 | 0.21s | 3.41s | 16.0× | yes |
| PASS | S3 | WT2 edits core src/internal/purryByArity.ts (98 dependents) [WT2] | 98 | 98 | 0/0 | 3.34s | 3.40s | 1.0× | yes |
| PASS | S4 | WT1 applies the identical edits [WT1] | 0 | 0 | 0/0 | 0.21s | 3.40s | 16.2× | yes |
| PASS | S5 | WT1 applies a different edit to the core file [WT1] | 98 | 98 | 0/0 | 3.33s | 3.38s | 1.0× | yes |
| PASS | S6 | WT2 reverts its edits [WT2] | 0 | 0 | 0/0 | 0.21s | 3.40s | 16.3× | yes |
| PASS | S6 | WT1 (reverted) run [WT1] | 0 | 0 | 0/0 | 0.21s | 3.39s | 16.1× | yes |
| PASS | S7 | WT2 edits test file src/capitalize.test.ts [WT2] | 1 | 1 | 0/0 | 0.29s | 3.38s | 11.7× | yes |
| PASS | S7 | WT2 re-run [WT2] | 0 | 0 | 0/0 | 0.21s | 3.41s | 16.2× | yes |
| PASS | S7 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.20s | 3.40s | 16.7× | yes |
| PASS | S10 | WT2 breaks src/capitalize.ts (7 dependents) [WT2] | 7 | 7 | 1/1 | 0.29s | 3.26s | 11.3× | yes |
| PASS | S10 | WT2 re-run: still executed (never cached) [WT2] | 7 | 7 | 1/1 | 0.30s | 3.41s | 11.5× |  |
| PASS | S10 | WT1 still all hits [WT1] | 0 | 0 | 0/0 | 0.20s | 3.41s | 16.7× |  |
| PASS | S10 | WT2 reverted [WT2] | 0 | 0 | 0/0 | 0.20s | 3.41s | 16.7× |  |
| PASS | C1 | 2 worktrees cold at once (split 4/191) [WT1+WT2] | 195 | 195 | 0/0 | 3.90s | 3.90s¹ | 1.0× |  |

"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.
¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).

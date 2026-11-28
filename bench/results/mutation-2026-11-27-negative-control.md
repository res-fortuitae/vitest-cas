# vitest-cas mutation harness: 2026-11-27

Seed 1, 6 trials per project, shared-worktree fraction 0.5, overlay on. vitest-cas build `dist/cli.js` (6123de637c6f55ef) with `--no-cas-strict-dirs`, kinds glob-new-file,shadow-js,new-file, vitest-cas commit 02ffbd6d79. Apple M4 Pro, macOS 27.2.1, Node v24.16.0.

| project | vitest | test files | trials | effective | changed files | violations | recall | precision | wasted (cacheable) | exit mismatches | median cas / plain |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| jotai `49d91d5` | 5.1.0 | 44 | 6 | 1 | 1 | 1 | 0.0% | 100.0% | 0 (0) | 1 | 0.2s / 2.8s |
| remeda `b7d47c0` | 5.0.5 | 196 | 6 | 4 | 4 | 6 | 0.0% | 100.0% | 0 (0) | 4 | 0.2s / 3.4s |

- **effective**: trials where at least one test file changed result under plain Vitest. **changed files**: sum over trials.
- **recall**: changed files vitest-cas ran (did not serve from cache). Must be 100%.
- **precision**: files vitest-cas ran whose result did change / files it ran. **wasted**: ran with an unchanged result; *cacheable* leaves out files that run even on a clean tree (never recorded: skipped tests, typecheck, ...).

## jotai

https://github.com/pmndrs/jotai at `49d91d544a228d8210c92c99b741f293645b6356` + overlay commit `52ee72a4eb`, Vitest root `.`, args `(none)`. Vitest 5.1.0, 44 test files, 414 passing tests. Baseline `vitest run` 2.9s; cas cold ran 44, warm served 44/44 (always run: none). Baseline failing: 0, flaky between two baseline runs: none. Harness wall time 33.3s.

| kind | trials | effective | changed files | cas ran | wasted (cacheable) | violations |
|---|---:|---:|---:|---:|---:|---:|
| shadow-js | 3 | 0 | 0 | 0 | 0 (0) | 0 |
| new-file | 2 | 0 | 0 | 0 | 0 (0) | 0 |
| glob-new-file | 1 | 1 | 1 | 0 | 0 (0) | 1 |

Shared-store trials (second worktree, after the first recorded its passes): 1, files run there 44 (failing or always-run: 0), exit mismatches 0. Warm checks of the clean tree: none. Trials where cas and plain disagree on a file both ran: 0. Timeouts: 0. Unconfirmed (flaky) candidates: 0.

### Violations (1)

#### jotai trial 0 (wt1): `tests/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add tests/__cas_overlay__/glob/mutant_jotai_0.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0` (confirm run `failed p3 f1 s0 t0`); served from cache.

Reproduce: `node bench/mutation.mjs --projects jotai --seed 1 --trials 1 --only-trials 0 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `52ee72a4eb819a851ef3efa9d670dd0220623c77`:

```diff
diff --git a/tests/__cas_overlay__/glob/mutant_jotai_0.ts b/tests/__cas_overlay__/glob/mutant_jotai_0.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/tests/__cas_overlay__/glob/mutant_jotai_0.ts
@@ -0,0 +1 @@
+export const value = 100
```

`vitest-cas explain` in the mutated tree:

```
|jotai| tests/__cas_overlay__/cas-overlay.test.ts (pool forks)
  fingerprint: 651c540ea5032f31f39536437cae63e6369a8447cf070f50fd3851df1a9217a4
    schema: vitest-cas/2
    vitest: 5.1.0
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: 223bcd1116bbc500488d786a9b1aa42977e5e69a2efc9e3d0b07e2e4d903a303
    config: 1a4a8d75c6aa707ebd51d9079e271aa3104ce2e1f112eca919b03048eee64c7f
    options: e52519096750f6666e55ab865a51ca9726b418e755f2cc5fe882c52aa2f77824
    envFiles: dcf353e53f6f8820bc81977bb680dae6e6005edc1053e6b6344cb4e05f55c068
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: tests/setup.ts, vitest.config.mts
  manifest key: 1b3c1f757a6acd770b15b60eaf71e41654a6b7538d1cff0209896f357d94a4cd
  manifest: 1 dependency set(s)
  [0] content key 878788275ef027a2a0f39b0223d408a82da24d81bf6707e878a3efd01543c37f: HIT
      4 tests, 2ms, by Mac at 2026-11-27T03:22:52.230Z
      .env
      tests/__cas_overlay__/asset.txt
      tests/__cas_overlay__/cas-overlay.test.ts
      tests/__cas_overlay__/fixture.json
      tests/__cas_overlay__/glob/a.ts
      tests/__cas_overlay__/glob/b.ts
      tests/__cas_overlay__/helper.ts
      tests/__cas_overlay__/style.css
      tests/setup.ts
      vitest.config.mts
  => HIT (would be served from cache)
```

## remeda

https://github.com/remeda/remeda at `b7d47c0acee6a7ae55f1e2312d275e50a0612e73` + overlay commit `e5abd5ece1`, Vitest root `packages/remeda`, args `--project runtime --project prop`. Vitest 5.0.5, 196 test files, 3021 passing tests. Baseline `vitest run` 3.5s; cas cold ran 196, warm served 196/196 (always run: none). Baseline failing: 0, flaky between two baseline runs: none. Harness wall time 48.4s.

| kind | trials | effective | changed files | cas ran | wasted (cacheable) | violations |
|---|---:|---:|---:|---:|---:|---:|
| glob-new-file | 4 | 4 | 4 | 0 | 0 (0) | 6 |
| shadow-js | 2 | 0 | 0 | 0 | 0 (0) | 0 |

Shared-store trials (second worktree, after the first recorded its passes): 3, files run there 0 (failing or always-run: 0), exit mismatches 2. Warm checks of the clean tree: none. Trials where cas and plain disagree on a file both ran: 0. Timeouts: 0. Unconfirmed (flaky) candidates: 0.

### Violations (6)

#### remeda trial 1 (wt1): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_1.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0` (confirm run `failed p3 f1 s0 t0`); served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 2 --only-trials 1 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_1.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_1.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_1.ts
@@ -0,0 +1 @@
+export const value = 100
```

`vitest-cas explain` in the mutated tree:

```
|runtime| src/__cas_overlay__/cas-overlay.test.ts (pool forks)
  fingerprint: cfaf60f164d17955c73cd5d3f43838cebe1ada1ca48f0e0f8250302ed36b5638
    schema: vitest-cas/2
    vitest: 5.0.5
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: 0465e74db1887662e67c5fb5c4cbc80fa9be712f50e54b35409ee485e1fc381e
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: aaa0cc617f5e8817dc2f1ba4f9bf335e8705ead723fb47893f1bd6eb65432735
  manifest: 1 dependency set(s)
  [0] content key 2dee621e0be64664826aca8e1a2b41493bef399d2b36c13e301bd61a7d6db5b2: HIT
      4 tests, 0ms, by Mac at 2026-11-27T03:23:27.452Z
      src/__cas_overlay__/asset.txt
      src/__cas_overlay__/cas-overlay.test.ts
      src/__cas_overlay__/fixture.json
      src/__cas_overlay__/glob/a.ts
      src/__cas_overlay__/glob/b.ts
      src/__cas_overlay__/helper.ts
      src/__cas_overlay__/style.css
      vitest.config.ts
  => HIT (would be served from cache)

--- stderr
Testing types with tsc and vue-tsc is an experimental feature.
Breaking changes might not follow SemVer, please pin Vitest's version when using it.
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/.claude/worktrees/agent-a77b2c960cc449a4e/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
```

#### remeda trial 2 (wt1): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_2.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0` (confirm run `failed p3 f1 s0 t0`); served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 3 --only-trials 2 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_2.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_2.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_2.ts
@@ -0,0 +1 @@
+export const value = 100
```

`vitest-cas explain` in the mutated tree:

```
|runtime| src/__cas_overlay__/cas-overlay.test.ts (pool forks)
  fingerprint: cfaf60f164d17955c73cd5d3f43838cebe1ada1ca48f0e0f8250302ed36b5638
    schema: vitest-cas/2
    vitest: 5.0.5
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: 0465e74db1887662e67c5fb5c4cbc80fa9be712f50e54b35409ee485e1fc381e
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: aaa0cc617f5e8817dc2f1ba4f9bf335e8705ead723fb47893f1bd6eb65432735
  manifest: 1 dependency set(s)
  [0] content key 2dee621e0be64664826aca8e1a2b41493bef399d2b36c13e301bd61a7d6db5b2: HIT
      4 tests, 0ms, by Mac at 2026-11-27T03:23:27.452Z
      src/__cas_overlay__/asset.txt
      src/__cas_overlay__/cas-overlay.test.ts
      src/__cas_overlay__/fixture.json
      src/__cas_overlay__/glob/a.ts
      src/__cas_overlay__/glob/b.ts
      src/__cas_overlay__/helper.ts
      src/__cas_overlay__/style.css
      vitest.config.ts
  => HIT (would be served from cache)

--- stderr
Testing types with tsc and vue-tsc is an experimental feature.
Breaking changes might not follow SemVer, please pin Vitest's version when using it.
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/.claude/worktrees/agent-a77b2c960cc449a4e/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
```

#### remeda trial 4 (wt1): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_4.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0` (confirm run `failed p3 f1 s0 t0`); served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 5 --only-trials 4 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts
@@ -0,0 +1 @@
+export const value = 100
```

`vitest-cas explain` in the mutated tree:

```
|runtime| src/__cas_overlay__/cas-overlay.test.ts (pool forks)
  fingerprint: cfaf60f164d17955c73cd5d3f43838cebe1ada1ca48f0e0f8250302ed36b5638
    schema: vitest-cas/2
    vitest: 5.0.5
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: 0465e74db1887662e67c5fb5c4cbc80fa9be712f50e54b35409ee485e1fc381e
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: aaa0cc617f5e8817dc2f1ba4f9bf335e8705ead723fb47893f1bd6eb65432735
  manifest: 1 dependency set(s)
  [0] content key 2dee621e0be64664826aca8e1a2b41493bef399d2b36c13e301bd61a7d6db5b2: HIT
      4 tests, 0ms, by Mac at 2026-11-27T03:23:27.452Z
      src/__cas_overlay__/asset.txt
      src/__cas_overlay__/cas-overlay.test.ts
      src/__cas_overlay__/fixture.json
      src/__cas_overlay__/glob/a.ts
      src/__cas_overlay__/glob/b.ts
      src/__cas_overlay__/helper.ts
      src/__cas_overlay__/style.css
      vitest.config.ts
  => HIT (would be served from cache)

--- stderr
Testing types with tsc and vue-tsc is an experimental feature.
Breaking changes might not follow SemVer, please pin Vitest's version when using it.
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/.claude/worktrees/agent-a77b2c960cc449a4e/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
```

#### remeda trial 4 (wt2): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_4.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0`; served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 5 --only-trials 4 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_4.ts
@@ -0,0 +1 @@
+export const value = 100
```

#### remeda trial 5 (wt1): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_5.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0` (confirm run `failed p3 f1 s0 t0`); served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 6 --only-trials 5 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts
@@ -0,0 +1 @@
+export const value = 100
```

`vitest-cas explain` in the mutated tree:

```
|runtime| src/__cas_overlay__/cas-overlay.test.ts (pool forks)
  fingerprint: cfaf60f164d17955c73cd5d3f43838cebe1ada1ca48f0e0f8250302ed36b5638
    schema: vitest-cas/2
    vitest: 5.0.5
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: 0465e74db1887662e67c5fb5c4cbc80fa9be712f50e54b35409ee485e1fc381e
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: aaa0cc617f5e8817dc2f1ba4f9bf335e8705ead723fb47893f1bd6eb65432735
  manifest: 1 dependency set(s)
  [0] content key 2dee621e0be64664826aca8e1a2b41493bef399d2b36c13e301bd61a7d6db5b2: HIT
      4 tests, 0ms, by Mac at 2026-11-27T03:23:27.452Z
      src/__cas_overlay__/asset.txt
      src/__cas_overlay__/cas-overlay.test.ts
      src/__cas_overlay__/fixture.json
      src/__cas_overlay__/glob/a.ts
      src/__cas_overlay__/glob/b.ts
      src/__cas_overlay__/helper.ts
      src/__cas_overlay__/style.css
      vitest.config.ts
  => HIT (would be served from cache)

--- stderr
Testing types with tsc and vue-tsc is an experimental feature.
Breaking changes might not follow SemVer, please pin Vitest's version when using it.
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/.claude/worktrees/agent-a77b2c960cc449a4e/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
```

#### remeda trial 5 (wt2): `src/__cas_overlay__/cas-overlay.test.ts`

Mutation: glob-new-file/new-match: add src/__cas_overlay__/glob/mutant_remeda_5.ts to a directory read by import.meta.glob. Baseline `passed p4 f0 s0 t0`, under the mutation `failed p3 f1 s0 t0`; served from cache.

Reproduce: `node bench/mutation.mjs --projects remeda --seed 1 --trials 6 --only-trials 5 --kinds glob-new-file,shadow-js,new-file --cas-args='--no-cas-strict-dirs'`, or by hand at `e5abd5ece1380bbe7679c39f4818b746ce7ef6c1`:

```diff
diff --git a/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts
new file mode 100644
index 0000000..aec3a37
--- /dev/null
+++ b/packages/remeda/src/__cas_overlay__/glob/mutant_remeda_5.ts
@@ -0,0 +1 @@
+export const value = 100
```


# vitest-cas mutation harness: 2026-11-27

Seed 1, 6 trials per project, shared-worktree fraction 0.5, overlay on. vitest-cas build `dist/cli.js` (b5312ca8e8cca14c) with `--no-cas-strict-dirs`, kinds glob-new-file,shadow-js,new-file, vitest-cas commit 02ffbd6d79 (src dirty). Apple M4 Pro, macOS 27.2.1, Node v24.16.0.

| project | vitest | test files | trials | effective | changed files | violations | recall | precision | wasted (cacheable) | exit mismatches | median cas / plain |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| jotai `49d91d5` | 5.1.0 | 44 | 6 | 1 | 1 | 1 | 0.0% | 100.0% | 0 (0) | 1 | 0.2s / 3.2s |
| remeda `b7d47c0` | 5.0.5 | 196 | 6 | 4 | 4 | 6 | 0.0% | 100.0% | 0 (0) | 4 | 0.2s / 3.5s |

- **effective**: trials where at least one test file changed result under plain Vitest. **changed files**: sum over trials.
- **recall**: changed files vitest-cas ran (did not serve from cache). Must be 100%.
- **precision**: files vitest-cas ran whose result did change / files it ran. **wasted**: ran with an unchanged result; *cacheable* leaves out files that run even on a clean tree (never recorded: skipped tests, typecheck, ...).

## jotai

https://github.com/pmndrs/jotai at `49d91d544a228d8210c92c99b741f293645b6356` + overlay commit `52ee72a4eb`, Vitest root `.`, args `(none)`. Vitest 5.1.0, 44 test files, 414 passing tests. Baseline `vitest run` 3.0s; cas cold ran 44, warm served 44/44 (always run: none). Baseline failing: 0, flaky between two baseline runs: none. Harness wall time 38.3s.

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
  fingerprint: cf62567d7bb6f3d249c13281f2b588bc6bc36a32b03d636f2af72df215b24870
    schema: vitest-cas/3
    vitest: 5.1.0
    vite: 8.0.10
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:f7ef87938f8475df5a5297920a090fefdf69f58510e8c5ef6ee588bba15fd559
    pmConfig: 52a1468fad358c136bafb91c74ffb54941e4c46d8e038bf2b8b1ff23a48a19da
    config: 1a4a8d75c6aa707ebd51d9079e271aa3104ce2e1f112eca919b03048eee64c7f
    options: e52519096750f6666e55ab865a51ca9726b418e755f2cc5fe882c52aa2f77824
    envFiles: dcf353e53f6f8820bc81977bb680dae6e6005edc1053e6b6344cb4e05f55c068
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: tests/setup.ts, vitest.config.mts
  manifest key: 2859652dda6a076d94e6f8572d33f7179de6bf55d16cbcec0e2c3aaa5b2bcb99
  lease key: 713fd6c9dfdf8ec889416a9b58fe8f4939ecb988445848102120d758a4d37339
  manifest: 1 dependency set(s)
  [0] content key 147bfba8be749ed63a0e8e620421ba731da55b2f95af26cd0059545e88ec0dba: HIT
      4 tests, 2ms, by Mac at 2026-11-27T07:15:10.789Z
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

https://github.com/remeda/remeda at `b7d47c0acee6a7ae55f1e2312d275e50a0612e73` + overlay commit `e5abd5ece1`, Vitest root `packages/remeda`, args `--project runtime --project prop`. Vitest 5.0.5, 196 test files, 3021 passing tests. Baseline `vitest run` 3.7s; cas cold ran 196, warm served 196/196 (always run: none). Baseline failing: 0, flaky between two baseline runs: none. Harness wall time 50.4s.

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
  fingerprint: d0da3d2a69fa1da00a19420b827db3c0b9d044f4633eb84b5d121559fcb93835
    schema: vitest-cas/3
    vitest: 5.0.5
    vite: 7.3.7
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:5cba2e97ac9381b4ea45f7a7540fbcdf04a3496749da7282bd3bb6a64248554e
    pmConfig: 37dbaf24f2a460a064920a488efefdc2415a84a67f227a230f35900ed5ce8fab
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: 652daf830e581e5a76480ec3391d1065d429d727f72432b0e6a07ff7f295cec0
  lease key: 2af4cba5de8e3adca1ab16b8cbc7273acd77528256d4635225effa098df48499
  manifest: 1 dependency set(s)
  [0] content key ab0711472a390d134619b1354daf575cf83ea70024aead7e2dad577f4b08a236: HIT
      4 tests, 0ms, by Mac at 2026-11-27T07:15:50.445Z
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
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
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
  fingerprint: d0da3d2a69fa1da00a19420b827db3c0b9d044f4633eb84b5d121559fcb93835
    schema: vitest-cas/3
    vitest: 5.0.5
    vite: 7.3.7
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:5cba2e97ac9381b4ea45f7a7540fbcdf04a3496749da7282bd3bb6a64248554e
    pmConfig: 37dbaf24f2a460a064920a488efefdc2415a84a67f227a230f35900ed5ce8fab
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: 652daf830e581e5a76480ec3391d1065d429d727f72432b0e6a07ff7f295cec0
  lease key: 2af4cba5de8e3adca1ab16b8cbc7273acd77528256d4635225effa098df48499
  manifest: 1 dependency set(s)
  [0] content key ab0711472a390d134619b1354daf575cf83ea70024aead7e2dad577f4b08a236: HIT
      4 tests, 0ms, by Mac at 2026-11-27T07:15:50.445Z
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
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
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
  fingerprint: d0da3d2a69fa1da00a19420b827db3c0b9d044f4633eb84b5d121559fcb93835
    schema: vitest-cas/3
    vitest: 5.0.5
    vite: 7.3.7
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:5cba2e97ac9381b4ea45f7a7540fbcdf04a3496749da7282bd3bb6a64248554e
    pmConfig: 37dbaf24f2a460a064920a488efefdc2415a84a67f227a230f35900ed5ce8fab
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: 652daf830e581e5a76480ec3391d1065d429d727f72432b0e6a07ff7f295cec0
  lease key: 2af4cba5de8e3adca1ab16b8cbc7273acd77528256d4635225effa098df48499
  manifest: 1 dependency set(s)
  [0] content key ab0711472a390d134619b1354daf575cf83ea70024aead7e2dad577f4b08a236: HIT
      4 tests, 0ms, by Mac at 2026-11-27T07:15:50.445Z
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
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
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
  fingerprint: d0da3d2a69fa1da00a19420b827db3c0b9d044f4633eb84b5d121559fcb93835
    schema: vitest-cas/3
    vitest: 5.0.5
    vite: 7.3.7
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:5cba2e97ac9381b4ea45f7a7540fbcdf04a3496749da7282bd3bb6a64248554e
    pmConfig: 37dbaf24f2a460a064920a488efefdc2415a84a67f227a230f35900ed5ce8fab
    config: 93bfae66cdd53c1d2e459134f28fe9353500862c30d8ea00da4b7234498abd4d
    options: ac27d0bdecf8b7693591841a3c505ba19f8013a1b3ed9e9437db543a9cabfe91
    envFiles: c9d4b94d03b834d07d023f3d5207cbd54db763e8034d4c4b4a308300a72625db
    env: 98842c181377d410643c7aba69650d856ad624a5ac6a8a2a8e0f0a482a63a01f
    inputs: d55c212c22fe95f38ed4ea8faa8c9f5f35669f62de13b7ab0c4b7e61b555c90e
    salt: 
  options: (omitted)
  config files: vitest.config.ts
  manifest key: 652daf830e581e5a76480ec3391d1065d429d727f72432b0e6a07ff7f295cec0
  lease key: 2af4cba5de8e3adca1ab16b8cbc7273acd77528256d4635225effa098df48499
  manifest: 1 dependency set(s)
  [0] content key ab0711472a390d134619b1354daf575cf83ea70024aead7e2dad577f4b08a236: HIT
      4 tests, 0ms, by Mac at 2026-11-27T07:15:50.445Z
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
[tsconfig-paths] An error occurred while parsing "/Users/stvya/.t3/scratch/2026-11-26-now-i-want-you-to-dae6c49b/vitest-cas/bench/.work/remeda/packages/docs/tsconfig.json". See below for details. To disable this message, set the `ignoreConfigErrors` option to true.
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


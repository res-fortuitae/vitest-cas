# vitest-cas

A content-addressed test result cache for [Vitest](https://vitest.dev) 3.2 – 5.x.
`vitest-cas run` skips test files that already **passed with byte-identical inputs**.
It shares those results across every git worktree on a machine, through one local
directory, and across machines, through any Turborepo-protocol remote cache
(a server ships with it as `vitest-cas serve`).

```
$ vitest-cas run
vitest-cas: 212/218 test files served from cache (local 180, remote 32), running 6
 ...vitest output for the 6 files...
vitest-cas: recorded 6 passing test files
```

## Why

- **Vitest `--since-last-run`** relies on mtimes and on state kept in one checkout.
  A fresh clone, a new worktree, a `git checkout` that touches files, or another
  machine starts from zero.
- **Turborepo / Nx task caching** works at package granularity. When one file in a
  package changes, every test in that package reruns.
- **vitest-cas** keys each *test file* on the content of the modules it actually
  loaded, as recorded by Vitest's `experimental.recordDependencies` (5.0.4+) or by a
  collector vitest-cas injects (3.2 – 5.0.3). Keys hold only
  root-relative paths and content hashes, so the same commit has the same key in
  every worktree and on every machine.

## Quick start

Requirements: Node >= 22.18, `vitest` >= 3.2 < 6 (peer dependency). See
[Supported versions](#supported-versions).

## Supported versions

Tested in CI-style matrix (`pnpm test:matrix`) on every combination below:

| Vitest | Vite | Where per-file dependencies come from |
|---|---|---|
| 3.2.x | 5, 6, 7 | injected collector |
| 4.0.x | 6, 7 | injected collector |
| 4.1.x | 7, 8 | injected collector |
| 5.0.x | 7, 8 | native `experimental.recordDependencies` (5.0.4+; collector on 5.0.0 – 5.0.3) |
| 5.1.x | 7, 8 | native `experimental.recordDependencies` |

Vite only matters through Vitest: each Vitest major supports its own Vite range.
vitest-cas loads the **project's** `vitest` (resolved from the Vitest root), not its own copy.

**Injected collector (Vitest < 5.0.4).** vitest-cas writes a small setup file next to the
project's `vitest` package (`node_modules/.vitest-cas/collector.mjs`, safe to delete) and
adds it to every project's `setupFiles`. Its file-level `afterAll` copies the worker's
module cache (every module the test file resolved or evaluated, including dynamic imports
run during tests, `vi.mock` factory imports, `__mocks__` files and mocked originals) plus
the snapshot file into the test module's `meta`. The main process adds files Vite plugins
watch and the modules global setup loaded. On the probe fixture this gives exactly the
set Vitest 5.1's recorder gives. Differences from the native recorder:

- Results are **not recorded** (files always run) in browser mode, with
  `experimental.viteModuleRunner: false`, `isolate: false` (records would depend on file
  order) or `sequence.hooks: 'parallel'`.
- `toMatchFileSnapshot` targets are not recorded below 5.0; add them via `--cas-inputs`.
- Global setup dependencies for the root project are a superset (everything the main
  runner loaded).
- The collector appears in the resolved `setupFiles` as `<vitest-cas-collector>` and is
  left out of the config-file hash, so keys do not depend on where it was written.

**Other per-version notes.** Below 5.1 the pool re-shards every batch, so vitest-cas
shards once itself and clears `config.shard`. Vitest 5.0.x writes `dependencies.json`
format version 1 (no timestamps): that on-disk fallback is parsed but never trusted for
recording; the in-process capture is used instead.

**Vitest < 3.2** (≈8% of downloads) lacks the programmatic API vitest-cas needs
(`runTestSpecifications`, `TestModule.state()`, `onTestModuleEnd`). `vitest-cas run`
prints a warning and runs plain Vitest uncached, with Vitest's exit code.

```sh
pnpm add -D vitest-cas          # or npm / yarn
npx vitest-cas run              # instead of `vitest run`; takes the same args
npx vitest-cas run src/foo --reporter dot
npx vitest-cas run -- --some-vitest-flag   # everything after `--` goes to Vitest untouched
```

Files served from the cache count as passed and do not appear in Vitest's output.
If every selected file is a hit, no tests are run, though Vitest still loads its
config. The exit code is the exit code of the files that did run (unhandled errors
fail it unless `dangerouslyIgnoreUnhandledErrors` is set; when `--bail` stops the
run, files that were waiting on another process are not run and the exit code is 1).

## How keys are computed

All hashes are SHA-256 and every path is POSIX and relative to the Vitest root.

1. **Toolchain fingerprint (H0)**, one per Vitest project. It hashes these parts,
   in this order:
   - `schema` (`vitest-cas/2`), `vitest` version, `node` (`process.version`),
     `platform`, `arch`;
   - `lockfile`: the first of `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`,
     `bun.lock`, `bun.lockb`, `npm-shrinkwrap.json`, found by searching from the
     root up through its ancestors (`none` if none exists);
   - `config`: contents of the root and project Vite/Vitest config files, their
     `configFileDependencies`, `setupFiles` and `globalSetup`;
   - `options`: the result-affecting **resolved** project options, so CLI flags and
     programmatic options count, not only the config file. These are `environment`,
     `environmentOptions`, `globals`, `pool`, `execArgv`, `isolate`,
     `fileParallelism`, `testTimeout`, `hookTimeout`, `retry`, `repeats`, `mode`,
     `typecheck`, `browser` (`enabled`, `name`, `provider`, `instances`), `env`,
     `alias`, `server.deps`, `deps`, `css`, `sequence` (`shuffle`, `concurrent`,
     `hooks`, `setupFiles`; `seed` only when shuffling), `expect`, `fakeTimers`,
     `unstubEnvs`, `unstubGlobals`, `restoreMocks`, `clearMocks`, `mockReset`,
     `defines`, `setupFiles`, `globalSetup`, `runner`, `maxConcurrency`,
     `includeSource`, snapshot serializers/format, `chaiConfig`, `diff`, `tags`,
     `experimental`, `dangerouslyIgnoreUnhandledErrors`, `injectCjsGlobals`, and
     Vite's `mode`, `define`, `envPrefix` and `resolve` (`conditions`,
     `externalConditions`, `mainFields`, `extensions`, `alias`, `dedupe`,
     `preserveSymlinks`, SSR conditions). Reporters, output, filters, watch, shard,
     cache dirs, worker counts and the snapshot update mode are left out. The
     values are serialized with sorted keys (functions as their source, RegExps as
     `/source/flags`, cycles guarded), and every occurrence of the root (or the
     workspace, i.e. lockfile, directory) is replaced by a placeholder, so the part
     is the same in every worktree and on every machine. `vitest-cas explain` prints
     the serialized options;
   - `envFiles`: names and contents of every `.env*` file in Vite's `envDir`
     (default: the root), including files that did not exist when a result was
     recorded;
   - `env`: name and value of `NODE_OPTIONS`, `TZ`, `LANG`, `LC_ALL`, every set
     variable whose name starts with the project's Vite `envPrefix` (default
     `VITE_`), and each variable listed in `VITEST_CAS_ENV`. Unset and empty are
     different. `CI` is deliberately not included: it would keep every result
     recorded in CI from ever being served on a developer machine. Add it, or
     anything else, with `VITEST_CAS_ENV`;
   - `inputs`: the `VITEST_CAS_INPUTS` glob patterns and the contents of the files
     they match, excluding `node_modules`;
   - `salt`.
2. **Manifest**, keyed by `(H0, project, test file, pool)`. It lists the dependency
   sets that file loaded on its recent passing runs, newest first, at most 4
   (branches can differ).
3. **Result**, keyed by `(H0, project, test file, pool, sorted [(dep path, content
   hash)], strict directory inputs)`. The dependency set is what Vitest recorded for
   the file *in this process* (captured in memory; see below), plus the project's
   global setup dependencies and config files (`configFileDependencies` and existing
   `.env` files). A dependency that no longer exists hashes as `missing`.

### Strict directory inputs (default on)

Vitest records the modules a test file loaded, but some inputs change what gets
loaded without changing any loaded file: a new file matched by `import.meta.glob`,
a new `src/mod.js` that shadows `src/mod.ts` for `import '../src/mod'`, a
`package.json` `imports`/`exports` remap, a `tsconfig.json` change. So, for every
dependency, the content key also hashes:

- the listing (entry names and types, never contents) of the dependency's directory
  and of every ancestor directory up to the root;
- the contents of every `package.json`, `tsconfig*.json` and `jsconfig.json` in
  those directories.

For a dependency outside the root, the walk stops below the first directory that
contains the root. Directories inside `node_modules` are skipped. Listings leave
out `node_modules`, VCS dirs (`.git`, `.hg`, `.svn`), `.DS_Store`/`Thumbs.db`,
files ending in `.log`, `.tmp`, `.swp`, `.swo` or `~`, the vitest-cas store, Vite's
`cacheDir`, `.vitest` attachments and the coverage directory, and the project's own
test files. A new test file therefore never invalidates its siblings.

**Trade-off.** Any other new, deleted or renamed file in a dependency's directory
or an ancestor invalidates the results that depend on it. A new file at the root
(for example) invalidates every test, and untracked files that differ between
worktrees reduce cross-worktree hits. Turn it off with `--no-cas-strict-dirs` or
`VITEST_CAS_STRICT_DIRS=0` if your tests do not use glob imports, extensionless
imports that could be shadowed, `package.json` remaps or tsconfig-dependent
transforms. Results recorded in one mode are never served in the other.

### Lookup and recording

On lookup, each manifest entry is re-hashed against the working tree. If any
entry's result blob exists and is a passing record for the same project and file,
the file is a hit. `explain` uses the same code path. After a run, every file that
passed has its result blob written and its manifest updated.

Typecheck specs (`pool: typescript`, `typecheck.enabled`) are never looked up or
recorded. Their result depends on type-only imports, which Vitest does not record,
so they always run.

A result is **not** recorded when:

- the file failed;
- it passed zero tests (for example, all skipped or todo);
- any test was skipped (`.skip`, `skipIf`, `runIf`, `ctx.skip()`; only `.todo` is
  allowed). A static `.skip` cannot be told apart from a condition that depends on
  something outside the key;
- any test needed a retry to pass (`retryCount > 0` or flaky);
- it contains `.only`, or only part of it ran (`file:line`, test ids or names);
- the run had unhandled errors or was cancelled;
- Vitest did not record its dependencies in this process (for example, with
  `--no-cache`), or a configured `globalSetup` was not recorded;
- **its inputs changed during the run**. After the run every input is hashed
  again from scratch. Recording is skipped (`not cached: inputs changed during run`)
  if a dependency, a guarded directory listing or a directory config file differs
  from its pre-run hash, if a dependency is gone, if one was modified (mtime or
  ctime) after the run started, or if an entry appeared in an unlisted directory
  after the run started. On filesystems with whole-second timestamps the check
  uses a 2 s margin. Files hashed only after the run (not seen at lookup) count
  as modified if their timestamps are at or after the run start.

The dependency lists come from Vitest's in-memory `DependenciesCache.record` calls
made by this process, not from the shared `dependencies.json`, which another
Vitest process in the same worktree may be rewriting. If those Vitest internals
are not found, vitest-cas falls back to one read of `dependencies.json` and only
trusts records stamped after the run started.

## Sharing between worktrees on one machine

Every worktree uses the same local store: `$VITEST_CAS_DIR`, default
`~/.cache/vitest-cas`, laid out as `v1/blobs/<2 hex>/<key>` with atomic writes.
Worktree B is served whatever worktree A has already proven.

**In-flight dedupe.** When two processes on the same machine both miss on the same
`(H0, project, file, pool)`, the first takes a lease in `<dir>/v1/leases/`. The
others wait for it in parallel with their own work. While waiting they poll the
local store for the result as well as the lease, and they run the file themselves
only if it is still a miss once the lease is gone or the wait times out. A holder
releases each lease as soon as that batch's results are recorded, not at the end
of its run, so two worktrees that each hold some of the other's files never wait
on each other. A process never waits on a lease it holds itself, and a key that
appears twice in one run is claimed once. A lease is stale once its holder is dead
(same host) or after 10 minutes without a refresh. Waiting gives up after
`VITEST_CAS_DEDUPE_TIMEOUT_MS`, default 5 minutes. Turn dedupe off with
`--no-dedupe`. Files still missing after a wait run in a second Vitest run. Some
reporters write one document per run: `json`, `junit`, `html`, `tap`, `tap-flat`,
`blob`, `github-actions` and custom reporters. That document would describe only the
last batch. So when any of these reporters is configured, vitest-cas does not wait:
it runs files held by other processes itself, in the single run, and says so
(`not waiting on N files running elsewhere`). Those files may then execute twice on
the machine.

Maintenance:

```sh
vitest-cas stats                    # blob count and size
vitest-cas clean --older-than 14d   # prune blobs not read or written in 14 days (units: ms s m h d w)
vitest-cas clean                    # delete everything
```

## Remote cache

The client speaks the Turborepo remote-cache artifacts API:

- `GET` / `PUT {url}/v8/artifacts/{key}` with `Authorization: Bearer <token>`;
- `?teamId=` when `VITEST_CAS_TEAM` starts with `team_`, otherwise `?slug=`.

It works with the bundled server or with any compatible server, for example
[ducktors/turborepo-remote-cache](https://github.com/ducktors/turborepo-remote-cache).

Lookups go to the local store first. A file whose local manifest and result hit
costs no request to the remote at all, so a warm local store is as fast with a
remote configured (even a slow or unreachable one) as without. Only on a local
miss are manifests read from **both** stores and merged (union, local entries
first, at most 4), so a local manifest never hides dependency sets only the
remote knows. A remote hit and the merged manifest are copied into the local
store, so later runs are local hits even offline. Every manifest write merges with
both stores first, so a developer's write never drops CI's entries. Writes go to
both stores. With a remote, up to 64 lookups run at once (16 without): a remote
hit costs two sequential round trips (manifest, then result).

The remote **fails open**:

- each request times out after 10 s, or after 3 s while the remote has not answered
  any request yet in this process;
- a timeout before any answer (packets dropped: VPN down, firewall) disables the
  remote for the rest of the process at once, and requests still in flight are
  aborted, so an unreachable remote delays a run by about 3 s;
- 404 is a miss; 401/403 on a read (wrong token) disables the remote, 401/403 on a
  write (read-only token) disables uploads, each with one message;
- after 3 consecutive network errors or 5xx responses, the remote is disabled for
  the rest of the process, with one warning;
- a rejected signature or a missing tag is a miss, logged once per run.

Tests always run; a cache problem never fails a run.

Results are shared only between machines with the same toolchain: the exact Node
version (`process.version`, so 24.22.3 and 24.16.0 do not share), platform, arch,
Vitest version and lockfile. Paths are root-relative, so checkouts at different
absolute paths share. Hits never upload anything, and results recorded while the
remote was unreachable stay local: they are not pushed later. This was validated
end to end with Docker containers as machines; see
[BENCHMARKS.md](BENCHMARKS.md#across-machines-validated-end-to-end).

### `vitest-cas serve`

```sh
vitest-cas serve --cas-dir /var/cache/vitest-cas --host 0.0.0.0 --port 3939 \
  --token "$WRITE_TOKEN" --readonly-token "$READ_TOKEN"
# vitest-cas: serving /var/cache/vitest-cas at http://127.0.0.1:3939
```

The server implements `GET`/`HEAD`/`PUT /v8/artifacts/:hash` and
`GET /v8/artifacts/status`. It stores the `x-artifact-tag` header and returns it,
and caps artifacts at 50 MiB (413 above that).

Authentication works like this:

- with neither token set, anyone who can reach the server can read and write, and
  the server prints a warning;
- `--token` grants read and write;
- `--readonly-token` grants `GET`/`HEAD` only, and a `PUT` with it gets 403;
- any other token, or none, gets 401.

`--port 0` picks a free port, and the printed URL shows it. The host defaults to
`127.0.0.1`. The server stops on SIGINT or SIGTERM. Back up or prune its directory
like a local store, for example with `vitest-cas clean --cas-dir … --older-than 30d`.

### Signing

When `VITEST_CAS_SIGNATURE_KEY` is set:

- every upload carries `x-artifact-tag = base64(HMAC-SHA256(key, artifactKey + body))`;
- every remote artifact must carry a valid tag, or it is ignored (a miss).

Readers need the same key as writers. The local store is trusted and not
re-verified. When a remote URL is set without a signature key, `run` prints a
one-time warning.

### Threat model

A remote result tells vitest-cas to **skip** a test file, so whoever can write to the
remote can make failing tests look green on every reader.

- **The token controls writes.** Give CI the read/write token. Give developers the
  `--readonly-token` of `vitest-cas serve` (or your server's read-only equivalent),
  plus `VITEST_CAS_REMOTE_READONLY=1`, so a developer machine never uploads results.
- **The signature key controls what readers accept.** Without
  `VITEST_CAS_SIGNATURE_KEY`, readers trust anything on the remote, including
  artifacts uploaded by anyone with a write token, or by anyone at all on a server
  without tokens. With it, an artifact without a valid HMAC is a miss.
- **Signature key holders can forge.** The HMAC is symmetric: everyone who can
  verify can also sign. A developer with the key and any write access can upload
  results that verify. Keep write tokens away from key holders who should not
  publish results.
- The local store (`VITEST_CAS_DIR`) is trusted completely. Anyone who can write
  to it can make tests be skipped on that machine.

## CI recipe: CI writes, developers read

CI writes signed results:

```yaml
# GitHub Actions
- run: npx vitest-cas run
  env:
    VITEST_CAS_REMOTE_URL: https://vitest-cas.internal.example
    VITEST_CAS_TOKEN: ${{ secrets.VITEST_CAS_WRITE_TOKEN }}
    VITEST_CAS_SIGNATURE_KEY: ${{ secrets.VITEST_CAS_SIGNATURE_KEY }}
```

Developers read only:

```sh
export VITEST_CAS_REMOTE_URL=https://vitest-cas.internal.example
export VITEST_CAS_TOKEN=<read-only token>
export VITEST_CAS_SIGNATURE_KEY=<same key as CI>
export VITEST_CAS_REMOTE_READONLY=1
vitest-cas run
```

The HMAC key is symmetric: it shows that whoever wrote an artifact holds the key,
not that CI did. Use the read-only token to keep developers from uploading.

## Reference

### Commands

| Command | Description |
| --- | --- |
| `vitest-cas run [cas options] [vitest args/filters...] [-- vitest args...]` | Run like `vitest run`, with caching. |
| `vitest-cas explain <testfile> [cas options] [vitest args...]` | Show why a file would hit or miss. Runs nothing. |
| `vitest-cas serve [--cas-dir D] [--port 3939] [--host 127.0.0.1] [--token T] [--readonly-token T]` | Remote cache server. |
| `vitest-cas stats [--cas-dir D]` | Blob count and total size of the local store. |
| `vitest-cas clean [--cas-dir D] [--older-than 7d]` | Prune by age, or clear the store when `--older-than` is not given. |

### Options for `run` and `explain`

Precedence is flags, then environment, then defaults. Every argument that is not
listed here is passed to Vitest.

| Flag | Env var | Default | Meaning |
| --- | --- | --- | --- |
| `--cas-dir <dir>` | `VITEST_CAS_DIR` | `~/.cache/vitest-cas` | Local store, shared by all worktrees |
| `--remote-url <url>` | `VITEST_CAS_REMOTE_URL` | — | Turborepo-protocol remote cache |
| `--remote-readonly` | `VITEST_CAS_REMOTE_READONLY` | off | Never upload to the remote |
| — | `VITEST_CAS_TOKEN` | — | Bearer token for the remote |
| — | `VITEST_CAS_TEAM` | — | Team: `team_…` is sent as `teamId`, anything else as `slug` |
| — | `VITEST_CAS_SIGNATURE_KEY` | — | HMAC key for signing and verifying remote artifacts |
| `--no-read` | `VITEST_CAS_READ=0` | reads on | Always run, but still record results |
| `--no-write` | `VITEST_CAS_WRITE=0` | writes on | Do not record results |
| `--no-dedupe` | `VITEST_CAS_DEDUPE=0` | on | Do not wait for other local processes running the same file |
| — | `VITEST_CAS_DEDUPE_TIMEOUT_MS` | `300000` | Max wait for another process's lease |
| `--no-cas-strict-dirs` | `VITEST_CAS_STRICT_DIRS=0` | on | Do not key on directory listings and directory config files around dependencies (see "Strict directory inputs") |
| `--salt <s>` | `VITEST_CAS_SALT` | — | Extra key part; change it to invalidate everything |
| `--cas-env <A,B>` | `VITEST_CAS_ENV` | — | Extra env var names whose values are part of the key (in addition to `NODE_OPTIONS`, `TZ`, `LANG`, `LC_ALL` and `envPrefix` vars) |
| `--cas-inputs <g1,g2>` | `VITEST_CAS_INPUTS` | — | Extra input globs whose file contents are part of the key |
| `--no-cache-glob <glob>` | `VITEST_CAS_NO_CACHE` (comma-separated) | — | Test files never served from the cache. Results are still recorded |
| `--cas-verbose` | — | off | List every file served from the cache. Without it, files are listed only when there are 20 or fewer |

Details:

- `--cas-env` and `--cas-inputs` can be repeated and also take comma-separated
  lists.
- `--no-cache-glob` can be repeated and takes one glob per use.
- Boolean env vars accept `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`/empty.

`serve` reads `--token` or `VITEST_CAS_SERVER_TOKEN`, `--readonly-token` or
`VITEST_CAS_SERVER_READONLY_TOKEN`, and `--port` or `PORT` (default 3939).

### When the cache is bypassed

In these cases every selected file runs and nothing is read or recorded:

- coverage is enabled;
- a test name pattern (`-t`) is set;
- a tags filter is set;
- snapshot update (`-u`) is set;
- both `--no-read` and `--no-write` are given.

With Vitest's own `--no-cache`, vitest-cas warns that results cannot be
recorded. `--shard` works: files are sharded first, then
looked up.

## Debugging misses: `vitest-cas explain`

```
$ vitest-cas explain test/a.test.ts
test/a.test.ts (pool forks)
  fingerprint: 8bdcb0fc…
    schema: vitest-cas/2
    vitest: 5.1.2
    node: v24.16.0
    platform: darwin
    arch: arm64
    lockfile: none
    config: e01d842f…
    options: 5c1f0a9e…
    envFiles: 41b2d7c3…
    env: 2f0663bb…
    inputs: d55c212c…
    salt:
  options: {"browser":{"enabled":false},"experimental":{},"project":{"environment":"node",…}}
  config files: vitest.config.ts
  manifest key: 939dd69f…
  manifest: 1 dependency set(s)
  [0] content key 6575901f…: HIT
      1 tests, 1ms, by ci-runner-1 at 2026-11-26T12:20:47.943Z
      src/a.ts
      test/a.test.ts
      vitest.config.ts
  => HIT (would be served from cache)
```

Run `explain` on two machines or in two worktrees and compare:

- a different `fingerprint` part shows which toolchain input differs (compare the
  printed `options` line when the `options` part differs);
- the same fingerprint with `manifest: missing` means no passing run has been
  recorded for that toolchain;
- an entry marked `miss` means one of the listed dependencies has changed content.

## Limitations and correctness caveats

A false hit (a skipped test that would have failed) is the worst failure of a
cache like this one. vitest-cas prefers a miss whenever it can tell. These inputs
are still **not** tracked:

- **Files read at runtime.** Files read through `fs` (fixtures, JSON read at
  runtime, golden files), modules loaded with `createRequire`/`require` in a test,
  and anything spawned as a child process are not dependencies. Add them with
  `VITEST_CAS_INPUTS` / `--cas-inputs`. Inputs are part of H0, so a change
  invalidates every test in the project.
- **Externalized and transitive external modules.** Vitest does not record files
  under `node_modules`, or files it externalizes (for example via
  `server.deps.external`) and the modules those import. In-place edits under
  `node_modules`, or to an externalized file's own imports, are not detected while
  the lockfile is unchanged. Use `--salt`, or add the files as inputs.
- **tsconfig `extends` and config outside dependency directories.** Strict
  directory inputs hash `package.json`/`tsconfig*.json`/`jsconfig.json` only in
  the dependencies' directories and their ancestors up to the root, not files they
  `extends` from elsewhere or a workspace-root `package.json` above the Vitest
  root.
- **The environment beyond the defaults.** Only `NODE_OPTIONS`, `TZ`, `LANG`,
  `LC_ALL`, `envPrefix` variables and `VITEST_CAS_ENV` count. Time, network,
  random seeds, other env vars (including `CI`), and services the tests talk to
  are not tracked. Exclude nondeterministic or environment-dependent tests with
  `--no-cache-glob` / `VITEST_CAS_NO_CACHE`, or list their variables in
  `VITEST_CAS_ENV`.
- **Flakiness that does not show.** "Passed once with these inputs" is treated as
  "passes". Files whose tests needed retries are not recorded, but a flaky test
  that passed on the first attempt stays cached until its inputs change.
- **`isolate: false`.** A file's result can depend on files that ran before it in
  the same worker. That ordering is not part of the key.
- **Vitest's own module cache.** Vitest's `fsModuleCache` keys transformed modules
  on module id, content and config. On its own it can keep serving a stale
  resolution after a shadowing file, a `package.json` remap or a tsconfig change,
  so a real run passes too. vitest-cas keys on these inputs either way. Set
  `fsModuleCache: false` if you rely on such changes.
- **It relies on experimental Vitest internals:**
  `experimental.recordDependencies`, the internal `DependenciesCache`
  (`vitest.cache._dependencies.record`), the `dependencies.json` format
  (versions 1/2, fallback only), the worker module cache read by the injected
  collector below 5.0.4 (`__vitest_worker__.moduleCache` / `.evaluatedModules`), and
  internal Vitest methods for selecting and sharding specs. It is tested on Vitest
  3.2 – 5.1; a Vitest upgrade changes H0, which forces a full miss. Later Vitest
  versions may break it.
- **No report replay.** Cached files do not appear in reporter output, so a JUnit,
  JSON or HTML report covers only the files that ran.
- **No coverage merging.** Coverage runs bypass the cache entirely.
- Dedupe works only on one machine, through the local store. Remote writers do not
  coordinate: two machines running the same new code at the same moment both run
  it (they write identical keys, so the remote stays consistent).
- **A writer with the wrong `VITEST_CAS_SIGNATURE_KEY` evicts results.** Keys do not
  depend on the signature key, so its uploads replace the correctly signed
  artifacts under the same keys. Correct readers then reject them and rerun: never
  a false pass, but cache misses until a correct writer runs again. Give writers
  the key from one place (CI secrets).

## Programmatic API

`runCached`, `explain`, `resolveCasOptions`, the stores (`LocalStore`,
`TurboRemoteStore`, `TieredStore`), and `createCasServer` / `startCasServer` are
exported from `vitest-cas`. See `src/index.ts`.

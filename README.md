# vitest-cas

A content-addressed test result cache for [Vitest](https://vitest.dev) 3.2 – 5.x.
`vitest-cas run` skips test files that already **passed with byte-identical inputs**.
It shares those results across every git worktree on a machine, through one local
directory, and across machines, through any Turborepo-protocol remote cache
(a server ships with it: `vitest-cas serve`, or as a Cloudflare Worker).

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

**Packages a test file loads.** Per-package lockfile keys (see "Lockfile") need the
node_modules packages each test file loaded. Vitest externalizes dependencies, so
their files never enter the module graph, but the *entry module* of every
externalized package that test code imports (statically, dynamically, from setup
files, `vi.mock` originals) does: Vitest 5.0.4+ passes it to `DependenciesCache.record`
(which then drops node_modules from what it stores; vitest-cas reads the raw list)
and the collector sees it in the worker's module cache. This was checked on every
version in the matrix (3.2, 4.0, 4.1, 5.0, 5.1). What those packages import natively
is not seen; it is covered by the lockfile's dependency closure instead.
Fallbacks to the whole-lockfile hash: browser mode and
`experimental.viteModuleRunner: false` (project-wide: node_modules are not recorded
there), the `dependencies.json` fallback (per file), node_modules files that belong to
no package (e.g. `node_modules/.vite/deps`, per file), bun.lockb, npm lockfile v1 and
unparseable lockfiles (everything).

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
   - `schema` (`vitest-cas/3`), `vitest` version, `vite` version (as resolved from
     the project's Vitest), `node` (`v24.16`: major.minor by default, see
     `VITEST_CAS_NODE`), `platform`, `arch`;
   - `lockfile`: the first of `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`,
     `bun.lock`, `bun.lockb`, `npm-shrinkwrap.json`, found by searching from the
     root up through its ancestors (`none` if none exists). By default
     (`packages`) this is only the lockfile's format, its lockfile-wide settings
     (pnpm `overrides`, `patchedDependencies`, `settings`...; yarn `__metadata`;
     bun `overrides`/`patchedDependencies`/`trustedDependencies`) and the lock
     entries of the **toolchain packages** with their dependency closure; with
     `--cas-lockfile=whole`, or when per-package keys are impossible (see
     "Lockfile" below), the whole file (`whole:<hash>`);
   - `pmConfig`: package-manager configuration that can change installed packages
     without changing their lock entries: the `overrides`, `resolutions`, `pnpm`,
     `patchedDependencies`, `packageManager` and `workspaces` fields of the root's
     and the lockfile directory's `package.json`, every file under `patches/` and
     `.yarn/patches/`, files named by `patchedDependencies`, `pnpm-workspace.yaml`
     and `.pnpmfile.cjs`;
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
   hash)], packages, strict directory inputs)`. The dependency set is what Vitest recorded for
   the file *in this process* (captured in memory; see below), plus the project's
   global setup dependencies and config files (`configFileDependencies` and existing
   `.env` files). A dependency that no longer exists hashes as `missing`.
   `packages` (packages mode) hashes the lock entries of the packages the file (or
   the global setup) loaded and of their dependency closure (see below).

### Lockfile: per-package keys (default)

A dependency bump used to invalidate every test. Now each test file is keyed on
the lock entries of the packages it actually loads:

- **Toolchain packages** (in H0, so a change reruns everything): `vitest`, `vite`,
  `vite-node`, every `@vitest/*`, the packages the config files, setup files and
  global setup files import (static imports, literal `import()` and `require()`,
  scanned from their source), packages those files live in (e.g.
  `setupFiles: ['@testing-library/jest-dom/vitest']`), the environment's package
  (`jsdom`, `happy-dom`, `@edge-runtime/vm`, `vitest-environment-<name>`), and
  packages named by a custom `pool`, `runner`, `snapshotEnvironment` or
  `snapshotSerializers`, each with its dependency closure.
- **Per test file**: the packages owning the node_modules modules it loaded
  (`node_modules/<name>`, `node_modules/@scope/<name>`, pnpm's
  `.pnpm/<name>@<v>/node_modules/<name>`, nested `node_modules`), toolchain packages
  left out. Their **closure** through the lockfile's `dependencies`,
  `optionalDependencies` and `peerDependencies` edges is hashed: every lock entry
  (version, integrity/resolution, dependencies) of every name in it. Names are the
  unit (all installed versions of a name count), which over-approximates. A name in
  the closure that the lockfile does not list (an optional peer that is not
  installed) hashes as absent. A loaded package the lockfile does not list, or a
  node_modules file that belongs to no package, adds the whole-lockfile hash to
  that file's key.
- **package.json**: in packages mode, the dependency maps of a `package.json` that
  strict directory inputs hash are reduced to their names. A version-range edit
  (`^1.2.0` → `^1.3.0`) only reruns the tests whose packages' lock entries changed;
  adding or removing a dependency still reruns everything under that
  `package.json` (an optional `import()` may now find it).
- **Formats**: package-lock.json / npm-shrinkwrap.json v2 and v3, pnpm-lock.yaml
  v5–v9 (including pnpm 10's leading env document), yarn.lock v1 and berry, bun.lock.
  bun.lockb, npm v1 and anything that does not parse fall back to the
  whole-lockfile hash, as do browser-mode projects and
  `experimental.viteModuleRunner: false` (see "Packages a test file loads").
- `--cas-lockfile=whole` (`VITEST_CAS_LOCKFILE=whole`) restores the old behavior:
  any lockfile change invalidates everything. Results recorded in one mode are
  never served in the other.

A lockfile that changes during the run rejects recording for files with package
entries (`inputs changed during run`).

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
file *with the same inputs*, the first takes a lease in `<dir>/v1/leases/`. The
lease key is per content: the manifest key plus the content keys of all the file's
manifest entries under the current working tree (with no manifest yet: the test
file's content). Two worktrees with different edits to a dependency therefore
never wait on each other. The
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

Requests share pooled keep-alive connections per origin, at most
`VITEST_CAS_REMOTE_CONNECTIONS` (default 64) at once; a request waiting for a free
connection is queued, and its timeout starts only once it has one. Against
`vitest-cas serve`, reads are
batched: concurrent lookups are coalesced into `POST /v8/cas/batch-get` requests of
up to 256 keys (manifests in one wave, results in the next). A batch is sent once no
new key arrived for 2 ms, 20 ms after its first key, or at 256 keys, so a run of N
remote lookups costs about 2·⌈N/256⌉ requests instead of 2·N. The client detects the
endpoint on its first batch (any non-200 answer, e.g. a third-party server's 404,
switches it to per-key `GET`s for the rest of the process). With batching, reads
need only a few connections (one per batch in flight); per-key `GET`s and uploads
(always one `PUT` per key) use up to the limit. 64 matches the concurrency of
lookups and uploads: at 100 ms RTT, 500 per-key remote hits take 2.4 s with 64
connections and 14 s with 8 (see BENCHMARKS.md, M8).

Lookups go to the local store first. A file whose local manifest and result hit
costs no request to the remote at all, so a warm local store is as fast with a
remote configured (even a slow or unreachable one) as without. Only on a local
miss are manifests read from **both** stores and merged (union, local entries
first, at most 4), so a local manifest never hides dependency sets only the
remote knows. A remote hit and the merged manifest are copied into the local
store, so later runs are local hits even offline. Every manifest write merges with
both stores first, so a developer's write never drops CI's entries. With a remote,
up to 1024 lookups run at once (16 without), so every lookup of a typical suite
starts at once and shares a batch: a remote hit costs two sequential round trips
(manifest, then result).

**Uploads run in the background.** A passing file's result and manifest are written
to the local store when its batch finishes (that is what this machine's later runs
and the other worktrees use). The upload of the result, the read of the remote
manifest, and the upload of the merged manifest then run in the background while
the next batch runs. The run waits for them before it exits. A remote lease (see
cross-machine dedupe) is released only after its file's upload has finished.

The remote **fails open**:

- each request times out after 10 s, or after 3 s while the remote has not answered
  any request yet in this process. The clock starts when the request gets one of the
  pooled connections, so lookups queued behind others (per-key `GET`s on a slow
  link) do not time out while the remote answers;
- a timeout before any answer (packets dropped: VPN down, firewall) disables the
  remote for the rest of the process at once, and requests still in flight are
  aborted, so an unreachable remote delays a run by about 3 s;
- 404 is a miss; 401/403 on a read (wrong token) disables the remote, 401/403 on a
  write (read-only token) disables uploads, each with one message; a 403
  `invalid_signature` (see `--signature-key`) disables uploads with one error;
- after 3 consecutive network errors or 5xx responses, the remote is disabled for
  the rest of the process, with one warning;
- a rejected signature or a missing tag is a miss, logged once per run.

Tests always run; a cache problem never fails a run.

Results are shared only between machines with the same toolchain: Node
major.minor (`VITEST_CAS_NODE=major|minor|exact`, default `minor`: 24.16.0 and
24.16.2 share, 24.16 and 24.22 do not), platform, arch, Vitest and Vite version,
toolchain lock entries. Paths are root-relative, so checkouts at different
absolute paths share. Hits never upload anything. This was validated end to end
with Docker containers as machines; see
[BENCHMARKS.md](BENCHMARKS.md#across-machines-validated-end-to-end).

**Offline upload queue.** With a writable remote, an upload that fails while the
remote is unreachable, disabled after failures, timing out or answering 5xx is
recorded in `<dir>/v1/pending/<key>` (one file per key, atomic). Refused uploads
(read-only token, `--remote-readonly`, rejected signature, self-check) are not
queued. The next run that has the remote configured uploads the queue from the
local store in the background, after its lookups (blobs first, then manifests,
merged with the remote's current manifest like every manifest write). It reads
every entry from the remote first (batched): an entry the remote already holds
(same bytes, or a manifest with nothing to add) is dropped without an upload. At
its end the run waits for the flush for at most 5 s plus 50 ms per queued entry
(60 s at most); whatever is left stays queued. `vitest-cas sync`
uploads the queue right away. Concurrent processes claim entries by renaming them
(a claim of a crashed process is taken over after 2 minutes). The queue holds at
most 10,000 keys (later ones stay local, with one warning); entries older than 7
days, or whose blob was pruned from the local store, are dropped.

**Cross-machine in-flight dedupe** (opt-in: `--cas-remote-dedupe`,
`VITEST_CAS_REMOTE_DEDUPE=1`; vitest-cas servers only). After the local leases, a
process claims leases on the server in chunks, as it gets to the files: a chunk of
max(16, 4 × maxWorkers) files (same per-content keys as local leases), run as one
Vitest batch while the next chunk is claimed. So two machines starting the same code
at once each take a share instead of the first claiming everything. A file claimed
after the lookups is looked up again first (the other machine may have finished
it). Files whose lease another machine holds are deferred (`N of them were running
on other machines`): the process runs its own files, then polls the server (every
0.5 s); once a lease is free (released after the holder recorded and uploaded the
result, or expired because the holder died) it looks the file up again and runs it
only if it is still a miss, e.g. because it failed over there.
Leases live `VITEST_CAS_REMOTE_LEASE_TTL_MS` (default 2 minutes) and are renewed by
a heartbeat while held. Waiting is bounded by `VITEST_CAS_DEDUPE_TIMEOUT_MS`. As
with local dedupe, a report-writing reporter (json, junit, ...) makes the process
claim everything at once and run everything in one run instead of waiting. It needs a token that can write
(claiming implies you will upload), and is skipped with one message against a
server without lease endpoints.

### `vitest-cas serve`

```sh
vitest-cas serve --cas-dir /var/cache/vitest-cas --host 0.0.0.0 --port 3939 \
  --token "$WRITE_TOKEN" --readonly-token "$READ_TOKEN"
# vitest-cas: serving /var/cache/vitest-cas at http://127.0.0.1:3939
```

The server implements `GET`/`HEAD`/`PUT /v8/artifacts/:hash` and
`GET /v8/artifacts/status`. It stores the `x-artifact-tag` header and returns it,
and caps artifacts at 50 MiB (413 above that). vitest-cas clients also use its
extensions, advertised in the status response
(`{"status":"enabled","vitestCas":{"batchGet":true,"leases":true,...}}`):

- `POST /v8/cas/batch-get` with `{"keys":[...]}` (at most 1024, read access):
  `{"blobs":{"<key>":{"data":"<base64>","tag":"..."}}}`, missing keys left out;
- `POST /v8/cas/leases/claim | renew | release` with
  `{"keys":[...],"holder":{"id","host","pid"},"ttlMs":120000}` (write access):
  claim answers `{"granted":[...],"held":{"<key>":{"host","pid","expiresInMs"}}}`.
  `serve` keeps leases in memory (a restart drops them, which only costs duplicate work),
  TTL clamped to 1 s – 10 min.

`--no-extensions` turns the extensions off: `/v8/cas/*` answers 404 and the status
response has no `vitestCas` field, so the server behaves like a third-party
Turborepo remote (clients use per-key `GET`s, remote dedupe is skipped). It exists for
testing and benchmarking that path.

`--signature-key <k>` (or `VITEST_CAS_SIGNATURE_KEY` for `serve`) makes the server
verify every upload: a `PUT` without an `x-artifact-tag`, or with one that does not
verify with that key, gets `403 {"error":{"code":"invalid_signature",...}}`, so a
writer with the wrong key cannot replace correctly signed results. Clients log one
clear error and stop uploading for the run.

Authentication works like this:

- with neither token set, anyone who can reach the server can read and write, and
  the server prints a warning;
- `--token` grants read and write;
- `--readonly-token` grants `GET`/`HEAD` only, and a `PUT` with it gets 403;
- any other token, or none, gets 401.

`--port 0` picks a free port, and the printed URL shows it. The host defaults to
`127.0.0.1`. The server stops on SIGINT or SIGTERM. Back up or prune its directory
like a local store, for example with `vitest-cas clean --cas-dir … --older-than 30d`.

### Deployment

The server is one Effect HTTP app on three services. A deployment picks a layer for
each:

| Service | Layers |
| --- | --- |
| `BlobStore`: artifacts | `BlobStoreFileSystem.layer(dir)`, `BlobStore.layerMemory`, `BlobStore.layerKeyValueStore` (any Effect `KeyValueStore`: Redis, SQL, ...), `layerBlobStoreR2(bucket)`, `layerBlobStoreDurableObject(namespace)` |
| `Leases`: cross-machine dedupe | `Leases.layerMemory`, `Leases.layerNone`, `layerLeasesDurableObject(namespace)` |
| `ServerConfig`: tokens, signature key, limits | `ServerConfig.layerConfig` (environment), `ServerConfig.layer({ ... })`, `layerServerConfig(env)` (Worker bindings) |

`Leases.layerMemory` only works with a single server process.

**Docker**: [`deploy/docker`](deploy/docker/Dockerfile) runs `vitest-cas serve` with
its store in the `/data` volume.

**Cloudflare Workers**: [`deploy/cloudflare`](deploy/cloudflare/README.md). Leases are
kept in a Durable Object, artifacts in a Durable Object or in R2.

**Your own Node server**, for example with another store:

```ts
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Layer from 'effect/Layer'
import { BlobStore, Leases, NodeServer, ServerConfig } from 'vitest-cas/server'

NodeServer.layer({ port: 3939, host: '0.0.0.0' }).pipe(
  Layer.provide([BlobStore.layerMemory, Leases.layerMemory, ServerConfig.layerConfig]),
  Layer.launch,
  NodeRuntime.runMain,
)
```

For a backend without a layer, `BlobStore.make({ name, get, put })` is enough.

### Signing

When `VITEST_CAS_SIGNATURE_KEY` is set:

- every upload carries `x-artifact-tag = base64(HMAC-SHA256(key, artifactKey + body))`;
- every remote artifact must carry a valid tag, or it is ignored (a miss).

Readers need the same key as writers. The local store is trusted and not
re-verified. When a remote URL is set without a signature key, `run` prints a
one-time warning.

**Writer self-check.** A writer with a signature key reads one artifact at run
start, concurrently with its lookups: a fixed canary key, which correctly keyed
writers keep signed. Before its first upload, if the canary or any artifact it read
during the run failed verification and none verified, its key is probably wrong:
it warns once (`signature self-check`) and uploads nothing for the run, so it
cannot replace correctly signed results on a remote that does not verify
signatures itself. A missing canary is written; a canary signed with another key
is rewritten by a writer whose lookups did verify. If the first writer ever was the
misconfigured one, correctly keyed writers without hits stop uploading too: delete
the canary artifact (its key is in the warning), or use `serve --signature-key`.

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
| `vitest-cas serve [--cas-dir D] [--port 3939] [--host 127.0.0.1] [--token T] [--readonly-token T] [--signature-key K] [--no-extensions]` | Remote cache server. |
| `vitest-cas sync [--cas-dir D] [--remote-url U]` | Upload results queued while the remote was unavailable. Exits 1 if some stay queued. |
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
| `--cas-lockfile <whole\|packages>` | `VITEST_CAS_LOCKFILE` | `packages` | Key tests on the lock entries of the packages they load, or on the whole lockfile (see "Lockfile") |
| `--cas-node <major\|minor\|exact>` | `VITEST_CAS_NODE` | `minor` | How much of the Node version is part of the fingerprint |
| `--cas-remote-dedupe` | `VITEST_CAS_REMOTE_DEDUPE=1` | off | Wait for other machines running the same files (`vitest-cas serve` leases) |
| — | `VITEST_CAS_REMOTE_LEASE_TTL_MS` | `120000` | TTL of remote leases (renewed while running; a dead holder's expire) |
| — | `VITEST_CAS_REMOTE_CONNECTIONS` | `64` | Max pooled connections to the remote |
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
`VITEST_CAS_SERVER_READONLY_TOKEN`, `--signature-key` or `VITEST_CAS_SIGNATURE_KEY`,
and `--port` or `PORT` (default 3939). Invalid `VITEST_CAS_LOCKFILE` /
`VITEST_CAS_NODE` values are errors.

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
    schema: vitest-cas/3
    vitest: 5.1.2
    vite: 8.3.8
    node: v24.16
    platform: darwin
    arch: arm64
    lockfile: packages:4c1e09d2…
    pmConfig: 77a0b1c3…
    config: e01d842f…
    options: 5c1f0a9e…
    envFiles: 41b2d7c3…
    env: 2f0663bb…
    inputs: d55c212c…
    salt:
  options: {"browser":{"enabled":false},"experimental":{},"project":{"environment":"node",…}}
  config files: vitest.config.ts
  manifest key: 939dd69f…
  lease key: 1f0c2e87…
  manifest: 1 dependency set(s)
  [0] content key 6575901f…: HIT
      1 tests, 1ms, by ci-runner-1 at 2026-11-26T12:20:47.943Z
      (package) left-pad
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
- an entry marked `miss` means one of the listed dependencies has changed content,
  or (for `(package)` entries) a lock entry in that package's dependency closure.

## Limitations and correctness caveats

A false hit (a skipped test that would have failed) is the worst failure of a
cache like this one. vitest-cas prefers a miss whenever it can tell. These inputs
are still **not** tracked:

- **Files read at runtime.** Files read through `fs` (fixtures, JSON read at
  runtime, golden files), modules loaded with `createRequire`/`require` in a test,
  and anything spawned as a child process are not dependencies. Add them with
  `VITEST_CAS_INPUTS` / `--cas-inputs`. Inputs are part of H0, so a change
  invalidates every test in the project.
- **Externalized and transitive external modules.** Files under `node_modules` are
  keyed through lock entries, never by content: in-place edits under
  `node_modules` (other than `patches/`, which are hashed) are not detected while
  the lockfile is unchanged, nor is a stale install that does not match the
  lockfile. What an externalized package imports is covered through its declared
  dependencies (and peers) in the lockfile: a package that imports something it
  does not declare (a phantom dependency, working only through hoisting) is not
  tracked; use `--cas-lockfile=whole` if that matters. Files Vitest externalizes
  outside node_modules (`server.deps.external`) are recorded, their own imports
  are not. Use `--salt`, or add the files as inputs.
- **Toolchain packages are found by scanning sources.** Packages a config or setup
  file loads through computed specifiers, or that a plugin loads at run time without
  the config importing them directly or through its lockfile closure, are not
  toolchain packages; a change to them reruns only the tests that load them.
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
- Cross-machine dedupe is opt-in and needs a vitest-cas server. Without it, two
  machines running the same new code at the same moment both run it (they write
  identical keys, so the remote stays consistent). `vitest-cas serve`
  keeps its leases in memory.
- **A writer with the wrong `VITEST_CAS_SIGNATURE_KEY`** cannot upload to
  `vitest-cas serve --signature-key`. On a remote that does not verify signatures,
  the self-check stops it when the remote holds artifacts that do not verify with
  its key and none that do; a wrong-keyed writer on a remote with no signed
  artifacts at all (or whose canary it wrote first) can still upload. Its artifacts
  are then rejected by correct readers: never a false pass, but cache misses until
  a correct writer runs again. Give writers the key from one place (CI secrets).

## Programmatic API

vitest-cas is written with [Effect](https://effect.website) 4. The package exports
the programs behind the CLI and the services they use:

```ts
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as Effect from 'effect/Effect'
import { layer, resolveCasOptions, runCached } from 'vitest-cas'

const { exitCode } = await runCached({ filters: [], vitestOptions: {} }).pipe(
  Effect.provide(layer(resolveCasOptions({}))),
  Effect.provide([NodeFileSystem.layer, NodePath.layer]),
  Effect.runPromise,
)
```

`vitest-cas/server` and `vitest-cas/cloudflare` export the server, see
[Deployment](#deployment). `effect` and `@effect/platform-node` are pinned to one
version; use the same one, so that both sides share it.

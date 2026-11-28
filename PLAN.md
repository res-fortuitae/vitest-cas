# vitest-cas — implementation plan

Goal: skip Vitest test files that already passed with byte-identical inputs, sharing
results across all git worktrees on one machine (local store) and across machines
(remote store, Turborepo remote-cache HTTP protocol).

Built on Vitest 5.1 `experimental.recordDependencies`, which writes per-test-file
dependency lists (root-relative paths) to `<vite cacheDir>/vitest/<hash>/dependencies.json`:

```json
{"version":2,"projects":{"":{"modules":["vitest.config.ts","test/a.test.ts","src/a.ts"],
 "config":{"at":1795694695851,"deps":[0]},
 "globalSetup":{"at":...,"deps":[...]},              // optional
 "files":{"test/a.test.ts":{"at":1795694695851,"deps":[1,2]}}}}}
```
(`deps` index into `modules`. Project name `""` is the root project.)
The writer is `DependenciesCache` (internal, `vitest.cache._dependencies`, `.path` holds the absolute path).

## Contract (exact exports — all modules must match)

Shared types: `src/types.ts` (CacheStore, ResultRecord, ManifestRecord, Fingerprint, FingerprintInput, RecordedDeps, CasOptions, MANIFEST_MAX_ENTRIES).

### Workstream B — hashing / keys / records (`src/hash.ts`, `src/fingerprint.ts`, `src/deps.ts`, `src/records.ts`)
- `hash.ts`
  - `sha256Hex(...parts: Array<string | Uint8Array>): string` — every part length-prefixed (unambiguous).
  - `class FileHasher { constructor(root: string); readonly root: string; hashFile(path: string): Promise<string> }` — path root-relative or absolute; returns hex sha256 of contents, or the literal `"missing"` on ENOENT/ENOTDIR; memoized per instance by absolute path; concurrent calls for same file share one read.
  - `toRootRelative(root: string, path: string): string` — POSIX separators, no leading `./`.
- `fingerprint.ts`
  - `computeFingerprint(input: FingerprintInput, hasher: FileHasher): Promise<Fingerprint>` — parts: `vitest`, `node` (process.version), `platform`, `arch`, `lockfile` (hash of first found of pnpm-lock.yaml, package-lock.json, yarn.lock, bun.lock, bun.lockb, npm-shrinkwrap.json searching root then ancestors up to fs root; `"none"` if absent), `config` (hash over sorted (relPath, fileHash) of configFiles, deduped), `env` (hash over sorted name=value; unset distinct from empty), `inputs` (hash over sorted (relPath, fileHash) of files matched by globs via `fs.promises.glob`, excluding node_modules), `salt`, plus `schema` = "vitest-cas/1". `key` = sha256Hex over all parts in fixed order.
  - `manifestKey(fp: Fingerprint, project: string, file: string): string`
  - `contentKey(fp: Fingerprint, project: string, file: string, deps: string[], hasher: FileHasher): Promise<string>` — deps deduped + sorted; always includes `file` itself.
- `deps.ts`
  - `readRecordedDependencies(path: string): Promise<RecordedDeps | undefined>` — undefined if missing/unparseable/version !== 2.
- `records.ts`
  - `encodeJson(value: unknown): Uint8Array`
  - `decodeResult(buf: Uint8Array): ResultRecord | undefined` (validates shape, v===1, state==='passed')
  - `decodeManifest(buf: Uint8Array): ManifestRecord | undefined`
  - `mergeManifest(prev: ManifestRecord | undefined, deps: string[]): ManifestRecord` — normalize (dedupe+sort) deps, put first, drop identical older entry, cap at MANIFEST_MAX_ENTRIES.

### Workstream A — stores + server (`src/store/local.ts`, `src/store/remote.ts`, `src/store/tiered.ts`, `src/server.ts`)
- `class LocalStore implements CacheStore` — `constructor(dir: string)`; layout `<dir>/v1/blobs/<key[0..2]>/<key>`; atomic writes (tmp file in same dir + `rename`); invalid keys (not /^[0-9a-f]{64}$/) throw in put / miss in get; `get` touches atime-ish marker? no — use file mtime update on hit (`utimes`) so prune is LRU-ish; `stats(): Promise<{ blobs: number; bytes: number }>`; `prune(olderThanMs: number): Promise<number>` (removes blobs with mtime older than now-olderThanMs, returns count); `clear(): Promise<void>`; `readonly leases: LeaseManager`.
- `class LeaseManager` — `constructor(dir: string)` (leases in `<dir>/v1/leases/<key>`); `tryAcquire(key: string): Promise<(() => Promise<void>) | undefined>` via `open(..., 'wx')` writing `{pid, host, at}`; a lease is stale if its pid is not alive on this host (`process.kill(pid, 0)` ESRCH) or older than 10 min → steal; `waitForRelease(key: string, timeoutMs: number): Promise<boolean>` polls (~100ms) until lease file gone/stale (true) or timeout (false).
- `class TurboRemoteStore implements CacheStore` — `constructor(opts: { url: string; token?: string; team?: string; readOnly?: boolean; signatureKey?: string; timeoutMs?: number; log?: (msg: string) => void })`. `GET {url}/v8/artifacts/{key}[?teamId=team]` (team starting with `team_` → `teamId`, else `slug`), `PUT` same with `Content-Type: application/octet-stream`, `Authorization: Bearer token`. 404 → miss. Signing: header `x-artifact-tag` = base64(HMAC-SHA256(signatureKey, key + body)); on GET with signatureKey set, missing/invalid tag → miss + log. Timeouts via `AbortSignal.timeout(timeoutMs ?? 10000)`. Fail open: never throw from get/put; after 3 consecutive network failures disable itself for the rest of the process and log once. readOnly → put is a no-op.
- `class TieredStore implements CacheStore` — `constructor(local: CacheStore, remote?: CacheStore)`; get: local, then remote (backfill local on remote hit); put: both (await both, Promise.allSettled). `readonly counters: { localHits: number; remoteHits: number; misses: number }`.
- `server.ts` — `createCasServer(opts: { dir: string; token?: string; readOnlyToken?: string }): http.Server` implementing `GET/HEAD/PUT /v8/artifacts/:hash`, `GET /v8/artifacts/status` → `{"status":"enabled"}`, preserving & returning `x-artifact-tag`; token check (401) when configured (readOnlyToken may GET/HEAD only → PUT 403); body limit 50MB (413); backed by LocalStore (tag stored as sidecar `<key>.tag`; server may write sidecar next to blob via its own small helper). `startCasServer(opts & { port: number; host?: string }): Promise<{ url: string; close(): Promise<void> }>`.

### Workstream C — runner + CLI (`src/config.ts`, `src/runner.ts`, `src/cli.ts`, `src/index.ts`)
- `config.ts`: `resolveCasOptions(flags: Partial<CasOptions>, env?: NodeJS.ProcessEnv): CasOptions` (env vars listed in `types.ts`; defaults: dir `~/.cache/vitest-cas`, remoteReadOnly false, read/write true, dedupe true, dedupeTimeoutMs 600000, env/inputs/noCache []). Also reads optional `vitest-cas.json` at root? → not in v1.
- `runner.ts`: `runCached(opts: { root?: string; filters: string[]; vitestOptions: Record<string, unknown>; cas: CasOptions; log?: (msg: string) => void }): Promise<{ exitCode: number; hits: string[]; misses: string[]; bypassed?: string }>`.
- `cli.ts` (bin, `#!/usr/bin/env node`): `vitest-cas run [vitest args...]`, `vitest-cas serve`, `vitest-cas stats`, `vitest-cas clean`, `vitest-cas explain <file>`.
- `index.ts`: re-exports public API.

### Workstream D — e2e + docs (after A–C)
- e2e: fixture repo copied into two dirs (= two worktrees) sharing one `VITEST_CAS_DIR`; second dir gets full hits; editing a dep → only affected file reruns; failing test never cached; two separate local dirs + `startCasServer` (= two machines) → remote hits; signature mismatch → miss.
- README with usage, CI recipe (CI writes, devs read-only), limitations.

## Contract changes (schema `vitest-cas/3`)

Keys changed, so `SCHEMA` is `vitest-cas/3`; nothing recorded under `/2` is served.

### Fingerprint and content keys (`src/fingerprint.ts`, `src/lockfile.ts`)
- Parts, in order: `schema`, `vitest`, `vite` (version resolved from the project's
  Vitest), `node` (`nodeVersion(granularity)`: `v24` | `v24.16` (default) | `v24.16.0`),
  `platform`, `arch`, `lockfile`, `pmConfig`, `config`, `options`, `envFiles`, `env`,
  `inputs`, `salt`.
- `lockfile`: `none`; `whole:<hash of name + content>` (mode `whole`, unparseable
  lockfile, bun.lockb, npm v1, or `FingerprintInput.wholeLockfileReason`: browser
  mode / `viteModuleRunner: false`); or `packages:<hash>` over the lockfile name,
  `LockIndex.format`, `LockIndex.global` and `hashPackages(index, toolchain roots)`.
  Toolchain roots: `TOOLCHAIN_PACKAGES` (`vitest`, `vite`, `vite-node`, `@vitest/*`)
  plus `FingerprintInput.toolchainPackages` (runner: bare imports scanned from config /
  setup / global setup files, packages those files live in, environment, custom
  pool / runner / snapshot packages). `Fingerprint.toolchainPackages` = the closure.
- `pmConfig`: resolution-affecting package.json fields (root and lockfile dir),
  `patches/**`, `.yarn/patches/**`, `patchedDependencies` targets,
  `pnpm-workspace.yaml`, `.pnpmfile.cjs`.
- Dependency sets (manifest entries) may contain **package entries**
  `PKG_PREFIX + name` (`"\0pkg:<name>"`; `"\0pkg:*"` = whole lockfile). `contentKey`
  hashes them with `packagesPart`: `hashPackages(index, names)` (closure over
  dependencies / optional / peer edges; all instances of a name; absent names hash
  as absent) plus the whole-lockfile hash for `*`, for names the index lacks, or
  when the lockfile no longer parses. In packages mode the strict-dirs `package.json`
  hash reduces dependency maps to their key names (`packageJsonHash`).
- `lockfile.ts`: `parseLockfile(fileName, text): LockIndex | undefined` (npm v2/v3,
  pnpm v5–v9, yarn v1 / berry, bun.lock), `hashPackages`, `closure`,
  `packageOfPath(path): name | null | undefined`, `packageOfSpecifier`, `bareImports`,
  `parseYaml` (block subset; throws on anything else).
- `FileHasher.read(path)` / `derive(path, tag, fn)`: contents consistent with `hashFile`.

### Recording (`src/runner.ts`)
- `DepsCapture` also keeps the raw node_modules ids passed to
  `DependenciesCache.record` / `recordGlobalSetup` (5.0.4+); the collector path uses
  the node_modules entries of the worker module cache and `globalSetupModules`.
  `packageEntries(fp, ids)` maps them to package entries (toolchain names left out).
  The `dependencies.json` fallback records `\0pkg:*`.
- The lockfile is checked like a dependency in `changedDuringRun` (`extraFiles`).

### Dedupe
- Local lease key (`CasContext.leaseKey`): `sha256('vitest-cas:lease', mKey, sorted
  content keys of all manifest entries)`, or `(mKey, 'new', test file hash)` without
  a manifest. `explain` prints it (`lease key:`).
- Remote leases (opt-in `CasOptions.remoteDedupe`): `TurboRemoteStore.claimLeases /
  renewLeases / releaseLeases` against `POST /v8/cas/leases/{claim,renew,release}`;
  `RemoteLeases` in the runner claims in chunks of max(16, 4 × maxWorkers) as it
  runs them (one Vitest batch per chunk, the next chunk claimed meanwhile; files
  granted after the lookups are looked up again), heartbeats at ttl/3, and releases
  each batch's leases after its background uploads. Deferred files poll `claim`;
  granted => lookup again; still a miss => run in the last batch.
- Recording writes the local store synchronously; remote uploads (result, remote
  manifest read + merged manifest) run in the background and are awaited at the end.

### Remote store / server
- `HttpPool` (`src/store/http.ts`): keep-alive `node:http(s)` agents, `maxSockets`
  = `CasOptions.remoteConnections` (default 64); one retry on a stale reused socket;
  `TurboRemoteStore` queues requests for a free connection and starts each timeout
  when the request gets one; the short first-contact timeout ends at the response headers.
- `TurboRemoteStore`: `tryPut(key, data): PutOutcome` (`ok | readonly | refused |
  unavailable | failed | rejected`); `fetch(key): FetchResult` (batched through
  `POST /v8/cas/batch-get`, 256 keys, 2 ms window; first non-200 answer => per-key
  GETs for the process); `startSelfCheck()` + write gate (canary
  `SIGNATURE_CANARY_KEY`); `disableWrites(msg)`; counters `verifiedReads`,
  `badSignatureReads`; `writable`, `connections`, `close()`.
- `createCasServer({ ..., signatureKey, extensions })`: PUT tag verification (403
  `invalid_signature`), `POST /v8/cas/batch-get`, `LeaseTable` leases, capabilities
  in `GET /v8/artifacts/status`; `extensions: false` (`serve --no-extensions`) = plain Turborepo remote.
- `PendingQueue` / `flushPending` (`src/store/pending.ts`): `<dir>/v1/pending/<key>`
  entries (`{kind, at}`), claim by rename, cap 10,000 / 7 days. `RecordingStore`
  queues `unavailable` / `failed` puts; `runCached` flushes after lookups (awaited
  ≤ 5 s); `syncPending(cas)` backs `vitest-cas sync`.

### Options (`CasOptions`)
`lockfile` (`VITEST_CAS_LOCKFILE`, `--cas-lockfile`, default `packages`), `node`
(`VITEST_CAS_NODE`, `--cas-node`, default `minor`), `remoteDedupe`
(`VITEST_CAS_REMOTE_DEDUPE`, `--cas-remote-dedupe`, default off),
`remoteConnections` (`VITEST_CAS_REMOTE_CONNECTIONS`, 64), `remoteLeaseTtlMs`
(`VITEST_CAS_REMOTE_LEASE_TTL_MS`, 120000).

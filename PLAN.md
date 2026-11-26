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

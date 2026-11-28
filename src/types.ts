/**
 * Shared contracts for vitest-cas. Every module codes against these; change them
 * only deliberately (all modules + tests must be updated together).
 *
 * Model
 * -----
 *  - A *toolchain fingerprint* (H0) captures everything that affects every test
 *    of a project: vitest version, node version, platform/arch, lockfile,
 *    config/setup/globalSetup files, allow-listed env vars, extra input globs, salt.
 *  - A *manifest* is keyed by (H0, project, test file) and lists the root-relative
 *    dependency sets that test file loaded on its recent passing runs.
 *  - A *result* is keyed by contentKey = hash(H0, project, file, [(dep, sha256(dep))...]).
 *    If a result blob exists for the key, the test file passed with exactly those
 *    inputs and may be skipped.
 *
 * All paths stored anywhere are POSIX, relative to the Vitest root, so keys are
 * identical across worktrees and machines.
 * All keys are lowercase hex sha256 (64 chars) so they are valid for any
 * blob backend, including Turborepo-protocol remote caches.
 */

/** Immutable-by-convention blob store addressed by 64-char hex keys. */
export interface CacheStore {
  /** Human readable, used in logs: "local:/path", "remote:https://..." */
  readonly name: string
  /** Resolves undefined on miss. Remote stores must resolve undefined (not throw) on network errors. */
  get(key: string): Promise<Uint8Array | undefined>
  /** Overwrites if present. Remote stores must not throw on network errors (log + swallow). */
  put(key: string, data: Uint8Array): Promise<void>
}

export interface ResultRecord {
  v: 1
  project: string
  /** root-relative posix path of the test file */
  file: string
  state: 'passed'
  /** number of test cases that ran (passed) */
  tests: number
  /** ms, as reported by vitest diagnostic().duration */
  duration: number
  /** epoch ms */
  createdAt: number
  /** os.hostname() of producer; informational only */
  host: string
  vitest: string
}

export interface ManifestRecord {
  v: 1
  /** Each entry: sorted, de-duplicated, root-relative posix dependency paths. Most recent first. */
  entries: string[][]
}

/** Max dependency-set variants kept per manifest (branches can differ). */
export const MANIFEST_MAX_ENTRIES = 4

export interface Fingerprint {
  /** hex sha256 */
  key: string
  /** individual component hashes / values, for `vitest-cas explain` and debugging */
  parts: Record<string, string>
  /**
   * Packages mode only: the names whose lock entries are part of this fingerprint
   * (the closure of the toolchain packages). Left out of per-test package sets.
   */
  toolchainPackages?: string[]
}

/** How the lockfile enters keys: one hash for everything, or per package a test loaded. */
export type LockfileMode = 'whole' | 'packages'
/** Which part of the Node version enters the fingerprint. */
export type NodeGranularity = 'major' | 'minor' | 'exact'

export interface FingerprintInput {
  root: string
  vitestVersion: string
  /** root-relative or absolute paths of config, setupFiles, globalSetup files, etc. */
  configFiles: string[]
  /** names of env vars whose values are part of the key */
  env: string[]
  /** extra glob patterns (root-relative) whose matched files' contents are part of the key */
  inputs: string[]
  /** free-form salt, e.g. bump to invalidate everything */
  salt?: string
  /** stable serialization of the result-affecting resolved project options (see options.ts) */
  options?: string
  /** Vite `envDir` (root-relative or absolute); names + contents of its `.env*` files enter the key */
  envDir?: string
  /** env var name prefixes (Vite `envPrefix`, default `VITE_`) whose set vars enter the key */
  envPrefixes?: string[]
  /** installed Vite version (`unknown` if not given) */
  viteVersion?: string
  /** default `minor` */
  node?: NodeGranularity
  /** default `packages` */
  lockfileMode?: LockfileMode
  /**
   * Packages mode: extra toolchain package names (config imports, environment...),
   * whose lock entries (and their closure) enter the fingerprint. A trailing `*`
   * is a prefix match.
   */
  toolchainPackages?: string[]
  /** Packages mode: set when this project must key on the whole lockfile anyway (why). */
  wholeLockfileReason?: string
}

/** Dependency records Vitest 5.1 writes to `<cacheDir>/dependencies.json` (format version 2). */
export interface RecordedDeps {
  projects: Map<
    string,
    {
      /** root-relative config files */
      config: string[]
      /** root-relative global setup deps */
      globalSetup: string[]
      /** test file (root-relative) -> root-relative deps (includes the test file itself) */
      files: Map<string, string[]>
    }
  >
}

export interface CasOptions {
  /** Local store directory shared by all worktrees. Default: $VITEST_CAS_DIR or ~/.cache/vitest-cas */
  dir: string
  /** Remote base URL (Turborepo remote cache protocol). $VITEST_CAS_REMOTE_URL */
  remoteUrl?: string
  /** Bearer token. $VITEST_CAS_TOKEN */
  token?: string
  /** Turbo team id/slug query param. $VITEST_CAS_TEAM */
  team?: string
  /** Read-only remote (devs read, CI writes). $VITEST_CAS_REMOTE_READONLY=1 */
  remoteReadOnly: boolean
  /** HMAC-SHA256 signing key for remote artifacts. $VITEST_CAS_SIGNATURE_KEY */
  signatureKey?: string
  /** Env var names included in the fingerprint. $VITEST_CAS_ENV (comma separated) */
  env: string[]
  /** Extra input globs. $VITEST_CAS_INPUTS (comma separated) */
  inputs: string[]
  /** Test files (globs, root-relative) never served from cache. */
  noCache: string[]
  salt?: string
  /** Disable reads (always run) but still write. --no-read */
  read: boolean
  /** Disable writes. --no-write */
  write: boolean
  /** Wait for another local process running the same key (in-flight dedupe). */
  dedupe: boolean
  /** Max ms to wait on another process's lease. */
  dedupeTimeoutMs: number
  /**
   * Strict directory inputs (default on): directory listings and directory config
   * files around every dependency are part of the content key. $VITEST_CAS_STRICT_DIRS
   */
  strictDirs: boolean
  /** `packages` (default): per-test lock entries; `whole`: any lockfile change invalidates everything. $VITEST_CAS_LOCKFILE */
  lockfile: LockfileMode
  /** Node version granularity in the fingerprint (default `minor`). $VITEST_CAS_NODE */
  node: NodeGranularity
  /** Opt-in cross-machine in-flight dedupe through `vitest-cas serve` leases. $VITEST_CAS_REMOTE_DEDUPE */
  remoteDedupe: boolean
  /** Max pooled connections to the remote (default 64). $VITEST_CAS_REMOTE_CONNECTIONS */
  remoteConnections: number
  /** TTL of remote leases (default 120000; renewed while running). $VITEST_CAS_REMOTE_LEASE_TTL_MS */
  remoteLeaseTtlMs: number
}

import { existsSync, readFileSync } from 'node:fs'
import { glob, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { TestProject, TestSpecification, Vitest } from 'vitest/node'
import { compatFor, createVitestCompat, initVitest, selectSpecifications } from './compat.js'
import type { Compat } from './compat.js'
import { collectedDeps, globalSetupModules, injectCollector, pluginWatchedFiles, writeCollector } from './collector.js'
import { readRecordedDependenciesWithTimes } from './deps.js'
import {
  computeFingerprint,
  contentKey,
  dirConfigFiles,
  findLockfile,
  inputDirs,
  keysPackages,
  loadLockfile,
  manifestKey,
  PKG_PREFIX,
  PKG_WHOLE,
  TOOLCHAIN_PACKAGES,
} from './fingerprint.js'
import { FileHasher, hashListing, realish, toRootRelative } from './hash.js'
import { bareImports, packageOfPath, packageOfSpecifier } from './lockfile.js'
import { pathLabels, resultAffectingOptions, stableStringify } from './options.js'
import { decodeManifest, decodeResult, encodeJson, mergeManifest, unionManifests } from './records.js'
import { LocalStore } from './store/local.js'
import { flushPending, PendingQueue } from './store/pending.js'
import type { FlushResult } from './store/pending.js'
import { TurboRemoteStore } from './store/remote.js'
import type { LeaseHolder } from './store/remote.js'
import { sha256Hex } from './hash.js'
import { TieredStore } from './store/tiered.js'
import { loadVitest } from './vitest-loader.js'
import type { CacheStore, CasOptions, Fingerprint, ManifestRecord, RecordedDeps, ResultRecord } from './types.js'

export interface RunCachedOptions {
  /** Vitest root. Defaults to `vitestOptions.root` or process.cwd(). */
  root?: string
  /** Vitest file filters (as on the CLI). */
  filters: string[]
  /** Vitest CLI options (e.g. from `parseCLI`). */
  vitestOptions: Record<string, unknown>
  cas: CasOptions
  /** Defaults to writing to stderr. */
  log?: (msg: string) => void
  /** List every hit file (otherwise only when ≤ 20). */
  verbose?: boolean
}

export interface RunCachedResult {
  exitCode: number
  /** root-relative test files served from the cache */
  hits: string[]
  /** root-relative test files that were run */
  misses: string[]
  /** set when caching was bypassed entirely (all selected files ran) */
  bypassed?: string
  /**
   * Set when requests to the remote were abandoned (timeouts): their connection
   * attempts can keep the process alive for a while after the run, so a CLI should
   * exit explicitly.
   */
  remoteAbandoned?: boolean
}

const LOOKUP_CONCURRENCY = 16
/**
 * With a remote, a lookup is network bound (a miss in the local store costs two
 * sequential round trips: manifest, then result), so more of them run at once;
 * their remote reads are coalesced into batch requests where the server has them.
 * Enough to start every lookup of a typical suite at once: a lookup that only starts
 * when an earlier one finished trickles its key in after the batch was sent.
 */
const REMOTE_LOOKUP_CONCURRENCY = 1024
/**
 * Longest a run waits at its end for queued uploads still in progress: 5 s, plus
 * 50 ms per queued entry (a few round trips each on a slow link), at most 60 s.
 */
const PENDING_FLUSH_WAIT_MS = 5_000
const PENDING_FLUSH_PER_ENTRY_MS = 50
const PENDING_FLUSH_MAX_WAIT_MS = 60_000
/** How often a process waiting on another machine's lease asks the server again. */
const REMOTE_WAIT_POLL_MS = 500
const LIST_LIMIT = 20
/** How often a process waiting on another process's lease re-checks the cache. */
const WAIT_POLL_MS = 250

const defaultLog = (msg: string): void => {
  process.stderr.write(`${msg}\n`)
}

/** What `vitest` itself sets before creating the instance. */
function setTestEnv(): void {
  process.env.TEST = 'true'
  process.env.VITEST = 'true'
  process.env.NODE_ENV ??= 'test'
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Phase timings for benchmarking (bench/run.mjs), printed once per run when VITEST_CAS_TIMING=1.
 * `mark(name)` charges the time since the previous mark to `name`; `add` charges an
 * explicit duration (and is subtracted from the next mark's phase).
 */
function phaseTimer(enabled: boolean) {
  // performance.now() counts from process start: `boot` is Node startup + CLI parsing.
  let last = performance.now()
  let carried = 0
  const phases: Array<[string, number]> = [['boot', last]]
  const charge = (name: string, ms: number) => {
    const p = phases.find((e) => e[0] === name)
    if (p) p[1] += ms
    else phases.push([name, ms])
  }
  return {
    mark(name: string) {
      if (!enabled) return
      const now = performance.now()
      charge(name, now - last - carried)
      carried = 0
      last = now
    },
    add(name: string, ms: number) {
      if (!enabled) return
      charge(name, ms)
      carried += ms
    },
    report(log: (msg: string) => void) {
      if (!enabled) return
      const parts = phases.map(([n, ms]) => `${n}=${ms.toFixed(1)}ms`)
      log(`vitest-cas: timing: ${parts.join(' ')} total=${performance.now().toFixed(1)}ms`)
    },
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!, i)
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * Wraps the remote store: remembers which keys it served, and queues uploads that
 * failed while the remote was writable (unreachable, disabled, 5xx) for a later run.
 */
class RecordingStore implements CacheStore {
  readonly name: string
  readonly served = new Set<string>()
  constructor(
    private readonly inner: TurboRemoteStore,
    private readonly queue: PendingQueue | undefined,
  ) {
    this.name = inner.name
  }
  async get(key: string): Promise<Uint8Array | undefined> {
    const data = await this.inner.get(key)
    if (data) this.served.add(key)
    return data
  }
  async put(key: string, data: Uint8Array): Promise<void> {
    const outcome = await this.inner.tryPut(key, data)
    if (this.queue && (outcome === 'unavailable' || outcome === 'failed')) {
      await this.queue.add(key, decodeManifest(data) ? 'manifest' : 'blob')
    }
  }
}

interface Stores {
  local: LocalStore
  remote: RecordingStore | undefined
  turbo: TurboRemoteStore | undefined
  /** uploads to retry later; only with a writable remote */
  queue: PendingQueue | undefined
  store: TieredStore
}

let warnedUnsigned = false

export function createStores(cas: CasOptions, log: (msg: string) => void, opts: { warnUnsigned?: boolean } = {}): Stores {
  const local = new LocalStore(cas.dir)
  if (cas.remoteUrl && !cas.signatureKey && !warnedUnsigned && opts.warnUnsigned !== false) {
    warnedUnsigned = true
    log(
      'vitest-cas: warning: remote cache results are not signed (no VITEST_CAS_SIGNATURE_KEY); ' +
        'anyone who can write to the remote can make tests be skipped',
    )
  }
  const turbo = cas.remoteUrl
    ? new TurboRemoteStore({
        url: cas.remoteUrl,
        ...(cas.token !== undefined && { token: cas.token }),
        ...(cas.team !== undefined && { team: cas.team }),
        ...(cas.signatureKey !== undefined && { signatureKey: cas.signatureKey }),
        readOnly: cas.remoteReadOnly,
        maxConnections: cas.remoteConnections,
        log,
      })
    : undefined
  const queue = turbo && !cas.remoteReadOnly ? new PendingQueue(cas.dir, { log }) : undefined
  const remote = turbo ? new RecordingStore(turbo, queue) : undefined
  return { local, remote, turbo, queue, store: new TieredStore(local, remote, log) }
}

function isFileSet(f: unknown): f is string {
  return typeof f === 'string' && f.length > 0
}

/** Config-like files whose contents affect every test of `project`. */
export function projectConfigFiles(vitest: Vitest, project: TestProject, exclude?: string): string[] {
  const files = new Set<string>()
  const add = (f: unknown) => {
    if (isFileSet(f) && f !== exclude) files.add(f)
  }
  const rootVite = vitest.vite?.config
  const projVite = project.vite?.config
  add(rootVite?.configFile)
  add(projVite?.configFile)
  for (const f of rootVite?.configFileDependencies ?? []) add(f)
  for (const f of projVite?.configFileDependencies ?? []) add(f)
  for (const f of project.config.setupFiles ?? []) add(f)
  const globalSetup = project.config.globalSetup as unknown
  for (const f of Array.isArray(globalSetup) ? globalSetup : [globalSetup]) add(f)
  return [...files].sort()
}

/** What Vitest itself records as a project's config dependencies (`getConfigFiles`): absolute paths. */
function recordedConfigFiles(vitest: Vitest, project: TestProject): string[] {
  const files = new Set<string>([
    ...((vitest.vite?.config?.configFileDependencies as string[] | undefined) ?? []),
    ...((project.vite?.config?.configFileDependencies as string[] | undefined) ?? []),
  ])
  const { envDir, mode } = (project.vite?.config ?? {}) as { envDir?: unknown; mode?: string }
  if (typeof envDir === 'string') {
    for (const f of ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]) files.add(path.resolve(envDir, f))
  }
  return [...files].filter((f) => existsSync(f))
}

/** Reason to skip caching entirely, if any. */
function bypassReason(vitest: Vitest, cas: CasOptions): string | undefined {
  const config = vitest.config as unknown as Record<string, any>
  if (!cas.read && !cas.write) return 'cache reads and writes disabled'
  if (config.coverage?.enabled) return 'coverage is enabled'
  if (config.testNamePattern) return 'a test name pattern (-t) is set'
  if (config.tagsFilter?.length) return 'a tags filter is set'
  const update = config.update ?? config.snapshotOptions?.updateSnapshot
  if (update === true || update === 'all' || config.snapshotOptions?.updateSnapshot === 'all') {
    return 'snapshot update (-u) is set'
  }
  if (config.watch) return 'watch mode'
  return undefined
}

/** Absolute path of Vitest's dependencies.json, if one can be found. */
async function dependenciesPath(vitest: Vitest): Promise<string | undefined> {
  const internal = (vitest.cache as any)?._dependencies?.path
  if (typeof internal === 'string') return internal
  const cacheDir = vitest.vite?.config?.cacheDir
  if (!cacheDir) return undefined
  const direct = path.join(cacheDir, 'dependencies.json')
  if (await stat(direct).catch(() => undefined)) return direct
  let best: { path: string; mtime: number } | undefined
  try {
    for await (const p of glob('vitest/*/dependencies.json', { cwd: cacheDir })) {
      const abs = path.resolve(cacheDir, p)
      const s = await stat(abs).catch(() => undefined)
      if (s && (!best || s.mtimeMs > best.mtime)) best = { path: abs, mtime: s.mtimeMs }
    }
  } catch {}
  return best?.path
}

/**
 * Captures the dependency records Vitest makes *in this process* by wrapping the
 * internal `DependenciesCache.record` / `recordGlobalSetup` (called from the
 * worker RPC `onTestModuleDependencies` and from `_initializeGlobalSetup`). Unlike
 * the shared on-disk `dependencies.json`, this can never contain records written
 * by another Vitest process in the same worktree.
 */
class DepsCapture {
  /** project name -> absolute moduleId -> absolute deps */
  readonly files = new Map<string, Map<string, string[]>>()
  /** project name -> absolute global setup deps (captured once per process) */
  readonly globalSetup = new Map<string, string[]>()
  /** project name -> moduleId -> recorded module ids inside node_modules (Vitest drops them from `deps`) */
  readonly packages = new Map<string, Map<string, string[]>>()
  /** project name -> global setup module ids inside node_modules */
  readonly globalSetupPackages = new Map<string, string[]>()
  installed = false

  install(vitest: Vitest): boolean {
    const dc = (vitest.cache as any)?._dependencies
    if (!dc || typeof dc.record !== 'function' || typeof dc.recordGlobalSetup !== 'function') return false
    if (typeof dc.resolveFiles !== 'function' || !dc.path) return false
    const capture = this
    const record = dc.record
    const recordGlobalSetup = dc.recordGlobalSetup
    dc.record = function (this: any, project: TestProject, filepath: string, deps: string[]) {
      const ret = record.call(this, project, filepath, deps)
      try {
        const resolved: string[] | undefined =
          this.recordedFiles?.get?.(project.name)?.get?.(filepath) ?? this.resolveFiles(project, deps)
        let m = capture.files.get(project.name)
        if (!m) capture.files.set(project.name, (m = new Map()))
        m.set(filepath, [...(resolved ?? [])])
        let pm = capture.packages.get(project.name)
        if (!pm) capture.packages.set(project.name, (pm = new Map()))
        pm.set(filepath, nodeModulesIds(deps))
      } catch {}
      return ret
    }
    dc.recordGlobalSetup = function (this: any, project: TestProject, deps: string[]) {
      const ret = recordGlobalSetup.call(this, project, deps)
      try {
        capture.globalSetup.set(project.name, [...(this.resolveFiles(project, deps) as string[])])
        capture.globalSetupPackages.set(project.name, nodeModulesIds(deps))
      } catch {}
      return ret
    }
    this.installed = true
    return true
  }

  forget(specs: TestSpecification[]): void {
    for (const s of specs) {
      this.files.get(s.project.name)?.delete(s.moduleId)
      this.packages.get(s.project.name)?.delete(s.moduleId)
    }
  }
}

function nodeModulesIds(ids: unknown): string[] {
  return Array.isArray(ids) ? ids.filter((d): d is string => typeof d === 'string' && d.includes('node_modules')) : []
}

/** Environments built into Vitest and the packages they load. */
const BUILTIN_ENVIRONMENTS: Record<string, string[]> = {
  node: [],
  jsdom: ['jsdom'],
  'happy-dom': ['happy-dom'],
  'edge-runtime': ['@edge-runtime/vm'],
}
const BUILTIN_POOLS = new Set(['forks', 'threads', 'vmThreads', 'vmForks', 'typescript', 'browser'])

/** Package names a config value (a module specifier or a resolved path) refers to. */
function packagesOfValue(v: unknown, out: Set<string>): void {
  if (typeof v !== 'string' || !v) return
  const fromPath = packageOfPath(v)
  if (fromPath) out.add(fromPath)
  else if (fromPath === undefined) {
    const spec = packageOfSpecifier(v)
    if (spec) out.add(spec)
  }
}

/** True for names that are always part of the toolchain fingerprint. */
function isToolchainName(name: string): boolean {
  return TOOLCHAIN_PACKAGES.some((t) => (t.endsWith('*') ? name.startsWith(t.slice(0, -1)) : name === t))
}

/**
 * Package entries (`PKG_PREFIX`) for the node_modules files a test file loaded:
 * the owning package names, without toolchain packages (already in H0). A file in
 * node_modules that belongs to no package (`.vite/deps`, ...) adds `PKG_WHOLE`.
 * Empty unless `fp` keys packages.
 */
export function packageEntries(fp: Fingerprint, ids: readonly string[], ignore: readonly string[] = []): string[] {
  if (!keysPackages(fp)) return []
  const exclude = new Set(fp.toolchainPackages ?? [])
  const skip = new Set(ignore)
  const out = new Set<string>()
  for (const raw of ids) {
    let id = raw.replace(/[?#].*$/, '')
    if (id.startsWith('file://')) {
      try {
        id = decodeURIComponent(new URL(id).pathname)
      } catch {}
    }
    if (skip.has(id) || skip.has(realish(id))) continue
    const name = packageOfPath(id)
    if (name === undefined) continue
    if (name === null) out.add(PKG_WHOLE)
    else if (!exclude.has(name) && !isToolchainName(name)) out.add(PKG_PREFIX + name)
  }
  return [...out].sort()
}

/** Version of the Vite that `vitestDir`'s Vitest resolves. */
function viteVersionFrom(vitestDir: string | undefined): string {
  if (!vitestDir) return 'unknown'
  try {
    const pj = createRequire(path.join(vitestDir, 'package.json')).resolve('vite/package.json')
    return String(JSON.parse(readFileSync(pj, 'utf8')).version ?? 'unknown')
  } catch {
    return 'unknown'
  }
}

interface Candidate {
  spec: TestSpecification
  project: string
  /** root-relative posix */
  file: string
  /** Vitest pool of the spec (`forks`, `threads`, `typescript`, ...); part of every key. */
  pool: string
  fp?: Fingerprint
  mKey?: string
  manifest?: ManifestRecord
  /** run without looking up (noCache glob / reads disabled / typecheck / internal error) */
  noLookup: boolean
  /** never record a result (typecheck specs) */
  noRecord: boolean
  /** why the file is never served from the cache, if it is not */
  noCacheReason?: string
  /** content keys of every manifest entry under the current tree (set by the last lookup) */
  entryKeys?: string[]
  /** in-flight dedupe key of a miss: per content, see `CasContext.leaseKey` */
  leaseKey?: string
  /** release of the local dedupe lease this process holds for `leaseKey` */
  release?: () => Promise<void>
}

export interface ExplainEntry {
  deps: string[]
  contentKey: string
  hit: boolean
  record?: ResultRecord
}

interface Inspection {
  manifest: ManifestRecord | undefined
  entries: Array<ExplainEntry & { remote: boolean }>
  hit: boolean
  remote: boolean
}

/** Context shared by runCached and explain. */
class CasContext {
  readonly hasher: FileHasher
  readonly stores: Stores
  private readonly fps = new Map<string, Promise<Fingerprint>>()
  private readonly optionJson = new Map<string, Promise<string>>()
  private readonly ignore: (abs: string) => boolean

  /** Injected dependency collector (Vitest < 5.0.4), if any. */
  collector: string | undefined
  /** Directory of the project's `vitest` package (for the Vite version). */
  vitestDir: string | undefined

  constructor(
    readonly vitest: Vitest,
    readonly root: string,
    readonly cas: CasOptions,
    readonly log: (msg: string) => void,
    readonly compat: Compat,
  ) {
    this.ignore = listingIgnore(vitest, root, [cas.dir])
    this.hasher = this.newHasher()
    this.stores = createStores(cas, log)
    this.concurrency = this.stores.remote ? REMOTE_LOOKUP_CONCURRENCY : LOOKUP_CONCURRENCY
  }

  /** How many lookups / records run at once. */
  readonly concurrency: number

  /** A FileHasher with this run's listing policy and an empty memo. */
  newHasher(): FileHasher {
    return new FileHasher(this.root, { ignore: this.ignore })
  }

  /** Stable serialization of the project's result-affecting resolved options. */
  options(project: TestProject): Promise<string> {
    let p = this.optionJson.get(project.name)
    if (!p) {
      p = (async () => {
        const lock = await findLockfile(this.root, this.hasher)
        const labels = pathLabels(this.root, lock?.dir)
        // The injected collector is vitest-cas's own, at an install-specific path.
        if (this.collector) labels.push([this.collector, '<vitest-cas-collector>'], [realish(this.collector), '<vitest-cas-collector>'])
        return stableStringify(resultAffectingOptions(project as any), labels)
      })()
      this.optionJson.set(project.name, p)
    }
    return p
  }

  /** Fingerprint of `project`; memoized unless a different hasher is given. */
  fingerprint(project: TestProject, hasher: FileHasher = this.hasher): Promise<Fingerprint> {
    const memo = hasher === this.hasher
    let fp = memo ? this.fps.get(project.name) : undefined
    if (!fp) {
      fp = (async () => {
        const viteConfig = (project.vite?.config ?? {}) as { envDir?: unknown; envPrefix?: unknown }
        const prefix = viteConfig.envPrefix ?? 'VITE_'
        const envPrefixes = (Array.isArray(prefix) ? prefix : [prefix]).filter((p): p is string => typeof p === 'string')
        const why = wholeLockfileReason(project)
        return computeFingerprint(
          {
            root: this.root,
            vitestVersion: this.vitest.version,
            viteVersion: (this.viteVersion ??= viteVersionFrom(this.vitestDir)),
            node: this.cas.node,
            lockfileMode: this.cas.lockfile,
            ...(this.cas.lockfile === 'packages' && { toolchainPackages: await this.toolchainPackages(project, hasher) }),
            ...(why && { wholeLockfileReason: why }),
            configFiles: projectConfigFiles(this.vitest, project, this.collector),
            env: this.cas.env,
            inputs: this.cas.inputs,
            ...(this.cas.salt !== undefined && { salt: this.cas.salt }),
            options: await this.options(project),
            ...(typeof viteConfig.envDir === 'string' && { envDir: viteConfig.envDir }),
            envPrefixes,
          },
          hasher,
        )
      })()
      if (memo) this.fps.set(project.name, fp)
    }
    return fp
  }

  private viteVersion: string | undefined

  /**
   * Packages that can affect every test of `project` (packages mode): the bare
   * imports of its config files, setup and global setup files, packages those
   * files live in, and the packages its environment, pool, runner and snapshot
   * options name. Their lock entries (with closure) enter the fingerprint.
   */
  async toolchainPackages(project: TestProject, hasher: FileHasher): Promise<string[]> {
    const names = new Set<string>()
    for (const f of projectConfigFiles(this.vitest, project, this.collector)) {
      const pkg = packageOfPath(f)
      if (pkg) names.add(pkg)
      if (pkg !== undefined) continue
      const data = await hasher.read(f)
      if (data) for (const n of bareImports(data.toString('utf8'))) names.add(n)
    }
    const c = project.config as unknown as Record<string, any>
    const env = c.environment
    if (typeof env === 'string') {
      if (Object.hasOwn(BUILTIN_ENVIRONMENTS, env)) for (const n of BUILTIN_ENVIRONMENTS[env]!) names.add(n)
      else {
        packagesOfValue(env, names)
        packagesOfValue(`vitest-environment-${env}`, names)
      }
    }
    if (typeof c.pool === 'string' && !BUILTIN_POOLS.has(c.pool)) packagesOfValue(c.pool, names)
    for (const v of [c.runner, c.snapshotEnvironment, ...toList(c.snapshotSerializers)]) packagesOfValue(v, names)
    return [...names].sort()
  }

  candidate(spec: TestSpecification): Candidate {
    const file = toRootRelative(this.root, spec.moduleId)
    const pool = String((spec as { pool?: unknown }).pool ?? spec.project.config.pool ?? '')
    const c: Candidate = { spec, project: spec.project.name, file, pool, noLookup: false, noRecord: false }
    if (pool === 'typescript') {
      // Type checks depend on type-only imports Vitest does not record: always run.
      c.noLookup = c.noRecord = true
      c.noCacheReason = 'typecheck specs always run'
    } else if (!this.cas.read) {
      c.noLookup = true
      c.noCacheReason = 'reads disabled'
    } else if (this.cas.noCache.some((g) => path.matchesGlob(file, g))) {
      c.noLookup = true
      c.noCacheReason = 'matches a no-cache glob'
    }
    return c
  }

  async prepare(c: Candidate): Promise<void> {
    c.fp = await this.fingerprint(c.spec.project)
    c.mKey = manifestKey(c.fp, c.project, c.file, c.pool)
  }

  contentKey(c: Candidate, deps: string[], hasher: FileHasher = this.hasher): Promise<string> {
    return contentKey(c.fp!, c.project, c.file, deps, hasher, { strictDirs: this.cas.strictDirs, scope: c.pool })
  }

  /**
   * Manifest for `mKey`, merged over every tier (local entries first), or from the
   * local store only. Entries only the remote has are backfilled into the local
   * store, so later runs see them offline.
   */
  async readManifest(mKey: string, localOnly = false): Promise<ManifestRecord | undefined> {
    const localBuf = await this.stores.local.get(mKey).catch(() => undefined)
    const local = localBuf ? decodeManifest(localBuf) : undefined
    if (localOnly || !this.stores.remote) return local
    const bufs = await this.stores.store.getAll(mKey)
    const merged = unionManifests(bufs.map((b) => decodeManifest(b)))
    if (merged && JSON.stringify(merged) !== JSON.stringify(local)) {
      await this.stores.local.put(mKey, encodeJson(merged)).catch(() => {})
    }
    return merged
  }

  /**
   * The single lookup code path (used by runCached and explain): re-hashes every
   * manifest entry against the working tree and validates the result record.
   */
  async inspect(c: Candidate, opts: { stopAtFirstHit?: boolean; localOnly?: boolean } = {}): Promise<Inspection> {
    if (!c.fp || !c.mKey) await this.prepare(c)
    // The test file is always an input: hash it before the run, so the record step
    // can tell whether it changed while running.
    await this.hasher.hashFile(c.file)
    if (opts.stopAtFirstHit && !opts.localOnly && this.stores.remote) {
      // Local first: a hit in the local store needs no round trip to the remote.
      const local = await this.inspect(c, { ...opts, localOnly: true })
      if (local.hit) return local
    }
    const manifest = await this.readManifest(c.mKey!, opts.localOnly)
    c.manifest = manifest
    const out: Inspection = { manifest, entries: [], hit: false, remote: false }
    for (const deps of manifest?.entries ?? []) {
      const key = await this.contentKey(c, deps)
      const res = opts.localOnly ? await this.stores.local.get(key).catch(() => undefined) : await this.stores.store.get(key)
      const record = res ? decodeResult(res) : undefined
      const valid = !!record && record.project === c.project && record.file === c.file
      const remote = valid && !opts.localOnly && (this.stores.remote?.served.has(key) ?? false)
      out.entries.push({ deps, contentKey: key, hit: valid, remote, ...(record && { record }) })
      if (valid && !out.hit) {
        out.hit = true
        out.remote = remote
        if (opts.stopAtFirstHit) break
      }
    }
    c.entryKeys = out.entries.map((e) => e.contentKey)
    return out
  }

  /**
   * In-flight dedupe key of a missed file: its manifest key plus the content keys
   * of all its manifest entries under the current tree (or, with no manifest yet,
   * the test file's content). Two processes share it only if they would compute
   * the same keys, i.e. run the same code: different edits never wait on each other.
   */
  async leaseKey(c: Candidate): Promise<string> {
    const keys = [...(c.entryKeys ?? [])].sort()
    if (keys.length) return sha256Hex('vitest-cas:lease', c.mKey!, ...keys)
    return sha256Hex('vitest-cas:lease', c.mKey!, 'new', await this.hasher.hashFile(c.file))
  }

  async lookup(c: Candidate, opts: { localOnly?: boolean } = {}): Promise<{ hit: boolean; remote: boolean }> {
    const r = await this.inspect(c, { ...opts, stopAtFirstHit: true })
    return { hit: r.hit, remote: r.remote }
  }
}

/**
 * Entries left out of strict directory listings: the vitest-cas store and the
 * Vite/Vitest cache and output dirs (written by every run) and the project's own test files (a new sibling test
 * file does not change what another test file loads).
 */
function listingIgnore(vitest: Vitest, root: string, extraDirs: string[] = []): (abs: string) => boolean {
  const dirs = new Set<string>()
  const addAbs = (abs: string) => {
    dirs.add(abs)
    dirs.add(realish(abs))
  }
  for (const d of extraDirs) addAbs(path.resolve(d))
  const addDir = (p: unknown, base = root) => {
    if (typeof p !== 'string' || !p) return
    let abs = path.resolve(base, p)
    // Vitest resolves Vite's cacheDir to `<cacheDir>/vitest/<hash>`; `.vitest/attachments`.
    if (path.basename(path.dirname(abs)) === 'vitest') abs = path.dirname(path.dirname(abs))
    else if (path.basename(path.dirname(abs)) === '.vitest') abs = path.dirname(abs)
    addAbs(abs)
  }
  const config = vitest.config as unknown as Record<string, any>
  addDir(vitest.vite?.config?.cacheDir)
  addDir(config.attachmentsDir)
  addDir(config.coverage?.reportsDirectory)
  const globs: Array<{ base: string; patterns: string[] }> = []
  for (const p of vitest.projects) {
    addDir(p.vite?.config?.cacheDir)
    const pc = p.config as unknown as Record<string, any>
    const base = path.resolve(pc.dir ?? pc.root ?? root)
    const patterns = [...(pc.include ?? [])]
    if (pc.typecheck?.enabled) patterns.push(...(pc.typecheck.include ?? []))
    if (patterns.length) globs.push({ base, patterns })
  }
  const names = new Set([...dirs].map((d) => path.basename(d)))
  return (abs) => {
    if (names.has(path.basename(abs)) && (dirs.has(abs) || dirs.has(realish(abs)))) return true
    for (const { base, patterns } of globs) {
      // toRootRelative compares real paths when one side is spelled through a symlink.
      const rel = toRootRelative(base, abs)
      if (rel.startsWith('../') || rel === '..') continue
      if (patterns.some((g) => path.matchesGlob(rel, g))) return true
    }
    return false
  }
}

/**
 * Runs the selected Vitest test files, serving files that already passed with
 * byte-identical inputs from the cache, and records newly passing files.
 * Cache failures never fail the run: they degrade to running the tests.
 */
/**
 * The root as a real path: Vite reports real module paths, and Vitest 3.2 on Vite 6
 * cannot even load test files when `--root` is spelled through a symlink (plain
 * `vitest run --root <symlink>` fails the same way). The CLI gets a real path from
 * `process.cwd()` anyway.
 */
function realRoot(opts: { root?: string; vitestOptions: Record<string, unknown> }): string | undefined {
  const r = opts.root ?? (opts.vitestOptions.root as string | undefined)
  return typeof r === 'string' && r ? realish(path.resolve(r)) : undefined
}

export async function runCached(opts: RunCachedOptions): Promise<RunCachedResult> {
  const log = opts.log ?? defaultLog
  const timing = phaseTimer(process.env.VITEST_CAS_TIMING === '1')
  const givenRoot = realRoot(opts)
  if (givenRoot) opts = { ...opts, root: givenRoot }
  const cas = opts.cas
  const userOptions = opts.vitestOptions as Record<string, any>
  const loaded = await loadVitest(opts.root ?? userOptions.root ?? process.cwd(), log)
  timing.mark('load')
  const compat = compatFor(loaded.version)
  if (!compat.supported) return runUncached(opts, loaded.mod, loaded.version, log)
  const vitestOptions: Record<string, any> = {
    ...userOptions,
    ...(opts.root !== undefined && { root: opts.root }),
    watch: false,
    run: true,
    ...(compat.nativeDeps && { experimental: { ...(userOptions.experimental ?? {}), recordDependencies: true } }),
  }
  if (vitestOptions.cache === false && compat.nativeDeps) {
    log('vitest-cas: warning: vitest cache is disabled (--no-cache); results cannot be recorded')
  }

  setTestEnv()
  const prevExitCode = process.exitCode
  process.exitCode = undefined
  const candidatesForRelease: Candidate[] = []
  let stopWaiting = false
  let vitest: Vitest | undefined
  let context: CasContext | undefined
  let leasesRef: RemoteLeases | undefined
  let flushing: Promise<FlushResult | undefined> | undefined
  let flushAbandoned = false
  let flushWaitMs = PENDING_FLUSH_WAIT_MS
  const flushAbort = new AbortController()
  /** Waits (bounded) for the background upload of queued results; once. */
  const finishFlush = async (): Promise<FlushResult | undefined> => {
    const f = flushing
    flushing = undefined
    if (!f) return undefined
    let timer: NodeJS.Timeout | undefined
    const r = await Promise.race([f, new Promise<'timeout'>((res) => (timer = setTimeout(() => res('timeout'), flushWaitMs)))])
    clearTimeout(timer)
    if (r === 'timeout') {
      flushAbort.abort()
      flushAbandoned = true
      return undefined
    }
    return r
  }
  try {
    vitest = await createVitestCompat(loaded.mod as any, vitestOptions, opts.filters)
    timing.mark('create')
    const root = vitest.config.root
    const specs = await selectSpecifications(vitest, opts.filters, compat)
    timing.mark('specs')
    const all = specs.map((s) => toRootRelative(root, s.moduleId))

    if (!specs.length) {
      log('vitest-cas: no test files found')
      const pass = !!(vitest.config as any).passWithNoTests
      return { exitCode: pass ? 0 : 1, hits: [], misses: [] }
    }

    const reason = bypassReason(vitest, cas)
    if (reason) {
      log(`vitest-cas: cache bypassed (${reason}), running ${specs.length} test files`)
      await initVitest(vitest)
      const result = await vitest.runTestSpecifications(specs, true)
      return { exitCode: computeExitCode(vitest, result), hits: [], misses: all, bypassed: reason }
    }

    const ctx = new CasContext(vitest, root, cas, log, compat)
    context = ctx
    ctx.vitestDir = loaded.dir
    const turbo = ctx.stores.turbo
    // Signature self-check: one read, concurrent with the lookups (see TurboRemoteStore).
    if (cas.write) turbo?.startSelfCheck()
    const capture = new DepsCapture()
    if (compat.nativeDeps) capture.install(vitest)
    else {
      try {
        ctx.collector = writeCollector(loaded.dir)
        injectCollector(vitest.projects, ctx.collector)
      } catch (err) {
        log(`vitest-cas: warning: cannot install the dependency collector (${errMsg(err)}); results not recorded`)
      }
    }
    const candidates = specs.map((s) => ctx.candidate(s))
    const hits = new Set<Candidate>()
    let remoteHits = 0

    // 1. Lookups.
    await mapLimit(candidates, ctx.concurrency, async (c) => {
      try {
        await ctx.prepare(c)
        if (c.noLookup) return
        const r = await ctx.lookup(c)
        if (r.hit) {
          hits.add(c)
          if (r.remote) remoteHits++
        } else c.leaseKey = await ctx.leaseKey(c)
      } catch (err) {
        log(`vitest-cas: warning: cache lookup failed for ${c.file}: ${errMsg(err)}`)
        c.noLookup = true
      }
    })
    timing.mark('lookup')
    // Uploads queued while the remote was unavailable: in the background, after the
    // lookups (whose remote reads come first), awaited (bounded) at the end.
    if (cas.write && ctx.stores.queue && turbo) {
      flushing = flushPending(ctx.stores.queue, ctx.stores.local, turbo, {
        signal: flushAbort.signal,
        onListed: (n) => (flushWaitMs = Math.min(PENDING_FLUSH_MAX_WAIT_MS, PENDING_FLUSH_WAIT_MS + n * PENDING_FLUSH_PER_ENTRY_MS)),
      }).catch(() => undefined)
    }

    // 2. In-flight dedupe: claim the misses (per content: two worktrees with
    //    different edits never wait on each other); wait, concurrently with our own
    //    run, for files another local process (or, opt-in, machine) is running.
    const misses = candidates.filter((c) => !hits.has(c))
    let runNow: Candidate[] = []
    const waiting: Candidate[] = []
    const remoteWaiting: Candidate[] = []
    // Waiting means a possible second Vitest run (files the other process did not get
    // cached), and reporters that write one document per run would keep only that one.
    const singleRun = (cas.dedupe || cas.remoteDedupe) && cas.read ? singleRunReporter(vitest) : undefined
    let notWaited = 0
    if (cas.dedupe && cas.read) {
      const claimed = new Set<string>()
      await mapLimit(misses, LOOKUP_CONCURRENCY, async (c) => {
        // Same key twice in this process: run both, never wait on ourselves.
        if (c.noLookup || !c.leaseKey || claimed.has(c.leaseKey)) return void runNow.push(c)
        claimed.add(c.leaseKey)
        try {
          const release = await ctx.stores.local.leases.tryAcquire(c.leaseKey)
          if (release) {
            c.release = release
            candidatesForRelease.push(c)
            runNow.push(c)
            return
          }
          const holder = await ctx.stores.local.leases.holder(c.leaseKey)
          if (holder && holder.pid === process.pid && holder.host === os.hostname()) runNow.push(c)
          else if (singleRun) {
            notWaited++
            runNow.push(c)
          } else waiting.push(c)
        } catch (err) {
          log(`vitest-cas: warning: lease failed for ${c.file}: ${errMsg(err)}`)
          runNow.push(c)
        }
      })
    } else runNow.push(...misses)

    // Cross-machine (opt-in, vitest-cas serve): leases are claimed in chunks, as this
    // machine gets to the files, so concurrent machines share the work instead of the
    // first one claiming everything.
    const remoteLeases = cas.remoteDedupe && cas.read && cas.write && turbo?.writable ? new RemoteLeases(turbo, cas.remoteLeaseTtlMs) : undefined
    leasesRef = remoteLeases
    let remoteQueue: Candidate[] = []
    if (remoteLeases) {
      const seen = new Set<string>()
      const eligible = runNow.filter((c) => {
        if (!c.leaseKey || c.noLookup || (cas.dedupe && !c.release) || seen.has(c.leaseKey)) return false
        seen.add(c.leaseKey)
        return true
      })
      if (singleRun) {
        // One Vitest run: claim everything now; files held elsewhere run here as well.
        const claim = eligible.length ? await remoteLeases.claim(eligible.map((c) => c.leaseKey!)) : undefined
        if (claim) {
          const granted = new Set(claim.granted)
          notWaited += eligible.filter((c) => !granted.has(c.leaseKey!)).length
        }
      } else {
        const e = new Set(eligible)
        runNow = runNow.filter((c) => !e.has(c))
        remoteQueue = eligible
        sortByInput(remoteQueue, candidates)
      }
    }
    sortByInput(runNow, candidates)
    timing.mark('leases')
    if (notWaited) {
      log(`vitest-cas: not waiting on ${notWaited} files running elsewhere: ${singleRun} needs a single Vitest run`)
    }

    const localHits = () => hits.size - remoteHits
    log(
      `vitest-cas: ${hits.size}/${candidates.length} test files served from cache ` +
        `(local ${localHits()}, remote ${remoteHits}), running ${runNow.length + remoteQueue.length}` +
        (waiting.length ? `, waiting on ${waiting.length} running elsewhere` : ''),
    )
    listFiles(log, 'cached', [...hits].map((c) => c.file), opts.verbose)

    // Waiters poll the (local) cache as well as the lease: the other process's
    // result can land before its lease is released.
    const awaitOther = async (c: Candidate): Promise<{ hit: boolean; remote: boolean }> => {
      const deadline = Date.now() + cas.dedupeTimeoutMs
      for (;;) {
        if (stopWaiting) return { hit: false, remote: false }
        const local = await ctx.lookup(c, { localOnly: true })
        if (local.hit) return local
        if (await ctx.stores.local.leases.isFree(c.leaseKey!)) return ctx.lookup(c)
        const remaining = deadline - Date.now()
        if (remaining <= 0) return ctx.lookup(c)
        await sleep(Math.min(WAIT_POLL_MS, remaining))
      }
    }
    const waitedLocal = Promise.all(
      waiting.map(async (c) => {
        try {
          return { c, ...(await awaitOther(c)) }
        } catch (err) {
          log(`vitest-cas: warning: cache re-check failed for ${c.file}: ${errMsg(err)}`)
          return { c, hit: false, remote: false }
        }
      }),
    )
    // Files another machine holds: poll the server; once a lease is ours (released,
    // or its holder died and it expired), look the file up again and run it only if
    // it is still a miss (e.g. it failed over there). Bounded by dedupeTimeoutMs.
    const awaitRemote = async (): Promise<Array<{ c: Candidate; hit: boolean; remote: boolean }>> => {
      const out: Array<{ c: Candidate; hit: boolean; remote: boolean }> = []
      if (!remoteLeases || !remoteWaiting.length) return out
      const deadline = Date.now() + cas.dedupeTimeoutMs
      let pending = [...remoteWaiting]
      while (pending.length && !stopWaiting && Date.now() < deadline) {
        const claim = await remoteLeases.claim(pending.map((c) => c.leaseKey!))
        if (!claim) break
        const granted = new Set(claim.granted)
        const now = pending.filter((c) => granted.has(c.leaseKey!))
        pending = pending.filter((c) => !granted.has(c.leaseKey!))
        await mapLimit(now, ctx.concurrency, async (c) => {
          let r = { hit: false, remote: false }
          try {
            r = await ctx.lookup(c)
          } catch (err) {
            log(`vitest-cas: warning: cache re-check failed for ${c.file}: ${errMsg(err)}`)
          }
          if (r.hit) {
            await remoteLeases.release([c.leaseKey!])
            await c.release?.()
          }
          out.push({ c, ...r })
        })
        if (pending.length) await sleep(Math.min(REMOTE_WAIT_POLL_MS, Math.max(0, deadline - Date.now())))
      }
      for (const c of pending) out.push({ c, hit: false, remote: false })
      return out
    }

    const ran: Candidate[] = []
    let exitCode = 0
    let started = false
    /** Background uploads of recorded results (and the remote lease releases after them). */
    const uploading: Array<Promise<unknown>> = []
    const run = async (batch: Candidate[]) => {
      if (!batch.length) return
      if (!started) {
        started = true
        await initVitest(vitest!)
      }
      capture.forget(batch.map((c) => c.spec))
      const runStart = Date.now()
      const uploads: Array<Promise<void>> = []
      try {
        const result = await vitest!.runTestSpecifications(
          batch.map((c) => c.spec),
          false,
        )
        ran.push(...batch)
        exitCode = Math.max(exitCode, computeExitCode(vitest!, result))
        if (cas.write) {
          const recordStart = performance.now()
          try {
            await recordResults(ctx, capture, batch, result, runStart, uploads)
          } catch (err) {
            log(`vitest-cas: warning: failed to record results: ${errMsg(err)}`)
          }
          timing.add('record', performance.now() - recordStart)
        }
      } finally {
        // Local leases: released as soon as the results are in the local store.
        // Remote leases: once the uploads are done (other machines then find them).
        const keys = batch.map((c) => c.leaseKey!).filter(Boolean)
        uploading.push(Promise.allSettled(uploads).then(() => remoteLeases?.release(keys)))
        await Promise.allSettled(batch.map((c) => c.release?.()))
      }
    }

    // Our own files: first those without remote leases, then remote-leased ones in
    // chunks (the next chunk is claimed while the current one runs).
    const chunkSize = Math.max(16, 4 * maxWorkersOf(vitest))
    /** Files another machine finished (and uploaded) before we claimed them. */
    const doneElsewhere: Array<{ c: Candidate; remote: boolean }> = []
    let claims = 0
    const claimChunk = async () => {
      const next = remoteQueue.splice(0, chunkSize)
      if (!next.length) return undefined
      const claim = await remoteLeases!.claim(next.map((c) => c.leaseKey!))
      if (!claim) return { mine: [...next, ...remoteQueue.splice(0)], held: [] as Candidate[] } // no leases: run them
      const granted = new Set(claim.granted)
      let mine = next.filter((c) => granted.has(c.leaseKey!))
      // Claimed after the lookups: another machine may have finished some meanwhile.
      if (claims++ > 0 && mine.length) {
        const found = new Set<Candidate>()
        await mapLimit(mine, ctx.concurrency, async (c) => {
          try {
            const r = await ctx.lookup(c)
            if (!r.hit) return
            found.add(c)
            doneElsewhere.push({ c, remote: r.remote })
            await remoteLeases!.release([c.leaseKey!])
            await c.release?.()
          } catch {}
        })
        mine = mine.filter((c) => !found.has(c))
      }
      return { mine, held: next.filter((c) => !granted.has(c.leaseKey!)) }
    }
    let claimed = remoteQueue.length ? claimChunk() : Promise.resolve(undefined)
    let firstBatch = runNow
    let notRun = 0
    for (;;) {
      const chunk = await claimed
      if (chunk) remoteWaiting.push(...chunk.held)
      const batch = [...firstBatch, ...(chunk?.mine ?? [])]
      firstBatch = []
      if (!batch.length && !chunk) break
      if (bailed(vitest)) {
        notRun += batch.length + remoteQueue.length
        remoteQueue = []
        break
      }
      claimed = remoteQueue.length ? claimChunk() : Promise.resolve(undefined)
      await run(batch)
    }
    timing.mark('run')
    if (remoteWaiting.length + doneElsewhere.length) log(`vitest-cas: ${remoteWaiting.length + doneElsewhere.length} of them were running on other machines`)
    const waitedRemote = awaitRemote()
    const waited = Promise.all([waitedLocal, waitedRemote]).then(([a, b]) => [...a, ...b, ...doneElsewhere.map((d) => ({ ...d, hit: true }))])
    const waitingCount = waiting.length + remoteWaiting.length + doneElsewhere.length

    if ((waitingCount || notRun) && bailed(vitest)) {
      stopWaiting = true
      await waited
      log(`vitest-cas: bail: not running ${waitingCount + notRun} files that were running elsewhere or not started`)
      exitCode = Math.max(exitCode, 1)
    } else {
      const late: Candidate[] = []
      for (const w of await waited) {
        if (w.hit) {
          hits.add(w.c)
          if (w.remote) remoteHits++
        } else late.push(w.c)
      }
      if (waitingCount) {
        log(`vitest-cas: ${waitingCount - late.length}/${waitingCount} files run elsewhere were cached, running ${late.length}`)
      }
      sortByInput(late, candidates)
      await run(late)
    }
    await Promise.allSettled(uploading)
    timing.mark('wait')

    if (exitCode === 0 && typeof process.exitCode === 'number' && process.exitCode !== 0) exitCode = process.exitCode
    await remoteLeases?.close()
    const flushed = await finishFlush()
    if (flushed?.uploaded) log(`vitest-cas: uploaded ${flushed.uploaded} result${flushed.uploaded === 1 ? '' : 's'} queued while the remote was unavailable`)
    return {
      exitCode,
      hits: candidates.filter((c) => hits.has(c)).map((c) => c.file),
      misses: ran.map((c) => c.file),
      ...((ctx.stores.turbo?.abandonedRequests || flushAbandoned) && { remoteAbandoned: true }),
    }
  } finally {
    stopWaiting = true
    await Promise.allSettled([...candidatesForRelease.map((c) => c.release?.()), leasesRef?.close()])
    await finishFlush()
    if (vitest) {
      await vitest.close().catch((err) => log(`vitest-cas: warning: vitest.close failed: ${errMsg(err)}`))
    }
    context?.stores.turbo?.close()
    timing.mark('close')
    timing.report(log)
    // Vitest sets process.exitCode on failures; ours is returned explicitly instead.
    process.exitCode = prevExitCode
  }
}

/** Vitest's worker count for this run (`maxWorkers`), or the machine's parallelism. */
function maxWorkersOf(vitest: Vitest): number {
  const n = Number((vitest.config as any).maxWorkers)
  return Number.isFinite(n) && n > 0 ? n : Math.max(1, os.availableParallelism() - 1)
}

/**
 * This run's remote leases (`vitest-cas serve`): claimed per content key, renewed
 * by a heartbeat while held, released after recording or at the end.
 */
class RemoteLeases {
  readonly holder: LeaseHolder = { id: `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2)}`, host: os.hostname(), pid: process.pid }
  private readonly held = new Set<string>()
  private readonly timer: NodeJS.Timeout

  constructor(
    private readonly remote: TurboRemoteStore,
    private readonly ttlMs: number,
  ) {
    this.timer = setInterval(() => {
      if (this.held.size) void this.remote.renewLeases([...this.held], this.holder, this.ttlMs).catch(() => {})
    }, Math.max(250, Math.floor(ttlMs / 3)))
    this.timer.unref()
  }

  /** Claims `keys`; undefined if the remote has no leases (or is unavailable). */
  async claim(keys: string[]) {
    const r = await this.remote.claimLeases(keys, this.holder, this.ttlMs)
    for (const k of r?.granted ?? []) this.held.add(k)
    return r
  }

  async release(keys: string[]): Promise<void> {
    const mine = keys.filter((k) => this.held.delete(k))
    if (mine.length) await this.remote.releaseLeases(mine, this.holder)
  }

  async close(): Promise<void> {
    clearInterval(this.timer)
    await this.release([...this.held])
  }
}

/**
 * Uploads every result queued while the remote was unavailable (`vitest-cas sync`),
 * from the local store, with the same manifest merge as normal uploads.
 */
export async function syncPending(cas: CasOptions, log: (msg: string) => void = defaultLog): Promise<FlushResult> {
  const stores = createStores(cas, log, { warnUnsigned: false })
  try {
    if (!stores.queue || !stores.turbo) return { uploaded: 0, dropped: 0, remaining: 0 }
    stores.turbo.startSelfCheck()
    return await flushPending(stores.queue, stores.local, stores.turbo)
  } finally {
    stores.turbo?.close()
  }
}

/** Built-in reporters that only print to the terminal, so a second run just prints more. */
const TERMINAL_REPORTERS = new Set(['default', 'verbose', 'dot', 'basic', 'tree', 'minimal', 'agent', 'hanging-process'])

/**
 * The first configured reporter whose output is one document per Vitest run (json,
 * junit, html, tap, blob, github-actions and custom reporters), if any. A second `runTestSpecifications` call makes such a reporter
 * replace or repeat its output, so it would only describe the last batch.
 */
export function singleRunReporter(vitest: Vitest): string | undefined {
  const config = vitest.config as unknown as Record<string, any>
  for (const r of (config.reporters ?? []) as unknown[]) {
    const name = Array.isArray(r) ? r[0] : r
    if (typeof name !== 'string') return 'a custom reporter'
    if (!TERMINAL_REPORTERS.has(name)) return `the ${name} reporter`
  }
  return undefined
}

/** True if the last run was cancelled or reached `--bail`. */
function bailed(vitest: Vitest): boolean {
  const v = vitest as any
  if (v.isCancelling) return true
  const bail = Number(vitest.config.bail ?? 0)
  if (!bail) return false
  const failed = typeof v.state?.getCountOfFailedTests === 'function' ? v.state.getCountOfFailedTests() : 0
  return failed >= bail
}

function sortByInput(list: Candidate[], order: Candidate[]): void {
  const idx = new Map(order.map((c, i) => [c, i]))
  list.sort((a, b) => idx.get(a)! - idx.get(b)!)
}

function listFiles(log: (msg: string) => void, label: string, files: string[], verbose?: boolean): void {
  if (!files.length) return
  if (!verbose && files.length > LIST_LIMIT) return
  for (const f of files) log(`  ${label}: ${f}`)
}

function computeExitCode(
  vitest: Vitest,
  result: { testModules: ReadonlyArray<{ state(): string }>; unhandledErrors: unknown[] },
): number {
  const ignoreUnhandled = !!(vitest.config as any).dangerouslyIgnoreUnhandledErrors
  if (result.unhandledErrors.length && !ignoreUnhandled) return 1
  if (result.testModules.some((m) => m.state() === 'failed')) return 1
  const code = process.exitCode
  return typeof code === 'number' && code !== 0 ? code : 0
}

/** Where the dependency lists of this run come from. */
type DepsSource =
  | { kind: 'memory'; capture: DepsCapture }
  /** the injected collector's `testModule.meta()` (Vitest < 5.0.4) */
  | { kind: 'collector' }
  | { kind: 'disk'; recorded: RecordedDeps; times: Map<string, number> }

/** Persists ResultRecords + manifests for every file of `batch` that passed in this run. */
async function recordResults(
  ctx: CasContext,
  capture: DepsCapture,
  batch: Candidate[],
  result: { unhandledErrors: unknown[] },
  runStart: number,
  /** remote uploads of the recorded files are pushed here (running in the background) */
  uploads?: Array<Promise<void>>,
): Promise<void> {
  const { vitest, log } = ctx
  if (result.unhandledErrors.length) {
    log('vitest-cas: not recording results: the run had unhandled errors')
    return
  }
  if ((vitest as any).isCancelling) return
  let source: DepsSource
  if (!ctx.compat.nativeDeps) {
    if (!ctx.collector) return
    source = { kind: 'collector' }
  } else if (capture.installed) source = { kind: 'memory', capture }
  else {
    // Fallback (Vitest internals changed): one consistent read of the shared file.
    const depsFile = await dependenciesPath(vitest)
    if (!depsFile) {
      log('vitest-cas: warning: vitest dependencies.json not found; results not recorded')
      return
    }
    const read = await readRecordedDependenciesWithTimes(depsFile)
    if (!read) {
      log(`vitest-cas: warning: could not read ${depsFile}; results not recorded`)
      return
    }
    source = { kind: 'disk', recorded: read.deps, times: read.times }
  }
  // Everything is re-hashed after the run, never taken from the pre-run memo.
  const fresh = ctx.newHasher()
  const checks: ChangeChecks = { files: new Map(), dirs: new Map() }
  let written = 0
  const changed: string[] = []
  await mapLimit(batch, ctx.concurrency, async (c) => {
    try {
      const r = await recordOne(ctx, c, source, fresh, runStart, checks, uploads)
      if (r === true) written++
      else if (r) {
        if (r.changed) changed.push(c.file)
        log(`vitest-cas: not cached: ${c.file}: ${r.reason}`)
      }
    } catch (err) {
      log(`vitest-cas: warning: failed to record ${c.file}: ${errMsg(err)}`)
    }
  })
  if (changed.length) log(`vitest-cas: not cached: inputs changed during run (${changed.length} file${changed.length === 1 ? '' : 's'})`)
  if (written) log(`vitest-cas: recorded ${written} passing test file${written === 1 ? '' : 's'}`)
}

type RecordOutcome = true | false | { reason: string; changed?: boolean }

/** A spec that ran only part of its tests (line / id / name filters). */
function isPartialSpec(spec: TestSpecification): boolean {
  const s = spec as any
  return !!(s.testLines?.length || s.testIds?.length || s.testNames?.length || s.testNamePattern || s.testTagsFilter?.length)
}

async function recordOne(
  ctx: CasContext,
  c: Candidate,
  source: DepsSource,
  fresh: FileHasher,
  runStart: number,
  checks: ChangeChecks,
  uploads?: Array<Promise<void>>,
): Promise<RecordOutcome> {
  if (c.noRecord) return false
  const tm = c.spec.testModule
  if (!tm || tm.state() !== 'passed') return false
  if ((tm as any).task?.containsOnly) return false
  if (isPartialSpec(c.spec)) return false
  let passed = 0
  for (const t of tm.children.allTests()) {
    const result = t.result()
    if (result.state === 'failed') return false
    if (result.state === 'skipped') {
      // `.todo` is static. `.skip` cannot be told apart from `skipIf(cond)` or a
      // runtime `ctx.skip()`, whose outcome may depend on things outside the key.
      if (t.options.mode === 'todo') continue
      return { reason: 'a test was skipped' }
    }
    const d = t.diagnostic()
    if (d && (d.retryCount > 0 || d.flaky)) return { reason: 'a test needed retries (flaky)' }
    if (result.state === 'passed') passed++
  }
  if (passed === 0) return false

  const { vitest, root } = ctx
  const project = c.spec.project
  if (!c.fp || !c.mKey) await ctx.prepare(c)
  let deps: string[]
  let packages: string[] = []
  if (source.kind === 'memory') {
    const files = source.capture.files.get(c.project)?.get(c.spec.moduleId)
    if (!files) return false
    let globalSetup: string[] = []
    let globalSetupPkgs: string[] = []
    if (toList(project.config.globalSetup).length) {
      const gs = source.capture.globalSetup.get(c.project)
      if (!gs) return { reason: 'global setup dependencies were not recorded' }
      globalSetup = gs
      globalSetupPkgs = source.capture.globalSetupPackages.get(c.project) ?? []
    }
    const pkgIds = [...(source.capture.packages.get(c.project)?.get(c.spec.moduleId) ?? []), ...globalSetupPkgs]
    deps = [...files, ...globalSetup, ...recordedConfigFiles(vitest, project)].map((f) => toRootRelative(root, f))
    packages = packageEntries(c.fp!, pkgIds)
  } else if (source.kind === 'collector') {
    const why = collectorUnreliable(ctx.compat, project)
    if (why) return { reason: why }
    const files = collectedDeps(tm.meta() as Record<string, unknown>)
    const self = realish(c.spec.moduleId)
    if (!files || !files.some((f) => f === c.spec.moduleId || realish(f) === self)) {
      return { reason: 'dependencies were not recorded' }
    }
    const local = files.filter((f) => !f.includes('/node_modules/') && f !== ctx.collector)
    let globalSetup: string[] = []
    let globalSetupPkgs: string[] = []
    if (toList(project.config.globalSetup).length) {
      const gs = globalSetupModules(project)
      if (!gs) return { reason: 'global setup dependencies were not recorded' }
      globalSetup = gs.filter((f) => !f.includes('/node_modules/'))
      globalSetupPkgs = gs.filter((f) => f.includes('/node_modules/'))
    }
    deps = [...local, ...pluginWatchedFiles(project, local), ...globalSetup, ...recordedConfigFiles(vitest, project)]
      .filter((f) => !f.includes('/node_modules/'))
      .map((f) => toRootRelative(root, f))
    const ignore = ctx.collector ? [ctx.collector, realish(ctx.collector)] : []
    packages = packageEntries(c.fp!, [...files.filter((f) => f.includes('/node_modules/')), ...globalSetupPkgs], ignore)
  } else {
    const p = source.recorded.projects.get(c.project)
    const fileDeps = p?.files.get(c.file)
    if (!p || !fileDeps) return false
    const at = source.times.get(`${c.project}\0${c.file}`)
    if (at === undefined || at < runStart) return false
    deps = [...fileDeps, ...p.globalSetup, ...p.config]
    // dependencies.json leaves node_modules out: key on the whole lockfile.
    if (keysPackages(c.fp!)) packages = [PKG_WHOLE]
  }
  deps = [...new Set([c.file, ...deps])].sort()

  if (!c.fp || !c.mKey) await ctx.prepare(c)
  const freshFp = await ctx.fingerprint(project, fresh)
  if (freshFp.key !== c.fp!.key) return { reason: 'toolchain inputs changed during run', changed: true }
  // Package entries are keyed on the lockfile, which must be what the run saw.
  const lock = packages.length ? await loadLockfile(root, ctx.hasher) : undefined
  const why = await changedDuringRun(ctx.hasher, fresh, deps, runStart, ctx.cas.strictDirs, root, checks, lock ? [lock.path] : [])
  deps = [...deps, ...packages].sort()
  if (why) return { reason: `${why} during the run`, changed: true }

  const key = await ctx.contentKey(c, deps, fresh)
  const record: ResultRecord = {
    v: 1,
    project: c.project,
    file: c.file,
    state: 'passed',
    tests: passed,
    duration: tm.diagnostic().duration,
    createdAt: Date.now(),
    host: os.hostname(),
    vitest: ctx.vitest.version,
  }
  const body = encodeJson(record)
  // The local store first, now: this run's verdict and this machine's later runs
  // depend only on it. Merged with the current local manifest (and what the lookup
  // saw, the remote's entries included), so no entry is lost.
  await ctx.stores.local.put(key, body)
  let prev = c.manifest
  try {
    prev = (await ctx.readManifest(c.mKey!, true)) ?? prev
  } catch {}
  const mine = mergeManifest(prev, deps)
  await ctx.stores.local.put(c.mKey!, encodeJson(mine))
  // The remote in the background (awaited before the run ends, and before this
  // file's remote lease is released), so uploads overlap the next batch. The remote
  // manifest is merged in again just before the put: a concurrent writer's entries
  // are kept, ours first.
  const remote = ctx.stores.remote
  if (remote && uploads) {
    const mKey = c.mKey!
    uploads.push(
      (async () => {
        await remote.put(key, body)
        const theirsBuf = await remote.get(mKey).catch(() => undefined)
        const theirs = theirsBuf ? decodeManifest(theirsBuf) : undefined
        const merged = unionManifests([mine, theirs]) ?? mine
        await remote.put(mKey, encodeJson(merged))
        if (theirs && JSON.stringify(merged) !== JSON.stringify(mine)) await ctx.stores.local.put(mKey, encodeJson(merged)).catch(() => {})
      })().catch((err) => ctx.log(`vitest-cas: warning: failed to upload ${c.file}: ${errMsg(err)}`)),
    )
  }
  return true
}

/**
 * Why the injected collector's record cannot be trusted for `project`, if so.
 *  - browser mode: tests run in a browser, not in the worker the collector reads;
 *  - `experimental.viteModuleRunner: false`: modules are native imports, the
 *    worker's module cache stays empty;
 *  - `isolate: false`: modules of earlier files stay cached, so the record (and the
 *    key) would depend on file order;
 *  - `sequence.hooks: 'parallel'`: imports made in other afterAll hooks can be missed.
 */
function collectorUnreliable(_compat: Compat, project: TestProject): string | undefined {
  const c = project.config as unknown as Record<string, any>
  if (c.browser?.enabled) return 'browser mode is not supported below Vitest 5.0.4'
  if (c.experimental?.viteModuleRunner === false) return 'experimental.viteModuleRunner: false is not supported below Vitest 5.0.4'
  const isolate = c.isolate ?? c.poolOptions?.[c.pool]?.isolate
  if (isolate === false || c.poolOptions?.[c.pool]?.isolate === false) return 'isolate: false is not supported below Vitest 5.0.4'
  if (c.sequence?.hooks === 'parallel') return "sequence.hooks: 'parallel' is not supported below Vitest 5.0.4"
  return undefined
}

/**
 * Why `project` keys on the whole lockfile in packages mode, if it must: the
 * node_modules files its tests load cannot be told (browser mode loads them in
 * the browser; without the module runner Vitest does not record node_modules).
 */
function wholeLockfileReason(project: TestProject): string | undefined {
  const c = project.config as unknown as Record<string, any>
  if (c.browser?.enabled) return 'browser mode'
  if (c.experimental?.viteModuleRunner === false) return 'experimental.viteModuleRunner: false'
  return undefined
}

/** Vitest < 3.2: run plain Vitest, uncached (fail open). */
async function runUncached(opts: RunCachedOptions, mod: any, loadedVersion: string, log: (msg: string) => void): Promise<RunCachedResult> {
  const version = loadedVersion
  log(`vitest-cas: warning: Vitest ${version} is not supported (needs >= 3.2); running all tests uncached`)
  setTestEnv()
  const prevExitCode = process.exitCode
  process.exitCode = undefined
  let vitest: any
  try {
    const options = { ...(opts.vitestOptions as Record<string, any>), ...(opts.root !== undefined && { root: opts.root }), watch: false, run: true }
    vitest = await mod.startVitest('test', opts.filters, options)
    const failed = vitest?.state?.getCountOfFailedTests?.() ?? 0
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0
    return { exitCode: code || (failed ? 1 : 0) || (vitest ? 0 : 1), hits: [], misses: [], bypassed: `unsupported Vitest ${version}` }
  } finally {
    await vitest?.close?.().catch(() => {})
    process.exitCode = prevExitCode
  }
}

function toList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]
}

/**
 * Margin for comparing file times with `runStart` (clock granularity). Timestamps
 * on whole seconds come from a coarse-grained filesystem (HFS+, FAT, some network
 * mounts), where a write during the run can be stamped up to 2s earlier. With
 * sub-second timestamps a write stamped before `runStart` happened at most one
 * kernel clock tick after it, long before a freshly spawned worker reads the file.
 */
function timeMargin(st: { mtimeMs: number; ctimeMs: number }): number {
  return st.mtimeMs % 1000 === 0 && st.ctimeMs % 1000 === 0 ? 2000 : 0
}

/**
 * Per-dependency and per-directory verdicts of `changedDuringRun`, shared by every
 * file recorded after one run (same `fresh` hasher, same `runStart`). Test files
 * share most of their inputs, and the verdicts only depend on the input: a file's
 * verdict compares its pre-run hash with its `fresh` hash (memoized in `fresh`, so
 * it is the content the key is computed from) and its timestamps with `runStart`;
 * a directory's compares `fresh`'s (memoized) listing with the pre-run listing or
 * with `runStart`. A write after a verdict was reached happened after every test
 * of the run finished, and is caught by the next lookup, whose hashes differ.
 */
interface ChangeChecks {
  files: Map<string, Promise<string | undefined>>
  dirs: Map<string, Promise<string | undefined>>
}

function memoized(map: Map<string, Promise<string | undefined>>, key: string, fn: () => Promise<string | undefined>) {
  let p = map.get(key)
  if (!p) map.set(key, (p = fn()))
  return p
}

/**
 * Why the inputs of a just-run file cannot be trusted to be what the run saw, if
 * that is the case: a dependency (or, in strict mode, a guarded directory
 * listing / directory config file) was created, modified or removed after the
 * run started, or differs from what was hashed before the run.
 */
async function changedDuringRun(
  pre: FileHasher,
  fresh: FileHasher,
  deps: string[],
  runStart: number,
  strictDirs: boolean,
  root: string,
  checks: ChangeChecks = { files: new Map(), dirs: new Map() },
  /** inputs only checked for changes (not directory-guarded), e.g. the lockfile */
  extraFiles: string[] = [],
): Promise<string | undefined> {
  const checkFile = (rel: string): Promise<string | undefined> =>
    memoized(checks.files, rel, async () => {
      const abs = path.resolve(root, rel)
      const st = await stat(abs).catch(() => undefined)
      if (!st) return `${rel} was removed`
      const touched = Math.max(st.mtimeMs, st.ctimeMs)
      const before = pre.peekFile(abs)
      if (before) {
        const [a, b] = await Promise.all([before.catch(() => undefined), fresh.hashFile(abs)])
        if (a !== b) return `${rel} changed`
        // Hashed before the run with the same content: only a write after the run
        // started (and possibly reverted) can be a problem.
        if (touched >= runStart) return `${rel} was modified`
      } else if (touched >= runStart - timeMargin(st)) return `${rel} was modified`
      return undefined
    })
  for (const r of await Promise.all([...deps, ...extraFiles].map(checkFile))) if (r) return r
  if (!strictDirs) return undefined

  const checkDir = (dir: string): Promise<string | undefined> =>
    memoized(checks.dirs, dir, async () => {
      const now = await fresh.listDir(dir)
      const before = pre.peekDir(dir)
      if (before) {
        if (hashListing(await before.catch(() => undefined)) !== hashListing(now)) return `${dir}/ changed`
        return undefined
      }
      // Not listed before the run: look for entries created after it started.
      const absDir = path.resolve(root, dir)
      const found = await Promise.all(
        (now ?? []).map(async ([name, type]) => {
          const st = await stat(path.join(absDir, name)).catch(() => undefined)
          if (!st) return undefined
          const created = st.birthtimeMs > 0 ? st.birthtimeMs : type === 'd' ? undefined : st.ctimeMs
          if (created !== undefined && created >= runStart - timeMargin(st)) return `${dir === '.' ? '' : `${dir}/`}${name} appeared`
          return undefined
        }),
      )
      return found.find((r) => r !== undefined)
    })
  const dirs = inputDirs(deps)
  for (const r of await Promise.all(dirs.map(checkDir))) if (r) return r
  for (const f of await dirConfigFiles(dirs, fresh)) {
    const r = await checkFile(f)
    if (r) return r
  }
  return undefined
}

export interface ExplainFile {
  project: string
  file: string
  pool: string
  fingerprint: Fingerprint
  /** stable serialization of the resolved options hashed into `fingerprint.parts.options` */
  options: string
  configFiles: string[]
  manifestKey: string
  /** in-flight dedupe (lease) key this file would claim on a miss */
  leaseKey: string
  noCache: boolean
  noCacheReason?: string
  manifest?: ManifestRecord
  entries: ExplainEntry[]
  /** same verdict runCached's lookup would reach */
  hit: boolean
}

/** Debug helper behind `vitest-cas explain`: why is (or isn't) a file served from cache? */
export async function explain(opts: {
  root?: string
  filters: string[]
  vitestOptions: Record<string, unknown>
  cas: CasOptions
  log?: (msg: string) => void
}): Promise<ExplainFile[]> {
  const log = opts.log ?? defaultLog
  const givenRoot = realRoot(opts)
  if (givenRoot) opts = { ...opts, root: givenRoot }
  const userOptions = opts.vitestOptions as Record<string, any>
  setTestEnv()
  const loaded = await loadVitest(opts.root ?? userOptions.root ?? process.cwd(), log)
  const compat = compatFor(loaded.version)
  if (!compat.supported) throw new Error(`vitest-cas: Vitest ${loaded.version} is not supported (needs >= 3.2)`)
  const vitest = await createVitestCompat(
    loaded.mod as any,
    {
      ...userOptions,
      ...(opts.root !== undefined && { root: opts.root }),
      watch: false,
      run: true,
      ...(compat.nativeDeps && { experimental: { ...(userOptions.experimental ?? {}), recordDependencies: true } }),
    },
    opts.filters,
  )
  const prevExitCode = process.exitCode
  let context: CasContext | undefined
  try {
    const root = vitest.config.root
    const ctx = new CasContext(vitest, root, opts.cas, log, compat)
    context = ctx
    ctx.vitestDir = loaded.dir
    if (!compat.nativeDeps) {
      // Same fingerprint as runCached: the collector is part of the resolved setupFiles there.
      try {
        ctx.collector = writeCollector(loaded.dir)
        injectCollector(vitest.projects, ctx.collector)
      } catch {}
    }
    const specs = await selectSpecifications(vitest, opts.filters, compat)
    const out: ExplainFile[] = []
    for (const spec of specs) {
      const c = ctx.candidate(spec)
      await ctx.prepare(c)
      const r = await ctx.inspect(c)
      out.push({
        project: c.project,
        file: c.file,
        pool: c.pool,
        fingerprint: c.fp!,
        options: await ctx.options(spec.project),
        configFiles: projectConfigFiles(vitest, spec.project, ctx.collector).map((f) => toRootRelative(root, f)),
        manifestKey: c.mKey!,
        leaseKey: await ctx.leaseKey(c),
        noCache: c.noLookup,
        ...(c.noCacheReason && { noCacheReason: c.noCacheReason }),
        ...(r.manifest && { manifest: r.manifest }),
        entries: r.entries.map(({ remote: _remote, ...e }) => e),
        hit: r.hit && !c.noLookup,
      })
    }
    return out
  } finally {
    await vitest.close().catch(() => {})
    context?.stores.turbo?.close()
    process.exitCode = prevExitCode
  }
}

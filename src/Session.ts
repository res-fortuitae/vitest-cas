/**
 * One Vitest instance and the cache: computes keys, and looks test files up.
 * Shared by `runCached` and `explain`, so both reach the same verdict.
 */
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import path from 'node:path'
import type { TestProject, TestSpecification, Vitest } from 'vitest/node'
import { CasConfig } from './CasConfig.js'
import type { Compat } from './compat.js'
import { computeFingerprint, contentKey, findLockfile, manifestKey } from './fingerprint.js'
import { FileHasher, realish, sha256Hex, toRootRelative } from './hash.js'
import type { HashError } from './hash.js'
import { bareImports, packageOfPath } from './lockfile.js'
import { Memo } from './Memo.js'
import { pathLabels, resultAffectingOptions, stableStringify } from './options.js'
import {
  BUILTIN_ENVIRONMENTS,
  BUILTIN_POOLS,
  listingIgnore,
  packagesOfValue,
  projectConfigFiles,
  toList,
  viteVersionFrom,
  wholeLockfileReason,
} from './project.js'
import { decodeManifest, decodeResult, encodeJson, unionManifests } from './records.js'
import { makeTiered } from './store/CacheStore.js'
import type { CacheStore } from './store/CacheStore.js'
import { getOrNone, LocalStore } from './store/LocalStore.js'
import { PendingQueue } from './store/PendingQueue.js'
import * as Remote from './store/RemoteCache.js'
import type { Fingerprint, ManifestRecord, ResultRecord } from './types.js'

const LOOKUP_CONCURRENCY = 16
/**
 * With a remote, a lookup is network bound (a miss in the local store costs two
 * sequential round trips: manifest, then result), so more of them run at once;
 * their remote reads are coalesced into batch requests where the server has them.
 * Enough to start every lookup of a typical suite at once: a lookup that only starts
 * when an earlier one finished trickles its key in after the batch was sent.
 */
const REMOTE_LOOKUP_CONCURRENCY = 1024

export interface Candidate {
  readonly spec: TestSpecification
  readonly project: string
  /** root-relative posix */
  readonly file: string
  /** Vitest pool of the spec (`forks`, `threads`, `typescript`, ...); part of every key. */
  readonly pool: string
  /** run without looking up (noCache glob / reads disabled / typecheck / internal error) */
  noLookup: boolean
  /** never record a result (typecheck specs) */
  readonly noRecord: boolean
  /** why the file is never served from the cache, if it is not */
  readonly noCacheReason?: string
  manifest?: ManifestRecord | undefined
  /** content keys of every manifest entry under the current tree (set by the last lookup) */
  entryKeys?: string[]
  /** in-flight dedupe key of a miss: per content, see `leaseKey` */
  leaseKey?: string
  /** releases the local dedupe lease this process holds for `leaseKey` */
  release?: Effect.Effect<void>
}

/** The keys a candidate is looked up and recorded under. */
export interface CandidateKeys {
  readonly fp: Fingerprint
  readonly manifestKey: string
}

export interface ExplainEntry {
  deps: string[]
  contentKey: string
  hit: boolean
  record?: ResultRecord
}

export interface Verdict {
  readonly hit: boolean
  /** served by the remote */
  readonly remote: boolean
}

export interface Inspection extends Verdict {
  readonly manifest: ManifestRecord | undefined
  readonly entries: ExplainEntry[]
}

export const makeSession = Effect.fn('vitest-cas.session')(function* (input: {
  readonly vitest: Vitest
  readonly compat: Compat
  /** Directory of the project's `vitest` package (for the Vite version). */
  readonly vitestDir: string
  /** Injected dependency collector (Vitest < 5.0.4), if any. */
  readonly collector: string | undefined
}) {
  const { vitest, collector, compat } = input
  const config = yield* CasConfig
  const local = yield* LocalStore
  const queue = yield* PendingQueue
  const remote = Option.getOrUndefined(yield* Effect.serviceOption(Remote.RemoteCache))
  const root = vitest.config.root
  const ignore = listingIgnore(vitest, root, [config.dir])
  /** A FileHasher with this run's listing policy and an empty memo. */
  const newHasher = FileHasher.make(root, { ignore })
  const context = yield* Effect.context<Effect.Services<typeof newHasher>>()
  const hasher = yield* newHasher
  const viteVersion = viteVersionFrom(input.vitestDir)

  /** Keys the remote served in this run. */
  const served = new Set<string>()
  /** The remote as a tier; uploads it cannot take now are queued for a later run. */
  const remoteTier: CacheStore<never> | undefined = remote && {
    name: remote.name,
    get: (key) =>
      Effect.tap(Remote.get(remote, key), (found) =>
        Effect.sync(() => {
          if (Option.isSome(found)) served.add(key)
        }),
      ),
    put: (key, data) =>
      Effect.flatMap(remote.put(key, data), (outcome) =>
        !config.remoteReadOnly && (outcome === 'unavailable' || outcome === 'failed')
          ? queue.add(key, decodeManifest(data) ? 'manifest' : 'blob')
          : Effect.void,
      ),
  }
  const tiers = makeTiered(local, remoteTier)

  // ------------------------------------------------------------------ keys
  const optionJson = new Memo<string, string, HashError>()
  /** Stable serialization of the project's result-affecting resolved options. */
  const options = (project: TestProject) =>
    optionJson.get(project.name, () =>
      Effect.map(findLockfile(root, hasher), (lock) => {
        const labels = pathLabels(root, lock?.dir)
        // The injected collector is vitest-cas's own, at an install-specific path.
        if (collector) labels.push([collector, '<vitest-cas-collector>'], [realish(collector), '<vitest-cas-collector>'])
        return stableStringify(resultAffectingOptions(project as any), labels)
      }),
    )

  /**
   * Packages that can affect every test of `project` (packages mode): the bare
   * imports of its config files, setup and global setup files, packages those
   * files live in, and the packages its environment, pool, runner and snapshot
   * options name. Their lock entries (with closure) enter the fingerprint.
   */
  const toolchainPackages = Effect.fnUntraced(function* (project: TestProject, using: FileHasher) {
    const names = new Set<string>()
    for (const f of projectConfigFiles(vitest, project, collector)) {
      const pkg = packageOfPath(f)
      if (pkg) names.add(pkg)
      if (pkg !== undefined) continue
      const data = yield* using.read(f)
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
  })

  /** Fingerprint of `project` as `using` reads its inputs. */
  const fingerprintWith = Effect.fnUntraced(function* (project: TestProject, using: FileHasher) {
    const viteConfig = (project.vite?.config ?? {}) as { envDir?: unknown; envPrefix?: unknown }
    const prefix = viteConfig.envPrefix ?? 'VITE_'
    const envPrefixes = (Array.isArray(prefix) ? prefix : [prefix]).filter((p): p is string => typeof p === 'string')
    const why = wholeLockfileReason(project)
    return yield* computeFingerprint(
      {
        root,
        vitestVersion: vitest.version,
        viteVersion,
        node: config.node,
        lockfileMode: config.lockfile,
        ...(config.lockfile === 'packages' && { toolchainPackages: yield* toolchainPackages(project, using) }),
        ...(why && { wholeLockfileReason: why }),
        configFiles: projectConfigFiles(vitest, project, collector),
        env: config.env,
        inputs: config.inputs,
        ...(config.salt !== undefined && { salt: config.salt }),
        options: yield* options(project),
        ...(typeof viteConfig.envDir === 'string' && { envDir: viteConfig.envDir }),
        envPrefixes,
      },
      using,
    )
  })
  const fingerprints = new Memo<string, Fingerprint, HashError>()
  const fingerprint = (project: TestProject) => fingerprints.get(project.name, () => fingerprintWith(project, hasher))

  const keysOf = (c: Candidate): Effect.Effect<CandidateKeys, HashError> =>
    Effect.map(fingerprint(c.spec.project), (fp) => ({ fp, manifestKey: manifestKey(fp, c.project, c.file, c.pool) }))

  const contentKeyOf = (c: Candidate, fp: Fingerprint, deps: readonly string[], using: FileHasher = hasher) =>
    contentKey(fp, c.project, c.file, deps, using, { strictDirs: config.strictDirs, scope: c.pool })

  /**
   * In-flight dedupe key of a missed file: its manifest key plus the content keys
   * of all its manifest entries under the current tree (or, with no manifest yet,
   * the test file's content). Two processes share it only if they would compute
   * the same keys, i.e. run the same code: different edits never wait on each other.
   */
  const leaseKey = Effect.fnUntraced(function* (c: Candidate) {
    const { manifestKey } = yield* keysOf(c)
    const keys = [...(c.entryKeys ?? [])].sort()
    if (keys.length) return sha256Hex('vitest-cas:lease', manifestKey, ...keys)
    return sha256Hex('vitest-cas:lease', manifestKey, 'new', yield* hasher.hashFile(c.file))
  })

  const candidate = (spec: TestSpecification): Candidate => {
    const file = toRootRelative(root, spec.moduleId)
    const pool = String((spec as { pool?: unknown }).pool ?? spec.project.config.pool ?? '')
    const never = (noCacheReason?: string, noRecord = false): Candidate => ({
      spec,
      project: spec.project.name,
      file,
      pool,
      noLookup: noCacheReason !== undefined,
      noRecord,
      ...(noCacheReason !== undefined && { noCacheReason }),
    })
    // Type checks depend on type-only imports Vitest does not record: always run.
    if (pool === 'typescript') return never('typecheck specs always run', true)
    if (!config.read) return never('reads disabled')
    if (config.noCache.some((g) => path.matchesGlob(file, g))) return never('matches a no-cache glob')
    return never()
  }

  // --------------------------------------------------------------- lookups
  const localManifest = (key: string) =>
    Effect.map(getOrNone(local, key), (data) => Option.getOrUndefined(Option.map(data, decodeManifest)))

  /**
   * Manifest for `key`, merged over every tier (local entries first). Entries only
   * the remote has are backfilled into the local store, so later runs see them offline.
   */
  const readManifest = Effect.fnUntraced(function* (key: string) {
    const mine = yield* localManifest(key)
    if (!remote) return mine
    const merged = unionManifests((yield* tiers.getAll(key)).map(decodeManifest))
    if (merged && JSON.stringify(merged) !== JSON.stringify(mine)) yield* Effect.ignore(local.put(key, encodeJson(merged)))
    return merged
  })

  /**
   * The single lookup code path: re-hashes every manifest entry against the working
   * tree and validates the result record.
   */
  const inspect = Effect.fnUntraced(function* (c: Candidate, opts: { readonly stopAtFirstHit?: boolean; readonly localOnly?: boolean } = {}) {
    const { fp, manifestKey } = yield* keysOf(c)
    // The test file is always an input: hash it before the run, so the record step
    // can tell whether it changed while running.
    yield* hasher.hashFile(c.file)
    const manifest = yield* opts.localOnly ? localManifest(manifestKey) : readManifest(manifestKey)
    c.manifest = manifest
    const entries: ExplainEntry[] = []
    let verdict: Verdict = { hit: false, remote: false }
    for (const deps of manifest?.entries ?? []) {
      const key = yield* contentKeyOf(c, fp, deps)
      const data = yield* opts.localOnly ? getOrNone(local, key) : tiers.get(key)
      const record = Option.getOrUndefined(Option.map(data, decodeResult))
      const hit = !!record && record.project === c.project && record.file === c.file
      entries.push({ deps, contentKey: key, hit, ...(record && { record }) })
      if (hit && !verdict.hit) {
        verdict = { hit, remote: !opts.localOnly && served.has(key) }
        if (opts.stopAtFirstHit) break
      }
    }
    c.entryKeys = entries.map((e) => e.contentKey)
    return { ...verdict, manifest, entries } satisfies Inspection as Inspection
  })

  const lookupLocal = (c: Candidate): Effect.Effect<Verdict, HashError> => inspect(c, { stopAtFirstHit: true, localOnly: true })
  /** Local first: a hit in the local store needs no round trip to the remote. */
  const lookup = (c: Candidate): Effect.Effect<Verdict, HashError> =>
    remote
      ? Effect.flatMap(lookupLocal(c), (found) => (found.hit ? Effect.succeed(found) : inspect(c, { stopAtFirstHit: true })))
      : lookupLocal(c)

  return {
    vitest,
    root,
    config,
    compat,
    collector,
    local,
    remote,
    remoteTier,
    hasher,
    newHasher: Effect.provide(newHasher, context),
    /** How many lookups / records run at once. */
    concurrency: remote ? REMOTE_LOOKUP_CONCURRENCY : LOOKUP_CONCURRENCY,
    options,
    fingerprintWith,
    keysOf,
    contentKeyOf,
    leaseKey,
    candidate,
    localManifest,
    inspect,
    lookup,
    lookupLocal,
  }
})

export type Session = Effect.Success<ReturnType<typeof makeSession>>

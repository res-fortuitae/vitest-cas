/** Persists the results of files that just passed, if their inputs can be trusted. */
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { glob, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Vitest } from 'vitest/node'
import { collectedDeps, globalSetupModules, pluginWatchedFiles } from './collector.js'
import { readRecordedDependencies } from './deps.js'
import { dirConfigFiles, inputDirs, keysPackages, loadLockfile, PKG_WHOLE } from './fingerprint.js'
import { hashListing, realish, toRootRelative } from './hash.js'
import type { FileHasher, HashError } from './hash.js'
import { Memo } from './Memo.js'
import { collectorUnreliable, isPartialSpec, packageEntries, recordedConfigFiles, toList } from './project.js'
import type { DepsCapture } from './project.js'
import { decodeManifest, encodeJson, mergeManifest, unionManifests } from './records.js'
import type { Candidate, Session } from './Session.js'
import type { Fingerprint, RecordedDeps, ResultRecord } from './types.js'

export const messageOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** File times as Node reports them: Effect's `File.Info` has no ctime. */
const statOf = (file: string) => Effect.promise(() => stat(file).catch(() => undefined))

/** Where the dependency lists of this run come from. */
type DepsSource =
  | { readonly kind: 'memory'; readonly capture: DepsCapture }
  /** the injected collector's `testModule.meta()` (Vitest < 5.0.4) */
  | { readonly kind: 'collector' }
  | { readonly kind: 'disk'; readonly recorded: RecordedDeps; readonly times: Map<string, number> }

/** Absolute path of Vitest's dependencies.json, if one can be found. */
const dependenciesPath = (vitest: Vitest) =>
  Effect.promise(async (): Promise<string | undefined> => {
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
  })

const depsSource = Effect.fnUntraced(function* (session: Session, capture: DepsCapture) {
  if (!session.compat.nativeDeps) return session.collector ? Option.some<DepsSource>({ kind: 'collector' }) : Option.none()
  if (capture.installed) return Option.some<DepsSource>({ kind: 'memory', capture })
  // Fallback (Vitest internals changed): one consistent read of the shared file.
  const file = yield* dependenciesPath(session.vitest)
  if (!file) {
    yield* Effect.logWarning('vitest-cas: warning: vitest dependencies.json not found; results not recorded')
    return Option.none()
  }
  const read = yield* readRecordedDependencies(file)
  if (!read) {
    yield* Effect.logWarning(`vitest-cas: warning: could not read ${file}; results not recorded`)
    return Option.none()
  }
  return Option.some<DepsSource>({ kind: 'disk', recorded: read.deps, times: read.times })
})

/** Why a file's result was not recorded; without a reason there is nothing to report. */
interface NotRecorded {
  readonly reason?: string
  readonly changed?: boolean
}
const SILENT: NotRecorded = {}

/** The number of tests that passed, if the file's result says something about its next run. */
const passedTests = (c: Candidate): number | NotRecorded => {
  if (c.noRecord) return SILENT
  const tm = c.spec.testModule
  if (!tm || tm.state() !== 'passed' || (tm as any).task?.containsOnly || isPartialSpec(c.spec)) return SILENT
  let passed = 0
  for (const t of tm.children.allTests()) {
    const result = t.result()
    if (result.state === 'failed') return SILENT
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
  return passed || SILENT
}

const NO_GLOBAL_SETUP: NotRecorded = { reason: 'global setup dependencies were not recorded' }
const inNodeModules = (f: string) => f.includes('/node_modules/')

/** What the file loaded: root-relative files, and package entries. */
const loadedBy = (
  { vitest, root, compat, collector }: Session,
  c: Candidate,
  fp: Fingerprint,
  source: DepsSource,
  runStart: number,
): { readonly files: string[]; readonly packages: string[] } | NotRecorded => {
  const project = c.spec.project
  const hasGlobalSetup = toList(project.config.globalSetup).length > 0
  const relative = (files: string[]) => files.map((f) => toRootRelative(root, f))

  if (source.kind === 'memory') {
    const { capture } = source
    const files = capture.files.get(c.project)?.get(c.spec.moduleId)
    if (!files) return SILENT
    const globalSetup = hasGlobalSetup ? capture.globalSetup.get(c.project) : []
    if (!globalSetup) return NO_GLOBAL_SETUP
    const packageIds = [
      ...(capture.packages.get(c.project)?.get(c.spec.moduleId) ?? []),
      ...(hasGlobalSetup ? (capture.globalSetupPackages.get(c.project) ?? []) : []),
    ]
    return {
      files: relative([...files, ...globalSetup, ...recordedConfigFiles(vitest, project)]),
      packages: packageEntries(fp, packageIds),
    }
  }

  if (source.kind === 'collector') {
    const why = collectorUnreliable(compat, project)
    if (why) return { reason: why }
    const files = collectedDeps(c.spec.testModule!.meta() as Record<string, unknown>)
    const self = realish(c.spec.moduleId)
    if (!files || !files.some((f) => f === c.spec.moduleId || realish(f) === self)) return { reason: 'dependencies were not recorded' }
    const globalSetup = hasGlobalSetup ? globalSetupModules(project) : []
    if (!globalSetup) return NO_GLOBAL_SETUP
    const own = files.filter((f) => !inNodeModules(f) && f !== collector)
    const all = [...own, ...pluginWatchedFiles(project, own), ...globalSetup, ...recordedConfigFiles(vitest, project)]
    return {
      files: relative(all.filter((f) => !inNodeModules(f))),
      packages: packageEntries(fp, [...files, ...globalSetup].filter(inNodeModules), collector ? [collector, realish(collector)] : []),
    }
  }

  const recorded = source.recorded.projects.get(c.project)
  const files = recorded?.files.get(c.file)
  const at = source.times.get(`${c.project}\0${c.file}`)
  if (!recorded || !files || at === undefined || at < runStart) return SILENT
  return {
    files: [...files, ...recorded.globalSetup, ...recorded.config],
    // dependencies.json leaves node_modules out: key on the whole lockfile.
    packages: keysPackages(fp) ? [PKG_WHOLE] : [],
  }
}

/**
 * Records every file of `batch` that passed in this run in the local store, and
 * succeeds with the uploads to the remote that remain to be done, one per file: the
 * caller runs them in the background, overlapping the next batch.
 */
export const recordResults = Effect.fn('vitest-cas.record')(function* (
  session: Session,
  capture: DepsCapture,
  batch: readonly Candidate[],
  result: { readonly unhandledErrors: readonly unknown[] },
  runStart: number,
) {
  const uploads: Array<Effect.Effect<void>> = []
  if (result.unhandledErrors.length) {
    yield* Effect.logInfo('vitest-cas: not recording results: the run had unhandled errors')
    return uploads
  }
  if ((session.vitest as any).isCancelling) return uploads
  const source = yield* depsSource(session, capture)
  if (Option.isNone(source)) return uploads

  // Everything is re-hashed after the run, never taken from the pre-run memo.
  const fresh = yield* session.newHasher
  const freshFingerprints = new Memo<string, Fingerprint, HashError>()
  const changes = changeDetector(session.hasher, fresh, runStart, session.root)

  const recordOne = Effect.fnUntraced(function* (c: Candidate) {
    const passed = passedTests(c)
    if (typeof passed !== 'number') return passed
    const { fp, manifestKey } = yield* session.keysOf(c)
    const loaded = loadedBy(session, c, fp, source.value, runStart)
    if (!('files' in loaded)) return loaded
    const { packages } = loaded
    const files = [...new Set([c.file, ...loaded.files])].sort()

    const project = c.spec.project
    const freshFp = yield* freshFingerprints.get(project.name, () => session.fingerprintWith(project, fresh))
    if (freshFp.key !== fp.key) return { reason: 'toolchain inputs changed during run', changed: true }
    // Package entries are keyed on the lockfile, which must be what the run saw.
    const lock = packages.length ? yield* loadLockfile(session.root, session.hasher) : undefined
    const why = yield* changes(files, session.config.strictDirs, lock ? [lock.path] : [])
    if (why) return { reason: `${why} during the run`, changed: true }

    const deps = [...files, ...packages].sort()
    const key = yield* session.contentKeyOf(c, fp, deps, fresh)
    const record: ResultRecord = {
      v: 1,
      project: c.project,
      file: c.file,
      state: 'passed',
      tests: passed,
      duration: c.spec.testModule!.diagnostic().duration,
      createdAt: yield* Clock.currentTimeMillis,
      host: os.hostname(),
      vitest: session.vitest.version,
    }
    const body = encodeJson(record)
    // The local store first, now: this run's verdict and this machine's later runs
    // depend only on it. Merged with the current local manifest (and what the lookup
    // saw, the remote's entries included), so no entry is lost.
    yield* session.local.put(key, body)
    const mine = mergeManifest((yield* session.localManifest(manifestKey)) ?? c.manifest, deps)
    yield* session.local.put(manifestKey, encodeJson(mine))

    const remote = session.remoteTier
    if (remote) {
      // The remote manifest is merged in again just before the put: a concurrent
      // writer's entries are kept, ours first.
      uploads.push(
        Effect.gen(function* () {
          yield* remote.put(key, body)
          const theirs = Option.getOrUndefined(Option.map(yield* remote.get(manifestKey), decodeManifest))
          const merged = unionManifests([mine, theirs]) ?? mine
          yield* remote.put(manifestKey, encodeJson(merged))
          if (theirs && JSON.stringify(merged) !== JSON.stringify(mine)) yield* Effect.ignore(session.local.put(manifestKey, encodeJson(merged)))
        }),
      )
    }
    return 'recorded' as const
  })

  let written = 0
  let changed = 0
  yield* Effect.forEach(
    batch,
    (c) =>
      Effect.matchCauseEffect(recordOne(c), {
        onFailure: (cause) => Effect.logWarning(`vitest-cas: warning: failed to record ${c.file}: ${messageOf(cause)}`),
        onSuccess: (outcome) => {
          if (outcome === 'recorded') return Effect.sync(() => void written++)
          if (outcome.changed) changed++
          return outcome.reason ? Effect.logInfo(`vitest-cas: not cached: ${c.file}: ${outcome.reason}`) : Effect.void
        },
      }),
    { concurrency: session.concurrency, discard: true },
  )
  if (changed) yield* Effect.logInfo(`vitest-cas: not cached: inputs changed during run (${plural(changed, 'file')})`)
  if (written) yield* Effect.logInfo(`vitest-cas: recorded ${written} passing test file${written === 1 ? '' : 's'}`)
  return uploads
})

/**
 * Margin for comparing file times with `runStart` (clock granularity). Timestamps
 * on whole seconds come from a coarse-grained filesystem (HFS+, FAT, some network
 * mounts), where a write during the run can be stamped up to 2s earlier. With
 * sub-second timestamps a write stamped before `runStart` happened at most one
 * kernel clock tick after it, long before a freshly spawned worker reads the file.
 */
const timeMargin = (st: { mtimeMs: number; ctimeMs: number }): number => (st.mtimeMs % 1000 === 0 && st.ctimeMs % 1000 === 0 ? 2000 : 0)

type Change = string | undefined

/** The first change reported, in the order of `items`. */
const firstChange = <A, E>(items: readonly A[], check: (item: A) => Effect.Effect<Change, E>): Effect.Effect<Change, E> =>
  Effect.map(Effect.forEach(items, check, { concurrency: 'unbounded' }), (found) => found.find((r) => r !== undefined))

/**
 * Tells why the inputs of a just-run file cannot be trusted to be what the run saw,
 * if that is the case: a dependency (or, in strict mode, a guarded directory
 * listing / directory config file) was created, modified or removed after the run
 * started, or differs from what was hashed before the run.
 *
 * Verdicts are kept per input and shared by every file recorded after one run: test
 * files share most of their inputs, and a verdict only depends on the input. A file's
 * compares its pre-run hash with its `fresh` hash (the content the key is computed
 * from) and its timestamps with `runStart`; a directory's compares `fresh`'s listing
 * with the pre-run listing or with `runStart`. A write after a verdict was reached
 * happened after every test of the run finished, and is caught by the next lookup,
 * whose hashes differ.
 */
const changeDetector = (pre: FileHasher, fresh: FileHasher, runStart: number, root: string) => {
  const files = new Memo<string, Change, HashError>()
  const dirs = new Memo<string, Change, HashError>()

  const fileChange = Effect.fnUntraced(function* (rel: string) {
    const abs = path.resolve(root, rel)
    const st = yield* statOf(abs)
    if (!st) return `${rel} was removed`
    const touched = Math.max(st.mtimeMs, st.ctimeMs)
    const before = pre.peekFile(abs)
    if (!before) return touched >= runStart - timeMargin(st) ? `${rel} was modified` : undefined
    const was = yield* Effect.orElseSucceed(before, () => undefined)
    if (was !== (yield* fresh.hashFile(abs))) return `${rel} changed`
    // Hashed before the run with the same content: only a write after the run
    // started (and possibly reverted) can be a problem.
    return touched >= runStart ? `${rel} was modified` : undefined
  })
  const checkFile = (rel: string) => files.get(rel, () => fileChange(rel))

  const dirChange = Effect.fnUntraced(function* (dir: string) {
    const now = yield* fresh.listDir(dir)
    const before = pre.peekDir(dir)
    if (before) {
      const was = yield* Effect.orElseSucceed(before, () => undefined)
      return hashListing(was) !== hashListing(now) ? `${dir}/ changed` : undefined
    }
    // Not listed before the run: look for entries created after it started.
    return yield* firstChange(now ?? [], ([name, type]) =>
      Effect.map(statOf(path.join(path.resolve(root, dir), name)), (st) => {
        if (!st) return undefined
        const created = st.birthtimeMs > 0 ? st.birthtimeMs : type === 'd' ? undefined : st.ctimeMs
        return created !== undefined && created >= runStart - timeMargin(st) ? `${dir === '.' ? '' : `${dir}/`}${name} appeared` : undefined
      }),
    )
  })
  const checkDir = (dir: string) => dirs.get(dir, () => dirChange(dir))

  /** `extraFiles` are only checked for changes (not directory-guarded), e.g. the lockfile. */
  return Effect.fnUntraced(function* (deps: string[], strictDirs: boolean, extraFiles: string[]) {
    const changed = yield* firstChange([...deps, ...extraFiles], checkFile)
    if (changed || !strictDirs) return changed
    const guarded = inputDirs(deps)
    return (yield* firstChange(guarded, checkDir)) ?? (yield* firstChange(yield* dirConfigFiles(guarded, fresh), checkFile))
  })
}

/** Runs Vitest through the cache. */
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import os from 'node:os'
import path from 'node:path'
import type { Vitest } from 'vitest/node'
import { CasConfig } from './CasConfig.js'
import { injectCollector, writeCollector } from './collector.js'
import { callVitest, compatFor, createVitest, initVitest, selectSpecifications, VitestError } from './compat.js'
import type { Compat } from './compat.js'
import { realish, toRootRelative } from './hash.js'
import { bailed, bypassReason, computeExitCode, DepsCapture, maxWorkersOf, projectConfigFiles, singleRunReporter } from './project.js'
import { messageOf, recordResults } from './record.js'
import { makeRemoteLeases } from './RemoteLeases.js'
import { makeSession } from './Session.js'
import type { Candidate, ExplainEntry, Verdict } from './Session.js'
import { LocalLeases } from './store/LocalLeases.js'
import { LocalStore } from './store/LocalStore.js'
import { flushPending, PendingQueue } from './store/PendingQueue.js'
import type { FlushResult } from './store/PendingQueue.js'
import { RemoteCache } from './store/RemoteCache.js'
import type { Fingerprint, ManifestRecord } from './types.js'
import { loadVitest } from './vitest-loader.js'
import type { LoadedVitest } from './vitest-loader.js'

export type { ExplainEntry } from './Session.js'

export interface RunOptions {
  /** Vitest root. Defaults to `vitestOptions.root` or process.cwd(). */
  readonly root?: string
  /** Vitest file filters (as on the CLI). */
  readonly filters: string[]
  /** Vitest CLI options (e.g. from `parseCLI`). */
  readonly vitestOptions: Record<string, unknown>
}

export interface RunCachedOptions extends RunOptions {
  /** List every hit file (otherwise only when ≤ 20). */
  readonly verbose?: boolean
}

export interface RunCachedResult {
  readonly exitCode: number
  /** root-relative test files served from the cache */
  readonly hits: string[]
  /** root-relative test files that were run */
  readonly misses: string[]
  /** set when caching was bypassed entirely (all selected files ran) */
  readonly bypassed?: string
  /**
   * Set when requests to the remote were abandoned (timeouts): their connection
   * attempts can keep the process alive for a while after the run, so a CLI should
   * exit explicitly.
   */
  readonly remoteAbandoned?: boolean
}

const LEASE_CONCURRENCY = 16
/**
 * Longest a run waits at its end for queued uploads still in progress: 5 s, plus
 * 50 ms per queued entry (a few round trips each on a slow link), at most 60 s.
 */
const PENDING_FLUSH_WAIT_MS = 5_000
const PENDING_FLUSH_PER_ENTRY_MS = 50
const PENDING_FLUSH_MAX_WAIT_MS = 60_000
/** How often a process waiting on another machine's lease asks the server again. */
const REMOTE_WAIT_POLL_MS = 500
/** How often a process waiting on another process's lease re-checks the cache. */
const WAIT_POLL_MS = 250
const LIST_LIMIT = 20

const MISS: Verdict = { hit: false, remote: false }

/**
 * Phase timings for benchmarking (bench/run.mjs), logged once per run when VITEST_CAS_TIMING=1.
 * `mark(name)` charges the time since the previous mark to `name`; `add` charges an
 * explicit duration (and is subtracted from the next mark's phase).
 */
const phaseTimer = () => {
  // performance.now() counts from process start: `boot` is Node startup + CLI parsing.
  let last = performance.now()
  let carried = 0
  const phases = new Map<string, number>([['boot', last]])
  const charge = (name: string, ms: number) => phases.set(name, (phases.get(name) ?? 0) + ms)
  return {
    mark(name: string) {
      const now = performance.now()
      charge(name, now - last - carried)
      carried = 0
      last = now
    },
    add(name: string, ms: number) {
      charge(name, ms)
      carried += ms
    },
    report: Effect.suspend(() => {
      if (process.env.VITEST_CAS_TIMING !== '1') return Effect.void
      const parts = [...phases].map(([n, ms]) => `${n}=${ms.toFixed(1)}ms`)
      return Effect.logInfo(`vitest-cas: timing: ${parts.join(' ')} total=${performance.now().toFixed(1)}ms`)
    }),
  }
}

/**
 * The root as a real path: Vite reports real module paths, and Vitest 3.2 on Vite 6
 * cannot even load test files when `--root` is spelled through a symlink (plain
 * `vitest run --root <symlink>` fails the same way). The CLI gets a real path from
 * `process.cwd()` anyway.
 */
const realRoot = (options: RunOptions): string | undefined => {
  const root = options.root ?? options.vitestOptions.root
  return typeof root === 'string' && root ? realish(path.resolve(root)) : undefined
}

/**
 * Sets what `vitest` itself sets before creating the instance, and keeps the exit
 * code Vitest sets on failures to this scope: ours is returned explicitly instead.
 */
const testProcess = Effect.acquireRelease(
  Effect.sync(() => {
    process.env.TEST = 'true'
    process.env.VITEST = 'true'
    process.env.NODE_ENV ??= 'test'
    const previous = process.exitCode
    process.exitCode = undefined
    return previous
  }),
  (previous) => Effect.sync(() => void (process.exitCode = previous)),
)

/** The project's Vitest, set up to record dependencies; closed with the scope. */
const openVitest = Effect.fnUntraced(function* (loaded: LoadedVitest, compat: Compat, root: string | undefined, options: RunOptions) {
  const user = options.vitestOptions as Record<string, any>
  return yield* Effect.acquireRelease(
    createVitest(
      loaded.mod as any,
      {
        ...user,
        ...(root !== undefined && { root }),
        watch: false,
        run: true,
        ...(compat.nativeDeps && { experimental: { ...(user.experimental ?? {}), recordDependencies: true } }),
      },
      options.filters,
    ),
    (vitest) =>
      Effect.catch(callVitest('close', () => vitest.close()), (e) => Effect.logWarning(`vitest-cas: warning: vitest.close failed: ${messageOfError(e)}`)),
  )
})

const messageOfError = (e: VitestError) => (e.cause instanceof Error ? e.cause.message : String(e.cause))

/** Installs our own dependency collector where Vitest does not record dependencies itself. */
const installCollector = (loaded: LoadedVitest, compat: Compat, vitest: Vitest) =>
  compat.nativeDeps
    ? Effect.succeed(undefined)
    : Effect.tap(writeCollector(loaded.dir), (file) => Effect.sync(() => injectCollector(vitest.projects, file))).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning(`vitest-cas: warning: cannot install the dependency collector (${messageOf(cause)}); results not recorded`),
            undefined,
          ),
        ),
      )

const warnUnsigned = Effect.flatMap(CasConfig, (config) =>
  config.remoteUrl && !config.signatureKey
    ? Effect.logWarning(
        'vitest-cas: warning: remote cache results are not signed (no VITEST_CAS_SIGNATURE_KEY); ' +
          'anyone who can write to the remote can make tests be skipped',
      )
    : Effect.void,
)

/** Uploads what earlier runs could not, in the background; `finish` waits for it, but not forever. */
const startFlush = Effect.fnUntraced(function* () {
  const queue = yield* PendingQueue
  const local = yield* LocalStore
  const remote = Option.getOrUndefined(yield* Effect.serviceOption(RemoteCache))
  if (!remote) return Effect.succeed<{ uploaded: number; abandoned: boolean }>({ uploaded: 0, abandoned: false })
  let waitMs = PENDING_FLUSH_WAIT_MS
  const flushing = yield* Effect.forkScoped(
    flushPending(queue, local, remote, {
      onListed: (n) => (waitMs = Math.min(PENDING_FLUSH_MAX_WAIT_MS, PENDING_FLUSH_WAIT_MS + n * PENDING_FLUSH_PER_ENTRY_MS)),
    }),
  )
  return Effect.gen(function* () {
    const done = yield* Effect.timeoutOption(Fiber.join(flushing), waitMs)
    if (Option.isSome(done)) return { uploaded: done.value.uploaded, abandoned: false }
    yield* Fiber.interrupt(flushing) // puts what it was uploading back into the queue
    return { uploaded: 0, abandoned: true }
  })
})

const listFiles = (label: string, files: string[], verbose = false) =>
  !verbose && files.length > LIST_LIMIT ? Effect.void : Effect.forEach(files, (f) => Effect.logInfo(`  ${label}: ${f}`), { discard: true })

/** Vitest < 3.2: run plain Vitest, uncached (fail open). */
const runUncached = Effect.fnUntraced(function* (options: RunOptions, root: string | undefined, loaded: LoadedVitest) {
  yield* Effect.logWarning(`vitest-cas: warning: Vitest ${loaded.version} is not supported (needs >= 3.2); running all tests uncached`)
  yield* testProcess
  const vitest = yield* Effect.acquireRelease(
    callVitest('start', () =>
      (loaded.mod as any).startVitest('test', options.filters, {
        ...options.vitestOptions,
        ...(root !== undefined && { root }),
        watch: false,
        run: true,
      }) as Promise<any>,
    ),
    (vitest) => Effect.ignore(callVitest('close', async () => vitest?.close?.())),
  )
  const failed = vitest?.state?.getCountOfFailedTests?.() ?? 0
  const code = typeof process.exitCode === 'number' ? process.exitCode : 0
  return { exitCode: code || (failed || !vitest ? 1 : 0), hits: [], misses: [], bypassed: `unsupported Vitest ${loaded.version}` }
})

/**
 * Runs the selected Vitest test files, serving files that already passed with
 * byte-identical inputs from the cache, and records newly passing files.
 * Cache failures never fail the run: they degrade to running the tests.
 */
export const runCached = Effect.fn('vitest-cas.run')(function* (options: RunCachedOptions) {
  const timing = phaseTimer()
  const config = yield* CasConfig
  const root = realRoot(options)
  const loaded = yield* loadVitest(root ?? process.cwd())
  timing.mark('load')
  const compat = compatFor(loaded.version)
  if (!compat.supported) return (yield* runUncached(options, root, loaded)) satisfies RunCachedResult as RunCachedResult
  if (options.vitestOptions.cache === false && compat.nativeDeps) {
    yield* Effect.logWarning('vitest-cas: warning: vitest cache is disabled (--no-cache); results cannot be recorded')
  }

  // Finalizers run last to first: leases are released and uploads finished before Vitest closes.
  yield* testProcess
  yield* Effect.addFinalizer(() => {
    timing.mark('close')
    return timing.report
  })
  const vitest = yield* openVitest(loaded, compat, root, options)
  timing.mark('create')
  const specs = yield* selectSpecifications(vitest, options.filters, compat)
  timing.mark('specs')

  if (!specs.length) {
    yield* Effect.logInfo('vitest-cas: no test files found')
    return { exitCode: (vitest.config as any).passWithNoTests ? 0 : 1, hits: [], misses: [] }
  }

  const reason = bypassReason(vitest, config)
  if (reason) {
    yield* Effect.logInfo(`vitest-cas: cache bypassed (${reason}), running ${specs.length} test files`)
    yield* initVitest(vitest)
    const result = yield* callVitest('run', () => vitest.runTestSpecifications(specs, true))
    const all = specs.map((s) => toRootRelative(vitest.config.root, s.moduleId))
    return { exitCode: computeExitCode(vitest, result), hits: [], misses: all, bypassed: reason }
  }

  yield* warnUnsigned
  const capture = new DepsCapture()
  if (compat.nativeDeps) capture.install(vitest)
  const collector = yield* installCollector(loaded, compat, vitest)
  const session = yield* makeSession({ vitest, compat, vitestDir: loaded.dir, collector })
  const { remote } = session
  const leases = yield* LocalLeases
  // Signature self-check: one read, concurrent with the lookups.
  if (config.write && remote) yield* remote.startSelfCheck

  const candidates = specs.map(session.candidate)
  const order = new Map(candidates.map((c, i) => [c, i]))
  const inOrder = (list: Candidate[]) => list.sort((a, b) => order.get(a)! - order.get(b)!)
  const hits = new Set<Candidate>()
  let remoteHits = 0
  const hit = (c: Candidate, verdict: Verdict) => {
    hits.add(c)
    if (verdict.remote) remoteHits++
  }

  // 1. Lookups.
  yield* Effect.forEach(
    candidates,
    (c) =>
      Effect.gen(function* () {
        yield* session.keysOf(c)
        if (c.noLookup) return
        const verdict = yield* session.lookup(c)
        if (verdict.hit) hit(c, verdict)
        else c.leaseKey = yield* session.leaseKey(c)
      }).pipe(
        Effect.catchCause((cause) => {
          c.noLookup = true
          return Effect.logWarning(`vitest-cas: warning: cache lookup failed for ${c.file}: ${messageOf(cause)}`)
        }),
      ),
    { concurrency: session.concurrency, discard: true },
  )
  timing.mark('lookup')
  // Uploads queued while the remote was unavailable: in the background, after the
  // lookups (whose remote reads come first), awaited (bounded) at the end.
  const finishFlush = yield* Effect.cached(
    config.write && !config.remoteReadOnly ? yield* startFlush() : Effect.succeed({ uploaded: 0, abandoned: false }),
  )
  yield* Effect.addFinalizer(() => finishFlush)

  // 2. In-flight dedupe: claim the misses (per content: two worktrees with
  //    different edits never wait on each other); wait, concurrently with our own
  //    run, for files another local process (or, opt-in, machine) is running.
  const misses = candidates.filter((c) => !hits.has(c))
  let runNow: Candidate[] = []
  const waiting: Candidate[] = []
  // Waiting means a possible second Vitest run (files the other process did not get
  // cached), and reporters that write one document per run would keep only that one.
  const singleRun = (config.dedupe || config.remoteDedupe) && config.read ? singleRunReporter(vitest) : undefined
  let notWaited = 0
  if (config.dedupe && config.read) {
    yield* Effect.addFinalizer(() => Effect.forEach(misses, (c) => c.release ?? Effect.void, { concurrency: 'unbounded', discard: true }))
    const claimed = new Set<string>()
    const claimLocal = Effect.fnUntraced(function* (c: Candidate) {
      // Same key twice in this process: run both, never wait on ourselves.
      if (c.noLookup || !c.leaseKey || claimed.has(c.leaseKey)) return void runNow.push(c)
      claimed.add(c.leaseKey)
      const release = yield* Effect.uninterruptible(
        Effect.tap(leases.tryAcquire(c.leaseKey), (r) => Effect.sync(() => Option.isSome(r) && (c.release = r.value))),
      )
      if (Option.isSome(release)) return void runNow.push(c)
      const holder = Option.getOrUndefined(yield* leases.holder(c.leaseKey))
      if (holder && holder.pid === process.pid && holder.host === os.hostname()) runNow.push(c)
      else if (singleRun) {
        notWaited++
        runNow.push(c)
      } else waiting.push(c)
    })
    yield* Effect.forEach(
      misses,
      (c) =>
        Effect.catchCause(claimLocal(c), (cause) => {
          runNow.push(c)
          return Effect.logWarning(`vitest-cas: warning: lease failed for ${c.file}: ${messageOf(cause)}`)
        }),
      { concurrency: LEASE_CONCURRENCY, discard: true },
    )
  } else runNow.push(...misses)

  // Cross-machine (opt-in, vitest-cas server): leases are claimed in chunks, as this
  // machine gets to the files, so concurrent machines share the work instead of the
  // first one claiming everything.
  const remoteLeases =
    config.remoteDedupe && config.read && config.write && remote?.status().writable
      ? yield* makeRemoteLeases(remote, config.remoteLeaseTtlMs)
      : undefined
  let remoteQueue: Candidate[] = []
  if (remoteLeases) {
    const seen = new Set<string>()
    const eligible = runNow.filter((c) => {
      if (!c.leaseKey || c.noLookup || (config.dedupe && !c.release) || seen.has(c.leaseKey)) return false
      seen.add(c.leaseKey)
      return true
    })
    if (singleRun) {
      // One Vitest run: claim everything now; files held elsewhere run here as well.
      const claim = eligible.length ? yield* remoteLeases.claim(eligible.map((c) => c.leaseKey!)) : Option.none()
      if (Option.isSome(claim)) notWaited += eligible.length - new Set(claim.value.granted).size
    } else {
      const e = new Set(eligible)
      runNow = runNow.filter((c) => !e.has(c))
      remoteQueue = inOrder(eligible)
    }
  }
  inOrder(runNow)
  timing.mark('leases')
  if (notWaited) yield* Effect.logInfo(`vitest-cas: not waiting on ${notWaited} files running elsewhere: ${singleRun} needs a single Vitest run`)
  yield* Effect.logInfo(
    `vitest-cas: ${hits.size}/${candidates.length} test files served from cache ` +
      `(local ${hits.size - remoteHits}, remote ${remoteHits}), running ${runNow.length + remoteQueue.length}` +
      (waiting.length ? `, waiting on ${waiting.length} running elsewhere` : ''),
  )
  yield* listFiles('cached', [...hits].map((c) => c.file), options.verbose)

  type Waited = readonly [Candidate, Verdict]
  const recheck = (c: Candidate, lookup: Effect.Effect<Verdict, unknown>): Effect.Effect<Waited> =>
    Effect.map(
      Effect.catchCause(lookup, (cause) =>
        Effect.as(Effect.logWarning(`vitest-cas: warning: cache re-check failed for ${c.file}: ${messageOf(cause)}`), MISS),
      ),
      (verdict) => [c, verdict] as const,
    )
  /** Drops a lease claimed for a file that turned out to be cached. */
  const unclaim = (c: Candidate) => Effect.andThen(remoteLeases!.release([c.leaseKey!]), c.release ?? Effect.void)

  // Waiters poll the (local) cache as well as the lease: the other process's
  // result can land before its lease is released.
  const awaitLocal = Effect.fnUntraced(function* (c: Candidate) {
    const deadline = (yield* Clock.currentTimeMillis) + config.dedupeTimeoutMs
    for (;;) {
      const mine = yield* session.lookupLocal(c)
      if (mine.hit) return mine
      if (yield* leases.isFree(c.leaseKey!)) return yield* session.lookup(c)
      const remaining = deadline - (yield* Clock.currentTimeMillis)
      if (remaining <= 0) return yield* session.lookup(c)
      yield* Effect.sleep(Math.min(WAIT_POLL_MS, remaining))
    }
  })
  const waitedLocal = yield* Effect.forkScoped(Effect.forEach(waiting, (c) => recheck(c, awaitLocal(c)), { concurrency: 'unbounded' }))

  // Files another machine holds: poll the server; once a lease is ours (released,
  // or its holder died and it expired), look the file up again and run it only if
  // it is still a miss (e.g. it failed over there). Bounded by dedupeTimeoutMs.
  const awaitRemote = Effect.fnUntraced(function* (held: readonly Candidate[]) {
    const out: Waited[] = []
    const deadline = (yield* Clock.currentTimeMillis) + config.dedupeTimeoutMs
    let pending = held
    while (pending.length) {
      const remaining = deadline - (yield* Clock.currentTimeMillis)
      if (remaining <= 0) break
      const claim = yield* remoteLeases!.claim(pending.map((c) => c.leaseKey!))
      if (Option.isNone(claim)) break
      const granted = new Set(claim.value.granted)
      const free = pending.filter((c) => granted.has(c.leaseKey!))
      pending = pending.filter((c) => !granted.has(c.leaseKey!))
      const found = yield* Effect.forEach(
        free,
        (c) => Effect.tap(recheck(c, session.lookup(c)), ([, verdict]) => (verdict.hit ? unclaim(c) : Effect.void)),
        { concurrency: session.concurrency },
      )
      out.push(...found)
      if (pending.length) yield* Effect.sleep(Math.min(REMOTE_WAIT_POLL_MS, remaining))
    }
    return [...out, ...pending.map((c): Waited => [c, MISS])]
  })

  const ran: Candidate[] = []
  let exitCode = 0
  let started = false
  /** Background uploads of recorded results (and the remote lease releases after them). */
  const uploading: Array<Fiber.Fiber<unknown>> = []
  const run = Effect.fnUntraced(function* (batch: Candidate[]) {
    if (!batch.length) return
    if (!started) {
      started = true
      yield* initVitest(vitest)
    }
    const batchSpecs = batch.map((c) => c.spec)
    capture.forget(batchSpecs)
    const runStart = yield* Clock.currentTimeMillis
    let uploads: ReadonlyArray<Effect.Effect<void>> = []
    yield* Effect.gen(function* () {
      const result = yield* callVitest('run', () => vitest.runTestSpecifications(batchSpecs, false))
      ran.push(...batch)
      exitCode = Math.max(exitCode, computeExitCode(vitest, result))
      if (!config.write) return
      const recordStart = performance.now()
      uploads = yield* Effect.catchCause(recordResults(session, capture, batch, result, runStart), (cause) =>
        Effect.as(Effect.logWarning(`vitest-cas: warning: failed to record results: ${messageOf(cause)}`), []),
      )
      timing.add('record', performance.now() - recordStart)
    }).pipe(
      // Local leases: released as soon as the results are in the local store.
      Effect.ensuring(Effect.forEach(batch, (c) => c.release ?? Effect.void, { concurrency: 'unbounded', discard: true })),
    )
    // Remote leases: once the uploads are done (other machines then find them).
    const keys = batch.flatMap((c) => c.leaseKey ?? [])
    const upload = Effect.forEach(uploads, (u) => u, { concurrency: 'unbounded', discard: true })
    uploading.push(yield* Effect.forkScoped(remoteLeases ? Effect.andThen(upload, remoteLeases.release(keys)) : upload, { startImmediately: true }))
  })

  // 3. Our own files: first those without remote leases, then remote-leased ones in
  //    chunks (the next chunk is claimed while the current one runs).
  const chunkSize = Math.max(16, 4 * maxWorkersOf(vitest))
  /** Files another machine finished (and uploaded) before we claimed them. */
  const doneElsewhere: Waited[] = []
  const heldElsewhere: Candidate[] = []
  let claims = 0
  const claimChunk = Effect.gen(function* () {
    const next = remoteQueue.splice(0, chunkSize)
    const claim = yield* remoteLeases!.claim(next.map((c) => c.leaseKey!))
    if (Option.isNone(claim)) return { mine: [...next, ...remoteQueue.splice(0)], held: [] } // no leases: run them
    const granted = new Set(claim.value.granted)
    const mine = next.filter((c) => granted.has(c.leaseKey!))
    const held = next.filter((c) => !granted.has(c.leaseKey!))
    if (claims++ === 0) return { mine, held }
    // Claimed after the lookups: another machine may have finished some meanwhile.
    const checked = yield* Effect.forEach(mine, (c) => recheck(c, session.lookup(c)), { concurrency: session.concurrency })
    const done = checked.filter(([, verdict]) => verdict.hit)
    doneElsewhere.push(...done)
    yield* Effect.forEach(done, ([c]) => unclaim(c), { concurrency: 'unbounded', discard: true })
    return { mine: checked.filter(([, verdict]) => !verdict.hit).map(([c]) => c), held }
  })
  const claimNext = Effect.suspend(() =>
    remoteQueue.length ? Effect.asSome(Effect.forkScoped(claimChunk, { startImmediately: true })) : Effect.succeedNone,
  )
  let claimed = yield* claimNext
  let batch = runNow
  let notRun = 0
  for (;;) {
    const chunk = Option.isSome(claimed) ? yield* Fiber.join(claimed.value) : undefined
    if (chunk) {
      heldElsewhere.push(...chunk.held)
      batch = [...batch, ...chunk.mine]
    } else if (!batch.length) break
    if (bailed(vitest)) {
      notRun = batch.length + remoteQueue.length
      break
    }
    claimed = yield* claimNext
    yield* run(batch)
    batch = []
  }
  timing.mark('run')

  // 4. Files that were running elsewhere.
  const elsewhere = heldElsewhere.length + doneElsewhere.length
  if (elsewhere) yield* Effect.logInfo(`vitest-cas: ${elsewhere} of them were running on other machines`)
  const waitingCount = waiting.length + elsewhere
  if ((waitingCount || notRun) && bailed(vitest)) {
    yield* Fiber.interrupt(waitedLocal)
    yield* Effect.logInfo(`vitest-cas: bail: not running ${waitingCount + notRun} files that were running elsewhere or not started`)
    exitCode = Math.max(exitCode, 1)
  } else {
    const [here, there] = yield* Effect.all([Fiber.join(waitedLocal), awaitRemote(heldElsewhere)], { concurrency: 2 })
    const late: Candidate[] = []
    for (const [c, verdict] of [...here, ...there, ...doneElsewhere]) {
      if (verdict.hit) hit(c, verdict)
      else late.push(c)
    }
    if (waitingCount) {
      yield* Effect.logInfo(`vitest-cas: ${waitingCount - late.length}/${waitingCount} files run elsewhere were cached, running ${late.length}`)
    }
    yield* run(inOrder(late))
  }
  yield* Fiber.awaitAll(uploading)
  timing.mark('wait')

  if (exitCode === 0 && typeof process.exitCode === 'number') exitCode = process.exitCode
  const flushed = yield* finishFlush
  if (flushed.uploaded) {
    yield* Effect.logInfo(`vitest-cas: uploaded ${flushed.uploaded} result${flushed.uploaded === 1 ? '' : 's'} queued while the remote was unavailable`)
  }
  return {
    exitCode,
    hits: candidates.filter((c) => hits.has(c)).map((c) => c.file),
    misses: ran.map((c) => c.file),
    ...((remote?.status().abandonedRequests || flushed.abandoned) && { remoteAbandoned: true }),
  }
}, Effect.scoped)

/**
 * Uploads every result queued while the remote was unavailable (`vitest-cas sync`),
 * from the local store, with the same manifest merge as normal uploads.
 */
export const syncPending = Effect.fn('vitest-cas.sync')(function* () {
  const remote = yield* Effect.serviceOption(RemoteCache)
  if (Option.isNone(remote)) return { uploaded: 0, dropped: 0, present: 0, remaining: 0 } satisfies FlushResult as FlushResult
  yield* remote.value.startSelfCheck
  return yield* flushPending(yield* PendingQueue, yield* LocalStore, remote.value)
})

export interface ExplainFile {
  readonly project: string
  readonly file: string
  readonly pool: string
  readonly fingerprint: Fingerprint
  /** stable serialization of the resolved options hashed into `fingerprint.parts.options` */
  readonly options: string
  readonly configFiles: string[]
  readonly manifestKey: string
  /** in-flight dedupe (lease) key this file would claim on a miss */
  readonly leaseKey: string
  readonly noCache: boolean
  readonly noCacheReason?: string
  readonly manifest?: ManifestRecord
  readonly entries: ExplainEntry[]
  /** same verdict runCached's lookup would reach */
  readonly hit: boolean
}

/** Debug helper behind `vitest-cas explain`: why is (or isn't) a file served from cache? */
export const explain = Effect.fn('vitest-cas.explain')(function* (options: RunOptions) {
  const root = realRoot(options)
  yield* testProcess
  const loaded = yield* loadVitest(root ?? process.cwd())
  const compat = compatFor(loaded.version)
  if (!compat.supported) {
    return yield* new VitestError({ operation: 'load', cause: new Error(`vitest-cas: Vitest ${loaded.version} is not supported (needs >= 3.2)`) })
  }
  const vitest = yield* openVitest(loaded, compat, root, options)
  yield* warnUnsigned
  // Same fingerprint as runCached: the collector is part of the resolved setupFiles there.
  const collector = yield* installCollector(loaded, compat, vitest)
  const session = yield* makeSession({ vitest, compat, vitestDir: loaded.dir, collector })
  const specs = yield* selectSpecifications(vitest, options.filters, compat)
  return yield* Effect.forEach(
    specs,
    Effect.fnUntraced(function* (spec) {
      const c = session.candidate(spec)
      const { fp, manifestKey } = yield* session.keysOf(c)
      const found = yield* session.inspect(c)
      return {
        project: c.project,
        file: c.file,
        pool: c.pool,
        fingerprint: fp,
        options: yield* session.options(spec.project),
        configFiles: projectConfigFiles(vitest, spec.project, collector).map((f) => toRootRelative(session.root, f)),
        manifestKey,
        leaseKey: yield* session.leaseKey(c),
        noCache: c.noLookup,
        ...(c.noCacheReason && { noCacheReason: c.noCacheReason }),
        ...(found.manifest && { manifest: found.manifest }),
        entries: found.entries,
        hit: found.hit && !c.noLookup,
      } satisfies ExplainFile as ExplainFile
    }),
  )
}, Effect.scoped)

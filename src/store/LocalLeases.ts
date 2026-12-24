/**
 * Leases between processes on one machine (all worktrees), for in-flight dedupe: the
 * process that holds a key's lease runs the test file, others may wait for it.
 * One file per lease, `<dir>/v1/leases/<key>`, created exclusively.
 */
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { hostname } from 'node:os'
import { hasTag, isValidKey } from './BlobFiles.js'

/** Lease older than this (by `at` and by heartbeat mtime) is considered abandoned. */
const LEASE_STALE_MS = 10 * 60 * 1000
/** Holders refresh the lease file's mtime this often so long-running work is not stolen. */
const LEASE_HEARTBEAT = Duration.seconds(60)
/** A lease file that cannot be parsed (mid-write) is only stale after this long. */
const LEASE_UNPARSEABLE_GRACE_MS = 10 * 1000
/** Steal-lock (serializes stealing a stale lease) is abandoned after this long. */
const STEAL_LOCK_STALE_MS = 30 * 1000

const LeaseInfo = Schema.Struct({ pid: Schema.Number, host: Schema.String, at: Schema.Number, id: Schema.optional(Schema.String) })
type LeaseInfo = typeof LeaseInfo.Type
const decodeLease = Schema.decodeUnknownOption(Schema.fromJsonString(LeaseInfo))

type Found = { kind: 'missing' } | { kind: 'ok'; info: LeaseInfo; mtimeMs: number } | { kind: 'bad'; mtimeMs: number }

export interface LocalLeasesShape {
  /** An effect that releases the lease, or none if someone alive holds it. */
  readonly tryAcquire: (key: string) => Effect.Effect<Option.Option<Effect.Effect<void>>, PlatformError>
  /** Polls until the lease is free (true) or `timeoutMs` passed (false). */
  readonly waitForRelease: (key: string, timeoutMs: number) => Effect.Effect<boolean, PlatformError>
  /** True if nobody (alive) holds the lease. */
  readonly isFree: (key: string) => Effect.Effect<boolean, PlatformError>
  readonly holder: (key: string) => Effect.Effect<Option.Option<{ readonly pid: number; readonly host: string; readonly at: number }>, PlatformError>
}

const pidAlive = (pid: number): boolean => {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: exists but owned by someone else.
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export class LocalLeases extends Context.Service<LocalLeases, LocalLeasesShape>()('vitest-cas/LocalLeases') {
  static readonly make = Effect.fnUntraced(function* (dir: string) {
    const fs = yield* FileSystem.FileSystem
    const leaseDir = (yield* Path.Path).join(dir, 'v1', 'leases')

    const withPath = <A, E>(key: string, use: (path: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
      isValidKey(key) ? use(`${leaseDir}/${key}`) : Effect.die(new TypeError(`vitest-cas: invalid lease key ${JSON.stringify(key)}`))

    const mtimeOf = (path: string) =>
      Effect.map(fs.stat(path), (s) => Option.match(s.mtime, { onNone: () => 0, onSome: (d) => d.getTime() }))

    const read = (path: string): Effect.Effect<Found, PlatformError> =>
      Effect.all([mtimeOf(path), fs.readFileString(path)], { concurrency: 2 }).pipe(
        Effect.map(([mtimeMs, text]): Found =>
          Option.match(decodeLease(text), { onNone: () => ({ kind: 'bad', mtimeMs }), onSome: (info) => ({ kind: 'ok', info, mtimeMs }) }),
        ),
        Effect.catchIf((e) => hasTag(e, 'NotFound', 'BadResource'), () => Effect.succeed<Found>({ kind: 'missing' })),
      )

    /** Missing counts as stale (= free). */
    const isStale = Effect.fnUntraced(function* (path: string) {
      const found = yield* read(path)
      const now = yield* Clock.currentTimeMillis
      if (found.kind === 'missing') return true
      if (found.kind === 'bad') return now - found.mtimeMs > LEASE_UNPARSEABLE_GRACE_MS
      if (now - Math.max(found.info.at, found.mtimeMs) > LEASE_STALE_MS) return true
      return found.info.host === hostname() && !pidAlive(found.info.pid)
    })

    /**
     * Removes a stale lease under a short-lived lock, checking again while holding it,
     * so two stealers cannot delete each other's fresh lease. True if it is gone.
     */
    const steal = Effect.fnUntraced(function* (path: string) {
      const lock = `${path}.steal`
      const locked = yield* Effect.result(fs.makeDirectory(lock))
      if (Result.isFailure(locked)) {
        if (!hasTag(locked.failure, 'AlreadyExists')) return false
        const age = yield* Effect.option(mtimeOf(lock))
        const now = yield* Clock.currentTimeMillis
        if (Option.isSome(age) && now - age.value > STEAL_LOCK_STALE_MS) yield* Effect.ignore(fs.remove(lock, { recursive: true, force: true }))
        return false
      }
      return yield* isStale(path).pipe(
        Effect.tap((stale) => (stale ? fs.remove(path, { force: true }) : Effect.void)),
        Effect.ensuring(Effect.ignore(fs.remove(lock, { recursive: true, force: true }))),
      )
    }, Effect.uninterruptible)

    /** Creates the lease file; none if it exists. */
    const create = (path: string, info: LeaseInfo) =>
      fs.makeDirectory(leaseDir, { recursive: true }).pipe(
        Effect.andThen(
          Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fs.open(path, { flag: 'wx' })
              yield* Effect.onError(file.writeAll(new TextEncoder().encode(JSON.stringify(info))), () =>
                Effect.ignore(fs.remove(path, { force: true })),
              )
            }),
          ),
        ),
        Effect.as(true),
        Effect.catchIf((e) => hasTag(e, 'AlreadyExists'), () => Effect.succeed(false)),
      )

    const heartbeat = (path: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => Effect.ignore(fs.utimes(path, new Date(now), new Date(now)))),
        Effect.schedule(Schedule.spaced(LEASE_HEARTBEAT)),
      )

    const tryAcquire = (key: string) =>
      withPath(
        key,
        Effect.fnUntraced(function* (path: string) {
          for (let attempt = 0; attempt < 3; attempt++) {
            const id = crypto.randomUUID()
            const at = yield* Clock.currentTimeMillis
            const created = yield* Effect.result(create(path, { pid: process.pid, host: hostname(), at, id }))
            if (Result.isFailure(created)) {
              if (hasTag(created.failure, 'NotFound')) continue // the directory was removed concurrently
              return yield* Effect.fail(created.failure)
            }
            if (created.success) {
              // Not tied to the caller: the heartbeat runs until the lease is released.
              const beating = yield* Effect.forkDetach(heartbeat(path))
              const release = yield* Effect.cached(
                Effect.gen(function* () {
                  yield* Fiber.interrupt(beating)
                  const current = yield* read(path)
                  // Only remove the file if it is still ours (it may have been stolen).
                  if (current.kind === 'missing' || (current.kind === 'ok' && current.info.id !== id)) return
                  yield* fs.remove(path, { force: true })
                }).pipe(Effect.ignore, Effect.uninterruptible),
              )
              return Option.some(release)
            }
            // Held by someone: steal it if stale, else give up.
            if (!(yield* isStale(path)) || !(yield* steal(path))) return Option.none()
          }
          return Option.none()
        }, Effect.uninterruptible),
      )

    return {
      tryAcquire,
      isFree: (key) => withPath(key, isStale),
      holder: (key) =>
        withPath(key, (path) =>
          Effect.map(read(path), (found) =>
            found.kind === 'ok' ? Option.some({ pid: found.info.pid, host: found.info.host, at: found.info.at }) : Option.none(),
          ),
        ),
      waitForRelease: (key, timeoutMs) =>
        withPath(
          key,
          Effect.fnUntraced(function* (path: string) {
            const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
            for (;;) {
              if (yield* isStale(path)) return true
              const remaining = deadline - (yield* Clock.currentTimeMillis)
              if (remaining <= 0) return false
              yield* Effect.sleep(Math.min(100, remaining))
            }
          }),
        ),
    } satisfies LocalLeasesShape as LocalLeasesShape
  })

  static readonly layer = (dir: string): Layer.Layer<LocalLeases, never, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(LocalLeases, LocalLeases.make(dir))
}

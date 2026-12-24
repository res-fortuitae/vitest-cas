import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import os from 'node:os'
import type { ClaimResult, LeaseHolder } from './server/Leases.js'
import type { RemoteCacheShape } from './store/RemoteCache.js'

export interface RemoteLeases {
  /** Claims `keys`; none if the remote has no leases (or is unavailable). */
  readonly claim: (keys: string[]) => Effect.Effect<Option.Option<ClaimResult>>
  /** Releases those of `keys` that are ours. */
  readonly release: (keys: string[]) => Effect.Effect<void>
}

/**
 * This run's leases on a vitest-cas server: claimed per content key, renewed by a
 * heartbeat while held, released after recording or, at the latest, with the scope.
 */
export const makeRemoteLeases = Effect.fnUntraced(function* (remote: RemoteCacheShape, ttlMs: number) {
  const holder: LeaseHolder = { id: `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`, host: os.hostname(), pid: process.pid }
  const held = new Set<string>()
  const release = (keys: string[]) =>
    Effect.suspend(() => {
      const mine = keys.filter((k) => held.delete(k))
      return mine.length ? remote.releaseLeases(mine, holder) : Effect.void
    })
  yield* Effect.addFinalizer(() => Effect.suspend(() => release([...held])))
  yield* Effect.suspend(() => (held.size ? remote.renewLeases([...held], holder, ttlMs) : Effect.void)).pipe(
    Effect.schedule(Schedule.spaced(Math.max(250, Math.floor(ttlMs / 3)))),
    Effect.forkScoped,
  )
  return {
    claim: (keys) =>
      Effect.tap(remote.claimLeases(keys, holder, ttlMs), (claimed) =>
        Effect.sync(() => {
          if (Option.isSome(claimed)) for (const k of claimed.value.granted) held.add(k)
        }),
      ),
    release,
  } satisfies RemoteLeases as RemoteLeases
})

/** Reading a cache made of tiers: the local store, and optionally a remote one behind it. */
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/** Blobs addressed by 64-char hex keys. */
export interface CacheStore<E = unknown> {
  /** Human readable, used in logs: "local:/path", "remote:https://..." */
  readonly name: string
  readonly get: (key: string) => Effect.Effect<Option.Option<Uint8Array>, E>
  /** Overwrites if present. */
  readonly put: (key: string, data: Uint8Array) => Effect.Effect<void, E>
}

export interface TieredStore extends CacheStore<never> {
  readonly counters: { localHits: number; remoteHits: number; misses: number }
  /**
   * Reads `key` from every tier (local first, then remote), without short-circuiting
   * or backfilling. For mutable, mergeable records such as manifests, where a local
   * copy must not hide (or later overwrite) entries only the remote has.
   */
  readonly getAll: (key: string) => Effect.Effect<ReadonlyArray<Uint8Array>>
}

const messageOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

/**
 * Local first; remote hits are backfilled into the local store and puts go to both.
 * Never fails: a store's errors are logged and count as misses or dropped writes.
 */
export const makeTiered = (local: CacheStore, remote?: CacheStore): TieredStore => {
  const counters = { localHits: 0, remoteHits: 0, misses: 0 }
  const tiers = remote ? [local, remote] : [local]

  const report = (what: string, store: CacheStore) => (cause: Cause.Cause<unknown>) =>
    Effect.logWarning(`vitest-cas ${store.name}: ${what} failed: ${messageOf(cause)}`)
  const read = (store: CacheStore, key: string) =>
    Effect.catchCause(store.get(key), (cause) => Effect.as(report(`get ${key}`, store)(cause), Option.none<Uint8Array>()))
  const write = (store: CacheStore, key: string, data: Uint8Array, what = 'put') =>
    Effect.catchCause(store.put(key, data), report(`${what} ${key}`, store))

  return {
    name: remote ? `tiered(${local.name}, ${remote.name})` : local.name,
    counters,
    get: Effect.fnUntraced(function* (key) {
      const mine = yield* read(local, key)
      if (Option.isSome(mine)) {
        counters.localHits++
        return mine
      }
      const theirs = remote ? yield* read(remote, key) : Option.none<Uint8Array>()
      if (Option.isNone(theirs)) {
        counters.misses++
        return theirs
      }
      counters.remoteHits++
      yield* write(local, key, theirs.value, 'backfill')
      return theirs
    }),
    getAll: (key) =>
      Effect.map(
        Effect.forEach(tiers, (store) => read(store, key), { concurrency: 'unbounded' }),
        (found) => found.flatMap(Option.toArray),
      ),
    put: (key, data) => Effect.forEach(tiers, (store) => write(store, key, data), { concurrency: 'unbounded', discard: true }),
  }
}

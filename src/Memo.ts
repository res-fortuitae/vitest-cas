import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'

interface Entry<A, E> {
  readonly deferred: Deferred.Deferred<A, E>
  /** set once it succeeded, so that a hit costs a map lookup and no fiber */
  value?: { readonly of: A }
}

/**
 * Runs an effect once per key. Concurrent callers share the run; a failure is given
 * to those waiting for it but not kept, so a later call tries again.
 */
export class Memo<K, A, E = never> {
  readonly #entries = new Map<K, Entry<A, E>>()

  get<R>(key: K, make: () => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const known = this.#entries.get(key)
      if (known) return known.value ? Effect.succeed(known.value.of) : Deferred.await(known.deferred)
      const entry: Entry<A, E> = { deferred: Deferred.makeUnsafe<A, E>() }
      this.#entries.set(key, entry)
      // Uninterruptible: others may be waiting for this run.
      return Effect.uninterruptible(
        Effect.onExit(make(), (exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) entry.value = { of: exit.value }
            else this.#entries.delete(key)
            Deferred.doneUnsafe(entry.deferred, exit)
          }),
        ),
      )
    })
  }

  /** `get` of every key, in order; only the keys not known yet cost anything. */
  getAll<R>(keys: readonly K[], make: (key: K) => Effect.Effect<A, E, R>): Effect.Effect<A[], E, R> {
    return Effect.suspend(() => {
      const missing = new Set<K>()
      for (const key of keys) if (!this.#entries.get(key)?.value) missing.add(key)
      const collect = () => keys.map((key) => this.#entries.get(key)!.value!.of)
      if (!missing.size) return Effect.succeed(collect())
      return Effect.map(
        Effect.forEach([...missing], (key) => this.get(key, () => make(key)), { concurrency: 'unbounded', discard: true }),
        collect,
      )
    })
  }

  /** The value (or the run in progress) of `key`; undefined if there is none. */
  peek(key: K): Effect.Effect<A, E> | undefined {
    const entry = this.#entries.get(key)
    return entry && (entry.value ? Effect.succeed(entry.value.of) : Deferred.await(entry.deferred))
  }
}

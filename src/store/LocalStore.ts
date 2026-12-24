/** The blob store shared by every worktree on a machine: files in one directory. */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import type * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as BlobFiles from './BlobFiles.js'
import type { CacheStore } from './CacheStore.js'

export interface LocalStoreShape
  extends CacheStore<PlatformError>,
    Pick<BlobFiles.BlobFiles, 'dir' | 'pathFor' | 'stats' | 'prune' | 'clear'> {}

const assertKey = (key: string): Effect.Effect<void> =>
  BlobFiles.isValidKey(key) ? Effect.void : Effect.die(new TypeError(`vitest-cas: invalid cache key ${JSON.stringify(key)}`))

export class LocalStore extends Context.Service<LocalStore, LocalStoreShape>()('vitest-cas/LocalStore') {
  static readonly make = (dir: string): Effect.Effect<LocalStoreShape, never, FileSystem.FileSystem | Path.Path> =>
    Effect.map(BlobFiles.make(dir), (files) => ({
      name: `local:${dir}`,
      dir,
      pathFor: files.pathFor,
      stats: files.stats,
      prune: files.prune,
      clear: files.clear,
      get: (key) => (BlobFiles.isValidKey(key) ? files.get(key) : Effect.succeedNone),
      put: (key, data) => Effect.andThen(assertKey(key), files.put(key, data)),
    }))

  static readonly layer = (dir: string): Layer.Layer<LocalStore, never, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(LocalStore, LocalStore.make(dir))
}

/** Reads that treat a broken store like an empty one. */
export const getOrNone = (store: LocalStoreShape, key: string): Effect.Effect<Option.Option<Uint8Array>> =>
  Effect.orElseSucceed(store.get(key), Option.none<Uint8Array>)

/**
 * Artifacts as files in a directory, in the layout of the local cache: `serve` can
 * share the directory a machine already uses.
 */
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import type * as Path from 'effect/Path'
import * as BlobFiles from '../store/BlobFiles.js'
import { BlobStore, BlobStoreError } from './BlobStore.js'
import type { Blob, BlobInfo } from './BlobStore.js'

export const layer = (dir: string): Layer.Layer<BlobStore, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    BlobStore,
    Effect.gen(function* () {
      const files = yield* BlobFiles.make(dir)
      const name = `file:${dir}`
      const fail = (operation: string) => (cause: unknown) => new BlobStoreError({ store: name, operation, cause })
      return BlobStore.make({
        name,
        get: Effect.fnUntraced(function* (key) {
          const body = yield* Effect.mapError(files.get(key), fail('get'))
          if (Option.isNone(body)) return Option.none<Blob>()
          return Option.some<Blob>({ body: body.value, tag: yield* files.getTag(key) })
        }),
        head: Effect.fnUntraced(function* (key) {
          const size = yield* files.size(key)
          if (Option.isNone(size)) return Option.none<BlobInfo>()
          return Option.some<BlobInfo>({ size: size.value, tag: yield* files.getTag(key) })
        }),
        put: (key, blob) =>
          Effect.mapError(Effect.andThen(files.put(key, blob.body), files.setTag(key, blob.tag)), fail('put')),
      })
    }),
  )

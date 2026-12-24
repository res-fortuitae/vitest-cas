/**
 * Where the remote cache server keeps artifacts. The HTTP app only depends on this
 * service, so any backend that can read and write bytes by key can host the cache:
 * pick a layer (`layerMemory`, `layerKeyValueStore`, the filesystem layer in
 * `BlobStoreFileSystem`, R2 or a Durable Object in `vitest-cas/cloudflare`), or
 * write one with `BlobStore.make`.
 *
 * Platform neutral: nothing here may import `node:*`.
 */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as KeyValueStore from 'effect/persistence/KeyValueStore'
import * as Schema from 'effect/Schema'

/** One artifact: its bytes, and the `x-artifact-tag` signature it was uploaded with. */
export interface Blob {
  readonly body: Uint8Array
  readonly tag: string | undefined
}

export interface BlobInfo {
  readonly size: number
  readonly tag: string | undefined
}

/** The backend failed (I/O, network, quota). Never used for "not found". */
export class BlobStoreError extends Schema.TaggedError<BlobStoreError>()('BlobStoreError', {
  store: Schema.String,
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const cause = this.cause instanceof Error ? this.cause.message : String(this.cause)
    return `${this.store}: ${this.operation} failed: ${cause}`
  }
}

export interface BlobStoreShape {
  /** Human readable, for logs: `memory`, `file:/path`, `r2`. */
  readonly name: string
  /** Largest artifact the backend can hold, if it has a limit of its own. */
  readonly maxBytes: number | undefined
  readonly get: (key: string) => Effect.Effect<Option.Option<Blob>, BlobStoreError>
  /** Many artifacts at once (a client's batch lookup); missing keys are left out. */
  readonly getMany: (keys: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, Blob>, BlobStoreError>
  readonly head: (key: string) => Effect.Effect<Option.Option<BlobInfo>, BlobStoreError>
  /** Overwrites; a blob stored without a tag must not keep the previous one's. */
  readonly put: (key: string, blob: Blob) => Effect.Effect<void, BlobStoreError>
}

export interface BlobStoreOptions {
  readonly name: string
  readonly maxBytes?: number
  readonly get: BlobStoreShape['get']
  readonly put: BlobStoreShape['put']
  readonly getMany?: BlobStoreShape['getMany']
  readonly head?: BlobStoreShape['head']
  /** Concurrent `get`s of the default `getMany` (default 16). */
  readonly concurrency?: number
}

export class BlobStore extends Context.Service<BlobStore, BlobStoreShape>()('vitest-cas/BlobStore') {
  /** A store from `get` and `put`; `getMany` and `head` have defaults built on `get`. */
  static make(options: BlobStoreOptions): BlobStoreShape {
    const { get } = options
    return {
      name: options.name,
      maxBytes: options.maxBytes,
      get,
      put: options.put,
      head:
        options.head ??
        ((key) => Effect.map(get(key), Option.map((b): BlobInfo => ({ size: b.body.byteLength, tag: b.tag })))),
      getMany:
        options.getMany ??
        Effect.fnUntraced(function* (keys) {
          const out = new Map<string, Blob>()
          yield* Effect.forEach(
            keys,
            (key) =>
              Effect.map(get(key), (blob) => {
                if (Option.isSome(blob)) out.set(key, blob.value)
              }),
            { concurrency: options.concurrency ?? 16, discard: true },
          )
          return out
        }),
    }
  }

  /** In memory: gone when the process stops. For tests and throwaway servers. */
  static readonly layerMemory: Layer.Layer<BlobStore> = Layer.sync(BlobStore, () => {
    const blobs = new Map<string, Blob>()
    return BlobStore.make({
      name: 'memory',
      get: (key) => Effect.sync(() => Option.fromNullishOr(blobs.get(key))),
      put: (key, blob) => Effect.sync(() => void blobs.set(key, blob)),
    })
  })

  /**
   * On any Effect `KeyValueStore`, which makes every backend Effect has one for
   * (Redis, SQL databases, ...) a storage option. The tag is stored in front of the
   * body, so an artifact and its signature are always written together.
   */
  static readonly layerKeyValueStore: Layer.Layer<BlobStore, never, KeyValueStore.KeyValueStore> = Layer.effect(
    BlobStore,
    Effect.gen(function* () {
      const kv = yield* KeyValueStore.KeyValueStore
      const fail = (operation: string) => (cause: unknown) => new BlobStoreError({ store: 'kv', operation, cause })
      return BlobStore.make({
        name: 'kv',
        get: (key) =>
          kv.getUint8Array(key).pipe(
            Effect.mapError(fail('get')),
            Effect.map((v) => Option.flatMap(Option.fromNullishOr(v), unframe)),
          ),
        put: (key, blob) => Effect.mapError(kv.set(key, frame(blob)), fail('put')),
      })
    }),
  )
}

/** `[tag length: 2 bytes BE][tag: ASCII][body]` */
export function frame(blob: Blob): Uint8Array {
  const tag = new TextEncoder().encode(blob.tag ?? '')
  const out = new Uint8Array(2 + tag.byteLength + blob.body.byteLength)
  new DataView(out.buffer).setUint16(0, tag.byteLength)
  out.set(tag, 2)
  out.set(blob.body, 2 + tag.byteLength)
  return out
}

export function unframe(data: Uint8Array): Option.Option<Blob> {
  if (data.byteLength < 2) return Option.none()
  const n = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(0)
  if (data.byteLength < 2 + n) return Option.none()
  const tag = new TextDecoder().decode(data.subarray(2, 2 + n))
  return Option.some({ body: data.subarray(2 + n), tag: tag || undefined })
}

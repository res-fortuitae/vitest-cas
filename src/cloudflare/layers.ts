/** Cloudflare backends for the cache server's services. */
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { BlobStore, BlobStoreError } from '../server/BlobStore.js'
import type { Blob, BlobInfo } from '../server/BlobStore.js'
import { LeaseError, Leases } from '../server/Leases.js'
import { ServerConfig } from '../server/ServerConfig.js'
import type { CacheObject } from './CacheObject.js'

/** The Worker's settings cannot be used; the message says what to change. */
export class WorkerConfigError extends Schema.TaggedError<WorkerConfigError>()('WorkerConfigError', {
  message: Schema.String,
}) {}

/** SQLite in a Durable Object limits a row to 8 MB; the rest of it is the key, tag and time. */
const MAX_ROW_BYTES = 8_000_000 - 4096
/** The runtime allows 6 connections per request to wait for headers at the same time. */
const MAX_CONNECTIONS = 6

const exactBuffer = (b: Uint8Array): ArrayBuffer =>
  b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? (b.buffer as ArrayBuffer) : (b.slice().buffer as ArrayBuffer)

/**
 * Artifacts in an R2 bucket: no size limit worth mentioning, 10 GB free. R2 does not
 * know when an object was last read; expire old ones with a lifecycle rule.
 */
export const layerBlobStoreR2 = (bucket: R2Bucket, options: { readonly prefix?: string } = {}): Layer.Layer<BlobStore> => {
  const at = (key: string) => `${options.prefix ?? ''}${key}`
  const attempt = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => new BlobStoreError({ store: 'r2', operation, cause }) })
  return Layer.succeed(
    BlobStore,
    BlobStore.make({
      name: 'r2',
      concurrency: MAX_CONNECTIONS,
      get: (key) =>
        attempt('get', async () => {
          const object = await bucket.get(at(key))
          if (!object) return Option.none<Blob>()
          return Option.some<Blob>({ body: new Uint8Array(await object.arrayBuffer()), tag: object.customMetadata?.tag })
        }),
      head: (key) =>
        attempt('head', async () => {
          const object = await bucket.head(at(key))
          return object ? Option.some<BlobInfo>({ size: object.size, tag: object.customMetadata?.tag }) : Option.none<BlobInfo>()
        }),
      put: (key, blob) =>
        attempt('put', () => bucket.put(at(key), blob.body, blob.tag ? { customMetadata: { tag: blob.tag } } : {})).pipe(Effect.asVoid),
    }),
  )
}

/**
 * Artifacts in a Durable Object's SQLite database: nothing but the Worker to set up,
 * a batch lookup is one call, unused artifacts expire by themselves. Holds artifacts
 * up to 8 MB and 10 GB in total.
 */
export const layerBlobStoreDurableObject = (
  namespace: DurableObjectNamespace<CacheObject>,
  options: { readonly name?: string } = {},
): Layer.Layer<BlobStore> =>
  Layer.sync(BlobStore, () => {
    const stub = namespace.getByName(options.name ?? 'blobs')
    const attempt = <A>(operation: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => new BlobStoreError({ store: 'durable-object', operation, cause }) })
    const getMany = (keys: ReadonlyArray<string>) =>
      attempt('get', async () => {
        const out = new Map<string, Blob>()
        for (let rest = keys; rest.length; ) {
          const reply = await stub.getMany(rest)
          for (const b of reply.found) out.set(b.key, { body: new Uint8Array(b.body), tag: b.tag ?? undefined })
          rest = reply.rest
        }
        return out
      })
    return BlobStore.make({
      name: 'durable-object',
      maxBytes: MAX_ROW_BYTES,
      getMany,
      get: (key) => Effect.map(getMany([key]), (found) => Option.fromNullishOr(found.get(key))),
      head: (key) =>
        attempt('head', async () => {
          const info = await stub.head(key)
          return info ? Option.some<BlobInfo>({ size: info.size, tag: info.tag ?? undefined }) : Option.none<BlobInfo>()
        }),
      put: (key, blob) => attempt('put', async () => stub.put(key, exactBuffer(blob.body), blob.tag ?? null)),
    })
  })

/** Leases decided by one Durable Object, for however many Worker instances. */
export const layerLeasesDurableObject = (
  namespace: DurableObjectNamespace<CacheObject>,
  options: { readonly name?: string } = {},
): Layer.Layer<Leases> =>
  Layer.sync(Leases, () => {
    const stub = namespace.getByName(options.name ?? 'leases')
    const attempt = <A>(operation: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => new LeaseError({ operation, cause }) })
    return {
      enabled: true,
      claim: (keys, holder, ttlMs) => attempt('claim', async () => stub.claim(keys, holder, ttlMs)),
      renew: (keys, id, ttlMs) => attempt('renew', async () => stub.renew(keys, id, ttlMs)),
      release: (keys, id) => attempt('release', async () => stub.release(keys, id)),
    }
  })

/**
 * Server settings from the Worker's variables and secrets (`VITEST_CAS_SERVER_TOKEN`,
 * `VITEST_CAS_SERVER_READONLY_TOKEN`, `VITEST_CAS_SIGNATURE_KEY`). A Worker is on the
 * public internet, so without a token it refuses to serve, unless
 * `VITEST_CAS_ALLOW_ANONYMOUS` is `1`.
 */
export const layerServerConfig = (env: object): Layer.Layer<ServerConfig, WorkerConfigError> =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig
      const anonymous = (env as Record<string, unknown>).VITEST_CAS_ALLOW_ANONYMOUS
      if (!config.token && !config.readOnlyToken && String(anonymous) !== '1') {
        return yield* new WorkerConfigError({
          message: 'no token: run `wrangler secret put VITEST_CAS_SERVER_TOKEN` (or set VITEST_CAS_ALLOW_ANONYMOUS=1 to let everyone read and write)',
        })
      }
      return config
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerConfig),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    Layer.catchTag('ConfigError', (e) => Layer.effect(ServerConfig, Effect.fail(new WorkerConfigError({ message: e.message })))),
  )

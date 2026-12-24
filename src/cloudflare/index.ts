/**
 * vitest-cas on Cloudflare Workers.
 *
 * ```ts
 * import { CacheObject, makeWorker, layerBlobStoreR2, layerLeasesDurableObject, layerServerConfig } from 'vitest-cas/cloudflare'
 *
 * export { CacheObject }
 * export default makeWorker((env: Env) =>
 *   Layer.mergeAll(layerBlobStoreR2(env.BUCKET), layerLeasesDurableObject(env.CACHE), layerServerConfig(env)),
 * )
 * ```
 */
import * as Effect from 'effect/Effect'
import * as HttpEffect from 'effect/http/HttpEffect'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import type * as Layer from 'effect/Layer'
import type { BlobStore } from '../server/BlobStore.js'
import { httpApp } from '../server/HttpApp.js'
import type { Leases } from '../server/Leases.js'
import type { ServerConfig } from '../server/ServerConfig.js'

export { CacheObject } from './CacheObject.js'
export type { CacheObjectEnv } from './CacheObject.js'
export * from './layers.js'
export { BlobStore, BlobStoreError } from '../server/BlobStore.js'
export type { Blob, BlobInfo, BlobStoreOptions, BlobStoreShape } from '../server/BlobStore.js'
export { LeaseError, Leases } from '../server/Leases.js'
export type { LeasesShape } from '../server/Leases.js'
export { ServerConfig } from '../server/ServerConfig.js'
export type { ServerConfigInput, ServerConfigShape } from '../server/ServerConfig.js'

/**
 * A Worker that serves the cache with the layers `make` returns for its bindings.
 * They are built for each request: Workers must not share I/O between requests, and
 * these layers only wrap bindings.
 */
export const makeWorker = <Env, E extends { readonly message: string }>(
  make: (env: Env) => Layer.Layer<BlobStore | Leases | ServerConfig, E>,
): { fetch(request: Request, env: Env): Promise<Response> } => ({
  fetch: (request, env) =>
    HttpEffect.toWebHandler(
      httpApp.pipe(
        Effect.provide(make(env)),
        Effect.catch((e) =>
          Effect.as(
            Effect.logError(e.message),
            HttpServerResponse.jsonUnsafe({ error: { code: 'misconfigured', message: e.message } }, { status: 500 }),
          ),
        ),
      ),
    )(request),
})

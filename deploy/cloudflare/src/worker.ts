import * as Layer from 'effect/Layer'
import {
  CacheObject,
  layerBlobStoreDurableObject,
  layerBlobStoreR2,
  layerLeasesDurableObject,
  layerServerConfig,
  makeWorker,
} from 'vitest-cas/cloudflare'

export { CacheObject }

interface Env {
  readonly CACHE: DurableObjectNamespace<CacheObject>
  /** Optional: artifacts go to this bucket instead of the Durable Object. */
  readonly BUCKET?: R2Bucket
}

export default makeWorker((env: Env) =>
  Layer.mergeAll(
    env.BUCKET ? layerBlobStoreR2(env.BUCKET) : layerBlobStoreDurableObject(env.CACHE),
    layerLeasesDurableObject(env.CACHE),
    layerServerConfig(env),
  ),
)

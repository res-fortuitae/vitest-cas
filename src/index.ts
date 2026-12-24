export type {
  CasOptions,
  LockfileMode,
  NodeGranularity,
  Fingerprint,
  FingerprintInput,
  ManifestRecord,
  RecordedDeps,
  ResultRecord,
} from './types.js'
export { MANIFEST_MAX_ENTRIES } from './types.js'

// Running tests through the cache
export { runCached, explain, syncPending } from './runner.js'
export type { RunOptions, RunCachedOptions, RunCachedResult, ExplainFile, ExplainEntry } from './runner.js'
export { VitestError } from './compat.js'
export { VitestNotLoaded } from './vitest-loader.js'
export { resolveCasOptions, expandHome } from './config.js'
export { CasConfig, layer } from './CasConfig.js'
export type { CasServices } from './CasConfig.js'

// The services behind it
export type { CacheStore } from './store/CacheStore.js'
export { LocalStore } from './store/LocalStore.js'
export type { LocalStoreShape } from './store/LocalStore.js'
export { LocalLeases } from './store/LocalLeases.js'
export type { LocalLeasesShape } from './store/LocalLeases.js'
export { PendingQueue } from './store/PendingQueue.js'
export type { FlushResult, PendingQueueShape } from './store/PendingQueue.js'
export { RemoteCache } from './store/RemoteCache.js'
export type { FetchResult, PutOutcome, RemoteCacheShape, RemoteStatus } from './store/RemoteCache.js'
export * as TurboRemoteCache from './store/TurboRemoteCache.js'

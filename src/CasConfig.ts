/** The resolved cache options as a service, and the layers they select. */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import type * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { LocalLeases } from './store/LocalLeases.js'
import { LocalStore } from './store/LocalStore.js'
import { PendingQueue } from './store/PendingQueue.js'
import type { CasOptions } from './types.js'

export class CasConfig extends Context.Service<CasConfig, CasOptions>()('vitest-cas/CasConfig') {}

/** What a cached run needs. A `RemoteCache` is used too if there is one. */
export type CasServices = CasConfig | LocalStore | LocalLeases | PendingQueue

const redact = (value: string | undefined) => (value === undefined ? undefined : Redacted.make(value))

/** The remote named by the options, or nothing. Loaded on demand: a local-only run needs no HTTP client. */
const layerRemote = (options: CasOptions): Layer.Layer<never> => {
  const { remoteUrl } = options
  if (!remoteUrl) return Layer.empty
  return Layer.unwrap(
    Effect.map(
      Effect.promise(() => import('./store/TurboRemoteCache.js')),
      (turbo) =>
        turbo.layer({
          url: remoteUrl,
          token: redact(options.token),
          team: options.team,
          signatureKey: redact(options.signatureKey),
          readOnly: options.remoteReadOnly,
          maxConnections: options.remoteConnections,
        }),
    ),
  )
}

/**
 * Everything `runCached`, `explain` and `syncPending` need, from resolved options.
 * To plug in another store, provide `LocalStore` or `RemoteCache` yourself instead.
 */
export const layer = (options: CasOptions): Layer.Layer<CasServices, never, FileSystem.FileSystem | Path.Path> =>
  Layer.mergeAll(
    Layer.succeed(CasConfig, options),
    LocalStore.layer(options.dir),
    LocalLeases.layer(options.dir),
    PendingQueue.layer(options.dir),
    layerRemote(options),
  )

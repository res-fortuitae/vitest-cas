/**
 * Serves the cache from a Node process. Storage and leases are whatever layers it is
 * given:
 *
 * ```ts
 * NodeServer.layer({ port: 3939, host: '0.0.0.0' }).pipe(
 *   Layer.provide([BlobStoreFileSystem.layer(dir), Leases.layerMemory, ServerConfig.layerConfig]),
 *   Layer.provide(NodeServices.layer),
 *   Layer.launch,
 *   NodeRuntime.runMain,
 * )
 * ```
 */
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as Effect from 'effect/Effect'
import * as HttpServer from 'effect/http/HttpServer'
import type { ServeError } from 'effect/http/HttpServerError'
import * as Layer from 'effect/Layer'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { BlobStore } from './BlobStore.js'
import { httpApp } from './HttpApp.js'
import type { Leases } from './Leases.js'
import type { ServerConfig } from './ServerConfig.js'

export interface NodeServerOptions {
  /** 0 picks a free port. */
  readonly port: number
  /** Default 127.0.0.1; "0.0.0.0" or "::" serves the network. */
  readonly host?: string | undefined
}

/** A URL a client on this machine can connect to, for the address a server listens on. */
export const urlOf = (address: AddressInfo): string => {
  const host =
    address.address === '0.0.0.0' ? '127.0.0.1' : address.address === '::' ? '[::1]' : address.family === 'IPv6' ? `[${address.address}]` : address.address
  return `http://${host}:${address.port}`
}

/** Listens until the scope closes, then drops the connections at once. Succeeds with the server's URL. */
export const serve = Effect.fnUntraced(function* (options: NodeServerOptions) {
  const server = http.createServer()
  const httpServer = yield* NodeHttpServer.make(() => server, {
    port: options.port,
    host: options.host ?? '127.0.0.1',
    disablePreemptiveShutdown: true,
  })
  yield* HttpServer.serveEffect(httpApp).pipe(Effect.provideService(HttpServer.HttpServer, httpServer))
  // Finalizers run last to first: idle keep-alive connections must not hold up the close.
  yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
  return urlOf(server.address() as AddressInfo)
})

export const layer = (options: NodeServerOptions): Layer.Layer<never, ServeError, BlobStore | Leases | ServerConfig> =>
  Layer.effectDiscard(Effect.flatMap(serve(options), (url) => Effect.logInfo(`vitest-cas: serving at ${url}`)))

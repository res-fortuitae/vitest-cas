/** The Effect server behind plain functions, for tests that need a running server. */
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import http from 'node:http'
import type { BlobStore } from '../../src/server/BlobStore.js'
import * as BlobStoreFileSystem from '../../src/server/BlobStoreFileSystem.js'
import { httpApp } from '../../src/server/HttpApp.js'
import { Leases } from '../../src/server/Leases.js'
import * as NodeServer from '../../src/server/NodeServer.js'
import { ServerConfig } from '../../src/server/ServerConfig.js'
import type { ServerConfigInput } from '../../src/server/ServerConfig.js'

export type CasServerOptions = ServerConfigInput & { dir: string; blobs?: Layer.Layer<BlobStore> }

const layerOf = ({ dir, blobs, ...config }: CasServerOptions) =>
  Layer.mergeAll(
    blobs ?? BlobStoreFileSystem.layer(dir).pipe(Layer.provide(NodeServices.layer)),
    Leases.layerMemory,
    ServerConfig.layer(config),
  )

export async function startCasServer(opts: CasServerOptions & { port: number; host?: string }): Promise<{ url: string; close(): Promise<void> }> {
  const { port, host, ...rest } = opts
  const scope = Scope.makeUnsafe()
  const url = await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(layerOf(rest))
      return yield* Effect.provide(NodeServer.serve({ port, host }), context)
    }).pipe(Scope.provide(scope)),
  )
  let closing: Promise<void> | undefined
  return { url, close: () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void))) }
}

/** The app on a server the test owns (not listening yet). */
export function createCasServer(opts: CasServerOptions): http.Server {
  const scope = Scope.makeUnsafe()
  const handler = Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(layerOf(opts))
      return yield* NodeHttpServer.makeHandler(Effect.provide(httpApp, context), { scope })
    }).pipe(Scope.provide(scope)),
  )
  const server = http.createServer((req, res) => void handler.then((h) => h(req, res)))
  server.on('close', () => void Effect.runPromise(Scope.close(scope, Exit.void)))
  return server
}

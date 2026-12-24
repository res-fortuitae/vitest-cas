/** Settings of the remote cache server, independent of where it runs. */
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'

export interface ServerConfigShape {
  /** If this or `readOnlyToken` is set, requests must carry `Authorization: Bearer <token>`. */
  readonly token: Redacted.Redacted | undefined
  /** May read, but gets 403 on writes and leases. */
  readonly readOnlyToken: Redacted.Redacted | undefined
  /**
   * Every upload must carry an `x-artifact-tag` that verifies with this key, so a
   * writer with the wrong key cannot replace correctly signed results.
   */
  readonly signatureKey: Redacted.Redacted | undefined
  /** Largest accepted artifact, in bytes. */
  readonly maxBodyBytes: number
  /** Batch lookups and leases. False: behave like a plain Turborepo remote cache. */
  readonly extensions: boolean
  /** Most keys accepted in one batch or lease request. */
  readonly maxBatchKeys: number
}

export interface ServerConfigInput {
  readonly token?: string | Redacted.Redacted | undefined
  readonly readOnlyToken?: string | Redacted.Redacted | undefined
  readonly signatureKey?: string | Redacted.Redacted | undefined
  readonly maxBodyBytes?: number | undefined
  readonly extensions?: boolean | undefined
  readonly maxBatchKeys?: number | undefined
}

/** Empty strings count as "not set", so an unset secret can never become the empty token. */
const secret = (v: string | Redacted.Redacted | undefined): Redacted.Redacted | undefined => {
  if (v === undefined) return undefined
  const r = Redacted.isRedacted(v) ? (v as Redacted.Redacted) : Redacted.make(v as string)
  return Redacted.value(r) === '' ? undefined : r
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()('vitest-cas/ServerConfig') {
  static make(input: ServerConfigInput = {}): ServerConfigShape {
    return {
      token: secret(input.token),
      readOnlyToken: secret(input.readOnlyToken),
      signatureKey: secret(input.signatureKey),
      maxBodyBytes: input.maxBodyBytes ?? 50 * 1024 * 1024,
      extensions: input.extensions ?? true,
      maxBatchKeys: input.maxBatchKeys ?? 1024,
    }
  }

  static layer(input: ServerConfigInput = {}): Layer.Layer<ServerConfig> {
    return Layer.succeed(ServerConfig, ServerConfig.make(input))
  }

  /** From `VITEST_CAS_SERVER_TOKEN`, `VITEST_CAS_SERVER_READONLY_TOKEN` and `VITEST_CAS_SIGNATURE_KEY`. */
  static readonly layerConfig: Layer.Layer<ServerConfig, Config.ConfigError> = Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const [token, readOnlyToken, signatureKey] = yield* Effect.all([
        Config.option(Config.Redacted('VITEST_CAS_SERVER_TOKEN')),
        Config.option(Config.Redacted('VITEST_CAS_SERVER_READONLY_TOKEN')),
        Config.option(Config.Redacted('VITEST_CAS_SIGNATURE_KEY')),
      ])
      return ServerConfig.make({
        token: Option.getOrUndefined(token),
        readOnlyToken: Option.getOrUndefined(readOnlyToken),
        signatureKey: Option.getOrUndefined(signatureKey),
      })
    }),
  )
}

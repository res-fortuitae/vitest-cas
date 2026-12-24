/**
 * The remote cache as the client sees it. `TurboRemoteCache` implements it over HTTP;
 * provide another implementation to share results some other way.
 *
 * Fails open: no method has an error.
 */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { ClaimResult, LeaseHolder } from '../server/Leases.js'

/**
 * What became of a put: `ok` stored; `readonly` / `refused` never will be in this
 * process (read-only option, token cannot write, signature rejected, self-check);
 * `unavailable` (remote disabled after failures) and `failed` (network error, 5xx,
 * timeout) may succeed later; `rejected`: other 4xx (e.g. too large).
 */
export type PutOutcome = 'ok' | 'readonly' | 'refused' | 'unavailable' | 'failed' | 'rejected'

/** Result of reading one artifact, with the reason for a miss. */
export type FetchResult =
  | { readonly kind: 'hit'; readonly body: Uint8Array }
  | { readonly kind: 'miss' }
  | { readonly kind: 'bad-signature' }
  | { readonly kind: 'error' }

export interface RemoteStatus {
  /** Given up on: repeated failures, unreachable, or token rejected. */
  readonly disabled: boolean
  /** Puts can (still) reach the remote in this process. */
  readonly writable: boolean
  /** False once the server answered that it has no lease endpoints. */
  readonly leasesAvailable: boolean
  /** Requests given up on (timed out, or cut off when the remote was disabled). */
  readonly abandonedRequests: number
  /** Artifacts whose signature verified / did not. */
  readonly verifiedReads: number
  readonly badSignatureReads: number
}

export interface RemoteCacheShape {
  /** For logs: `remote:https://...` */
  readonly name: string
  readonly status: () => RemoteStatus
  readonly fetch: (key: string) => Effect.Effect<FetchResult>
  readonly put: (key: string, data: Uint8Array) => Effect.Effect<PutOutcome>
  /**
   * Starts the signature self-check (one GET of the canary artifact) in the
   * background, so that it runs alongside lookups. Without it, the first put does it.
   */
  readonly startSelfCheck: Effect.Effect<void>
  /** Claims leases for `keys`; none if the remote has no leases or is unavailable. */
  readonly claimLeases: (keys: ReadonlyArray<string>, holder: LeaseHolder, ttlMs: number) => Effect.Effect<Option.Option<ClaimResult>>
  /** Extends our leases; the keys we no longer hold. */
  readonly renewLeases: (keys: ReadonlyArray<string>, holder: LeaseHolder, ttlMs: number) => Effect.Effect<ReadonlyArray<string>>
  readonly releaseLeases: (keys: ReadonlyArray<string>, holder: LeaseHolder) => Effect.Effect<void>
}

/** The bytes, whatever the reason for a miss. */
export const get = (remote: RemoteCacheShape, key: string): Effect.Effect<Option.Option<Uint8Array>> =>
  Effect.map(remote.fetch(key), (r) => (r.kind === 'hit' ? Option.some(r.body) : Option.none()))

/** Optional: without it, vitest-cas only uses the local store. */
export class RemoteCache extends Context.Service<RemoteCache, RemoteCacheShape>()('vitest-cas/RemoteCache') {}

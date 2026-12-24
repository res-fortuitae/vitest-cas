/**
 * The client of the Turborepo remote cache protocol (`/v8/artifacts/:hash`): Vercel, a self-hosted
 * turborepo-remote-cache, or a vitest-cas server (whose batch lookup and lease
 * endpoints are used when present).
 *
 * A remote that keeps failing is switched off
 * for the rest of the process.
 */
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Base64 from 'effect/encoding/Base64'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import type { HttpClientError } from 'effect/http/HttpClientError'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Request from 'effect/Request'
import * as RequestResolver from 'effect/RequestResolver'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { sha256Hex } from '../hash.js'
import type { ClaimResult, LeaseHolder } from '../server/Leases.js'
import * as Signature from '../server/Signature.js'
import { isValidKey } from './BlobFiles.js'
import { RemoteCache } from './RemoteCache.js'
import type { FetchResult, PutOutcome, RemoteCacheShape } from './RemoteCache.js'

const MAX_CONSECUTIVE_FAILURES = 3
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_FIRST_CONTACT_TIMEOUT_MS = 3_000
const DEFAULT_CONNECTIONS = 64
/** Keys per batch request (`POST /v8/cas/batch-get`). */
export const BATCH_MAX_KEYS = 256
/**
 * Coalescing window of batch reads: a batch is sent once no new key arrived for
 * BATCH_IDLE_MS, or BATCH_MAX_WAIT_MS after its first key, or at BATCH_MAX_KEYS keys.
 * Keys that trickle in (lookups finishing their local reads one by one) share a batch
 * instead of each idle gap of 2 ms starting a new one.
 */
const BATCH_IDLE_MS = 2
const BATCH_MAX_WAIT_MS = 20

/** Key of the signature canary: a tiny artifact every correctly keyed writer can verify. */
export const SIGNATURE_CANARY_KEY = sha256Hex('vitest-cas:signature-canary', '1')
const CANARY_BODY = new TextEncoder().encode('{"v":1,"canary":"vitest-cas"}')

export interface RemoteCacheOptions {
  readonly url: string
  readonly token?: Redacted.Redacted | undefined
  /** Turborepo team id (`team_...`) or slug. */
  readonly team?: string | undefined
  readonly readOnly?: boolean | undefined
  readonly signatureKey?: Redacted.Redacted | undefined
  /** Per-request timeout once the remote has answered at least once (default 10s). */
  readonly timeoutMs?: number | undefined
  /**
   * Per-request timeout until the remote has answered once in this process (default
   * 3s, at most `timeoutMs`). Keeps an unreachable remote whose packets are dropped
   * (VPN down, firewall) from delaying every run by the full `timeoutMs`.
   */
  readonly firstContactTimeoutMs?: number | undefined
  /** Most requests in flight, and so keep-alive connections (default 64). */
  readonly maxConnections?: number | undefined
  /** Use `POST /v8/cas/batch-get` when the server has it (default true; falls back per key on 404). */
  readonly batch?: boolean | undefined
}

interface Answer {
  readonly status: number
  readonly tag: string | undefined
  readonly body: Uint8Array
}

/** No answer within the time allowed, or cut off because the remote was disabled. */
class Abandoned extends Data.TaggedError('Abandoned')<{ readonly message: string }> {}

interface FetchArtifact extends Request.Request<FetchResult> {
  readonly _tag: 'FetchArtifact'
  readonly key: string
}
const FetchArtifact = Request.tagged<FetchArtifact>('FetchArtifact')

const BatchReply = Schema.fromJsonString(
  Schema.Struct({ blobs: Schema.Record(Schema.String, Schema.Struct({ data: Schema.optional(Schema.Unknown), tag: Schema.optional(Schema.Unknown) })) }),
)
const ErrorReply = Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }))
const ClaimReply = Schema.Struct({
  granted: Schema.Array(Schema.String),
  held: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ host: Schema.String, pid: Schema.Number, expiresInMs: Schema.Number }))),
})
const RenewReply = Schema.Struct({ lost: Schema.Array(Schema.String) })

const decodeText = (body: Uint8Array) => new TextDecoder().decode(body)

/** The error Node reports for a pooled connection the server closed while it was idle. */
const isStaleConnection = (error: HttpClientError | Abandoned): boolean => {
  if (error._tag === 'Abandoned' || error.reason._tag !== 'TransportError') return false
  const cause = error.reason.cause as NodeJS.ErrnoException | undefined
  return cause?.code === 'ECONNRESET' || cause?.code === 'EPIPE'
}

const describe = (error: HttpClientError | Abandoned): string => {
  const cause = error._tag === 'Abandoned' ? error : error.reason.cause
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : error.message
}

const chunksOf = (keys: ReadonlyArray<string>) =>
  Array.from({ length: Math.ceil(keys.length / BATCH_MAX_KEYS) }, (_, i) => keys.slice(i * BATCH_MAX_KEYS, (i + 1) * BATCH_MAX_KEYS))

/** The client on any `HttpClient`. */
export const make = Effect.fnUntraced(function* (options: RemoteCacheOptions) {
  const client = yield* HttpClient.HttpClient
  const scope = yield* Effect.scope
  const base = options.url.replace(/\/+$/, '')
  const name = `remote:${base}`
  const query = options.team ? `?${options.team.startsWith('team_') ? 'teamId' : 'slug'}=${encodeURIComponent(options.team)}` : ''
  const { signatureKey } = options
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const firstTimeout = Math.min(timeout, options.firstContactTimeoutMs ?? DEFAULT_FIRST_CONTACT_TIMEOUT_MS)
  const connections = Semaphore.makeUnsafe(options.maxConnections ?? DEFAULT_CONNECTIONS)

  // ---------------------------------------------------------------- state
  /** Done once the remote is given up on; cuts off every request in flight. */
  const off = Deferred.makeUnsafe<never, Abandoned>()
  let disabled = false
  /** The token was rejected: retrying later in this process is pointless. */
  let authRejected = false
  /** Writes refused for good (401/403 on PUT, signature rejected, self-check). */
  let writesDisabled = false
  /** Some request got an HTTP response: the remote is reachable. */
  let contacted = false
  let failures = 0
  let abandoned = 0
  let verifiedReads = 0
  let badSignatureReads = 0
  /** undefined: not known yet (the first batch request finds out). */
  let batchSupported: boolean | undefined = options.batch === false ? false : undefined
  let leasesSupported = true
  const loggedOnce = new Set<string>()

  const log = (message: string) => Effect.logWarning(`vitest-cas ${name}: ${message}`)
  const logOnce = (kind: string, message: string) =>
    Effect.suspend(() => {
      if (loggedOnce.has(kind)) return Effect.void
      loggedOnce.add(kind)
      return log(message)
    })
  const disable = (message: string) =>
    Effect.suspend(() => {
      if (disabled) return Effect.void
      disabled = true
      return Effect.andThen(log(message), Deferred.fail(off, new Abandoned({ message: 'remote cache disabled' })))
    })
  const disableWrites = (message: string) =>
    Effect.suspend(() => {
      if (writesDisabled) return Effect.void
      writesDisabled = true
      return log(message)
    })
  const succeeded = Effect.sync(() => void (failures = 0))
  /** The remote failed (5xx, network error): too often in a row, and it is switched off. */
  const failed = (what: string, message: string) =>
    Effect.suspend(() => {
      if (disabled) return Effect.void // cut off by `disable`: already reported
      failures++
      return failures >= MAX_CONSECUTIVE_FAILURES
        ? disable(`${what} failed (${message}); ${failures} consecutive failures, remote cache disabled for this process`)
        : log(`${what} failed (${message})`)
    })
  /** No answer at all. */
  const unanswered = (what: string) => (error: HttpClientError | Abandoned) =>
    Effect.suspend(() => {
      if (error._tag !== 'Abandoned') return failed(what, describe(error))
      abandoned++
      // Never got any response, and this one timed out: the remote is unreachable
      // (packets dropped). More attempts would each cost another timeout.
      return contacted
        ? failed(what, `TimeoutError: ${error.message}`)
        : disable(`${what}: no response within ${firstTimeout}ms, remote unreachable; remote cache disabled for this process`)
    })

  // ------------------------------------------------------------- requests
  const within = <A, E, R>(effect: Effect.Effect<A, E, R>, ms: number) =>
    Effect.timeoutOrElse(effect, { duration: ms, orElse: () => Effect.fail(new Abandoned({ message: `request timed out after ${ms}ms` })) })

  /**
   * One exchange. Its timeout starts once it has a connection: with hundreds of
   * lookups queued on a few connections, waiting for one must not count, or queued
   * requests time out although the remote answers every one. The short
   * first-contact timeout only guards against a remote that never answers, so it
   * ends with the response headers: a large body gets the full timeout.
   */
  const send = (method: 'GET' | 'PUT' | 'POST', path: string, headers: Record<string, string> = {}, body?: Uint8Array) => {
    const request = HttpClientRequest.make(method)(`${base}${path}${query}`).pipe(
      body ? HttpClientRequest.bodyUint8Array(body, headers['content-type']) : (r) => r,
      HttpClientRequest.setHeaders(headers),
      options.token ? HttpClientRequest.bearerToken(options.token) : (r) => r,
    )
    const headersReceived = Effect.tap(client.execute(request), () => Effect.sync(() => void (contacted = true)))
    const read = (response: Effect.Success<typeof headersReceived>) =>
      Effect.map(
        response.arrayBuffer,
        (buffer): Answer => ({ status: response.status, tag: response.headers['x-artifact-tag'], body: new Uint8Array(buffer) }),
      )
    const exchange = Effect.suspend(() =>
      !contacted && firstTimeout < timeout
        ? Effect.flatMap(within(headersReceived, firstTimeout), (response) => within(read(response), timeout))
        : within(Effect.flatMap(headersReceived, read), timeout),
    )
    return exchange.pipe(
      Effect.retry({ times: 1, while: isStaleConnection }),
      connections.withPermits(1),
      Effect.raceFirst(Deferred.await(off)),
    )
  }

  /** 401/403: the token will not start working during this run. */
  const readRejected = (what: string, status: number) =>
    Effect.suspend(() => {
      authRejected = true
      return disable(`GET ${what}: HTTP ${status} (token rejected); remote cache disabled for this process`)
    })

  // ---------------------------------------------------------------- reads
  const badSignature = (kind: string, message: string) =>
    Effect.suspend(() => {
      badSignatureReads++
      return Effect.as(logOnce(kind, message), { kind: 'bad-signature' } as FetchResult)
    })
  const verified = Effect.fnUntraced(function* (key: string, body: Uint8Array, tag: string | undefined) {
    if (signatureKey) {
      if (!tag) {
        return yield* badSignature('missing-tag', `GET ${key}: missing x-artifact-tag, ignoring artifact (unsigned upload?); further ones are not logged`)
      }
      if (!(yield* Signature.verify(signatureKey, key, body, tag))) {
        return yield* badSignature(
          'bad-tag',
          `GET ${key}: invalid x-artifact-tag signature, ignoring artifact (tampered, or written with another VITEST_CAS_SIGNATURE_KEY); further ones are not logged`,
        )
      }
      verifiedReads++
    }
    return { kind: 'hit', body } as FetchResult
  })

  const ERROR: FetchResult = { kind: 'error' }
  const MISS: FetchResult = { kind: 'miss' }

  const fetchOne = Effect.fn('vitest-cas.fetchOne')(function* (key: string) {
    if (disabled) return ERROR
    const what = `GET ${key}`
    const sent = yield* Effect.result(send('GET', `/v8/artifacts/${key}`))
    if (Result.isFailure(sent)) return yield* Effect.as(unanswered(what)(sent.failure), ERROR)
    const { status, body, tag } = sent.success
    if (status >= 500) return yield* Effect.as(failed(what, `Error: HTTP ${status}`), ERROR)
    if (status === 401 || status === 403) return yield* Effect.as(readRejected(key, status), ERROR)
    yield* succeeded
    if (status === 404) return MISS
    if (status < 200 || status >= 300) return yield* Effect.as(log(`${what}: HTTP ${status}`), ERROR)
    return yield* verified(key, body, tag)
  })

  const fetchBatch = Effect.fn('vitest-cas.fetchBatch')(function* (keys: ReadonlyArray<string>) {
    const results = new Map<string, FetchResult>()
    const each = Effect.forEach(keys, (key) => Effect.map(fetchOne(key), (r) => results.set(key, r)), { concurrency: 'unbounded', discard: true })
    if (disabled) return results
    if (batchSupported === false) return yield* Effect.as(each, results)
    const what = `batch GET (${keys.length} keys)`
    const sent = yield* Effect.result(
      send('POST', '/v8/cas/batch-get', { 'content-type': 'application/json' }, new TextEncoder().encode(JSON.stringify({ keys }))),
    )
    if (Result.isFailure(sent)) return yield* Effect.as(unanswered(what)(sent.failure), results)
    const { status, body } = sent.success
    if (status === 401 || status === 403) return yield* Effect.as(readRejected(`(batch of ${keys.length})`, status), results)
    if (status >= 500) return yield* Effect.as(failed(what, `Error: HTTP ${status}`), results)
    yield* succeeded
    const reply = status === 200 ? Schema.decodeUnknownOption(BatchReply)(decodeText(body)) : Option.none()
    if (Option.isNone(reply)) {
      // Not a vitest-cas server (404, 405, ...): per-key requests from now on.
      batchSupported = false
      return yield* Effect.as(each, results)
    }
    batchSupported = true
    for (const key of keys) {
      const blob = Object.hasOwn(reply.value.blobs, key) ? reply.value.blobs[key] : undefined
      const data = typeof blob?.data === 'string' ? Base64.decode(blob.data) : undefined
      results.set(
        key,
        data && Result.isSuccess(data) ? yield* verified(key, data.success, typeof blob?.tag === 'string' ? blob.tag : undefined) : MISS,
      )
    }
    return results
  })

  /** Keys asked for so far; unchanged over a whole idle period means the batch is complete. */
  let arrivals = 0
  const collect = Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + BATCH_MAX_WAIT_MS
    // Lets everything asked for in this tick be counted first.
    yield* Effect.yieldNow
    for (let seen = -1; seen !== arrivals && (yield* Clock.currentTimeMillis) < deadline; ) {
      seen = arrivals
      yield* Effect.sleep(BATCH_IDLE_MS)
    }
  })
  const resolver = RequestResolver.make<FetchArtifact>((entries) =>
    Effect.map(fetchBatch([...new Set(entries.map((e) => e.request.key))]), (results) => {
      for (const entry of entries) entry.completeUnsafe(Exit.succeed(results.get(entry.request.key) ?? ERROR))
    }),
  ).pipe(RequestResolver.setDelayEffect(collect), RequestResolver.batchN(BATCH_MAX_KEYS))

  const fetch = (key: string): Effect.Effect<FetchResult> =>
    Effect.suspend(() => {
      if (disabled || !isValidKey(key)) return Effect.succeed(ERROR)
      if (batchSupported === false) return fetchOne(key)
      arrivals++
      return Effect.request(FetchArtifact({ key }), resolver)
    })

  // --------------------------------------------------------------- writes
  const upload = Effect.fn('vitest-cas.upload')(function* (key: string, data: Uint8Array) {
    if (options.readOnly) return 'readonly' as PutOutcome
    if (writesDisabled || authRejected) return 'refused'
    if (disabled) return 'unavailable'
    if (!isValidKey(key)) return yield* Effect.as(log(`PUT: invalid key ${JSON.stringify(key)}, skipped`), 'rejected' as const)
    const what = `PUT ${key}`
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' }
    if (signatureKey) headers['x-artifact-tag'] = yield* Signature.sign(signatureKey, key, data)
    const sent = yield* Effect.result(send('PUT', `/v8/artifacts/${key}`, headers, data))
    if (Result.isFailure(sent)) {
      yield* unanswered(what)(sent.failure)
      return disabled ? 'unavailable' : 'failed'
    }
    const { status, body } = sent.success
    if (status >= 500) return yield* Effect.as(failed(what, `Error: HTTP ${status}`), 'failed' as const)
    yield* succeeded
    if (status >= 200 && status < 300) return 'ok'
    if (status !== 401 && status !== 403) return yield* Effect.as(log(`${what}: HTTP ${status}`), 'rejected' as const)
    const code = Option.map(Schema.decodeUnknownOption(ErrorReply)(decodeText(body)), (r) => r.error.code)
    yield* disableWrites(
      status === 403 && Option.getOrUndefined(code) === 'invalid_signature'
        ? `error: ${what}: HTTP 403, the server rejected the x-artifact-tag signature: ` +
            `VITEST_CAS_SIGNATURE_KEY does not match the server's --signature-key; uploads disabled for this process`
        : `${what}: HTTP ${status} (token cannot write); uploads disabled for this process`,
    )
    return 'refused'
  })

  const canary = yield* Effect.cached(fetchOne(SIGNATURE_CANARY_KEY))
  /**
   * Before the first upload with a signature key: if the remote holds artifacts
   * whose signatures do not verify with our key (the canary, or any read in this
   * process) and none that do, our key is probably wrong: uploading would replace
   * correctly signed results that every correctly keyed reader then rejects.
   * Uploads are disabled for the run, with one warning. Otherwise the canary is
   * (re)written when missing or bad, so the next writer can check against it.
   */
  const selfCheck = yield* Effect.cached(
    Effect.gen(function* () {
      const { kind } = yield* canary
      if ((kind === 'bad-signature' || badSignatureReads > 0) && verifiedReads === 0) {
        return yield* disableWrites(
          'warning: remote artifacts are signed with a different VITEST_CAS_SIGNATURE_KEY than ours (signature self-check); ' +
            'uploads disabled for this process so they cannot replace correctly signed results. If our key is the right one, ' +
            `delete artifact ${SIGNATURE_CANARY_KEY} on the remote`,
        )
      }
      if (kind === 'miss' || kind === 'bad-signature') yield* upload(SIGNATURE_CANARY_KEY, CANARY_BODY)
    }),
  )

  // --------------------------------------------------------------- leases
  const leasesAvailable = () => leasesSupported && !disabled && !options.readOnly
  const leaseCall = Effect.fn('vitest-cas.lease')(function* (operation: 'claim' | 'renew' | 'release', payload: unknown) {
    if (!leasesAvailable()) return Option.none<unknown>()
    const what = `lease ${operation}`
    const sent = yield* Effect.result(
      send('POST', `/v8/cas/leases/${operation}`, { 'content-type': 'application/json' }, new TextEncoder().encode(JSON.stringify(payload))),
    )
    if (Result.isFailure(sent)) return yield* Effect.as(unanswered(what)(sent.failure), Option.none<unknown>())
    const { status, body } = sent.success
    if (status >= 500 && status !== 501) return yield* Effect.as(failed(what, `Error: HTTP ${status}`), Option.none<unknown>())
    yield* succeeded
    if (status !== 200) {
      leasesSupported = false
      yield* status === 404 || status === 405 || status === 501
        ? logOnce('no-leases', 'the remote has no lease endpoints (not a vitest-cas server); remote dedupe disabled')
        : logOnce(`lease-${status}`, `${what}: HTTP ${status}; remote dedupe disabled`)
      return Option.none<unknown>()
    }
    return Option.liftThrowable((): unknown => JSON.parse(decodeText(body)))()
  })

  return {
    name,
    status: () => ({
      disabled,
      writable: !options.readOnly && !writesDisabled && !authRejected,
      leasesAvailable: leasesAvailable(),
      abandonedRequests: abandoned,
      verifiedReads,
      badSignatureReads,
    }),
    fetch,
    put: (key, data) =>
      options.readOnly
        ? Effect.succeed('readonly' as const)
        : signatureKey
          ? Effect.andThen(selfCheck, upload(key, data))
          : upload(key, data),
    startSelfCheck: signatureKey && !options.readOnly ? Effect.asVoid(Effect.forkIn(canary, scope)) : Effect.void,
    claimLeases: Effect.fnUntraced(function* (keys, holder, ttlMs) {
      const granted: Array<string> = []
      const held: Record<string, ClaimResult['held'][string]> = {}
      for (const [i, chunk] of chunksOf(keys).entries()) {
        const reply = Option.flatMap(yield* leaseCall('claim', { keys: chunk, holder, ttlMs }), Schema.decodeUnknownOption(ClaimReply))
        if (Option.isNone(reply)) {
          if (i === 0) return Option.none()
          break
        }
        granted.push(...reply.value.granted)
        Object.assign(held, reply.value.held)
      }
      return Option.some({ granted, held })
    }),
    renewLeases: (keys, holder, ttlMs) =>
      Effect.map(
        Effect.forEach(chunksOf(keys), (chunk) => leaseCall('renew', { keys: chunk, holder, ttlMs })),
        (replies) =>
          replies.flatMap((r) =>
            Option.match(Option.flatMap(r, Schema.decodeUnknownOption(RenewReply)), { onNone: () => [], onSome: (v) => [...v.lost] }),
          ),
      ),
    releaseLeases: (keys, holder) => Effect.forEach(chunksOf(keys), (chunk) => leaseCall('release', { keys: chunk, holder }), { discard: true }),
  } satisfies RemoteCacheShape as RemoteCacheShape
})

export const layerHttp = (maxConnections = DEFAULT_CONNECTIONS): Layer.Layer<HttpClient.HttpClient> =>
  NodeHttpClient.layerNodeHttpOptions({ keepAlive: true, maxSockets: maxConnections, maxFreeSockets: maxConnections, scheduling: 'lifo' })

/** Over Node's HTTP client, with a bounded pool of keep-alive connections. */
export const layer = (options: RemoteCacheOptions): Layer.Layer<RemoteCache> =>
  Layer.effect(RemoteCache, make(options)).pipe(Layer.provide(layerHttp(options.maxConnections)))

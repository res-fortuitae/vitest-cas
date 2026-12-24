/**
 * The remote cache server as one Effect: a Turborepo-remote-cache compatible API
 * plus the vitest-cas extensions. It needs a `BlobStore`, `Leases` and a
 * `ServerConfig`, and nothing about the host: Node serves it with an `HttpServer`
 * layer, a Worker turns it into a `fetch` handler.
 *
 * Routes: GET /v8/artifacts/status, GET|HEAD|PUT /v8/artifacts/:hash,
 * POST /v8/artifacts/events (accepted and ignored), and the extensions
 * POST /v8/cas/batch-get, POST /v8/cas/leases/{claim,renew,release}.
 *
 * Platform neutral: nothing here may import `node:*`.
 */
import * as Effect from 'effect/Effect'
import * as Base64 from 'effect/encoding/Base64'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { BlobStore } from './BlobStore.js'
import { Leases } from './Leases.js'
import { ServerConfig } from './ServerConfig.js'
import type { ServerConfigShape } from './ServerConfig.js'
import * as Signature from './Signature.js'

/** Max JSON request body of the batch and lease endpoints. */
const MAX_JSON_BODY = 1024 * 1024
const DEFAULT_LEASE_TTL_MS = 120_000
const MIN_LEASE_TTL_MS = 1_000
const MAX_LEASE_TTL_MS = 10 * 60_000

const KEY_RE = /^[0-9a-f]{64}$/

/** A request the server turns down, with the HTTP answer it gets. */
export class RequestRejected extends Schema.TaggedError<RequestRejected>()('RequestRejected', {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

const reject = (status: number, code: string, message: string) => new RequestRejected({ status, code, message })
const notFound = (message = 'not found') => reject(404, 'not_found', message)
const methodNotAllowed = () => reject(405, 'method_not_allowed', 'method not allowed')
const badRequest = (message: string) => reject(400, 'bad_request', message)
const readOnly = () => reject(403, 'forbidden', 'token is read-only')

const LeaseRequest = Schema.Struct({
  keys: Schema.Unknown,
  holder: Schema.optional(Schema.Unknown),
  ttlMs: Schema.optional(Schema.Unknown),
})
const Holder = Schema.Struct({ id: Schema.String, host: Schema.optional(Schema.Unknown), pid: Schema.optional(Schema.Unknown) })

/** Compares without leaking where two tokens differ (their lengths may show). */
const tokenEquals = (a: string, b: string): boolean => {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  if (x.byteLength !== y.byteLength) return false
  let diff = 0
  for (let i = 0; i < x.byteLength; i++) diff |= x[i]! ^ y[i]!
  return diff === 0
}

const accessOf = (request: HttpServerRequest.HttpServerRequest, config: ServerConfigShape): 'none' | 'read' | 'write' => {
  if (!config.token && !config.readOnlyToken) return 'write'
  const given = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]?.trim()
  if (!given) return 'none'
  if (config.token && tokenEquals(given, Redacted.value(config.token))) return 'write'
  if (config.readOnlyToken && tokenEquals(given, Redacted.value(config.readOnlyToken))) return 'read'
  return 'none'
}

/** The request body, or 413 as soon as it is known to exceed `limit`. */
const readBody = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, limit: number) {
  const tooLarge = () => reject(413, 'payload_too_large', `artifact exceeds ${limit} bytes`)
  const declared = Number(request.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) return yield* tooLarge()
  const chunks: Array<Uint8Array> = []
  let size = 0
  yield* Stream.runForEach(request.stream, (chunk) => {
    size += chunk.byteLength
    if (size > limit) return Effect.fail(tooLarge())
    chunks.push(chunk)
    return Effect.void
  }).pipe(
    Effect.catchTag('HttpServerError', (e) =>
      // A PUT without a body is a stream error on some hosts, an empty artifact on others.
      size === 0 && !(declared > 0) ? Effect.void : Effect.fail(badRequest(`cannot read the request body: ${e.message}`)),
    ),
  )
  const body = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    body.set(chunk, at)
    at += chunk.byteLength
  }
  return body
})

const readJson = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, config: ServerConfigShape) {
  const body = yield* readBody(request, MAX_JSON_BODY)
  const input = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder().decode(body)) as unknown,
    catch: () => badRequest('expected a JSON object body'),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(LeaseRequest)),
    Effect.catchTag('SchemaError', () => Effect.fail(badRequest('expected a JSON object body with keys'))),
  )
  const keys = input.keys
  if (!Array.isArray(keys) || keys.length > config.maxBatchKeys || !keys.every((k) => typeof k === 'string' && KEY_RE.test(k))) {
    return yield* badRequest(`keys must be an array of at most ${config.maxBatchKeys} artifact hashes`)
  }
  return { ...input, keys: keys as ReadonlyArray<string> }
})

const ttlOf = (v: unknown): number => {
  const t = Number(v)
  return Number.isFinite(t) ? Math.min(MAX_LEASE_TTL_MS, Math.max(MIN_LEASE_TTL_MS, t)) : DEFAULT_LEASE_TTL_MS
}

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status })

const artifactHeaders = (tag: string | undefined): Record<string, string> => (tag ? { 'x-artifact-tag': tag } : {})

const batchGet = Effect.fn('vitest-cas.batchGet')(function* (request: HttpServerRequest.HttpServerRequest) {
  const config = yield* ServerConfig
  const store = yield* BlobStore
  if (request.method !== 'POST') return yield* methodNotAllowed()
  const { keys } = yield* readJson(request, config)
  const found = yield* store.getMany(keys)
  const blobs: Record<string, { data: string; tag?: string }> = {}
  for (const [key, blob] of found) blobs[key] = { data: Base64.encode(blob.body), ...(blob.tag && { tag: blob.tag }) }
  return json({ blobs })
})

const lease = Effect.fn('vitest-cas.lease')(function* (
  request: HttpServerRequest.HttpServerRequest,
  operation: 'claim' | 'renew' | 'release',
  access: 'read' | 'write',
) {
  const config = yield* ServerConfig
  const leases = yield* Leases
  if (request.method !== 'POST') return yield* methodNotAllowed()
  if (access !== 'write') return yield* readOnly()
  const body = yield* readJson(request, config)
  const holder = Option.getOrUndefined(Schema.decodeUnknownOption(Holder)(body.holder))
  if (!holder || !holder.id || holder.id.length > 200) return yield* badRequest('holder.id is required')
  switch (operation) {
    case 'claim':
      return json(
        yield* leases.claim(
          body.keys,
          {
            id: holder.id,
            host: typeof holder.host === 'string' ? holder.host.slice(0, 200) : '?',
            pid: typeof holder.pid === 'number' ? holder.pid : 0,
          },
          ttlOf(body.ttlMs),
        ),
      )
    case 'renew':
      return json(yield* leases.renew(body.keys, holder.id, ttlOf(body.ttlMs)))
    case 'release':
      return json({ released: yield* leases.release(body.keys, holder.id) })
  }
})

const artifact = Effect.fn('vitest-cas.artifact')(function* (
  request: HttpServerRequest.HttpServerRequest,
  segment: string,
  access: 'read' | 'write',
) {
  const config = yield* ServerConfig
  const store = yield* BlobStore
  const key = Option.getOrElse(Option.liftThrowable(decodeURIComponent)(segment), () => '')
  if (!KEY_RE.test(key)) return yield* badRequest('invalid artifact hash')

  switch (request.method) {
    case 'HEAD': {
      const info = yield* store.head(key)
      if (Option.isNone(info)) return yield* notFound('artifact not found')
      return HttpServerResponse.empty({
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(info.value.size),
          ...artifactHeaders(info.value.tag),
        },
      })
    }
    case 'GET': {
      const blob = yield* store.get(key)
      if (Option.isNone(blob)) return yield* notFound('artifact not found')
      return HttpServerResponse.uint8Array(blob.value.body, {
        contentType: 'application/octet-stream',
        headers: artifactHeaders(blob.value.tag),
      })
    }
    case 'PUT': {
      if (access !== 'write') return yield* readOnly()
      const body = yield* readBody(request, Math.min(config.maxBodyBytes, store.maxBytes ?? Infinity))
      const tag = request.headers['x-artifact-tag']?.trim() || undefined
      if (config.signatureKey) {
        if (!tag) {
          return yield* reject(
            403,
            'invalid_signature',
            'x-artifact-tag is required: the server verifies signatures (set VITEST_CAS_SIGNATURE_KEY on the client)',
          )
        }
        if (!(yield* Signature.verify(config.signatureKey, key, body, tag))) {
          return yield* reject(
            403,
            'invalid_signature',
            'x-artifact-tag does not verify with the server signature key (the client VITEST_CAS_SIGNATURE_KEY differs from --signature-key)',
          )
        }
      }
      yield* store.put(key, { body, tag })
      return json({ urls: [`/v8/artifacts/${key}`] }, 202)
    }
    default:
      return yield* methodNotAllowed()
  }
})

const route = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const config = yield* ServerConfig
  const leases = yield* Leases
  const { pathname } = new URL(request.url, 'http://localhost')
  const isRead = request.method === 'GET' || request.method === 'HEAD'

  if (!pathname.startsWith('/v8/')) return yield* notFound()
  const access = accessOf(request, config)
  if (access === 'none') return yield* reject(401, 'unauthorized', 'missing or invalid token')

  if (pathname === '/v8/artifacts/status') {
    if (!isRead) return yield* methodNotAllowed()
    return json({
      status: 'enabled',
      ...(config.extensions && { vitestCas: { batchGet: true, leases: leases.enabled, signatureRequired: !!config.signatureKey } }),
    })
  }
  if (pathname.startsWith('/v8/cas/')) {
    if (!config.extensions) return yield* notFound()
    if (pathname === '/v8/cas/batch-get') return yield* batchGet(request)
    const operation = /^\/v8\/cas\/leases\/(claim|renew|release)$/.exec(pathname)?.[1]
    if (!operation || !leases.enabled) return yield* notFound()
    return yield* lease(request, operation as 'claim' | 'renew' | 'release', access)
  }
  if (pathname === '/v8/artifacts/events') {
    return request.method === 'POST' ? json({}) : yield* methodNotAllowed()
  }
  const segment = /^\/v8\/artifacts\/([^/]+)$/.exec(pathname)?.[1]
  if (segment === undefined) return yield* notFound()
  return yield* artifact(request, segment, access)
})

const errorResponse = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: { code, message } },
    { status, ...(status === 405 && { headers: { allow: 'GET, HEAD, PUT' } }), ...(status === 413 && { headers: { connection: 'close' } }) },
  )

/** The server. Every failure is answered; a broken backend is a 500 that names it. */
export const httpApp: Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest | BlobStore | Leases | ServerConfig
> = Effect.flatMap(HttpServerRequest.HttpServerRequest, route).pipe(
  Effect.catchTags({
    RequestRejected: (e) => Effect.succeed(errorResponse(e.status, e.code, e.message)),
    BlobStoreError: (e) =>
      Effect.as(Effect.logError(e.message), errorResponse(500, 'internal_error', `${e.operation} failed in the ${e.store.split(':')[0]} store`)),
    LeaseError: (e) => Effect.as(Effect.logError(e.message), errorResponse(500, 'internal_error', `lease ${e.operation} failed`)),
  }),
)

import { createHmac, timingSafeEqual } from 'node:crypto'
import { sha256Hex } from '../hash.js'
import type { CacheStore } from '../types.js'
import { HttpPool } from './http.js'
import type { HttpResponse } from './http.js'

const KEY_RE = /^[0-9a-f]{64}$/
const MAX_CONSECUTIVE_FAILURES = 3
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_FIRST_CONTACT_TIMEOUT_MS = 3_000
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

export interface TurboRemoteStoreOptions {
  url: string
  token?: string
  team?: string
  readOnly?: boolean
  signatureKey?: string
  /** Per-request timeout once the remote has answered at least once (default 10s). */
  timeoutMs?: number
  /**
   * Per-request timeout until the remote has answered once in this process (default
   * 3s, at most `timeoutMs`). Keeps an unreachable remote whose packets are dropped
   * (VPN down, firewall) from delaying every run by the full `timeoutMs`.
   */
  firstContactTimeoutMs?: number
  /** Max pooled keep-alive connections to the remote (default 64). */
  maxConnections?: number
  /** Use `POST /v8/cas/batch-get` when the server has it (default true; falls back per key on 404). */
  batch?: boolean
  log?: (msg: string) => void
}

/**
 * What became of a put: `ok` stored; `readonly` / `refused` never will be in this
 * process (read-only option, token cannot write, signature rejected, self-check);
 * `unavailable` (remote disabled after failures) and `failed` (network error, 5xx,
 * timeout) may succeed later; `rejected`: other 4xx (e.g. too large).
 */
export type PutOutcome = 'ok' | 'readonly' | 'refused' | 'unavailable' | 'failed' | 'rejected'

/** Result of reading one artifact, with the reason for a miss. */
export type FetchResult =
  | { kind: 'hit'; body: Uint8Array }
  | { kind: 'miss' }
  | { kind: 'bad-signature' }
  | { kind: 'error' }

export interface LeaseHolder {
  id: string
  host: string
  pid: number
}

export interface LeaseClaim {
  granted: string[]
  /** key -> holder of a lease someone else holds */
  held: Record<string, { host: string; pid: number }>
}

/** base64(HMAC-SHA256(signatureKey, key + body)) — the `x-artifact-tag` value. */
export function artifactTag(signatureKey: string, key: string, body: Uint8Array): string {
  return createHmac('sha256', signatureKey).update(key).update(body).digest('base64')
}

/** True if `tag` is the valid `x-artifact-tag` of `body` under `key` for `signatureKey`. */
export function verifyTag(signatureKey: string, key: string, body: Uint8Array, tag: string): boolean {
  const expected = Buffer.from(artifactTag(signatureKey, key, body), 'base64')
  const actual = Buffer.from(tag, 'base64')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function errorCode(res: HttpResponse): string | undefined {
  try {
    const v = JSON.parse(res.body.toString('utf8')) as { error?: { code?: unknown } }
    return typeof v?.error?.code === 'string' ? v.error.code : undefined
  } catch {
    return undefined
  }
}

interface Waiter {
  resolve: (r: FetchResult) => void
}

/**
 * Client for the Turborepo remote cache HTTP protocol (`/v8/artifacts/:hash`).
 * Works against Vercel, self-hosted turborepo-remote-cache, or `vitest-cas serve`
 * (whose batch lookup and lease endpoints it uses when present). Fails open:
 * nothing here throws.
 */
export class TurboRemoteStore implements CacheStore {
  readonly name: string
  private readonly base: string
  private readonly query: string
  private readonly opts: TurboRemoteStoreOptions
  private readonly pool: HttpPool
  private failures = 0
  private disabled = false
  /** Disabled for an auth reason: retrying later in this process is pointless. */
  private authDisabled = false
  /** Writes refused for good (401/403 on PUT, signature rejected, self-check). */
  private writesDisabled = false
  /** Some request got an HTTP response: the remote is reachable. */
  private contacted = false
  /** Aborts every in-flight request once the store disables itself. */
  private readonly inFlight = new AbortController()
  private readonly loggedOnce = new Set<string>()
  private abandoned = 0
  /** undefined: not known yet (the first batch request finds out). */
  private batchSupported: boolean | undefined
  private leasesSupported: boolean | undefined
  private readonly pending = new Map<string, Waiter[]>()
  private batchTimer: NodeJS.Timeout | undefined
  /** When the first key of the batch being collected arrived. */
  private batchStarted: number | undefined
  /** Remote artifacts whose signature verified / did not, in this process. */
  verifiedReads = 0
  badSignatureReads = 0
  private canary: Promise<FetchResult> | undefined
  /** Starts the timeout of a request's signal (see `signal()`); returns its cancel. */
  private readonly timeouts = new WeakMap<AbortSignal, () => { stop(): void; responded(): void }>()
  /** Requests holding a connection slot, and those waiting for one. */
  private active = 0
  private readonly slotQueue: Array<() => void> = []
  private gate: Promise<void> | undefined

  constructor(opts: TurboRemoteStoreOptions) {
    this.opts = opts
    this.base = opts.url.replace(/\/+$/, '')
    this.name = `remote:${this.base}`
    this.pool = new HttpPool(opts.maxConnections ?? 64)
    if (opts.batch === false) this.batchSupported = false
    if (opts.team) {
      const param = opts.team.startsWith('team_') ? 'teamId' : 'slug'
      this.query = `?${param}=${encodeURIComponent(opts.team)}`
    } else {
      this.query = ''
    }
  }

  /**
   * Requests this store gave up on (timed out, or aborted when it disabled itself).
   * Set for the CLI, which exits explicitly after a run with abandoned requests.
   */
  get abandonedRequests(): number {
    return this.abandoned
  }

  /** True once the store gave up (repeated network failures, unreachable, token rejected). */
  get isDisabled(): boolean {
    return this.disabled
  }

  /** True if puts can (still) reach the remote in this process. */
  get writable(): boolean {
    return !this.opts.readOnly && !this.writesDisabled && !this.authDisabled
  }

  /** Connections opened so far (pooled: few per run). */
  get connections(): number {
    return this.pool.connections
  }

  /** Releases pooled sockets. */
  close(): void {
    this.pool.close()
  }

  private log(msg: string): void {
    try {
      this.opts.log?.(`vitest-cas ${this.name}: ${msg}`)
    } catch {}
  }

  private urlFor(key: string): string {
    return `${this.base}/v8/artifacts/${key}${this.query}`
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...extra }
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    return h
  }

  /** Logs `msg` the first time `kind` happens in this process only. */
  private logOnce(kind: string, msg: string): void {
    if (this.loggedOnce.has(kind)) return
    this.loggedOnce.add(kind)
    this.log(msg)
  }

  /**
   * Signal of one request. Its timeout starts in `send`, once the request has one of
   * the pool's connections: with hundreds of lookups queued on a few connections
   * (per-key GETs on a high-latency link), time spent waiting for a connection must
   * not count, or queued requests time out although the remote answers every one.
   */
  private signal(): AbortSignal {
    const ctrl = new AbortController()
    const signal = AbortSignal.any([ctrl.signal, this.inFlight.signal])
    this.timeouts.set(signal, () => {
      const timeout = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
      let t: NodeJS.Timeout | undefined
      const arm = (ms: number) => {
        clearTimeout(t)
        t = setTimeout(() => ctrl.abort(new DOMException(`request timed out after ${ms}ms`, 'TimeoutError')), ms)
        t.unref()
      }
      const short = !this.contacted && Math.min(timeout, this.opts.firstContactTimeoutMs ?? DEFAULT_FIRST_CONTACT_TIMEOUT_MS) < timeout
      arm(short ? Math.min(timeout, this.opts.firstContactTimeoutMs ?? DEFAULT_FIRST_CONTACT_TIMEOUT_MS) : timeout)
      return {
        stop: () => clearTimeout(t),
        // The remote answered: the short first-contact timeout only guards against a
        // remote that never answers; a large body (a batch) gets the full timeout.
        responded: () => {
          this.responded()
          if (short) arm(timeout)
        },
      }
    })
    return signal
  }

  private async send(url: string, method: string, signal: AbortSignal, headers?: Record<string, string>, body?: Uint8Array): Promise<HttpResponse> {
    await this.acquireSlot(signal)
    const timer = this.timeouts.get(signal)?.()
    try {
      return await this.pool.request(url, { method, headers: this.headers(headers), signal, ...(body && { body }), ...(timer && { onResponse: timer.responded }) })
    } finally {
      timer?.stop()
      this.releaseSlot()
    }
  }

  /** Waits until fewer than `maxConnections` requests are in flight (or `signal` aborts). */
  private acquireSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.active < this.pool.maxConnections) {
      this.active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        const i = this.slotQueue.indexOf(go)
        if (i >= 0) this.slotQueue.splice(i, 1)
        reject(signal.reason)
      }
      this.slotQueue.push(go)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private releaseSlot(): void {
    const next = this.slotQueue.shift()
    if (next) next()
    else this.active--
  }

  /** Got an HTTP response (any status). */
  private responded(): void {
    this.contacted = true
  }

  private ok(): void {
    this.failures = 0
  }

  private disable(msg: string): void {
    if (this.disabled) return
    this.disabled = true
    this.log(msg)
    // Requests already in flight would otherwise each wait for their own timeout.
    this.inFlight.abort(new Error('remote cache disabled'))
    for (const [, waiters] of this.pending) for (const w of waiters) w.resolve({ kind: 'error' })
    this.pending.clear()
  }

  private fail(what: string, err: unknown): void {
    // Aborted because the store was disabled meanwhile: already reported.
    if (this.disabled) return
    this.failures++
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.disable(`${what} failed (${msg}); ${this.failures} consecutive failures, remote cache disabled for this process`)
    } else {
      this.log(`${what} failed (${msg})`)
    }
  }

  /** A request threw (network error, timeout, or aborted by `disable`). */
  private failed(what: string, err: unknown, signal: AbortSignal): void {
    if (!signal.aborted) return this.fail(what, err)
    this.abandoned++
    if (!this.contacted) {
      // Never got any response, and this one timed out: the remote is unreachable
      // (packets dropped). More attempts would each cost another timeout.
      const ms = Math.min(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, this.opts.firstContactTimeoutMs ?? DEFAULT_FIRST_CONTACT_TIMEOUT_MS)
      return this.disable(`${what}: no response within ${ms}ms, remote unreachable; remote cache disabled for this process`)
    }
    this.fail(what, err)
  }

  /** 401/403: the token will not start working during this run. */
  private authFailed(method: 'GET' | 'PUT', key: string, status: number): void {
    if (method === 'GET') {
      this.authDisabled = true
      this.disable(`GET ${key}: HTTP ${status} (token rejected); remote cache disabled for this process`)
    } else this.disableWrites(`PUT ${key}: HTTP ${status} (token cannot write); uploads disabled for this process`)
  }

  /** Stops uploads for the rest of the process, with one message. */
  disableWrites(msg: string): void {
    if (this.writesDisabled) return
    this.writesDisabled = true
    this.log(msg)
  }

  /** Checks the tag of a fetched artifact; counts verified and rejected reads. */
  private verified(key: string, body: Uint8Array, tag: string | undefined): FetchResult {
    if (!this.opts.signatureKey) return { kind: 'hit', body }
    if (!tag) {
      this.badSignatureReads++
      this.logOnce('missing-tag', `GET ${key}: missing x-artifact-tag, ignoring artifact (unsigned upload?); further ones are not logged`)
      return { kind: 'bad-signature' }
    }
    if (!verifyTag(this.opts.signatureKey, key, body, tag)) {
      this.badSignatureReads++
      this.logOnce(
        'bad-tag',
        `GET ${key}: invalid x-artifact-tag signature, ignoring artifact (tampered, or written with another VITEST_CAS_SIGNATURE_KEY); further ones are not logged`,
      )
      return { kind: 'bad-signature' }
    }
    this.verifiedReads++
    return { kind: 'hit', body }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const r = await this.fetch(key)
    return r.kind === 'hit' ? r.body : undefined
  }

  /** Reads one artifact (batched with concurrent reads when the server supports it). */
  fetch(key: string): Promise<FetchResult> {
    if (this.disabled || !KEY_RE.test(key)) return Promise.resolve({ kind: 'error' })
    if (this.batchSupported === false) return this.fetchOne(key)
    return new Promise<FetchResult>((resolve) => {
      let list = this.pending.get(key)
      if (!list) this.pending.set(key, (list = []))
      list.push({ resolve })
      if (this.pending.size >= BATCH_MAX_KEYS) return this.flushBatch()
      const now = Date.now()
      this.batchStarted ??= now
      if (this.batchTimer) clearTimeout(this.batchTimer)
      const wait = Math.max(0, Math.min(BATCH_IDLE_MS, this.batchStarted + BATCH_MAX_WAIT_MS - now))
      this.batchTimer = setTimeout(() => this.flushBatch(), wait)
    })
  }

  private flushBatch(): void {
    if (this.batchTimer) clearTimeout(this.batchTimer)
    this.batchTimer = undefined
    this.batchStarted = undefined
    const entries = [...this.pending]
    this.pending.clear()
    for (let i = 0; i < entries.length; i += BATCH_MAX_KEYS) void this.runBatch(entries.slice(i, i + BATCH_MAX_KEYS))
  }

  private async runBatch(entries: Array<[string, Waiter[]]>): Promise<void> {
    const settle = (key: string, waiters: Waiter[], r: FetchResult) => {
      for (const w of waiters) w.resolve(r)
    }
    const fallback = () => {
      for (const [key, waiters] of entries) void this.fetchOne(key).then((r) => settle(key, waiters, r))
    }
    if (this.disabled) return entries.forEach(([k, w]) => settle(k, w, { kind: 'error' }))
    if (this.batchSupported === false) return fallback()
    const keys = entries.map(([k]) => k)
    const signal = this.signal()
    let res: HttpResponse
    try {
      const body = new TextEncoder().encode(JSON.stringify({ keys }))
      res = await this.send(`${this.base}/v8/cas/batch-get${this.query}`, 'POST', signal, { 'Content-Type': 'application/json' }, body)
    } catch (err) {
      this.failed(`batch GET (${keys.length} keys)`, err, signal)
      return entries.forEach(([k, w]) => settle(k, w, { kind: 'error' }))
    }
    this.responded()
    if (res.status === 401 || res.status === 403) {
      this.authFailed('GET', `(batch of ${keys.length})`, res.status)
      return entries.forEach(([k, w]) => settle(k, w, { kind: 'error' }))
    }
    if (res.status >= 500) {
      this.fail(`batch GET (${keys.length} keys)`, new Error(`HTTP ${res.status}`))
      return entries.forEach(([k, w]) => settle(k, w, { kind: 'error' }))
    }
    let blobs: Record<string, { data?: unknown; tag?: unknown }> | undefined
    if (res.status === 200) {
      try {
        const v = JSON.parse(res.body.toString('utf8')) as { blobs?: unknown }
        if (v && typeof v.blobs === 'object' && v.blobs !== null) blobs = v.blobs as typeof blobs
      } catch {}
    }
    if (!blobs) {
      // Not a vitest-cas server (404, 405, ...): per-key requests from now on.
      this.ok()
      this.batchSupported = false
      return fallback()
    }
    this.ok()
    this.batchSupported = true
    for (const [key, waiters] of entries) {
      const b = blobs[key]
      if (!b || typeof b.data !== 'string') settle(key, waiters, { kind: 'miss' })
      else settle(key, waiters, this.verified(key, new Uint8Array(Buffer.from(b.data, 'base64')), typeof b.tag === 'string' ? b.tag : undefined))
    }
  }

  private async fetchOne(key: string): Promise<FetchResult> {
    if (this.disabled) return { kind: 'error' }
    const signal = this.signal()
    try {
      const res = await this.send(this.urlFor(key), 'GET', signal)
      this.responded()
      if (res.status === 404) {
        this.ok()
        return { kind: 'miss' }
      }
      if (res.status < 200 || res.status >= 300) {
        if (res.status >= 500) this.fail(`GET ${key}`, new Error(`HTTP ${res.status}`))
        else if (res.status === 401 || res.status === 403) this.authFailed('GET', key, res.status)
        else {
          this.ok()
          this.log(`GET ${key}: HTTP ${res.status}`)
        }
        return { kind: 'error' }
      }
      this.ok()
      const tag = res.headers['x-artifact-tag']
      return this.verified(key, new Uint8Array(res.body), Array.isArray(tag) ? tag[0] : tag)
    } catch (err) {
      this.failed(`GET ${key}`, err, signal)
      return { kind: 'error' }
    }
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    await this.tryPut(key, data)
  }

  /** Uploads one artifact and says what happened (see `PutOutcome`). */
  async tryPut(key: string, data: Uint8Array): Promise<PutOutcome> {
    if (this.opts.readOnly) return 'readonly'
    if (this.opts.signatureKey) await (this.gate ??= this.writeGate())
    return this.rawPut(key, data)
  }

  private async rawPut(key: string, data: Uint8Array): Promise<PutOutcome> {
    if (this.opts.readOnly) return 'readonly'
    if (this.writesDisabled || this.authDisabled) return 'refused'
    if (this.disabled) return 'unavailable'
    if (!KEY_RE.test(key)) {
      this.log(`PUT: invalid key ${JSON.stringify(key)}, skipped`)
      return 'rejected'
    }
    const signal = this.signal()
    try {
      const extra: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
      if (this.opts.signatureKey) extra['x-artifact-tag'] = artifactTag(this.opts.signatureKey, key, data)
      const res = await this.send(this.urlFor(key), 'PUT', signal, extra, data)
      this.responded()
      if (res.status >= 200 && res.status < 300) {
        this.ok()
        return 'ok'
      }
      if (res.status >= 500) {
        this.fail(`PUT ${key}`, new Error(`HTTP ${res.status}`))
        return 'failed'
      }
      this.ok()
      if (res.status === 403 && errorCode(res) === 'invalid_signature') {
        this.disableWrites(
          `error: PUT ${key}: HTTP 403, the server rejected the x-artifact-tag signature: ` +
            `VITEST_CAS_SIGNATURE_KEY does not match the server's --signature-key; uploads disabled for this process`,
        )
        return 'refused'
      }
      if (res.status === 401 || res.status === 403) {
        this.authFailed('PUT', key, res.status)
        return 'refused'
      }
      this.log(`PUT ${key}: HTTP ${res.status}`)
      return 'rejected'
    } catch (err) {
      this.failed(`PUT ${key}`, err, signal)
      return this.disabled ? 'unavailable' : 'failed'
    }
  }

  /**
   * Starts the signature self-check (one GET of the canary artifact), so that it
   * runs concurrently with lookups. Without it, the first put starts it.
   */
  startSelfCheck(): void {
    if (!this.opts.signatureKey || this.opts.readOnly) return
    this.canary ??= this.fetchOne(SIGNATURE_CANARY_KEY)
  }

  /**
   * Before the first upload with a signature key: if the remote holds artifacts
   * whose signatures do not verify with our key (the canary, or any read in this
   * process) and none that do, our key is probably wrong: uploading would replace
   * correctly signed results that every correctly keyed reader then rejects.
   * Uploads are disabled for the run, with one warning. Otherwise the canary is
   * (re)written when missing or bad, so the next writer can check against it.
   */
  private async writeGate(): Promise<void> {
    this.startSelfCheck()
    const canary = await this.canary!
    const bad = canary.kind === 'bad-signature' || this.badSignatureReads > 0
    if (bad && this.verifiedReads === 0) {
      this.disableWrites(
        'warning: remote artifacts are signed with a different VITEST_CAS_SIGNATURE_KEY than ours (signature self-check); ' +
          'uploads disabled for this process so they cannot replace correctly signed results. If our key is the right one, ' +
          `delete artifact ${SIGNATURE_CANARY_KEY} on the remote`,
      )
      return
    }
    if (canary.kind === 'miss' || canary.kind === 'bad-signature') await this.rawPut(SIGNATURE_CANARY_KEY, CANARY_BODY)
  }

  // ------------------------------------------------------------------ leases

  /** False once the server answered that it has no lease endpoints. */
  get leasesAvailable(): boolean {
    return this.leasesSupported !== false && !this.disabled && !this.opts.readOnly
  }

  private async leaseCall(op: 'claim' | 'renew' | 'release', payload: unknown): Promise<unknown> {
    if (!this.leasesAvailable) return undefined
    const signal = this.signal()
    try {
      const body = new TextEncoder().encode(JSON.stringify(payload))
      const res = await this.send(`${this.base}/v8/cas/leases/${op}${this.query}`, 'POST', signal, { 'Content-Type': 'application/json' }, body)
      this.responded()
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        this.ok()
        this.leasesSupported = false
        this.logOnce('no-leases', 'the remote has no lease endpoints (not vitest-cas serve); remote dedupe disabled')
        return undefined
      }
      if (res.status >= 500) {
        this.fail(`lease ${op}`, new Error(`HTTP ${res.status}`))
        return undefined
      }
      this.ok()
      if (res.status !== 200) {
        this.logOnce(`lease-${res.status}`, `lease ${op}: HTTP ${res.status}; remote dedupe disabled`)
        this.leasesSupported = false
        return undefined
      }
      this.leasesSupported = true
      return JSON.parse(res.body.toString('utf8')) as unknown
    } catch (err) {
      this.failed(`lease ${op}`, err, signal)
      return undefined
    }
  }

  /** Claims leases for `keys` (vitest-cas serve only); undefined when unavailable. */
  async claimLeases(keys: string[], holder: LeaseHolder, ttlMs: number): Promise<LeaseClaim | undefined> {
    const out: LeaseClaim = { granted: [], held: {} }
    for (let i = 0; i < keys.length; i += BATCH_MAX_KEYS) {
      const r = (await this.leaseCall('claim', { keys: keys.slice(i, i + BATCH_MAX_KEYS), holder, ttlMs })) as Partial<LeaseClaim> | undefined
      if (!r || !Array.isArray(r.granted)) return i === 0 ? undefined : out
      out.granted.push(...r.granted.filter((k): k is string => typeof k === 'string'))
      if (r.held && typeof r.held === 'object') Object.assign(out.held, r.held)
    }
    return out
  }

  /** Extends our leases; resolves the keys we no longer hold. */
  async renewLeases(keys: string[], holder: LeaseHolder, ttlMs: number): Promise<string[]> {
    const lost: string[] = []
    for (let i = 0; i < keys.length; i += BATCH_MAX_KEYS) {
      const r = (await this.leaseCall('renew', { keys: keys.slice(i, i + BATCH_MAX_KEYS), holder, ttlMs })) as { lost?: unknown } | undefined
      if (r && Array.isArray(r.lost)) lost.push(...r.lost.filter((k): k is string => typeof k === 'string'))
    }
    return lost
  }

  async releaseLeases(keys: string[], holder: LeaseHolder): Promise<void> {
    for (let i = 0; i < keys.length; i += BATCH_MAX_KEYS) await this.leaseCall('release', { keys: keys.slice(i, i + BATCH_MAX_KEYS), holder })
  }
}

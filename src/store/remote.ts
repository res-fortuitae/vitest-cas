import { createHmac, timingSafeEqual } from 'node:crypto'
import type { CacheStore } from '../types.js'

const KEY_RE = /^[0-9a-f]{64}$/
const MAX_CONSECUTIVE_FAILURES = 3
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_FIRST_CONTACT_TIMEOUT_MS = 3_000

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
  log?: (msg: string) => void
}

/** base64(HMAC-SHA256(signatureKey, key + body)) — the `x-artifact-tag` value. */
export function artifactTag(signatureKey: string, key: string, body: Uint8Array): string {
  return createHmac('sha256', signatureKey).update(key).update(body).digest('base64')
}

/**
 * Client for the Turborepo remote cache HTTP protocol (`/v8/artifacts/:hash`).
 * Works against Vercel, self-hosted turborepo-remote-cache, or `vitest-cas serve`.
 * Fails open: get/put never throw.
 */
export class TurboRemoteStore implements CacheStore {
  readonly name: string
  private readonly base: string
  private readonly query: string
  private readonly opts: TurboRemoteStoreOptions
  private failures = 0
  private disabled = false
  /** Writes refused for good (401/403 on PUT: e.g. a read-only token). */
  private writesDisabled = false
  /** Some request got an HTTP response: the remote is reachable. */
  private contacted = false
  /** Aborts every in-flight request once the store disables itself. */
  private readonly inFlight = new AbortController()
  private readonly loggedOnce = new Set<string>()
  private abandoned = 0

  constructor(opts: TurboRemoteStoreOptions) {
    this.opts = opts
    this.base = opts.url.replace(/\/+$/, '')
    this.name = `remote:${this.base}`
    if (opts.team) {
      const param = opts.team.startsWith('team_') ? 'teamId' : 'slug'
      this.query = `?${param}=${encodeURIComponent(opts.team)}`
    } else {
      this.query = ''
    }
  }

  /**
   * Requests this store gave up on (timed out, or aborted when it disabled itself).
   * Aborting a fetch does not cancel undici's pending connection attempt to an
   * unreachable host, which keeps the process alive until undici's own connect timeout.
   */
  get abandonedRequests(): number {
    return this.abandoned
  }

  /** True once the store gave up after repeated network failures. */
  get isDisabled(): boolean {
    return this.disabled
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

  private signal(): AbortSignal {
    const timeout = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const ms = this.contacted ? timeout : Math.min(timeout, this.opts.firstContactTimeoutMs ?? DEFAULT_FIRST_CONTACT_TIMEOUT_MS)
    return AbortSignal.any([AbortSignal.timeout(ms), this.inFlight.signal])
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
      this.disable(`GET ${key}: HTTP ${status} (token rejected); remote cache disabled for this process`)
    } else if (!this.writesDisabled) {
      this.writesDisabled = true
      this.log(`PUT ${key}: HTTP ${status} (token cannot write); uploads disabled for this process`)
    }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (this.disabled || !KEY_RE.test(key)) return undefined
    const signal = this.signal()
    try {
      const res = await fetch(this.urlFor(key), { method: 'GET', headers: this.headers(), signal })
      this.responded()
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {})
        this.ok()
        return undefined
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (res.status >= 500) this.fail(`GET ${key}`, new Error(`HTTP ${res.status}`))
        else if (res.status === 401 || res.status === 403) this.authFailed('GET', key, res.status)
        else {
          this.ok()
          this.log(`GET ${key}: HTTP ${res.status}`)
        }
        return undefined
      }
      const body = new Uint8Array(await res.arrayBuffer())
      this.ok()
      if (this.opts.signatureKey) {
        const tag = res.headers.get('x-artifact-tag')
        if (!tag) {
          this.logOnce('missing-tag', `GET ${key}: missing x-artifact-tag, ignoring artifact (unsigned upload?); further ones are not logged`)
          return undefined
        }
        const expected = Buffer.from(artifactTag(this.opts.signatureKey, key, body), 'base64')
        const actual = Buffer.from(tag, 'base64')
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
          this.logOnce(
            'bad-tag',
            `GET ${key}: invalid x-artifact-tag signature, ignoring artifact (tampered, or written with another VITEST_CAS_SIGNATURE_KEY); further ones are not logged`,
          )
          return undefined
        }
      }
      return body
    } catch (err) {
      this.failed(`GET ${key}`, err, signal)
      return undefined
    }
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    if (this.opts.readOnly || this.disabled || this.writesDisabled) return
    if (!KEY_RE.test(key)) {
      this.log(`PUT: invalid key ${JSON.stringify(key)}, skipped`)
      return
    }
    const signal = this.signal()
    try {
      const extra: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
      if (this.opts.signatureKey) extra['x-artifact-tag'] = artifactTag(this.opts.signatureKey, key, data)
      const res = await fetch(this.urlFor(key), {
        method: 'PUT',
        headers: this.headers(extra),
        // fetch's BodyInit wants an ArrayBuffer-backed view (not SharedArrayBuffer).
        body: data.buffer instanceof ArrayBuffer ? (data as Uint8Array<ArrayBuffer>) : new Uint8Array(data),
        signal,
      })
      this.responded()
      await res.body?.cancel().catch(() => {})
      if (res.ok) {
        this.ok()
      } else if (res.status >= 500) {
        this.fail(`PUT ${key}`, new Error(`HTTP ${res.status}`))
      } else if (res.status === 401 || res.status === 403) {
        this.ok()
        this.authFailed('PUT', key, res.status)
      } else {
        this.ok()
        this.log(`PUT ${key}: HTTP ${res.status}`)
      }
    } catch (err) {
      this.failed(`PUT ${key}`, err, signal)
    }
  }
}

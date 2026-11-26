import { createHmac, timingSafeEqual } from 'node:crypto'
import type { CacheStore } from '../types.js'

const KEY_RE = /^[0-9a-f]{64}$/
const MAX_CONSECUTIVE_FAILURES = 3

export interface TurboRemoteStoreOptions {
  url: string
  token?: string
  team?: string
  readOnly?: boolean
  signatureKey?: string
  timeoutMs?: number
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

  private signal(): AbortSignal {
    return AbortSignal.timeout(this.opts.timeoutMs ?? 10_000)
  }

  private ok(): void {
    this.failures = 0
  }

  private fail(what: string, err: unknown): void {
    this.failures++
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    if (this.failures >= MAX_CONSECUTIVE_FAILURES && !this.disabled) {
      this.disabled = true
      this.log(`${what} failed (${msg}); ${this.failures} consecutive failures, remote cache disabled for this process`)
    } else if (!this.disabled) {
      this.log(`${what} failed (${msg})`)
    }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (this.disabled || !KEY_RE.test(key)) return undefined
    try {
      const res = await fetch(this.urlFor(key), { method: 'GET', headers: this.headers(), signal: this.signal() })
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {})
        this.ok()
        return undefined
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (res.status >= 500) this.fail(`GET ${key}`, new Error(`HTTP ${res.status}`))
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
          this.log(`GET ${key}: missing x-artifact-tag, ignoring artifact`)
          return undefined
        }
        const expected = Buffer.from(artifactTag(this.opts.signatureKey, key, body), 'base64')
        const actual = Buffer.from(tag, 'base64')
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
          this.log(`GET ${key}: invalid x-artifact-tag signature, ignoring artifact`)
          return undefined
        }
      }
      return body
    } catch (err) {
      this.fail(`GET ${key}`, err)
      return undefined
    }
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    if (this.opts.readOnly || this.disabled) return
    if (!KEY_RE.test(key)) {
      this.log(`PUT: invalid key ${JSON.stringify(key)}, skipped`)
      return
    }
    try {
      const extra: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
      if (this.opts.signatureKey) extra['x-artifact-tag'] = artifactTag(this.opts.signatureKey, key, data)
      const res = await fetch(this.urlFor(key), {
        method: 'PUT',
        headers: this.headers(extra),
        // fetch's BodyInit wants an ArrayBuffer-backed view (not SharedArrayBuffer).
        body: data.buffer instanceof ArrayBuffer ? (data as Uint8Array<ArrayBuffer>) : new Uint8Array(data),
        signal: this.signal(),
      })
      await res.body?.cancel().catch(() => {})
      if (res.ok) {
        this.ok()
      } else if (res.status >= 500) {
        this.fail(`PUT ${key}`, new Error(`HTTP ${res.status}`))
      } else {
        this.ok()
        this.log(`PUT ${key}: HTTP ${res.status}`)
      }
    } catch (err) {
      this.fail(`PUT ${key}`, err)
    }
  }
}

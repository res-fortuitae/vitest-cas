/**
 * Minimal pooled HTTP(S) client for the remote store: keep-alive agents with a
 * bounded number of connections per origin, so a run with hundreds of lookups
 * opens a handful of connections (TLS handshakes and slow starts are paid once,
 * which matters most on lossy, high-latency links). Built on `node:http` /
 * `node:https` agents: Node's global `fetch` cannot be given a connection limit
 * without the `undici` package.
 */
import http from 'node:http'
import https from 'node:https'

export interface HttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

export interface HttpRequestOptions {
  method: string
  headers?: Record<string, string>
  body?: Uint8Array
  signal: AbortSignal
  /** Called when the response headers arrive (before the body). */
  onResponse?: () => void
}

/** Errors on a reused keep-alive socket that the server closed meanwhile: safe to retry once. */
function isStaleSocketError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code
  return code === 'ECONNRESET' || code === 'EPIPE' || (err instanceof Error && err.message === 'socket hang up')
}

export class HttpPool {
  private readonly httpAgent: http.Agent
  private readonly httpsAgent: https.Agent
  /** Sockets ever created (for tests and diagnostics). */
  connections = 0

  constructor(readonly maxConnections = 64) {
    const opts = { keepAlive: true, maxSockets: maxConnections, maxFreeSockets: maxConnections, scheduling: 'lifo' as const }
    this.httpAgent = new http.Agent(opts)
    this.httpsAgent = new https.Agent(opts)
    for (const a of [this.httpAgent, this.httpsAgent]) {
      const create = (a as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection
      ;(a as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection = (...args: unknown[]) => {
        this.connections++
        return create.apply(a, args)
      }
    }
  }

  async request(url: string, opts: HttpRequestOptions): Promise<HttpResponse> {
    try {
      return await this.once(url, opts)
    } catch (err) {
      if (!opts.signal.aborted && (err as { reusedSocket?: boolean }).reusedSocket && isStaleSocketError(err)) {
        return this.once(url, opts)
      }
      throw err
    }
  }

  private once(url: string, opts: HttpRequestOptions): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      const u = new URL(url)
      const mod = u.protocol === 'https:' ? https : http
      const headers: Record<string, string | number> = { ...opts.headers }
      if (opts.body) headers['Content-Length'] = opts.body.byteLength
      let req: http.ClientRequest
      try {
        req = mod.request(u, {
          method: opts.method,
          headers,
          agent: u.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
          signal: opts.signal,
        })
      } catch (err) {
        return reject(err)
      }
      req.on('error', (err) => {
        ;(err as { reusedSocket?: boolean }).reusedSocket = req.reusedSocket
        reject(err)
      })
      req.on('response', (res) => {
        opts.onResponse?.()
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', reject)
        res.on('aborted', () => reject(new Error('response aborted')))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.end(opts.body ? Buffer.from(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength) : undefined)
    })
  }

  /** Closes idle keep-alive sockets (in-flight requests are not affected). */
  close(): void {
    this.httpAgent.destroy()
    this.httpsAgent.destroy()
  }
}

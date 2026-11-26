import { timingSafeEqual } from 'node:crypto'
import { readFile, stat, unlink } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname } from 'node:path'
import { atomicWrite, isValidKey, LocalStore } from './store/local.js'

export interface CasServerOptions {
  /** LocalStore directory backing the server. */
  dir: string
  /** If set (or readOnlyToken is set), requests must carry `Authorization: Bearer <token>`. */
  token?: string
  /** Token allowed to GET/HEAD only; PUT with it gets 403. */
  readOnlyToken?: string
  /** Max artifact size in bytes (default 50 MiB) → 413. */
  maxBodyBytes?: number
}

const DEFAULT_MAX_BODY = 50 * 1024 * 1024
const ARTIFACT_RE = /^\/v8\/artifacts\/([^/]+)$/

function tokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headOnly = false): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(headOnly ? undefined : text)
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string, headOnly = false): void {
  sendJson(res, status, { error: { code, message } }, headOnly)
}

type Access = 'none' | 'read' | 'write'

function access(req: http.IncomingMessage, opts: CasServerOptions): Access {
  if (!opts.token && !opts.readOnlyToken) return 'write'
  const header = req.headers.authorization ?? ''
  const m = /^Bearer\s+(.+)$/i.exec(header)
  if (!m) return 'none'
  const given = m[1]!.trim()
  if (opts.token && tokenEquals(given, opts.token)) return 'write'
  if (opts.readOnlyToken && tokenEquals(given, opts.readOnlyToken)) return 'read'
  return 'none'
}

/** Reads the request body; resolves undefined (after sending 413) if it exceeds `limit`. */
function readBody(req: http.IncomingMessage, res: http.ServerResponse, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    const tooLarge = () => {
      res.setHeader('Connection', 'close')
      sendError(res, 413, 'payload_too_large', `artifact exceeds ${limit} bytes`)
      res.on('finish', () => req.destroy())
      resolve(undefined)
    }
    if (Number.isFinite(declared) && declared > limit) return tooLarge()
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        chunks.length = 0
        tooLarge()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

async function readTag(blobPath: string): Promise<string | undefined> {
  try {
    const tag = (await readFile(blobPath + '.tag', 'utf8')).trim()
    return tag || undefined
  } catch {
    return undefined
  }
}

/**
 * Turborepo-remote-cache-compatible HTTP server backed by a LocalStore. Run it on a
 * LAN box / VM so several machines share test results.
 *
 * Routes: GET /v8/artifacts/status, GET|HEAD|PUT /v8/artifacts/:hash,
 * POST /v8/artifacts/events (accepted and ignored).
 */
export function createCasServer(opts: CasServerOptions): http.Server {
  const store = new LocalStore(opts.dir)
  const limit = opts.maxBodyBytes ?? DEFAULT_MAX_BODY

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET'
    const head = method === 'HEAD'
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname

    if (!pathname.startsWith('/v8/')) return sendError(res, 404, 'not_found', 'not found', head)

    const acc = access(req, opts)
    if (acc === 'none') return sendError(res, 401, 'unauthorized', 'missing or invalid token', head)

    if (pathname === '/v8/artifacts/status') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'method_not_allowed', 'method not allowed', head)
      return sendJson(res, 200, { status: 'enabled' }, head)
    }
    if (pathname === '/v8/artifacts/events') {
      if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', 'method not allowed', head)
      req.resume()
      return sendJson(res, 200, {})
    }

    const m = ARTIFACT_RE.exec(pathname)
    if (!m) return sendError(res, 404, 'not_found', 'not found', head)
    let hash: string
    try {
      hash = decodeURIComponent(m[1]!)
    } catch {
      hash = ''
    }
    if (!isValidKey(hash)) return sendError(res, 400, 'bad_request', 'invalid artifact hash', head)
    const blobPath = store.pathFor(hash)

    if (method === 'GET' || method === 'HEAD') {
      if (head) {
        let size: number
        try {
          const s = await stat(blobPath)
          if (!s.isFile()) throw new Error('not a file')
          size = s.size
        } catch {
          return sendError(res, 404, 'not_found', 'artifact not found', true)
        }
        const tag = await readTag(blobPath)
        const headers: Record<string, string | number> = { 'Content-Type': 'application/octet-stream', 'Content-Length': size }
        if (tag) headers['x-artifact-tag'] = tag
        res.writeHead(200, headers)
        return void res.end()
      }
      const data = await store.get(hash)
      if (!data) return sendError(res, 404, 'not_found', 'artifact not found')
      const tag = await readTag(blobPath)
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': data.byteLength,
      }
      if (tag) headers['x-artifact-tag'] = tag
      res.writeHead(200, headers)
      return void res.end(data)
    }

    if (method === 'PUT') {
      if (acc !== 'write') {
        req.resume()
        return sendError(res, 403, 'forbidden', 'token is read-only')
      }
      const body = await readBody(req, res, limit)
      if (!body) return
      const tagHeader = req.headers['x-artifact-tag']
      const tag = (Array.isArray(tagHeader) ? tagHeader[0] : tagHeader)?.trim()
      await store.put(hash, body)
      if (tag) await atomicWrite(dirname(blobPath), blobPath + '.tag', tag)
      else await unlink(blobPath + '.tag').catch(() => {})
      return sendJson(res, 202, { urls: [`/v8/artifacts/${hash}`] })
    }

    req.resume()
    res.setHeader('Allow', 'GET, HEAD, PUT')
    return sendError(res, 405, 'method_not_allowed', 'method not allowed', head)
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) sendError(res, 500, 'internal_error', err instanceof Error ? err.message : String(err))
      else res.destroy()
    })
  })
}

/**
 * Starts a CAS server. `port: 0` picks a free port. `host` defaults to 127.0.0.1
 * (pass "0.0.0.0" / "::" to serve a LAN). The returned url always uses a connectable host.
 */
export async function startCasServer(
  opts: CasServerOptions & { port: number; host?: string },
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createCasServer(opts)
  const host = opts.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(opts.port, host, () => {
      server.off('error', onError)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  let urlHost = addr.address
  if (urlHost === '0.0.0.0') urlHost = '127.0.0.1'
  else if (urlHost === '::') urlHost = '[::1]'
  else if (urlHost.includes(':')) urlHost = `[${urlHost}]`
  const url = `http://${urlHost}:${addr.port}`
  let closing: Promise<void> | undefined
  return {
    url,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      return closing
    },
  }
}

import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCasServer, startCasServer } from './support/server.js'

const k = (s: string) => createHash('sha256').update(s).digest('hex')

let dir: string
let server: Awaited<ReturnType<typeof startCasServer>>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vitest-cas-server-'))
})
afterEach(async () => {
  await server?.close()
  await rm(dir, { recursive: true, force: true })
})

/** Raw request so we can send paths fetch would normalize. */
function raw(url: string, method: string, path: string, headers: Record<string, string> = {}, body?: Buffer) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(url + path, { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('CAS server', () => {
  it('status endpoint', async () => {
    server = await startCasServer({ dir, port: 0 })
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const res = await fetch(`${server.url}/v8/artifacts/status`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'enabled', vitestCas: { batchGet: true, leases: true, signatureRequired: false } })
  })

  it('PUT/GET/HEAD round trip preserving x-artifact-tag', async () => {
    server = await startCasServer({ dir, port: 0 })
    const url = `${server.url}/v8/artifacts/${k('a')}?slug=team`
    expect((await fetch(url)).status).toBe(404)
    expect((await fetch(url, { method: 'HEAD' })).status).toBe(404)

    const put = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-artifact-tag': 'dGFn' },
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(put.status).toBe(202)
    expect(await put.json()).toEqual({ urls: [`/v8/artifacts/${k('a')}`] })

    const get = await fetch(url)
    expect(get.status).toBe(200)
    expect(get.headers.get('x-artifact-tag')).toBe('dGFn')
    expect(get.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))

    const head = await fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('4')
    expect(head.headers.get('x-artifact-tag')).toBe('dGFn')

    // re-PUT without tag drops the stale tag
    await fetch(url, { method: 'PUT', body: new Uint8Array([9]) })
    const get2 = await fetch(url)
    expect(get2.headers.get('x-artifact-tag')).toBeNull()
    expect(new Uint8Array(await get2.arrayBuffer())).toEqual(new Uint8Array([9]))
  })

  it('400 on invalid hashes (no path traversal)', async () => {
    server = await startCasServer({ dir, port: 0 })
    for (const p of [
      '/v8/artifacts/abc',
      `/v8/artifacts/${k('a').toUpperCase()}`,
      '/v8/artifacts/..%2F..%2Fetc%2Fpasswd',
      `/v8/artifacts/%2e%2e%2f${k('a').slice(6)}`,
    ]) {
      expect((await raw(server.url, 'GET', p)).status).toBe(400)
      expect((await raw(server.url, 'PUT', p, {}, Buffer.from('x'))).status).toBe(400)
    }
    expect((await raw(server.url, 'GET', '/v8/artifacts/a/b')).status).toBe(404)
    expect((await raw(server.url, 'GET', '/../../etc/passwd')).status).toBe(404)
    expect(await readdir(dir)).toEqual([])
  })

  it('401 / 403 token checks', async () => {
    server = await startCasServer({ dir, port: 0, token: 'rw', readOnlyToken: 'ro' })
    const url = `${server.url}/v8/artifacts/${k('t')}`
    expect((await fetch(`${server.url}/v8/artifacts/status`)).status).toBe(401)
    expect((await fetch(url)).status).toBe(401)
    expect((await fetch(url, { headers: { authorization: 'Bearer bad' } })).status).toBe(401)
    expect((await fetch(url, { method: 'PUT', body: 'x' })).status).toBe(401)
    expect((await fetch(url, { method: 'PUT', body: 'x', headers: { authorization: 'Bearer ro' } })).status).toBe(403)
    expect((await fetch(url, { method: 'PUT', body: 'x', headers: { authorization: 'Bearer rw' } })).status).toBe(202)
    expect((await fetch(url, { headers: { authorization: 'Bearer ro' } })).status).toBe(200)
    expect((await fetch(url, { method: 'HEAD', headers: { authorization: 'Bearer ro' } })).status).toBe(200)
    expect((await fetch(`${server.url}/v8/artifacts/status`, { headers: { authorization: 'Bearer ro' } })).status).toBe(200)
  })

  it('413 when the body exceeds the limit (declared and streamed)', async () => {
    const s = createCasServer({ dir, maxBodyBytes: 10 })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const port = (s.address() as { port: number }).port
    server = { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { s.close(() => r()); s.closeAllConnections() }) }
    const url = `${server.url}/v8/artifacts/${k('big')}`
    expect((await fetch(url, { method: 'PUT', body: new Uint8Array(11) })).status).toBe(413)
    // chunked (no content-length)
    const chunked = await raw(server.url, 'PUT', `/v8/artifacts/${k('big')}`, { 'transfer-encoding': 'chunked' }, Buffer.alloc(100))
    expect(chunked.status).toBe(413)
    expect((await fetch(url)).status).toBe(404)
    expect((await fetch(url, { method: 'PUT', body: new Uint8Array(10) })).status).toBe(202)
  })

  it('405 for unsupported methods; 404 for unknown routes', async () => {
    server = await startCasServer({ dir, port: 0 })
    expect((await fetch(`${server.url}/v8/artifacts/${k('a')}`, { method: 'DELETE' })).status).toBe(405)
    expect((await fetch(`${server.url}/nope`)).status).toBe(404)
    expect((await fetch(`${server.url}/v8/artifacts/events`, { method: 'POST', body: '[]' })).status).toBe(200)
  })

  it('handles concurrent PUTs of the same key', async () => {
    server = await startCasServer({ dir, port: 0 })
    const url = `${server.url}/v8/artifacts/${k('c')}`
    const results = await Promise.all(Array.from({ length: 20 }, () => fetch(url, { method: 'PUT', body: 'same' })))
    expect(results.every((r) => r.status === 202)).toBe(true)
    expect(await (await fetch(url)).text()).toBe('same')
  })

  it('close() is idempotent and frees the port', async () => {
    server = await startCasServer({ dir, port: 0 })
    await fetch(`${server.url}/v8/artifacts/status`) // leave a keep-alive connection
    await server.close()
    await server.close()
    await expect(fetch(`${server.url}/v8/artifacts/status`)).rejects.toThrow()
  })
})

/**
 * The same HTTP behaviour from every deployment: Node with each storage layer, and
 * the Cloudflare Worker (in workerd) with R2 and with Durable Object storage.
 */
import * as KeyValueStore from 'effect/persistence/KeyValueStore'
import * as Layer from 'effect/Layer'
import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BlobStore } from '../src/server/BlobStore.js'
import { startCasServer } from './support/server.js'
import { startWorker } from './support/worker.js'

const k = (s: string) => createHash('sha256').update(s).digest('hex')
const TOKENS = { token: 'rw', readOnlyToken: 'ro' }
type Host = { url: string; close(): Promise<void> }
type Settings = { token?: string; readOnlyToken?: string; signatureKey?: string }

let dir: string
beforeAll(async () => void (dir = await mkdtemp(join(tmpdir(), 'vitest-cas-contract-'))))
afterAll(() => rm(dir, { recursive: true, force: true }))

const node = (blobs?: Layer.Layer<BlobStore>) => (s: Settings) =>
  startCasServer({ dir: join(dir, Math.random().toString(36).slice(2)), port: 0, ...s, ...(blobs && { blobs }) })
const worker = (r2: boolean) => (s: Settings) =>
  startWorker({
    r2,
    vars: {
      ...(s.token && { VITEST_CAS_SERVER_TOKEN: s.token }),
      ...(s.readOnlyToken && { VITEST_CAS_SERVER_READONLY_TOKEN: s.readOnlyToken }),
      ...(s.signatureKey && { VITEST_CAS_SIGNATURE_KEY: s.signatureKey }),
    },
  })

describe.each<[string, (s: Settings) => Promise<Host>]>([
  ['node, files', node()],
  ['node, memory', node(BlobStore.layerMemory)],
  ['node, key-value store', node(BlobStore.layerKeyValueStore.pipe(Layer.provide(KeyValueStore.layerMemory)))],
  ['worker, R2', worker(true)],
  ['worker, Durable Object', worker(false)],
])('%s', (_name, start) => {
  let host: Host
  const call = (method: string, path: string, opts: { token?: string | null; body?: BodyInit; headers?: Record<string, string> } = {}) =>
    fetch(host.url + path, {
      method,
      headers: { ...(opts.token !== null && { authorization: `Bearer ${opts.token ?? 'rw'}` }), ...opts.headers },
      ...(opts.body !== undefined && { body: opts.body }),
    })
  const post = async (path: string, body: unknown, token?: string) => {
    const r = await call('POST', path, { body: JSON.stringify(body), ...(token && { token }) })
    return { status: r.status, body: (await r.json()) as any }
  }
  beforeAll(async () => void (host = await start(TOKENS)), 60_000)
  afterAll(() => host?.close())

  it('reports its capabilities', async () => {
    const r = await call('GET', '/v8/artifacts/status')
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ status: 'enabled', vitestCas: { batchGet: true, leases: true, signatureRequired: false } })
  })

  it('checks tokens', async () => {
    const path = `/v8/artifacts/${k('auth')}`
    expect((await call('GET', '/v8/artifacts/status', { token: null })).status).toBe(401)
    expect((await call('GET', path, { token: 'bad' })).status).toBe(401)
    expect((await call('PUT', path, { token: 'ro', body: 'x' })).status).toBe(403)
    expect((await call('PUT', path, { body: 'x' })).status).toBe(202)
    expect((await call('GET', path, { token: 'ro' })).status).toBe(200)
  })

  it('stores, replaces and describes an artifact', async () => {
    const path = `/v8/artifacts/${k('a')}?teamId=t`
    expect((await call('GET', path)).status).toBe(404)
    expect((await call('HEAD', path)).status).toBe(404)
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 31) % 256)
    const put = await call('PUT', path, { body: bytes, headers: { 'x-artifact-tag': 'dGFn' } })
    expect([put.status, await put.json()]).toEqual([202, { urls: [`/v8/artifacts/${k('a')}`] }])
    const get = await call('GET', path)
    expect(get.headers.get('x-artifact-tag')).toBe('dGFn')
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes)
    const head = await call('HEAD', path)
    expect([head.status, head.headers.get('content-length'), head.headers.get('x-artifact-tag')]).toEqual([200, '100000', 'dGFn'])
    // Replaced without a tag: the old signature must not stay.
    expect((await call('PUT', path, { body: '' })).status).toBe(202)
    const empty = await call('GET', path)
    expect([empty.status, empty.headers.get('x-artifact-tag'), await empty.text()]).toEqual([200, null, ''])
  })

  it('answers batch lookups with what it has', async () => {
    const keys = Array.from({ length: 40 }, (_, i) => k(`batch-${i}`))
    await Promise.all(keys.slice(0, 30).map((key, i) => call('PUT', `/v8/artifacts/${key}`, { body: `v${i}`, headers: i ? {} : { 'x-artifact-tag': 'dA==' } })))
    const r = await post('/v8/cas/batch-get', { keys })
    expect(r.status).toBe(200)
    expect(Object.keys(r.body.blobs).sort()).toEqual(keys.slice(0, 30).sort())
    expect(r.body.blobs[keys[0]!]).toEqual({ data: Buffer.from('v0').toString('base64'), tag: 'dA==' })
    expect(r.body.blobs[keys[1]!]).toEqual({ data: Buffer.from('v1').toString('base64') })
  })

  it('rejects malformed requests', async () => {
    for (const p of ['/v8/artifacts/abc', '/v8/artifacts/..%2F..%2Fetc', '/v8/artifacts/%']) expect((await call('GET', p)).status).toBe(400)
    expect((await post('/v8/cas/batch-get', { keys: ['nope'] })).status).toBe(400)
    expect((await post('/v8/cas/batch-get', [])).status).toBe(400)
    expect((await post('/v8/cas/leases/claim', { keys: [k('l')] })).body.error).toEqual({ code: 'bad_request', message: 'holder.id is required' })
    expect((await call('DELETE', `/v8/artifacts/${k('a')}`)).status).toBe(405)
    expect((await call('GET', '/v8/nope')).status).toBe(404)
    expect((await call('GET', '/')).status).toBe(404)
    expect((await call('POST', '/v8/artifacts/events', { body: '[]' })).status).toBe(200)
  })

  it('grants a lease to one holder at a time', async () => {
    const [a, b] = [{ id: 'a', host: 'ha', pid: 1 }, { id: 'b', host: 'hb', pid: 2 }]
    const keys = [k('lease-1'), k('lease-2')]
    const both = await Promise.all([a, b].map((holder) => post('/v8/cas/leases/claim', { keys, holder, ttlMs: 60_000 })))
    expect(both.map((r) => r.body.granted.length).sort()).toEqual([0, 2])
    const [winner, loser] = both[0]!.body.granted.length ? [a, b] : [b, a]
    const held = both.find((r) => !r.body.granted.length)!.body.held[keys[0]!]
    expect(held).toMatchObject({ host: winner.host, pid: winner.pid })
    expect((await post('/v8/cas/leases/renew', { keys, holder: loser })).body).toEqual({ renewed: [], lost: keys })
    expect((await post('/v8/cas/leases/renew', { keys, holder: winner })).body).toEqual({ renewed: keys, lost: [] })
    expect((await post('/v8/cas/leases/release', { keys, holder: winner })).body).toEqual({ released: 2 })
    expect((await post('/v8/cas/leases/claim', { keys, holder: loser })).body.granted).toEqual(keys)
    expect((await post('/v8/cas/leases/claim', { keys, holder: loser }, 'ro')).status).toBe(403)
  })

  it('frees a lease when its time is up', async () => {
    const keys = [k('expiring')]
    await post('/v8/cas/leases/claim', { keys, holder: { id: 'dead' }, ttlMs: 1000 })
    expect((await post('/v8/cas/leases/claim', { keys, holder: { id: 'next' } })).body.granted).toEqual([])
    await new Promise((r) => setTimeout(r, 1100))
    expect((await post('/v8/cas/leases/claim', { keys, holder: { id: 'next' } })).body.granted).toEqual(keys)
  })

  it('takes a 5 MB artifact and refuses one over 50 MiB', async () => {
    const path = `/v8/artifacts/${k('large')}`
    const body = new Uint8Array(5_000_000).fill(7)
    expect((await call('PUT', path, { body })).status).toBe(202)
    expect(Buffer.from(await (await call('GET', path)).arrayBuffer()).equals(body)).toBe(true)
    const over = await call('PUT', path, { body: new Uint8Array(50 * 1024 * 1024 + 1) }).catch(() => undefined)
    if (over) expect(over.status).toBe(413) // or the connection was closed while still sending
    expect((await call('HEAD', path)).headers.get('content-length')).toBe('5000000')
  })

  it('verifies signatures when it has the key', async () => {
    const signed = await start({ ...TOKENS, signatureKey: 's' })
    try {
      const key = k('signed')
      const put = (tag?: string) =>
        fetch(`${signed.url}/v8/artifacts/${key}`, { method: 'PUT', body: 'data', headers: { authorization: 'Bearer rw', ...(tag && { 'x-artifact-tag': tag }) } })
      const tagWith = (secret: string) => createHmac('sha256', secret).update(key).update('data').digest('base64')
      expect(((await (await put()).json()) as any).error.code).toBe('invalid_signature')
      expect((await put(tagWith('other'))).status).toBe(403)
      expect((await put('not base64!')).status).toBe(403)
      expect((await put(tagWith('s'))).status).toBe(202)
    } finally {
      await signed.close()
    }
  }, 60_000)
})

describe('worker', () => {
  it('refuses to serve without a token unless told to', async () => {
    const open = await startWorker({ r2: false })
    const r = await fetch(`${open.url}/v8/artifacts/status`)
    expect(r.status).toBe(500)
    expect(((await r.json()) as any).error).toMatchObject({ code: 'misconfigured', message: expect.stringContaining('VITEST_CAS_SERVER_TOKEN') })
    await open.close()
    const anonymous = await startWorker({ r2: false, vars: { VITEST_CAS_ALLOW_ANONYMOUS: '1' } })
    expect((await fetch(`${anonymous.url}/v8/artifacts/status`)).status).toBe(200)
    await anonymous.close()
  }, 60_000)
})

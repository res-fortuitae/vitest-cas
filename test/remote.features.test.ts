/**
 * Remote store features: pooled connections, batch lookups (with fallback for
 * third-party servers), server-side signature verification, the writer's
 * signature self-check, leases, and the offline upload queue.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeManifest, encodeJson } from '../src/records.js'
import { createCasServer, startCasServer } from './support/server.js'
import { makeLeaseTable } from '../src/server/Leases.js'
import { artifactTag, flushPending, LocalStore, PendingQueue, SIGNATURE_CANARY_KEY, TurboRemoteStore } from './support/stores.js'

const k = (s: string) => createHash('sha256').update(s).digest('hex')
const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined)

let dir: string
const cleanups: Array<() => Promise<void>> = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vitest-cas-remote-features-'))
})
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  await rm(dir, { recursive: true, force: true })
})

/** A server with request/connection counters (a real CAS server unless `handler` is given). */
async function counted(opts: { handler?: http.RequestListener; cas?: Parameters<typeof createCasServer>[0] } = {}) {
  const server = opts.handler ? http.createServer(opts.handler) : createCasServer(opts.cas ?? { dir })
  const stats = { connections: 0, requests: [] as string[] }
  server.on('connection', () => stats.connections++)
  server.on('request', (req: http.IncomingMessage) => stats.requests.push(`${req.method} ${req.url?.split('?')[0]}`))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r())
        server.closeAllConnections()
      }),
  )
  return { url, stats }
}

describe('connection pooling', () => {
  it('many concurrent requests share at most maxConnections keep-alive connections', async () => {
    const s = await counted({
      handler: (_req, res) => {
        setTimeout(() => {
          res.statusCode = 404
          res.end()
        }, 10)
      },
    })
    const r = new TurboRemoteStore({ url: s.url, batch: false, maxConnections: 4 })
    await Promise.all(Array.from({ length: 60 }, (_, i) => r.get(k(`p${i}`))))
    await Promise.all(Array.from({ length: 20 }, (_, i) => r.get(k(`q${i}`))))
    expect(s.stats.requests).toHaveLength(80)
    expect(s.stats.connections).toBeLessThanOrEqual(4)
    expect(r.connections).toBeLessThanOrEqual(4)
    r.close()
  })
})

describe('request timeouts', () => {
  it('time spent waiting for a pooled connection does not count toward the timeout', async () => {
    // 40 per-key GETs, 2 connections, 60 ms per answer: the last one is answered after
    // ~1.2 s, far past the 400 ms timeout counted from when it was issued.
    const s = await counted({
      handler: (_req, res) => {
        setTimeout(() => {
          res.statusCode = 404
          res.end()
        }, 60)
      },
    })
    const logs: string[] = []
    const r = new TurboRemoteStore({ url: s.url, batch: false, maxConnections: 2, timeoutMs: 400, firstContactTimeoutMs: 400, log: (m) => logs.push(m) })
    const got = await Promise.all(Array.from({ length: 40 }, (_, i) => r.fetch(k(`slow${i}`))))
    expect(got.map((g) => g.kind)).toEqual(Array(40).fill('miss'))
    expect(r.isDisabled).toBe(false)
    expect(r.abandonedRequests).toBe(0)
    expect(logs).toEqual([])
    expect(s.stats.connections).toBeLessThanOrEqual(2)
    r.close()
  })
})

describe('WAN latency, per-key path', () => {
  it('a delaying proxy in front of serve: 200 queued per-key GETs on 4 connections all hit', async () => {
    const server = await startCasServer({ dir: join(dir, 'server'), port: 0 })
    cleanups.push(() => server.close())
    const up = new URL(server.url)
    // every response held 50 ms (one round trip): the last GET is answered after ~2.5 s
    const proxy = await counted({
      handler: (req, res) => {
        const u = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
          setTimeout(() => {
            res.writeHead(ur.statusCode ?? 502, ur.headers)
            ur.pipe(res)
          }, 50)
        })
        req.pipe(u)
      },
    })
    const keys = Array.from({ length: 200 }, (_, i) => k(`wan${i}`))
    const writer = new TurboRemoteStore({ url: server.url })
    await Promise.all(keys.map((key) => writer.put(key, bytes(key))))
    const r = new TurboRemoteStore({ url: proxy.url, batch: false, maxConnections: 4, timeoutMs: 1000, firstContactTimeoutMs: 1000, log: () => {} })
    const got = await Promise.all(keys.map((key) => r.get(key)))
    expect(got.filter(Boolean)).toHaveLength(200)
    expect(r.isDisabled).toBe(false)
    writer.close()
    r.close()
  })
})

describe('first-contact timeout', () => {
  it('applies until the response starts, not to a slow body (a large batch on a high-latency link)', async () => {
    // Headers at once, the body trickles in over ~600 ms: past the 300 ms first-contact
    // timeout, well within the full one.
    const s = await counted({
      handler: (req, res) => {
        req.resume()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"blobs":{')
        setTimeout(() => res.end(`"${k('big')}":{"data":"${Buffer.from('payload').toString('base64')}"}}}`), 600)
      },
    })
    const logs: string[] = []
    const r = new TurboRemoteStore({ url: s.url, timeoutMs: 5000, firstContactTimeoutMs: 300, log: (m) => logs.push(m) })
    expect(text(await r.get(k('big')))).toBe('payload')
    expect(r.isDisabled).toBe(false)
    expect(logs).toEqual([])
  })

  it('still gives up quickly on a remote that never answers', async () => {
    const s = await counted({ handler: () => {} })
    const logs: string[] = []
    const r = new TurboRemoteStore({ url: s.url, timeoutMs: 5000, firstContactTimeoutMs: 200, log: (m) => logs.push(m) })
    const t0 = Date.now()
    expect(await r.get(k('x'))).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.isDisabled).toBe(true)
  })
})

describe('batch lookups', () => {
  it('coalesces concurrent reads into batch requests of at most 256 keys', async () => {
    const s = await counted()
    const writer = new TurboRemoteStore({ url: s.url })
    for (let i = 0; i < 300; i += 3) await writer.put(k(`b${i}`), bytes(`v${i}`))
    s.stats.requests.length = 0
    const r = new TurboRemoteStore({ url: s.url })
    const got = await Promise.all(Array.from({ length: 300 }, (_, i) => r.get(k(`b${i}`))))
    got.forEach((g, i) => expect(text(g)).toBe(i % 3 === 0 ? `v${i}` : undefined))
    expect(s.stats.requests).toEqual(['POST /v8/cas/batch-get', 'POST /v8/cas/batch-get'])
  })

  it('keys that trickle in share batches, each held open for up to 20 ms', async () => {
    const s = await counted()
    const r = new TurboRemoteStore({ url: s.url })
    const gets: Promise<unknown>[] = []
    const started = performance.now()
    for (let i = 0; i < 30; i++) {
      gets.push(r.get(k(`t${i}`)))
      await new Promise((res) => setTimeout(res, 0.5))
    }
    // How long the 30 timers take depends on the machine.
    const windows = Math.ceil((performance.now() - started) / 20)
    await Promise.all(gets)
    expect(s.stats.requests.length).toBeLessThanOrEqual(windows + 1)
  })

  it('verifies signatures of batched artifacts', async () => {
    const s = await counted()
    await new TurboRemoteStore({ url: s.url, signatureKey: 'good' }).put(k('signed'), bytes('ok'))
    // (a writer with another key would refuse to upload after its self-check: plant it)
    const store = new LocalStore(dir)
    await store.put(k('forged'), bytes('evil'))
    await writeFile(store.pathFor(k('forged')) + '.tag', artifactTag('evil', k('forged'), bytes('evil')))
    await new TurboRemoteStore({ url: s.url }).put(k('unsigned'), bytes('plain'))
    const logs: string[] = []
    const r = new TurboRemoteStore({ url: s.url, signatureKey: 'good', log: (m) => logs.push(m) })
    const [a, b, c] = await Promise.all([r.get(k('signed')), r.get(k('forged')), r.get(k('unsigned'))])
    expect([text(a), b, c]).toEqual(['ok', undefined, undefined])
    expect(r.verifiedReads).toBe(1)
    expect(r.badSignatureReads).toBe(2)
    expect(logs.some((l) => l.includes('invalid x-artifact-tag signature'))).toBe(true)
  })

  it('falls back to per-key GETs (once detected) on a remote without the batch endpoint', async () => {
    const s = await counted({
      handler: (req, res) => {
        if (req.method === 'GET' && req.url === `/v8/artifacts/${k('x')}`) return void res.end('x!')
        res.statusCode = 404
        res.end()
      },
    })
    const r = new TurboRemoteStore({ url: s.url })
    const [x, y] = await Promise.all([r.get(k('x')), r.get(k('y'))])
    expect([text(x), y]).toEqual(['x!', undefined])
    expect(text(await r.get(k('x')))).toBe('x!')
    expect(s.stats.requests.filter((q) => q.startsWith('POST'))).toHaveLength(1)
    expect(s.stats.requests.filter((q) => q.startsWith('GET'))).toHaveLength(3)
  })

  it('serve --no-extensions behaves like a plain Turborepo remote: per-key GETs, no leases', async () => {
    const s = await counted({ cas: { dir, extensions: false } })
    const writer = new TurboRemoteStore({ url: s.url })
    await writer.put(k('x'), bytes('x!'))
    s.stats.requests.length = 0
    const r = new TurboRemoteStore({ url: s.url, log: () => {} })
    const [x, y] = await Promise.all([r.get(k('x')), r.get(k('y'))])
    expect([text(x), y]).toEqual(['x!', undefined])
    expect(await r.claimLeases([k('1')], { id: 'a', host: 'h', pid: 1 }, 60_000)).toBeUndefined()
    expect(s.stats.requests.filter((q) => q.startsWith('POST /v8/cas/batch-get'))).toHaveLength(1)
    expect(s.stats.requests.filter((q) => q.startsWith('GET /v8/artifacts/'))).toHaveLength(2)
    const status = await fetch(`${s.url}/v8/artifacts/status`).then((res) => res.json())
    expect(status).toEqual({ status: 'enabled' })
  })
})

describe('server-side signature verification', () => {
  it('--signature-key: PUTs without a valid tag get 403 invalid_signature; valid ones are stored', async () => {
    const server = await startCasServer({ dir, port: 0, signatureKey: 'k1' })
    cleanups.push(() => server.close())
    const put = (headers: Record<string, string>) =>
      fetch(`${server.url}/v8/artifacts/${k('s')}`, { method: 'PUT', headers, body: 'data' })
    const missing = await put({})
    expect(missing.status).toBe(403)
    expect((await missing.json()).error).toMatchObject({ code: 'invalid_signature', message: expect.stringContaining('x-artifact-tag is required') })
    const wrong = await put({ 'x-artifact-tag': artifactTag('k2', k('s'), bytes('data')) })
    expect(wrong.status).toBe(403)
    expect((await wrong.json()).error.message).toContain('does not verify')
    expect(await new LocalStore(dir).get(k('s'))).toBeUndefined()
    const good = await put({ 'x-artifact-tag': artifactTag('k1', k('s'), bytes('data')) })
    expect(good.status).toBe(202)
    expect(text(await new LocalStore(dir).get(k('s')))).toBe('data')
  })

  it('a client with the wrong key logs one clear error and stops uploading', async () => {
    const s = await counted({ cas: { dir, signatureKey: 'right' } })
    const logs: string[] = []
    const r = new TurboRemoteStore({ url: s.url, signatureKey: 'wrong', log: (m) => logs.push(m) })
    const outcomes = []
    for (let i = 0; i < 4; i++) outcomes.push(await r.tryPut(k(`w${i}`), bytes('x')))
    expect(outcomes).toEqual(['refused', 'refused', 'refused', 'refused'])
    const errors = logs.filter((l) => l.includes('rejected the x-artifact-tag signature'))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("does not match the server's --signature-key")
    // canary read + canary put (rejected) + nothing else
    expect(s.stats.requests.filter((q) => q.startsWith('PUT'))).toHaveLength(1)
    expect(await new LocalStore(dir).stats()).toEqual({ blobs: 0, bytes: 0 })
  })
})

describe('writer signature self-check', () => {
  it('artifacts signed with another key and none with ours: uploads are disabled, results not replaced', async () => {
    const s = await counted()
    const ci = new TurboRemoteStore({ url: s.url, signatureKey: 'ci' })
    await ci.put(k('result'), bytes('good'))
    const logs: string[] = []
    const dev = new TurboRemoteStore({ url: s.url, signatureKey: 'typo', log: (m) => logs.push(m) })
    dev.startSelfCheck()
    expect(await dev.get(k('result'))).toBeUndefined() // bad signature: a miss
    expect(await dev.tryPut(k('result'), bytes('overwritten'))).toBe('refused')
    expect(logs.filter((l) => l.includes('signature self-check'))).toHaveLength(1)
    expect(text(await new TurboRemoteStore({ url: s.url, signatureKey: 'ci' }).get(k('result')))).toBe('good')
  })

  it('the canary alone is enough (a writer whose lookups all missed)', async () => {
    const s = await counted()
    await new TurboRemoteStore({ url: s.url, signatureKey: 'ci' }).put(k('anything'), bytes('x')) // writes the canary
    expect(text(await new LocalStore(dir).get(SIGNATURE_CANARY_KEY))).toBeDefined()
    const dev = new TurboRemoteStore({ url: s.url, signatureKey: 'typo', log: () => {} })
    expect(await dev.tryPut(k('new'), bytes('y'))).toBe('refused')
    // A correctly keyed writer passes the check and keeps writing.
    const ci2 = new TurboRemoteStore({ url: s.url, signatureKey: 'ci' })
    expect(await ci2.tryPut(k('new'), bytes('z'))).toBe('ok')
  })

  it('costs one read: a writer on an empty remote writes the canary, then uploads', async () => {
    const s = await counted()
    const r = new TurboRemoteStore({ url: s.url, signatureKey: 'k' })
    r.startSelfCheck()
    expect(await r.tryPut(k('a'), bytes('a'))).toBe('ok')
    expect(await r.tryPut(k('b'), bytes('b'))).toBe('ok')
    expect(s.stats.requests).toEqual([`GET /v8/artifacts/${SIGNATURE_CANARY_KEY}`, `PUT /v8/artifacts/${SIGNATURE_CANARY_KEY}`, `PUT /v8/artifacts/${k('a')}`, `PUT /v8/artifacts/${k('b')}`])
  })

  it('a correctly keyed writer that verifies results heals a canary written with another key', async () => {
    const s = await counted()
    const store = new LocalStore(dir)
    const seed = async (key: string, body: string, signKey: string) => {
      await store.put(key, bytes(body))
      await writeFile(store.pathFor(key) + '.tag', artifactTag(signKey, key, bytes(body)))
    }
    await seed(SIGNATURE_CANARY_KEY, 'x', 'typo') // a misconfigured writer was first
    await seed(k('result'), 'good', 'ci')
    const ci = new TurboRemoteStore({ url: s.url, signatureKey: 'ci' })
    ci.startSelfCheck()
    expect(text(await ci.get(k('result')))).toBe('good') // verifies: our key is in use here
    expect(await ci.tryPut(k('more'), bytes('m'))).toBe('ok')
    // The canary was rewritten with the right key: a writer without hits passes too.
    expect(await new TurboRemoteStore({ url: s.url, signatureKey: 'ci' }).tryPut(k('more2'), bytes('m2'))).toBe('ok')
  })
})

describe('leases', () => {
  it('lease table: first claimer wins, same holder re-claims, expiry and release free a key', () => {
    const rows = new Map()
    const t = makeLeaseTable({ get: (k) => rows.get(k), set: (k, l) => rows.set(k, l), delete: (k) => rows.delete(k) })
    const a = { id: 'a', host: 'ha', pid: 1 }
    const b = { id: 'b', host: 'hb', pid: 2 }
    expect(t.claim(['k1', 'k2'], a, 1000, 0)).toEqual({ granted: ['k1', 'k2'], held: {} })
    expect(t.claim(['k1', 'k3'], b, 1000, 10)).toEqual({ granted: ['k3'], held: { k1: { host: 'ha', pid: 1, expiresInMs: 990 } } })
    expect(t.claim(['k1'], a, 1000, 20).granted).toEqual(['k1'])
    expect(t.renew(['k1', 'k3'], 'a', 1000, 500)).toEqual({ renewed: ['k1'], lost: ['k3'] })
    expect(t.claim(['k1'], b, 1000, 1400).granted).toEqual([]) // renewed at 500: lives until 1500
    expect(t.claim(['k1'], b, 1000, 1500).granted).toEqual(['k1']) // the holder died: expired
    expect(t.release(['k1', 'k3'], 'b', 1600)).toBe(1) // k3 (b's, never renewed) expired at 1010
    expect(t.claim(['k3'], a, 1000, 1700).granted).toEqual(['k3'])
  })

  it('client: claim / renew / release against vitest-cas serve; read-only tokens cannot claim; third-party remotes have none', async () => {
    const server = await startCasServer({ dir, port: 0, token: 'rw', readOnlyToken: 'ro' })
    cleanups.push(() => server.close())
    const a = new TurboRemoteStore({ url: server.url, token: 'rw' })
    const b = new TurboRemoteStore({ url: server.url, token: 'rw' })
    const ha = { id: 'a', host: 'ha', pid: 1 }
    const hb = { id: 'b', host: 'hb', pid: 2 }
    expect(await a.claimLeases([k('1'), k('2')], ha, 60_000)).toEqual({ granted: [k('1'), k('2')], held: {} })
    const cb = await b.claimLeases([k('1'), k('3')], hb, 60_000)
    expect(cb?.granted).toEqual([k('3')])
    expect(cb?.held[k('1')]).toMatchObject({ host: 'ha', pid: 1 })
    expect(await a.renewLeases([k('1'), k('3')], ha, 60_000)).toEqual([k('3')])
    await a.releaseLeases([k('1')], ha)
    expect((await b.claimLeases([k('1')], hb, 60_000))?.granted).toEqual([k('1')])
    const ro = new TurboRemoteStore({ url: server.url, token: 'ro', log: () => {} })
    expect(await ro.claimLeases([k('9')], ha, 60_000)).toBeUndefined()

    const s = await counted({ handler: (_q, res) => ((res.statusCode = 404), res.end()) })
    const third = new TurboRemoteStore({ url: s.url, log: () => {} })
    expect(await third.claimLeases([k('1')], ha, 60_000)).toBeUndefined()
    expect(third.leasesAvailable).toBe(false)
  })
})

describe('offline upload queue', () => {
  it('add / list / claim: atomic per-key entries, results before manifests, bounded count', async () => {
    const logs: string[] = []
    const q = new PendingQueue(dir, { maxEntries: 3, log: (m) => logs.push(m) })
    await q.add(k('m'), 'manifest')
    await q.add(k('r'), 'blob')
    await q.add(k('r'), 'blob') // same key: one entry
    await q.add(k('x'), 'blob')
    await q.add(k('over'), 'blob') // over the cap: dropped
    await q.add(k('over2'), 'blob')
    const list = await q.list()
    expect(list.map((e) => e.kind)).toEqual(['blob', 'blob', 'manifest'])
    expect(list.map((e) => e.key).sort()).toEqual([k('r'), k('x'), k('m')].sort())
    expect(logs.filter((l) => l.includes('upload queue full'))).toHaveLength(1)
    const first = list[0]!
    const claim = await q.claim(first)
    expect(claim).toBeDefined()
    expect(await q.claim(first)).toBeUndefined() // someone else's now
    expect((await q.list()).map((e) => e.key)).not.toContain(first.key)
    await q.abandon(first, claim!)
    expect((await q.list()).map((e) => e.key)).toContain(first.key)
  })

  it('flush: uploads blobs, merges manifests with the remote copy, drops expired or vanished entries', async () => {
    const server = await startCasServer({ dir: join(dir, 'server'), port: 0 })
    cleanups.push(() => server.close())
    const local = new LocalStore(join(dir, 'local'))
    const q = new PendingQueue(join(dir, 'local'), { maxAgeMs: 60_000 })
    const remote = new TurboRemoteStore({ url: server.url })
    await local.put(k('r1'), bytes('result'))
    await q.add(k('r1'), 'blob')
    await q.add(k('gone'), 'blob') // not in the local store any more (pruned)
    await local.put(k('m'), encodeJson({ v: 1, entries: [['mine.ts']] }))
    await remote.put(k('m'), encodeJson({ v: 1, entries: [['theirs.ts']] }))
    await q.add(k('m'), 'manifest')
    await local.put(k('old'), bytes('old'))
    await q.add(k('old'), 'blob')
    const entry = join(dir, 'local', 'v1', 'pending', k('old'))
    await writeFile(entry, JSON.stringify({ kind: 'blob', at: Date.now() - 120_000 }))
    await utimes(entry, new Date(), new Date())
    const r = await flushPending(q, local, remote)
    expect(r).toEqual({ uploaded: 2, dropped: 2, present: 0, remaining: 0 })
    expect(await readdir(q.dir)).toEqual([])
    const check = new TurboRemoteStore({ url: server.url })
    expect(text(await check.get(k('r1')))).toBe('result')
    expect(decodeManifest((await check.get(k('m')))!)?.entries).toEqual([['mine.ts'], ['theirs.ts']])
    expect(await check.get(k('old'))).toBeUndefined()
  })

  it('flush skips entries the remote already holds (no PUT), then the queue is empty', async () => {
    const s = await counted({ cas: { dir: join(dir, 'server') } })
    const local = new LocalStore(join(dir, 'local'))
    const q = new PendingQueue(join(dir, 'local'), { maxAgeMs: 60_000 })
    const writer = new TurboRemoteStore({ url: s.url })
    for (let i = 0; i < 20; i++) {
      await local.put(k(`p${i}`), bytes(`v${i}`))
      await writer.put(k(`p${i}`), bytes(`v${i}`))
      await q.add(k(`p${i}`), 'blob')
    }
    const m = encodeJson({ v: 1, entries: [['a.ts']] })
    await local.put(k('pm'), m)
    await writer.put(k('pm'), m)
    await q.add(k('pm'), 'manifest')
    await local.put(k('new'), bytes('fresh'))
    await q.add(k('new'), 'blob')
    s.stats.requests.length = 0
    const r = await flushPending(q, local, new TurboRemoteStore({ url: s.url }))
    expect(r).toEqual({ uploaded: 1, dropped: 21, present: 21, remaining: 0 })
    expect(s.stats.requests.filter((x) => x.startsWith('PUT'))).toEqual([`PUT /v8/artifacts/${k('new')}`])
    expect(s.stats.requests.filter((x) => x.startsWith('POST')).length).toBeLessThanOrEqual(3)
    expect(await readdir(q.dir)).toEqual([])
  })

  it('flush against an unreachable remote keeps every entry', async () => {
    const server = await startCasServer({ dir: join(dir, 'server'), port: 0 })
    const url = server.url
    await server.close()
    const local = new LocalStore(join(dir, 'local'))
    const q = new PendingQueue(join(dir, 'local'))
    for (const n of ['a', 'b', 'c', 'd']) {
      await local.put(k(n), bytes(n))
      await q.add(k(n), 'blob')
    }
    const r = await flushPending(q, local, new TurboRemoteStore({ url, log: () => {} }), { concurrency: 1 })
    expect(r.uploaded).toBe(0)
    expect(r.remaining).toBe(4)
    expect((await q.list()).map((e) => e.key).sort()).toEqual(['a', 'b', 'c', 'd'].map(k).sort())
  })
})

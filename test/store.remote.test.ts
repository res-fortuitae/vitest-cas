import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startCasServer } from '../src/server.js'
import { LocalStore } from '../src/store/local.js'
import { TurboRemoteStore, artifactTag } from '../src/store/remote.js'

const k = (s: string) => createHash('sha256').update(s).digest('hex')
const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined)

let dir: string
let server: Awaited<ReturnType<typeof startCasServer>> | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vitest-cas-remote-'))
})
afterEach(async () => {
  await server?.close()
  server = undefined
  await rm(dir, { recursive: true, force: true })
})

async function rawServer(handler: http.RequestListener) {
  const s = http.createServer(handler)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`
  return {
    url,
    close: () =>
      new Promise<void>((r) => {
        s.close(() => r())
        s.closeAllConnections()
      }),
  }
}

describe('TurboRemoteStore against CAS server', () => {
  it('round trip + 404 miss', async () => {
    server = await startCasServer({ dir, port: 0 })
    const r = new TurboRemoteStore({ url: server.url + '/' })
    expect(r.name).toBe(`remote:${server.url}`)
    expect(await r.get(k('a'))).toBeUndefined()
    await r.put(k('a'), bytes('payload'))
    expect(text(await r.get(k('a')))).toBe('payload')
    // stored in the server's LocalStore
    expect(text(await new LocalStore(dir).get(k('a')))).toBe('payload')
  })

  it('auth: token, readOnlyToken, missing/invalid token', async () => {
    server = await startCasServer({ dir, port: 0, token: 'rw', readOnlyToken: 'ro' })
    const logs: string[] = []
    const anon = new TurboRemoteStore({ url: server.url, log: (m) => logs.push(m) })
    const wrong = new TurboRemoteStore({ url: server.url, token: 'nope', log: (m) => logs.push(m) })
    const rw = new TurboRemoteStore({ url: server.url, token: 'rw' })
    const ro = new TurboRemoteStore({ url: server.url, token: 'ro', log: (m) => logs.push(m) })

    await anon.put(k('x'), bytes('anon'))
    await wrong.put(k('x'), bytes('wrong'))
    await ro.put(k('x'), bytes('ro'))
    expect(await rw.get(k('x'))).toBeUndefined()
    expect(logs.some((l) => l.includes('401'))).toBe(true)
    expect(logs.some((l) => l.includes('403'))).toBe(true)

    await rw.put(k('x'), bytes('rw'))
    expect(text(await ro.get(k('x')))).toBe('rw')
    expect(text(await rw.get(k('x')))).toBe('rw')
    expect(await anon.get(k('x'))).toBeUndefined()
    // auth errors are not network failures
    expect(anon.isDisabled).toBe(false)

    const st401 = await fetch(`${server.url}/v8/artifacts/${k('x')}`)
    expect(st401.status).toBe(401)
    const st403 = await fetch(`${server.url}/v8/artifacts/${k('x')}`, { method: 'PUT', headers: { authorization: 'Bearer ro' }, body: 'z' })
    expect(st403.status).toBe(403)
  })

  it('signature tag round trip; tampered / missing tag is a miss', async () => {
    server = await startCasServer({ dir, port: 0 })
    const logs: string[] = []
    const signed = new TurboRemoteStore({ url: server.url, signatureKey: 'secret', log: (m) => logs.push(m) })
    await signed.put(k('s'), bytes('signed'))
    expect(text(await signed.get(k('s')))).toBe('signed')

    const res = await fetch(`${server.url}/v8/artifacts/${k('s')}`)
    expect(res.headers.get('x-artifact-tag')).toBe(artifactTag('secret', k('s'), bytes('signed')))

    // different key → mismatch
    const otherKey = new TurboRemoteStore({ url: server.url, signatureKey: 'other', log: (m) => logs.push(m) })
    expect(await otherKey.get(k('s'))).toBeUndefined()

    // tamper with the stored blob
    const store = new LocalStore(dir)
    await writeFile(store.pathFor(k('s')), 'tampered')
    expect(await signed.get(k('s'))).toBeUndefined()

    // tamper with the tag
    await signed.put(k('s'), bytes('signed'))
    await writeFile(store.pathFor(k('s')) + '.tag', Buffer.from('x'.repeat(32)).toString('base64'))
    expect(await signed.get(k('s'))).toBeUndefined()

    // unsigned artifact → miss for signing client, hit for non-signing client
    await new TurboRemoteStore({ url: server.url }).put(k('u'), bytes('unsigned'))
    expect(await signed.get(k('u'))).toBeUndefined()
    expect(text(await new TurboRemoteStore({ url: server.url }).get(k('u')))).toBe('unsigned')
    expect(logs.filter((l) => /tag/.test(l)).length).toBeGreaterThanOrEqual(4)
  })

  it('readOnly client: put is a no-op', async () => {
    server = await startCasServer({ dir, port: 0 })
    const ro = new TurboRemoteStore({ url: server.url, readOnly: true })
    await ro.put(k('r'), bytes('x'))
    expect(await ro.get(k('r'))).toBeUndefined()
    expect(await new LocalStore(dir).stats()).toEqual({ blobs: 0, bytes: 0 })
  })

  it('sends team as teamId or slug', async () => {
    const seen: string[] = []
    const s = await rawServer((req, res) => {
      seen.push(req.url!)
      res.statusCode = 404
      res.end()
    })
    try {
      await new TurboRemoteStore({ url: s.url, team: 'team_abc' }).get(k('t'))
      await new TurboRemoteStore({ url: s.url, team: 'my team' }).get(k('t'))
      expect(seen).toEqual([`/v8/artifacts/${k('t')}?teamId=team_abc`, `/v8/artifacts/${k('t')}?slug=my%20team`])
    } finally {
      await s.close()
    }
  })

  it('invalid keys never hit the network', async () => {
    let hits = 0
    const s = await rawServer((_req, res) => {
      hits++
      res.end()
    })
    try {
      const r = new TurboRemoteStore({ url: s.url })
      expect(await r.get('../etc/passwd')).toBeUndefined()
      await r.put('nope', bytes('x'))
      expect(hits).toBe(0)
    } finally {
      await s.close()
    }
  })
})

describe('TurboRemoteStore fail-open', () => {
  it('closed port: get/put resolve, no throw', async () => {
    const s = await startCasServer({ dir, port: 0 })
    const url = s.url
    await s.close()
    const logs: string[] = []
    const r = new TurboRemoteStore({ url, log: (m) => logs.push(m), timeoutMs: 2000 })
    expect(await r.get(k('a'))).toBeUndefined()
    await expect(r.put(k('a'), bytes('x'))).resolves.toBeUndefined()
    expect(logs.length).toBeGreaterThan(0)
  })

  it('timeout counts as failure', async () => {
    const s = await rawServer(() => {
      /* never respond */
    })
    try {
      const r = new TurboRemoteStore({ url: s.url, timeoutMs: 100 })
      const t0 = Date.now()
      expect(await r.get(k('a'))).toBeUndefined()
      expect(Date.now() - t0).toBeLessThan(2000)
    } finally {
      await s.close()
    }
  })

  it('disables itself after 3 consecutive failures and logs once', async () => {
    let hits = 0
    const s = await rawServer((_req, res) => {
      hits++
      res.statusCode = 503
      res.end()
    })
    try {
      const logs: string[] = []
      const r = new TurboRemoteStore({ url: s.url, log: (m) => logs.push(m) })
      for (let i = 0; i < 3; i++) expect(await r.get(k(String(i)))).toBeUndefined()
      expect(r.isDisabled).toBe(true)
      await r.put(k('p'), bytes('x'))
      expect(await r.get(k('q'))).toBeUndefined()
      expect(hits).toBe(3)
      expect(logs.filter((l) => l.includes('disabled'))).toHaveLength(1)
    } finally {
      await s.close()
    }
  })

  it('a success resets the failure counter', async () => {
    let n = 0
    const s = await rawServer((_req, res) => {
      res.statusCode = n++ % 3 === 2 ? 404 : 503
      res.end()
    })
    try {
      const r = new TurboRemoteStore({ url: s.url })
      for (let i = 0; i < 9; i++) await r.get(k(String(i)))
      expect(r.isDisabled).toBe(false)
    } finally {
      await s.close()
    }
  })
})

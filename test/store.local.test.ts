import { mkdtemp, readdir, readFile, rm, utimes, writeFile, mkdir, stat } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LeaseManager, LocalStore } from '../src/store/local.js'

const k = (s: string) => createHash('sha256').update(s).digest('hex')
const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined)

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vitest-cas-local-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('LocalStore', () => {
  it('round-trips blobs with the documented layout', async () => {
    const s = new LocalStore(join(dir, 'nested', 'not-yet-created'))
    const key = k('a')
    expect(await s.get(key)).toBeUndefined()
    await s.put(key, bytes('hello'))
    expect(text(await s.get(key))).toBe('hello')
    const p = join(dir, 'nested', 'not-yet-created', 'v1', 'blobs', key.slice(0, 2), key)
    expect(await readFile(p, 'utf8')).toBe('hello')
    expect(s.name).toContain('local:')
  })

  it('overwrites existing blobs', async () => {
    const s = new LocalStore(dir)
    await s.put(k('a'), bytes('1'))
    await s.put(k('a'), bytes('2'))
    expect(text(await s.get(k('a')))).toBe('2')
  })

  it('rejects invalid keys on put and misses on get', async () => {
    const s = new LocalStore(dir)
    for (const bad of ['', 'abc', k('a').toUpperCase(), '../' + k('a').slice(3), k('a') + '0']) {
      await expect(s.put(bad, bytes('x'))).rejects.toThrow(/invalid/)
      expect(await s.get(bad)).toBeUndefined()
    }
  })

  it('handles many concurrent writers of the same and different keys', async () => {
    const stores = Array.from({ length: 8 }, () => new LocalStore(dir))
    const writes: Promise<void>[] = []
    for (let i = 0; i < 50; i++) {
      for (const s of stores) writes.push(s.put(k(String(i % 10)), bytes(`v${i % 10}`)))
    }
    await Promise.all(writes)
    for (let i = 0; i < 10; i++) expect(text(await stores[0]!.get(k(String(i))))).toBe(`v${i}`)
    // no tmp files left behind
    const shardFiles = (await Promise.all((await readdir(join(dir, 'v1', 'blobs'))).map((sh) => readdir(join(dir, 'v1', 'blobs', sh))))).flat()
    expect(shardFiles.filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect((await stores[0]!.stats()).blobs).toBe(10)
  })

  it('survives clear() racing with put()', async () => {
    const s = new LocalStore(dir)
    await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 5 === 0 ? s.clear() : s.put(k(String(i)), bytes('x')))))
    await s.put(k('final'), bytes('ok'))
    expect(text(await s.get(k('final')))).toBe('ok')
  })

  it('stats, prune (LRU-ish via touch on get) and clear', async () => {
    const s = new LocalStore(dir)
    expect(await s.stats()).toEqual({ blobs: 0, bytes: 0 })
    await s.put(k('old'), bytes('12345'))
    await s.put(k('used'), bytes('123'))
    await s.put(k('new'), bytes('1'))
    expect(await s.stats()).toEqual({ blobs: 3, bytes: 9 })

    const past = new Date(Date.now() - 2 * 86400_000)
    await utimes(s.pathFor(k('old')), past, past)
    await utimes(s.pathFor(k('used')), past, past)
    await writeFile(s.pathFor(k('old')) + '.tag', 'tag')
    // reading refreshes mtime so it survives prune
    expect(await s.get(k('used'))).toBeDefined()
    expect((await stat(s.pathFor(k('used')))).mtimeMs).toBeGreaterThan(Date.now() - 60_000)

    expect(await s.prune(86400_000)).toBe(1)
    expect(await s.get(k('old'))).toBeUndefined()
    await expect(stat(s.pathFor(k('old')) + '.tag')).rejects.toThrow()
    expect(await s.stats()).toEqual({ blobs: 2, bytes: 4 })

    await s.clear()
    expect(await s.stats()).toEqual({ blobs: 0, bytes: 0 })
    await s.clear() // idempotent
  })

  it('exposes a LeaseManager on the same dir', () => {
    const s = new LocalStore(dir)
    expect(s.leases).toBeInstanceOf(LeaseManager)
  })
})

describe('LeaseManager', () => {
  const leasePath = (key: string) => join(dir, 'v1', 'leases', key)

  it('acquire / release; second acquire fails while held', async () => {
    const lm = new LeaseManager(dir)
    const other = new LeaseManager(dir)
    const release = await lm.tryAcquire(k('x'))
    expect(release).toBeTypeOf('function')
    const info = JSON.parse(await readFile(leasePath(k('x')), 'utf8'))
    expect(info).toMatchObject({ pid: process.pid, host: hostname() })
    expect(info.at).toBeTypeOf('number')

    expect(await other.tryAcquire(k('x'))).toBeUndefined()
    expect(await lm.tryAcquire(k('x'))).toBeUndefined()
    // other keys are independent
    const r2 = await other.tryAcquire(k('y'))
    expect(r2).toBeTypeOf('function')
    await r2!()

    await release!()
    await release!() // idempotent
    const again = await other.tryAcquire(k('x'))
    expect(again).toBeTypeOf('function')
    await again!()
  })

  it('only one of many concurrent acquirers wins', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => new LeaseManager(dir).tryAcquire(k('race'))))
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('steals a lease held by a dead pid', async () => {
    await mkdir(join(dir, 'v1', 'leases'), { recursive: true })
    await writeFile(leasePath(k('d')), JSON.stringify({ pid: 999999, host: hostname(), at: Date.now() }))
    const release = await new LeaseManager(dir).tryAcquire(k('d'))
    expect(release).toBeTypeOf('function')
    expect(JSON.parse(await readFile(leasePath(k('d')), 'utf8')).pid).toBe(process.pid)
    await release!()
  })

  it('steals a lease with an old timestamp, even from another host', async () => {
    await mkdir(join(dir, 'v1', 'leases'), { recursive: true })
    const p = leasePath(k('o'))
    const old = Date.now() - 11 * 60_000
    await writeFile(p, JSON.stringify({ pid: process.pid, host: 'some-other-host', at: old }))
    await utimes(p, new Date(old), new Date(old))
    const release = await new LeaseManager(dir).tryAcquire(k('o'))
    expect(release).toBeTypeOf('function')
    await release!()
  })

  it('does not steal a fresh lease from another host with unknown pid', async () => {
    await mkdir(join(dir, 'v1', 'leases'), { recursive: true })
    await writeFile(leasePath(k('h')), JSON.stringify({ pid: 999999, host: 'some-other-host', at: Date.now() }))
    expect(await new LeaseManager(dir).tryAcquire(k('h'))).toBeUndefined()
  })

  it('release does not delete a lease that was stolen by someone else', async () => {
    const lm = new LeaseManager(dir)
    const release = await lm.tryAcquire(k('s'))
    await writeFile(leasePath(k('s')), JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now(), id: 'someone-else' }))
    await release!()
    expect(JSON.parse(await readFile(leasePath(k('s')), 'utf8')).id).toBe('someone-else')
  })

  it('waitForRelease: true after release, false on timeout, true if never held', async () => {
    const lm = new LeaseManager(dir)
    expect(await lm.waitForRelease(k('none'), 50)).toBe(true)

    const release = await lm.tryAcquire(k('w'))
    const t0 = Date.now()
    expect(await new LeaseManager(dir).waitForRelease(k('w'), 250)).toBe(false)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(240)

    setTimeout(() => void release!(), 150)
    expect(await new LeaseManager(dir).waitForRelease(k('w'), 5000)).toBe(true)
  })

  it('waitForRelease returns true for a stale lease', async () => {
    await mkdir(join(dir, 'v1', 'leases'), { recursive: true })
    await writeFile(leasePath(k('st')), JSON.stringify({ pid: 999999, host: hostname(), at: Date.now() }))
    expect(await new LeaseManager(dir).waitForRelease(k('st'), 1000)).toBe(true)
  })

  it('rejects invalid keys', async () => {
    await expect(new LeaseManager(dir).tryAcquire('../evil')).rejects.toThrow(/invalid/)
  })
})

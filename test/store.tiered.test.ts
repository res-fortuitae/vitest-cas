import { describe, expect, it } from 'vitest'
import { TieredStore } from './support/stores.js'
import type { CacheStore } from './support/stores.js'

class MemStore implements CacheStore {
  map = new Map<string, Uint8Array>()
  puts = 0
  constructor(readonly name: string, private failing = false) {}
  async get(key: string) {
    if (this.failing) throw new Error('boom')
    return this.map.get(key)
  }
  async put(key: string, data: Uint8Array) {
    this.puts++
    if (this.failing) throw new Error('boom')
    this.map.set(key, data)
  }
}

const K = 'a'.repeat(64)
const V = new Uint8Array([1, 2, 3])

describe('TieredStore', () => {
  it('local only', async () => {
    const local = new MemStore('local')
    const t = new TieredStore(local)
    expect(await t.get(K)).toBeUndefined()
    await t.put(K, V)
    expect(await t.get(K)).toEqual(V)
    expect(t.counters).toEqual({ localHits: 1, remoteHits: 0, misses: 1 })
  })

  it('falls back to remote and backfills local', async () => {
    const local = new MemStore('local')
    const remote = new MemStore('remote')
    remote.map.set(K, V)
    const t = new TieredStore(local, remote)
    expect(await t.get(K)).toEqual(V)
    expect(local.map.get(K)).toEqual(V)
    expect(await t.get(K)).toEqual(V)
    expect(t.counters).toEqual({ localHits: 1, remoteHits: 1, misses: 0 })
    expect(await t.get('b'.repeat(64))).toBeUndefined()
    expect(t.counters.misses).toBe(1)
    expect(t.name).toBe('tiered(local, remote)')
  })

  it('puts to both', async () => {
    const local = new MemStore('local')
    const remote = new MemStore('remote')
    const t = new TieredStore(local, remote)
    await t.put(K, V)
    expect(local.map.get(K)).toEqual(V)
    expect(remote.map.get(K)).toEqual(V)
  })

  it('never throws when a tier fails, and logs', async () => {
    const logs: string[] = []
    const local = new MemStore('local', true)
    const remote = new MemStore('remote')
    remote.map.set(K, V)
    const t = new TieredStore(local, remote, (m) => logs.push(m))
    expect(await t.get(K)).toEqual(V)
    await t.put(K, V)
    expect(remote.puts).toBe(1)
    expect(logs.length).toBeGreaterThanOrEqual(3)

    const t2 = new TieredStore(new MemStore('l'), new MemStore('r', true))
    expect(await t2.get(K)).toBeUndefined()
    await t2.put(K, V)
  })
})

import type { CacheStore } from '../types.js'

/**
 * Local-first store with optional remote fallback. Remote hits are backfilled into
 * the local store; puts go to both. Never throws from get/put: store errors are
 * reported via the optional `log` and treated as misses / dropped writes.
 */
export class TieredStore implements CacheStore {
  readonly name: string
  readonly counters = { localHits: 0, remoteHits: 0, misses: 0 }
  readonly local: CacheStore
  readonly remote: CacheStore | undefined
  private readonly log: ((msg: string) => void) | undefined

  constructor(local: CacheStore, remote?: CacheStore, log?: (msg: string) => void) {
    this.local = local
    this.remote = remote
    this.log = log
    this.name = remote ? `tiered(${local.name}, ${remote.name})` : local.name
  }

  private report(what: string, store: CacheStore, err: unknown): void {
    try {
      this.log?.(`vitest-cas ${store.name}: ${what} failed: ${err instanceof Error ? err.message : String(err)}`)
    } catch {}
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    let hit: Uint8Array | undefined
    try {
      hit = await this.local.get(key)
    } catch (err) {
      this.report(`get ${key}`, this.local, err)
    }
    if (hit) {
      this.counters.localHits++
      return hit
    }
    if (this.remote) {
      try {
        hit = await this.remote.get(key)
      } catch (err) {
        this.report(`get ${key}`, this.remote, err)
      }
      if (hit) {
        this.counters.remoteHits++
        try {
          await this.local.put(key, hit)
        } catch (err) {
          this.report(`backfill ${key}`, this.local, err)
        }
        return hit
      }
    }
    this.counters.misses++
    return undefined
  }

  /**
   * Reads `key` from every tier (local first, then remote), without short-circuiting
   * or backfilling. For mutable, mergeable records such as manifests, where a local
   * copy must not hide (or later overwrite) entries only the remote has.
   */
  async getAll(key: string): Promise<Uint8Array[]> {
    const stores = this.remote ? [this.local, this.remote] : [this.local]
    const results = await Promise.allSettled(stores.map((s) => s.get(key)))
    const out: Uint8Array[] = []
    results.forEach((r, i) => {
      if (r.status === 'rejected') this.report(`get ${key}`, stores[i]!, r.reason)
      else if (r.value) out.push(r.value)
    })
    return out
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const stores = this.remote ? [this.local, this.remote] : [this.local]
    const results = await Promise.allSettled(stores.map((s) => s.put(key, data)))
    results.forEach((r, i) => {
      if (r.status === 'rejected') this.report(`put ${key}`, stores[i]!, r.reason)
    })
  }
}

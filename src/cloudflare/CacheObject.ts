/**
 * The Durable Object behind the Cloudflare layers. One class does both jobs, under
 * different names: it decides who holds a lease, and it can store the artifacts
 * themselves. Everything is in its SQLite database, so it survives eviction.
 *
 * Its methods are the RPC surface of `layerLeases` and `layerBlobStore`; a deployment
 * only has to export the class and bind it.
 */
import { DurableObject } from 'cloudflare:workers'
import { makeLeaseTable } from '../server/Leases.js'
import type { ClaimResult, Lease, LeaseHolder, RenewResult } from '../server/Leases.js'

export interface StoredBlob {
  readonly key: string
  readonly body: ArrayBuffer
  readonly tag: string | null
}

export interface CacheObjectEnv {
  /** Days an artifact is kept after its last use (default 30). */
  readonly VITEST_CAS_RETENTION_DAYS?: string
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETENTION_DAYS = 30
/** `getMany` answers at most about this much at once: an RPC result may not exceed 32 MiB. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024

export class CacheObject<Env extends CacheObjectEnv = CacheObjectEnv> extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private readonly leases: ReturnType<typeof makeLeaseTable>
  private alarmSet = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = (this.sql = ctx.storage.sql)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS leases (
        key TEXT PRIMARY KEY, id TEXT NOT NULL, host TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS blobs (
        key TEXT PRIMARY KEY, body BLOB NOT NULL, tag TEXT, used INTEGER NOT NULL
      );
    `)
    this.leases = makeLeaseTable({
      get: (key) => sql.exec<Lease & Record<string, SqlStorageValue>>('SELECT id, host, pid, expires FROM leases WHERE key = ?', key).toArray()[0],
      set: (key, l) =>
        void sql.exec('INSERT OR REPLACE INTO leases (key, id, host, pid, expires) VALUES (?, ?, ?, ?, ?)', key, l.id, l.host, l.pid, l.expires),
      delete: (key) => void sql.exec('DELETE FROM leases WHERE key = ?', key),
    })
  }

  async claim(keys: ReadonlyArray<string>, holder: LeaseHolder, ttlMs: number): Promise<ClaimResult> {
    const result = this.leases.claim(keys, holder, ttlMs, Date.now())
    await this.scheduleCleanup()
    return result
  }

  renew(keys: ReadonlyArray<string>, holderId: string, ttlMs: number): RenewResult {
    return this.leases.renew(keys, holderId, ttlMs, Date.now())
  }

  release(keys: ReadonlyArray<string>, holderId: string): number {
    return this.leases.release(keys, holderId, Date.now())
  }

  /** The artifacts found among `keys`, and the keys left to ask for if the reply got too large. */
  getMany(keys: ReadonlyArray<string>): { found: Array<StoredBlob>; rest: Array<string> } {
    const found: Array<StoredBlob> = []
    let bytes = 0
    for (const [i, key] of keys.entries()) {
      if (bytes >= MAX_REPLY_BYTES) return { found, rest: keys.slice(i) }
      const row = this.sql.exec<{ body: ArrayBuffer; tag: string | null; used: number }>('SELECT body, tag, used FROM blobs WHERE key = ?', key).toArray()[0]
      if (!row) continue
      this.touch(key, row.used)
      bytes += row.body.byteLength
      found.push({ key, body: row.body, tag: row.tag })
    }
    return { found, rest: [] }
  }

  head(key: string): { size: number; tag: string | null } | null {
    return this.sql.exec<{ size: number; tag: string | null }>('SELECT length(body) AS size, tag FROM blobs WHERE key = ?', key).toArray()[0] ?? null
  }

  async put(key: string, body: ArrayBuffer, tag: string | null): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO blobs (key, body, tag, used) VALUES (?, ?, ?, ?)', key, body, tag, Date.now())
    await this.scheduleCleanup()
  }

  /** Daily: drops expired leases and artifacts nobody used within the retention time. */
  override async alarm(): Promise<void> {
    const now = Date.now()
    const days = Number(this.env.VITEST_CAS_RETENTION_DAYS)
    this.sql.exec('DELETE FROM leases WHERE expires <= ?', now)
    this.sql.exec('DELETE FROM blobs WHERE used < ?', now - (days > 0 ? days : DEFAULT_RETENTION_DAYS) * DAY_MS)
    this.alarmSet = false
    const left = this.sql.exec<{ n: number }>('SELECT EXISTS (SELECT 1 FROM leases) OR EXISTS (SELECT 1 FROM blobs) AS n').one().n
    if (left) await this.scheduleCleanup()
  }

  /** Row writes are billed, so a use is recorded once a day at most. */
  private touch(key: string, used: number): void {
    const now = Date.now()
    if (now - used > DAY_MS) this.sql.exec('UPDATE blobs SET used = ? WHERE key = ?', now, key)
  }

  private async scheduleCleanup(): Promise<void> {
    if (this.alarmSet) return
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY_MS)
    this.alarmSet = true
  }
}

import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { CacheStore } from '../types.js'

const KEY_RE = /^[0-9a-f]{64}$/

/** True if `key` is a lowercase 64-char hex sha256. */
export function isValidKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_RE.test(key)
}

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined
}

function tmpSuffix(): string {
  return `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
}

/**
 * Atomically write `data` to `path`: write a uniquely named tmp file in the same
 * directory, then rename over the target. Creates the parent dir lazily and retries
 * once if a concurrent `clear()` removed it in between.
 */
export async function atomicWrite(dir: string, path: string, data: Uint8Array | string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const tmp = path + tmpSuffix()
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(tmp, data)
      await rename(tmp, path)
      return
    } catch (err) {
      await unlink(tmp).catch(() => {})
      if (errCode(err) === 'ENOENT' && attempt < 2) continue
      throw err
    }
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Lease older than this (by `at` and by heartbeat mtime) is considered abandoned. */
const LEASE_STALE_MS = 10 * 60 * 1000
/** Holders refresh the lease file's mtime this often so long-running work is not stolen. */
const LEASE_HEARTBEAT_MS = 60 * 1000
/** A lease file that cannot be parsed (mid-write) is only stale after this long. */
const LEASE_UNPARSEABLE_GRACE_MS = 10 * 1000
/** Steal-lock (serializes stealing a stale lease) is abandoned after this long. */
const STEAL_LOCK_STALE_MS = 30 * 1000

interface LeaseInfo {
  pid: number
  host: string
  at: number
  id?: string
}

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: exists but owned by someone else.
    return errCode(err) !== 'ESRCH'
  }
}

/**
 * Cross-process, cross-worktree advisory leases used for in-flight dedupe: the
 * process that holds a key's lease runs the test file; others may wait for it.
 */
export class LeaseManager {
  readonly dir: string
  private readonly leaseDir: string

  constructor(dir: string) {
    this.dir = dir
    this.leaseDir = join(dir, 'v1', 'leases')
  }

  private pathFor(key: string): string {
    if (!isValidKey(key)) throw new TypeError(`vitest-cas: invalid lease key ${JSON.stringify(key)}`)
    return join(this.leaseDir, key)
  }

  /** Resolves a release function on success, undefined if a live lease is held by someone else. */
  async tryAcquire(key: string): Promise<(() => Promise<void>) | undefined> {
    const path = this.pathFor(key)
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = randomBytes(8).toString('hex')
      const info: LeaseInfo = { pid: process.pid, host: hostname(), at: Date.now(), id }
      let created = false
      try {
        await mkdir(this.leaseDir, { recursive: true })
        const fh = await open(path, 'wx')
        created = true
        try {
          await fh.writeFile(JSON.stringify(info))
        } finally {
          await fh.close()
        }
        return this.makeRelease(path, id)
      } catch (err) {
        if (created) {
          await unlink(path).catch(() => {})
          throw err
        }
        if (errCode(err) === 'ENOENT') continue // leaseDir removed concurrently
        if (errCode(err) !== 'EEXIST') throw err
      }
      // Held by someone: steal it if stale, else give up.
      if (!(await this.isStale(path))) return undefined
      if (!(await this.stealStale(path))) return undefined
    }
    return undefined
  }

  /**
   * Polls (~100ms) until the lease is gone or stale (true) or `timeoutMs` elapses (false).
   */
  async waitForRelease(key: string, timeoutMs: number): Promise<boolean> {
    const path = this.pathFor(key)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await this.isStale(path)) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      await sleep(Math.min(100, remaining))
    }
  }

  /** True if nobody (alive) holds the lease for `key`. */
  async isFree(key: string): Promise<boolean> {
    return this.isStale(this.pathFor(key))
  }

  /** The current holder of `key`'s lease, if the lease file exists and is readable. */
  async holder(key: string): Promise<{ pid: number; host: string; at: number } | undefined> {
    const r = await this.read(this.pathFor(key))
    return r.kind === 'ok' ? { pid: r.info.pid, host: r.info.host, at: r.info.at } : undefined
  }

  private makeRelease(path: string, id: string): () => Promise<void> {
    let released = false
    const timer = setInterval(() => {
      const now = new Date()
      utimes(path, now, now).catch(() => {})
    }, LEASE_HEARTBEAT_MS)
    timer.unref()
    return async () => {
      if (released) return
      released = true
      clearInterval(timer)
      // Only remove the file if it is still ours (it may have been stolen).
      const current = await this.read(path)
      if (current.kind === 'ok' && current.info.id !== id) return
      if (current.kind === 'missing') return
      await unlink(path).catch(() => {})
    }
  }

  private async read(
    path: string,
  ): Promise<{ kind: 'missing' } | { kind: 'ok'; info: LeaseInfo; mtimeMs: number } | { kind: 'bad'; mtimeMs: number }> {
    let text: string
    let mtimeMs: number
    try {
      const [s, t] = await Promise.all([stat(path), readFile(path, 'utf8')])
      mtimeMs = s.mtimeMs
      text = t
    } catch (err) {
      if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return { kind: 'missing' }
      throw err
    }
    try {
      const v = JSON.parse(text) as Partial<LeaseInfo>
      if (typeof v.pid === 'number' && typeof v.host === 'string' && typeof v.at === 'number') {
        return { kind: 'ok', info: v as LeaseInfo, mtimeMs }
      }
    } catch {}
    return { kind: 'bad', mtimeMs }
  }

  /** Missing counts as stale (= free). */
  private async isStale(path: string): Promise<boolean> {
    const r = await this.read(path)
    const now = Date.now()
    if (r.kind === 'missing') return true
    if (r.kind === 'bad') return now - r.mtimeMs > LEASE_UNPARSEABLE_GRACE_MS
    const lastAlive = Math.max(r.info.at, r.mtimeMs)
    if (now - lastAlive > LEASE_STALE_MS) return true
    if (r.info.host === hostname() && !pidAlive(r.info.pid)) return true
    return false
  }

  /**
   * Remove a stale lease under a short-lived steal lock, re-checking staleness while
   * holding it so two stealers cannot delete each other's fresh lease.
   * Returns true if the lease file is now absent.
   */
  private async stealStale(path: string): Promise<boolean> {
    const lock = path + '.steal'
    try {
      await mkdir(lock)
    } catch (err) {
      if (errCode(err) !== 'EEXIST') return false
      try {
        const s = await stat(lock)
        if (Date.now() - s.mtimeMs > STEAL_LOCK_STALE_MS) await rm(lock, { recursive: true, force: true })
      } catch {}
      return false
    }
    try {
      if (!(await this.isStale(path))) return false
      await unlink(path).catch((err) => {
        if (errCode(err) !== 'ENOENT') throw err
      })
      return true
    } finally {
      await rm(lock, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * Filesystem blob store shared by every worktree on a machine.
 * Layout: `<dir>/v1/blobs/<key[0..2]>/<key>`.
 */
export class LocalStore implements CacheStore {
  readonly name: string
  readonly dir: string
  readonly leases: LeaseManager
  private readonly blobDir: string

  constructor(dir: string) {
    this.dir = dir
    this.name = `local:${dir}`
    this.blobDir = join(dir, 'v1', 'blobs')
    this.leases = new LeaseManager(dir)
  }

  /** Absolute path of the blob for `key` (throws on invalid key). */
  pathFor(key: string): string {
    if (!isValidKey(key)) throw new TypeError(`vitest-cas: invalid cache key ${JSON.stringify(key)}`)
    return join(this.blobDir, key.slice(0, 2), key)
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (!isValidKey(key)) return undefined
    const path = this.pathFor(key)
    let buf: Buffer
    try {
      buf = await readFile(path)
    } catch (err) {
      const code = errCode(err)
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
      throw err
    }
    // Touch on hit so prune() is LRU-ish.
    const now = new Date()
    await utimes(path, now, now).catch(() => {})
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const path = this.pathFor(key)
    await atomicWrite(join(this.blobDir, key.slice(0, 2)), path, data)
  }

  /** Iterates blob files (not tmp files / sidecars). */
  private async *blobs(): AsyncGenerator<{ path: string; size: number; mtimeMs: number }> {
    let shards: string[]
    try {
      shards = await readdir(this.blobDir)
    } catch (err) {
      if (errCode(err) === 'ENOENT') return
      throw err
    }
    for (const shard of shards) {
      let names: string[]
      try {
        names = await readdir(join(this.blobDir, shard))
      } catch {
        continue
      }
      for (const name of names) {
        if (!isValidKey(name)) continue
        const path = join(this.blobDir, shard, name)
        try {
          const s = await stat(path)
          if (s.isFile()) yield { path, size: s.size, mtimeMs: s.mtimeMs }
        } catch {}
      }
    }
  }

  async stats(): Promise<{ blobs: number; bytes: number }> {
    let blobs = 0
    let bytes = 0
    for await (const b of this.blobs()) {
      blobs++
      bytes += b.size
    }
    return { blobs, bytes }
  }

  /** Removes blobs (and their sidecars) not written/read within `olderThanMs`; returns count removed. */
  async prune(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs
    let removed = 0
    for await (const b of this.blobs()) {
      if (b.mtimeMs >= cutoff) continue
      try {
        await unlink(b.path)
        removed++
      } catch {}
      await unlink(b.path + '.tag').catch(() => {})
    }
    // Orphaned tmp files from crashed writers.
    await this.pruneTmp(Math.min(cutoff, Date.now() - 60 * 60 * 1000))
    return removed
  }

  private async pruneTmp(cutoff: number): Promise<void> {
    let shards: string[]
    try {
      shards = await readdir(this.blobDir)
    } catch {
      return
    }
    for (const shard of shards) {
      let names: string[]
      try {
        names = await readdir(join(this.blobDir, shard))
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.tmp')) continue
        const p = join(this.blobDir, shard, name)
        try {
          if ((await stat(p)).mtimeMs < cutoff) await unlink(p)
        } catch {}
      }
    }
  }

  /** Removes all blobs. Leases are left alone (they belong to running processes). */
  async clear(): Promise<void> {
    await rm(this.blobDir, { recursive: true, force: true })
  }
}

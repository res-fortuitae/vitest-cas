/**
 * Offline upload queue: keys whose upload to a writable remote failed (remote
 * unreachable, disabled after failures, 5xx) are remembered in
 * `<dir>/v1/pending/<key>`, one small file per key, and pushed from the local
 * store on a later run (or `vitest-cas sync`).
 *
 * Concurrency: entries are created with an atomic rename; an uploader first
 * renames an entry to a unique claim name, so two processes never upload the
 * same entry at once and an entry re-added meanwhile (new file) is not lost when
 * the claim is removed. A claim left by a crashed process is taken over after
 * CLAIM_STALE_MS. Bounded by count (MAX_ENTRIES, new keys are dropped beyond it)
 * and age (entries older than MAX_AGE_MS are dropped instead of uploaded).
 */
import { randomBytes } from 'node:crypto'
import { readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeManifest, encodeJson, unionManifests } from '../records.js'
import { atomicWrite, isValidKey } from './local.js'
import type { LocalStore } from './local.js'
import type { PutOutcome, TurboRemoteStore } from './remote.js'

export const PENDING_MAX_ENTRIES = 10_000
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const CLAIM_STALE_MS = 2 * 60 * 1000

export type PendingKind = 'blob' | 'manifest'

interface Entry {
  key: string
  kind: PendingKind
  at: number
  /** current file name in the pending dir */
  file: string
}

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined
}

export class PendingQueue {
  readonly dir: string
  private count: number | undefined
  private warnedFull = false

  constructor(
    storeDir: string,
    private readonly opts: { maxEntries?: number; maxAgeMs?: number; log?: (msg: string) => void } = {},
  ) {
    this.dir = join(storeDir, 'v1', 'pending')
  }

  private get maxEntries(): number {
    return this.opts.maxEntries ?? PENDING_MAX_ENTRIES
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.dir)
    } catch (err) {
      if (errCode(err) === 'ENOENT') return []
      throw err
    }
  }

  /** Remembers `key` for a later upload. Never throws. */
  async add(key: string, kind: PendingKind): Promise<void> {
    if (!isValidKey(key)) return
    try {
      this.count ??= (await this.names()).length
      const exists = await stat(join(this.dir, key)).then(
        () => true,
        () => false,
      )
      if (!exists && this.count >= this.maxEntries) {
        if (!this.warnedFull) {
          this.warnedFull = true
          this.opts.log?.(`vitest-cas: warning: upload queue full (${this.maxEntries} entries); further results stay local`)
        }
        return
      }
      await atomicWrite(this.dir, join(this.dir, key), JSON.stringify({ kind, at: Date.now() }))
      if (!exists) this.count++
    } catch {}
  }

  /** Pending entries (claims of crashed processes included), results before manifests. */
  async list(): Promise<Entry[]> {
    const out: Entry[] = []
    const now = Date.now()
    for (const name of await this.names()) {
      const key = name.slice(0, 64)
      if (!isValidKey(key)) continue
      const claim = name.length > 64
      if (claim && !name.endsWith('.claim')) continue
      try {
        if (claim && now - (await stat(join(this.dir, name))).mtimeMs < CLAIM_STALE_MS) continue
        const v = JSON.parse(await readFile(join(this.dir, name), 'utf8')) as { kind?: unknown; at?: unknown }
        const kind = v.kind === 'manifest' ? 'manifest' : 'blob'
        out.push({ key, kind, at: typeof v.at === 'number' ? v.at : 0, file: name })
      } catch {}
    }
    return out.sort((a, b) => (a.kind === b.kind ? a.at - b.at : a.kind === 'blob' ? -1 : 1))
  }

  /** Moves an entry to a claim file of ours; undefined if another process got it first. */
  async claim(e: Entry): Promise<string | undefined> {
    const claim = `${e.key}.${process.pid}.${randomBytes(4).toString('hex')}.claim`
    try {
      await rename(join(this.dir, e.file), join(this.dir, claim))
      return claim
    } catch {
      return undefined
    }
  }

  /** Done with a claim: delete it (uploaded / dropped). */
  async finish(claim: string): Promise<void> {
    await unlink(join(this.dir, claim)).catch(() => {})
    if (this.count !== undefined && this.count > 0) this.count--
  }

  /** Upload failed: put the entry back, unless the key was queued again meanwhile. */
  async abandon(e: Entry, claim: string): Promise<void> {
    const target = join(this.dir, e.key)
    try {
      await stat(target)
      await unlink(join(this.dir, claim)).catch(() => {})
    } catch {
      await rename(join(this.dir, claim), target).catch(() => {})
    }
  }

  get maxAgeMs(): number {
    return this.opts.maxAgeMs ?? PENDING_MAX_AGE_MS
  }
}

export interface FlushResult {
  uploaded: number
  /** expired, vanished from the local store, or already on the remote */
  dropped: number
  /** of `dropped`: entries the remote already held (same bytes, or a manifest with nothing to add) */
  present?: number
  /** entries still queued (remote unavailable, or the deadline passed) */
  remaining: number
}

/**
 * Uploads queued keys from `local` to `remote`: blobs as they are; manifests
 * through the same merge as normal uploads (the remote's current entries are
 * read and merged with the local ones before the put). Stops (leaving the rest
 * queued) once the remote stops accepting writes or `signal` aborts.
 */
export async function flushPending(
  queue: PendingQueue,
  local: LocalStore,
  remote: TurboRemoteStore,
  opts: { concurrency?: number; signal?: AbortSignal; onListed?: (n: number) => void } = {},
): Promise<FlushResult> {
  const res: FlushResult = { uploaded: 0, dropped: 0, present: 0, remaining: 0 }
  let entries: Entry[]
  try {
    entries = await queue.list()
  } catch {
    return res
  }
  opts.onListed?.(entries.length)
  const done = async (claim: string, present = false) => {
    res.dropped++
    if (present) res.present!++
    await queue.finish(claim)
  }
  const stopped = () => opts.signal?.aborted || !remote.writable || remote.isDisabled
  const one = async (e: Entry) => {
    if (stopped()) return void res.remaining++
    const claim = await queue.claim(e)
    if (!claim) return
    try {
      const data = await local.get(e.key).catch(() => undefined)
      if (!data || Date.now() - e.at > queue.maxAgeMs) {
        res.dropped++
        return void (await queue.finish(claim))
      }
      // What the remote has now (reads are batched): an upload it does not need is skipped.
      const theirs = await remote.get(e.key)
      let body = data
      if (e.kind === 'manifest') {
        const mine = decodeManifest(data)
        if (!mine) return void (await done(claim))
        const theirsM = theirs ? decodeManifest(theirs) : undefined
        const merged = unionManifests([mine, theirsM])!
        body = encodeJson(merged)
        if (theirsM && Buffer.from(body).equals(Buffer.from(encodeJson(unionManifests([theirsM])!)))) return void (await done(claim, true))
      } else if (theirs && Buffer.from(theirs).equals(Buffer.from(data))) return void (await done(claim, true))
      const outcome: PutOutcome = await remote.tryPut(e.key, body)
      if (outcome === 'ok') {
        res.uploaded++
        await queue.finish(claim)
      } else if (outcome === 'rejected') {
        res.dropped++
        await queue.finish(claim)
      } else {
        res.remaining++
        await queue.abandon(e, claim)
      }
    } catch {
      res.remaining++
      await queue.abandon(e, claim)
    }
  }
  // Blobs first, then manifests (a manifest entry is useless without its result).
  const blobs = entries.filter((e) => e.kind === 'blob')
  const manifests = entries.filter((e) => e.kind === 'manifest')
  for (const group of [blobs, manifests]) {
    let next = 0
    const workers = Array.from({ length: Math.min(opts.concurrency ?? 64, group.length) }, async () => {
      while (next < group.length) await one(group[next++]!)
    })
    await Promise.all(workers)
  }
  return res
}

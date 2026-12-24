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
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as Schema from 'effect/Schema'
import { decodeManifest, encodeJson, unionManifests } from '../records.js'
import { atomicWrite, hasTag, isValidKey } from './BlobFiles.js'
import { getOrNone } from './LocalStore.js'
import type { LocalStoreShape } from './LocalStore.js'
import * as Remote from './RemoteCache.js'
import type { RemoteCacheShape } from './RemoteCache.js'

export const PENDING_MAX_ENTRIES = 10_000
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const CLAIM_STALE_MS = 2 * 60 * 1000

export type PendingKind = 'blob' | 'manifest'

export interface PendingEntry {
  readonly key: string
  readonly kind: PendingKind
  readonly at: number
  /** current file name in the pending dir */
  readonly file: string
}

const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.optional(Schema.Unknown), at: Schema.optional(Schema.Unknown) })),
)

export interface PendingQueueShape {
  readonly dir: string
  readonly maxAgeMs: number
  /** Remembers `key` for a later upload; best effort. */
  readonly add: (key: string, kind: PendingKind) => Effect.Effect<void>
  /** Pending entries (claims of crashed processes included), results before manifests. */
  readonly list: Effect.Effect<ReadonlyArray<PendingEntry>, PlatformError>
  /** Moves an entry to a claim file of ours; none if another process got it first. */
  readonly claim: (entry: PendingEntry) => Effect.Effect<Option.Option<string>>
  /** Done with a claim (uploaded or dropped): deletes it. */
  readonly finish: (claim: string) => Effect.Effect<void>
  /** Upload failed: puts the entry back, unless the key was queued again meanwhile. */
  readonly abandon: (entry: PendingEntry, claim: string) => Effect.Effect<void>
}

export interface PendingQueueOptions {
  readonly maxEntries?: number | undefined
  readonly maxAgeMs?: number | undefined
}

export class PendingQueue extends Context.Service<PendingQueue, PendingQueueShape>()('vitest-cas/PendingQueue') {
  static readonly make = Effect.fnUntraced(function* (storeDir: string, options: PendingQueueOptions = {}) {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const dir = paths.join(storeDir, 'v1', 'pending')
    const maxEntries = options.maxEntries ?? PENDING_MAX_ENTRIES
    const at = (file: string) => paths.join(dir, file)
    let count: number | undefined
    let warnedFull = false

    const names = fs.readDirectory(dir).pipe(Effect.catchIf((e) => hasTag(e, 'NotFound'), () => Effect.succeed<Array<string>>([])))
    const exists = (file: string) => Effect.isSuccess(fs.stat(at(file)))

    const readEntry = Effect.fnUntraced(function* (name: string, now: number) {
      const key = name.slice(0, 64)
      const isClaim = name.length > 64
      if (!isValidKey(key) || (isClaim && !name.endsWith('.claim'))) return Option.none<PendingEntry>()
      if (isClaim) {
        const mtime = Option.flatMap(yield* Effect.option(fs.stat(at(name))), (s) => s.mtime)
        if (Option.isNone(mtime) || now - mtime.value.getTime() < CLAIM_STALE_MS) return Option.none<PendingEntry>()
      }
      const entry = Option.flatMap(yield* Effect.option(fs.readFileString(at(name))), decodeEntry)
      return Option.map(
        entry,
        (v): PendingEntry => ({ key, kind: v.kind === 'manifest' ? 'manifest' : 'blob', at: typeof v.at === 'number' ? v.at : 0, file: name }),
      )
    })

    return {
      dir,
      maxAgeMs: options.maxAgeMs ?? PENDING_MAX_AGE_MS,
      add: Effect.fnUntraced(
        function* (key, kind) {
          if (!isValidKey(key)) return
          count ??= (yield* names).length
          const known = yield* exists(key)
          if (!known && count >= maxEntries) {
            if (warnedFull) return
            warnedFull = true
            return yield* Effect.logWarning(`vitest-cas: warning: upload queue full (${maxEntries} entries); further results stay local`)
          }
          const now = yield* Clock.currentTimeMillis
          yield* Effect.provide(atomicWrite(at(key), JSON.stringify({ kind, at: now })), context)
          if (!known) count++
        },
        (add) => Effect.ignore(add),
      ),
      list: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const entries = yield* Effect.forEach(yield* names, (name) => readEntry(name, now), { concurrency: 16 })
        return entries.flatMap(Option.toArray).sort((a, b) => (a.kind === b.kind ? a.at - b.at : a.kind === 'blob' ? -1 : 1))
      }),
      claim: (entry) => {
        const claim = `${entry.key}.${crypto.randomUUID()}.claim`
        return Effect.option(Effect.as(fs.rename(at(entry.file), at(claim)), claim))
      },
      finish: (claim) =>
        Effect.map(Effect.ignore(fs.remove(at(claim), { force: true })), () => {
          if (count) count--
        }),
      abandon: (entry, claim) =>
        Effect.flatMap(exists(entry.key), (queuedAgain) =>
          Effect.ignore(queuedAgain ? fs.remove(at(claim), { force: true }) : fs.rename(at(claim), at(entry.key))),
        ),
    } satisfies PendingQueueShape as PendingQueueShape
  })

  static readonly layer = (
    storeDir: string,
    options?: PendingQueueOptions,
  ): Layer.Layer<PendingQueue, never, FileSystem.FileSystem | Path.Path> => Layer.effect(PendingQueue, PendingQueue.make(storeDir, options))
}

export interface FlushResult {
  readonly uploaded: number
  /** expired, vanished from the local store, or already on the remote */
  readonly dropped: number
  /** of `dropped`: entries the remote already held (same bytes, or a manifest with nothing to add) */
  readonly present: number
  /** entries still queued (the remote is unavailable) */
  readonly remaining: number
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((x, i) => x === b[i])

type EntryOutcome = 'uploaded' | 'dropped' | 'present' | 'remaining' | 'taken'

/**
 * Uploads queued keys from `local` to `remote`: blobs as they are; manifests
 * through the same merge as normal uploads (the remote's current entries are
 * read and merged with the local ones before the put). Leaves the rest queued once
 * the remote stops accepting writes, and puts claimed entries back if interrupted.
 */
export const flushPending = Effect.fn('vitest-cas.flushPending')(function* (
  queue: PendingQueueShape,
  local: LocalStoreShape,
  remote: RemoteCacheShape,
  options: { readonly concurrency?: number; readonly onListed?: (n: number) => void } = {},
) {
  const entries = yield* Effect.orElseSucceed(queue.list, (): ReadonlyArray<PendingEntry> => [])
  options.onListed?.(entries.length)

  /** What to upload for `entry`, unless that is settled already. */
  const bodyFor = Effect.fnUntraced(function* (entry: PendingEntry) {
    const mine = yield* getOrNone(local, entry.key)
    const now = yield* Clock.currentTimeMillis
    if (Option.isNone(mine) || now - entry.at > queue.maxAgeMs) return 'dropped' as const
    // What the remote has now (reads are batched): an upload it does not need is skipped.
    const theirs = Option.getOrUndefined(yield* Remote.get(remote, entry.key))
    if (entry.kind === 'blob') return theirs && sameBytes(theirs, mine.value) ? ('present' as const) : mine.value
    const manifest = decodeManifest(mine.value)
    if (!manifest) return 'dropped' as const
    const theirManifest = theirs && decodeManifest(theirs)
    const body = encodeJson(unionManifests([manifest, theirManifest]))
    return theirManifest && sameBytes(body, encodeJson(unionManifests([theirManifest]))) ? ('present' as const) : body
  })

  const flushOne = (entry: PendingEntry): Effect.Effect<EntryOutcome> =>
    Effect.suspend(() => {
      const { disabled, writable } = remote.status()
      if (disabled || !writable) return Effect.succeed<EntryOutcome>('remaining')
      return Effect.acquireUseRelease(
        queue.claim(entry),
        Option.match({
          onNone: () => Effect.succeed<EntryOutcome>('taken'),
          onSome: () =>
            Effect.flatMap(bodyFor(entry), (body): Effect.Effect<EntryOutcome> => {
              if (typeof body === 'string') return Effect.succeed(body)
              return Effect.map(remote.put(entry.key, body), (outcome) =>
                outcome === 'ok' ? 'uploaded' : outcome === 'rejected' ? 'dropped' : 'remaining',
              )
            }),
        }),
        (claim, exit) => {
          if (Option.isNone(claim)) return Effect.void
          const settled = exit._tag === 'Success' && exit.value !== 'remaining'
          return settled ? queue.finish(claim.value) : queue.abandon(entry, claim.value)
        },
      )
    })

  const tally = { uploaded: 0, dropped: 0, present: 0, remaining: 0, taken: 0 }
  // Blobs first, then manifests (a manifest entry is useless without its result).
  for (const kind of ['blob', 'manifest'] as const) {
    yield* Effect.forEach(
      entries.filter((e) => e.kind === kind),
      (entry) => Effect.map(flushOne(entry), (outcome) => void tally[outcome]++),
      { concurrency: options.concurrency ?? 64, discard: true },
    )
  }
  const { uploaded, present, remaining } = tally
  return { uploaded, dropped: tally.dropped + present, present, remaining } satisfies FlushResult as FlushResult
})

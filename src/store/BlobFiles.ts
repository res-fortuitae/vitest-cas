/**
 * Blobs as files, shared by the local store and the filesystem server backend, so a
 * directory written by one can be served by the other.
 * Layout: `<dir>/v1/blobs/<key[0..2]>/<key>`, the signature in `<key>.tag`.
 */
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import type { PlatformError, SystemErrorTag } from 'effect/PlatformError'
import * as Path from 'effect/Path'

const KEY_RE = /^[0-9a-f]{64}$/

/** True if `key` is a lowercase 64-char hex sha256. */
export const isValidKey = (key: unknown): key is string => typeof key === 'string' && KEY_RE.test(key)

export const hasTag = (error: PlatformError, ...tags: ReadonlyArray<SystemErrorTag>): boolean =>
  (tags as ReadonlyArray<string>).includes(error.reason._tag)

/** Missing, a directory, or below something that is not one: no blob there. */
const isAbsent = (error: PlatformError) => hasTag(error, 'NotFound', 'BadResource')

const mtimeOf = (info: FileSystem.File.Info): number => Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() })

const HOUR_MS = 60 * 60 * 1000

/**
 * Writes `data` to a uniquely named file next to `path`, then renames it over the
 * target: readers see the old content or the new one, never a part. The directory is
 * created on demand, again if a concurrent `clear` removed it in between.
 */
export const atomicWrite = Effect.fnUntraced(function* (path: string, data: Uint8Array | string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const write = Effect.suspend(() => {
    const tmp = `${path}.${crypto.randomUUID()}.tmp`
    return fs.makeDirectory(paths.dirname(path), { recursive: true }).pipe(
      Effect.andThen(typeof data === 'string' ? fs.writeFileString(tmp, data) : fs.writeFile(tmp, data)),
      Effect.andThen(fs.rename(tmp, path)),
      Effect.onError(() => Effect.ignore(fs.remove(tmp, { force: true }))),
    )
  })
  yield* Effect.retry(write, { times: 2, while: (e) => hasTag(e, 'NotFound') })
})

export interface BlobFiles {
  readonly dir: string
  /** Path of the blob file of a valid key. */
  readonly pathFor: (key: string) => string
  /** Marks the blob as used, so `prune` drops the least recently used first. */
  readonly get: (key: string) => Effect.Effect<Option.Option<Uint8Array>, PlatformError>
  readonly put: (key: string, data: Uint8Array) => Effect.Effect<void, PlatformError>
  readonly size: (key: string) => Effect.Effect<Option.Option<number>>
  readonly getTag: (key: string) => Effect.Effect<string | undefined>
  readonly setTag: (key: string, tag: string | undefined) => Effect.Effect<void, PlatformError>
  readonly stats: Effect.Effect<{ readonly blobs: number; readonly bytes: number }, PlatformError>
  /** Removes blobs not written or read within `olderThanMs`; the number removed. */
  readonly prune: (olderThanMs: number) => Effect.Effect<number, PlatformError>
  /** Removes all blobs. Leases are left alone (they belong to running processes). */
  readonly clear: Effect.Effect<void, PlatformError>
}

export const make = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
  const blobDir = paths.join(dir, 'v1', 'blobs')
  const pathFor = (key: string) => paths.join(blobDir, key.slice(0, 2), key)
  const write = (path: string, data: Uint8Array | string) => Effect.provide(atomicWrite(path, data), context)

  /** Every file in the blob directory, tmp files and sidecars included. */
  const files = Effect.gen(function* () {
    const shards = yield* fs.readDirectory(blobDir).pipe(
      Effect.catchIf((e) => hasTag(e, 'NotFound'), () => Effect.succeed<Array<string>>([])),
    )
    const perShard = yield* Effect.forEach(
      shards,
      (shard) =>
        fs.readDirectory(paths.join(blobDir, shard)).pipe(
          Effect.orElseSucceed((): Array<string> => []),
          Effect.map((names) => names.map((name) => ({ name, path: paths.join(blobDir, shard, name) }))),
        ),
      { concurrency: 16 },
    )
    return perShard.flat()
  })

  const statOf = (path: string) => Effect.option(fs.stat(path))

  return {
    dir,
    pathFor,
    get: (key) => {
      const path = pathFor(key)
      return fs.readFile(path).pipe(
        Effect.tap(() => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.ignore(fs.utimes(path, new Date(now), new Date(now))))),
        Effect.map(Option.some),
        Effect.catchIf(isAbsent, () => Effect.succeedNone),
      )
    },
    put: (key, data) => write(pathFor(key), data),
    size: (key) =>
      Effect.map(
        statOf(pathFor(key)),
        Option.flatMap((s) => (s.type === 'File' ? Option.some(Number(s.size)) : Option.none())),
      ),
    getTag: (key) =>
      fs.readFileString(`${pathFor(key)}.tag`).pipe(
        Effect.map((tag) => tag.trim() || undefined),
        Effect.orElseSucceed(() => undefined),
      ),
    setTag: (key, tag) => (tag ? write(`${pathFor(key)}.tag`, tag) : Effect.ignore(fs.remove(`${pathFor(key)}.tag`, { force: true }))),
    stats: Effect.gen(function* () {
      const blobs = (yield* files).filter((f) => isValidKey(f.name))
      const infos = yield* Effect.forEach(blobs, (f) => statOf(f.path), { concurrency: 16 })
      let count = 0
      let bytes = 0
      for (const info of infos) {
        if (Option.isNone(info) || info.value.type !== 'File') continue
        count++
        bytes += Number(info.value.size)
      }
      return { blobs: count, bytes }
    }),
    prune: Effect.fnUntraced(function* (olderThanMs) {
      const now = yield* Clock.currentTimeMillis
      const cutoff = now - olderThanMs
      // Tmp files of crashed writers go too, but never one that may still be written.
      const tmpCutoff = Math.min(cutoff, now - HOUR_MS)
      const removed = yield* Effect.forEach(
        yield* files,
        Effect.fnUntraced(function* (file) {
          const blob = isValidKey(file.name)
          if (!blob && !file.name.endsWith('.tmp')) return 0
          const info = yield* statOf(file.path)
          if (Option.isNone(info) || info.value.type !== 'File' || mtimeOf(info.value) >= (blob ? cutoff : tmpCutoff)) return 0
          const ok = yield* Effect.isSuccess(fs.remove(file.path))
          if (!blob) return 0
          yield* Effect.ignore(fs.remove(`${file.path}.tag`, { force: true }))
          return ok ? 1 : 0
        }),
        { concurrency: 16 },
      )
      return removed.reduce<number>((a, b) => a + b, 0)
    }),
    clear: fs.remove(blobDir, { recursive: true, force: true }),
  } satisfies BlobFiles as BlobFiles
})

import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { PlatformError } from 'effect/PlatformError'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Memo } from './Memo.js'

/**
 * sha256 over an unambiguous encoding of `parts`: each part is prefixed with its
 * byte length as a 64-bit big-endian integer, so `("ab","c")` and `("a","bc")`
 * (or a different number of parts) can never produce the same input stream.
 * Strings are UTF-8 encoded. Returns lowercase hex (64 chars).
 */
export function sha256Hex(...parts: Array<string | Uint8Array>): string {
  const h = createHash('sha256')
  const len = Buffer.alloc(8)
  for (const part of parts) {
    // Hot path (one call per content key, many parts): let the hash encode strings
    // natively instead of allocating a UTF-8 copy per part.
    const n = typeof part === 'string' ? Buffer.byteLength(part, 'utf8') : part.byteLength
    len.writeUInt32BE(Math.floor(n / 0x1_0000_0000), 0)
    len.writeUInt32BE(n >>> 0, 4)
    h.update(len)
    if (typeof part === 'string') h.update(part, 'utf8')
    else h.update(part)
  }
  return h.digest('hex')
}

/** Marker returned for a file that does not exist. Never a valid hex digest. */
export const MISSING = 'missing'

/**
 * Root-relative POSIX path, no leading `./`. Relative inputs are interpreted
 * relative to `root`. Paths outside root come back as `../...`.
 */
export function toRootRelative(root: string, path: string): string {
  // Fast paths for what keys, manifests and dependency records hold: an already
  // root-relative POSIX path, or a normalized absolute path inside the root.
  if (isCleanRelative(path)) return path
  if (sep === '/' && path.charCodeAt(0) === 47 && isAbsolute(root)) {
    const r = resolvedRoot(root)
    if (path.length > r.length + 1 && path.charCodeAt(r.length) === 47 && path.startsWith(r)) {
      const rest = path.slice(r.length + 1)
      if (isCleanRelative(rest)) return rest
    }
  }
  const abs = isAbsolute(path) ? path : resolve(root, path)
  let rel = relative(resolve(root), resolve(abs))
  // One side may be spelled through a symlink (macOS /var -> /private/var; Vite
  // reports real paths, Vitest's root may not be): compare real paths instead.
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    const real = relative(realish(resolve(root)), realish(resolve(abs)))
    if (!(real === '..' || real.startsWith('..' + sep) || isAbsolute(real))) rel = real
  }
  if (sep === '\\') rel = rel.replace(/\\/g, '/')
  while (rel.startsWith('./')) rel = rel.slice(2)
  return rel === '' ? '.' : rel
}

let lastRoot: string | undefined
let lastRootResolved = ''
/** `resolve(root)` for an absolute root, memoized for the last root seen. */
function resolvedRoot(root: string): string {
  if (root !== lastRoot) {
    lastRootResolved = resolve(root)
    lastRoot = root
  }
  return lastRootResolved
}

/**
 * True if `p` is relative, uses `/` only and has no empty, `.` or `..` segment, so
 * that `toRootRelative(root, p) === p` for every root (resolve + relative is the
 * identity on it). Backslashes and `:` (Windows separators and drive prefixes) take
 * the general path.
 */
function isCleanRelative(p: string): boolean {
  if (p === '' || p.charCodeAt(0) === 47 /* / */ || p.includes('\\') || p.includes(':')) return false
  for (const seg of p.split('/')) if (seg === '' || seg === '.' || seg === '..') return false
  return true
}

const realCache = new Map<string, string>()

/** realpath of `p`, or of its closest existing ancestor joined with the rest (memoized). */
export function realish(p: string): string {
  let r = realCache.get(p)
  if (r !== undefined) return r
  try {
    r = realpathSync(p)
  } catch {
    const parent = dirname(p)
    r = parent === p ? p : join(realish(parent), basename(p))
  }
  if (realCache.size > 50_000) realCache.clear()
  realCache.set(p, r)
  return r
}

/** Directory entry names that never enter a directory listing (VCS, OS and editor noise). */
const NOISE_NAMES = new Set(['node_modules', '.git', '.hg', '.svn', '.DS_Store', 'Thumbs.db'])
/** Entry name suffixes that never enter a listing: logs, temp and swap files. */
const NOISE_SUFFIXES = ['.log', '.tmp', '.swp', '.swo', '~']

/** True for entries that are never module inputs (see README, "Strict directory inputs"). */
export function isListingNoise(name: string): boolean {
  return NOISE_NAMES.has(name) || NOISE_SUFFIXES.some((s) => name.endsWith(s))
}

/** One directory entry: name + type (`f` file, `d` directory, `l` symlink, `o` other). */
export type DirEntry = readonly [name: string, type: 'f' | 'd' | 'l' | 'o']

export interface FileHasherOptions {
  /**
   * Extra entries to leave out of directory listings (absolute path => true), e.g.
   * the Vite cache dir or test files. Noise names (see `isListingNoise`) are always left out.
   */
  ignore?: (absPath: string) => boolean
}

/** A file's contents differ between two reads that must agree. */
export class InputChanged extends Data.TaggedError('InputChanged')<{ readonly path: string }> {
  override get message(): string {
    return `${this.path} changed while it was being hashed`
  }
}

export type HashError = PlatformError | InputChanged

const TYPE_LETTER: Partial<Record<FileSystem.File.Type, DirEntry[1]>> = { File: 'f', Directory: 'd', SymbolicLink: 'l' }

const digest = (data: Uint8Array | undefined): string => (data ? createHash('sha256').update(data).digest('hex') : MISSING)

/** No such path (`BadResource` also covers "is a directory", so look at the errno). */
const isMissing = (error: PlatformError): boolean => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Hashes file contents (sha256 hex), memoized per absolute path for the lifetime of
 * the instance. Concurrent calls for the same file share one read. A missing file
 * hashes as "missing"; other errors fail (and are not memoized, so a later call
 * retries). Also lists directories (names + types, never contents) the same way.
 */
export class FileHasher {
  readonly root: string
  readonly #hashes = new Memo<string, string, HashError>()
  readonly #dirs = new Memo<string, readonly DirEntry[] | undefined, HashError>()
  readonly #data = new Memo<string, Buffer | undefined, HashError>()
  readonly #derived = new Memo<string, unknown, HashError>()
  /** input path -> absolute path (resolving is a hot spot: every key resolves every dep) */
  readonly #absMemo = new Map<string, string>()

  private constructor(
    root: string,
    private readonly fs: FileSystem.FileSystem,
    private readonly options: FileHasherOptions,
  ) {
    this.root = resolve(root)
  }

  static make(root: string, options: FileHasherOptions = {}): Effect.Effect<FileHasher, never, FileSystem.FileSystem> {
    return Effect.map(FileSystem.FileSystem, (fs) => new FileHasher(root, fs, options))
  }

  #abs(path: string): string {
    let abs = this.#absMemo.get(path)
    if (abs === undefined) {
      abs = isAbsolute(path) ? resolve(path) : resolve(this.root, path)
      this.#absMemo.set(path, abs)
    }
    return abs
  }

  #readFile(abs: string): Effect.Effect<Buffer | undefined, PlatformError> {
    return this.fs.readFile(abs).pipe(
      Effect.map((b): Buffer | undefined => Buffer.from(b.buffer, b.byteOffset, b.byteLength)),
      Effect.catchIf(isMissing, () => Effect.succeed(undefined)),
    )
  }

  hashFile(path: string): Effect.Effect<string, HashError> {
    return Effect.suspend(() => {
      const abs = this.#abs(path)
      return this.#hashes.get(abs, () => Effect.map(this.#readFile(abs), digest))
    })
  }

  /** `hashFile` of every path, in order. */
  hashFiles(paths: readonly string[]): Effect.Effect<string[], HashError> {
    return Effect.suspend(() => {
      const abs = paths.map((p) => this.#abs(p))
      return this.#hashes.getAll(abs, (p) => Effect.map(this.#readFile(p), digest))
    })
  }

  /** The memoized hash of `path`, if this instance has hashed it; never reads. */
  peekFile(path: string): Effect.Effect<string, HashError> | undefined {
    return this.#hashes.peek(this.#abs(path))
  }

  /**
   * Contents of `path` (undefined if missing), memoized, and always the bytes whose
   * hash `hashFile` returns for this instance: the first read seeds the hash memo,
   * and a file hashed earlier that changed since fails instead of disagreeing.
   */
  read(path: string): Effect.Effect<Buffer | undefined, HashError> {
    return Effect.suspend(() => {
      const abs = this.#abs(path)
      return this.#data.get(abs, () =>
        Effect.gen({ self: this }, function* () {
          const earlier = this.#hashes.peek(abs)
          if (earlier) {
            const data = yield* this.#readFile(abs)
            if ((yield* earlier) !== digest(data)) return yield* new InputChanged({ path: abs })
            return data
          }
          // Hashed as part of this read, so that a concurrent `hashFile` waits for it.
          let data: Buffer | undefined
          yield* this.#hashes.get(abs, () => Effect.map(this.#readFile(abs), (d) => digest((data = d))))
          return data
        }),
      )
    })
  }

  /** A value derived from `path`'s contents (as `read` returns them), memoized per `tag`. */
  derive<T>(path: string, tag: string, fn: (data: Buffer | undefined) => T): Effect.Effect<T, HashError> {
    return this.#derived.get(`${tag}\0${this.#abs(path)}`, () => Effect.map(this.read(path), fn)) as Effect.Effect<T, HashError>
  }

  /**
   * Sorted entries of a directory (noise and ignored entries left out), or
   * undefined if it does not exist / is not a directory.
   */
  listDir(path: string): Effect.Effect<readonly DirEntry[] | undefined, HashError> {
    return Effect.suspend(() => {
      const abs = this.#abs(path)
      return this.#dirs.get(abs, () => this.#listEntries(abs))
    })
  }

  /** `listDir` of every path, in order. */
  listDirs(paths: readonly string[]): Effect.Effect<Array<readonly DirEntry[] | undefined>, HashError> {
    return Effect.suspend(() => this.#dirs.getAll(paths.map((p) => this.#abs(p)), (abs) => this.#listEntries(abs)))
  }

  /** The memoized listing of `path`, if this instance has listed it; never reads. */
  peekDir(path: string): Effect.Effect<readonly DirEntry[] | undefined, HashError> | undefined {
    return this.#dirs.peek(this.#abs(path))
  }

  #listEntries(abs: string): Effect.Effect<readonly DirEntry[] | undefined, PlatformError> {
    return this.fs.readDirectoryEntries(abs).pipe(
      Effect.map((entries): readonly DirEntry[] | undefined =>
        entries
          .filter((e) => !isListingNoise(e.name) && !this.options.ignore?.(resolve(abs, e.name)))
          .map((e): DirEntry => [e.name, TYPE_LETTER[e.type] ?? 'o'])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
      Effect.catchIf(isMissing, () => Effect.succeed(undefined)),
    )
  }
}

/**
 * Listing hashes by listing. Listings come from `FileHasher.listDir`'s memo (one
 * array per directory per hasher) and are never mutated, so a hash computed once
 * stays valid; every content key hashes the listings of all its directories.
 */
const listingHashes = new WeakMap<readonly DirEntry[], string>()

/** Hash of a listing (`"missing"` for a missing directory). */
export function hashListing(entries: readonly DirEntry[] | undefined): string {
  if (!entries) return MISSING
  let h = listingHashes.get(entries)
  if (h === undefined) {
    h = sha256Hex('vitest-cas:dir', String(entries.length), ...entries.flatMap(([n, t]) => [n, t]))
    listingHashes.set(entries, h)
  }
  return h
}

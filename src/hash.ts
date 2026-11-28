import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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

/**
 * Hashes file contents (sha256 hex), memoized per absolute path for the
 * lifetime of the instance. Concurrent calls for the same file share one read.
 * ENOENT/ENOTDIR resolve to the literal "missing"; other errors reject (and are
 * not memoized, so a later call retries).
 *
 * Also lists directories (names + types, never contents), memoized the same way.
 */
export class FileHasher {
  readonly root: string
  readonly #memo = new Map<string, Promise<string>>()
  readonly #dirs = new Map<string, Promise<readonly DirEntry[] | undefined>>()
  readonly #data = new Map<string, Promise<Buffer | undefined>>()
  readonly #derived = new Map<string, Promise<unknown>>()
  readonly #ignore: ((absPath: string) => boolean) | undefined
  /** input path -> absolute path (resolving is a hot spot: every key resolves every dep) */
  readonly #absMemo = new Map<string, string>()

  constructor(root: string, opts: FileHasherOptions = {}) {
    this.root = resolve(root)
    this.#ignore = opts.ignore
  }

  #abs(path: string): string {
    let abs = this.#absMemo.get(path)
    if (abs === undefined) {
      abs = isAbsolute(path) ? resolve(path) : resolve(this.root, path)
      this.#absMemo.set(path, abs)
    }
    return abs
  }

  hashFile(path: string): Promise<string> {
    const abs = this.#abs(path)
    let p = this.#memo.get(abs)
    if (!p) {
      p = hashContents(abs)
      this.#memo.set(abs, p)
      p.catch(() => {
        if (this.#memo.get(abs) === p) this.#memo.delete(abs)
      })
    }
    return p
  }

  /** The memoized hash of `path`, if this instance has hashed it; never reads. */
  peekFile(path: string): Promise<string> | undefined {
    return this.#memo.get(this.#abs(path))
  }

  /**
   * Contents of `path` (undefined if missing), memoized, and always the bytes whose
   * hash `hashFile` returns for this instance: the first read seeds the hash memo,
   * and a file hashed earlier that changed since rejects instead of disagreeing.
   */
  read(path: string): Promise<Buffer | undefined> {
    const abs = this.#abs(path)
    let p = this.#data.get(abs)
    if (!p) {
      const earlier = this.#memo.get(abs)
      p = (async () => {
        let buf: Buffer | undefined
        try {
          buf = await readFile(abs)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
        }
        const hash = buf ? createHash('sha256').update(buf).digest('hex') : MISSING
        if (earlier && (await earlier) !== hash) throw new Error(`${abs} changed while it was being hashed`)
        return buf
      })()
      this.#data.set(abs, p)
      if (!earlier) {
        const h = p.then((buf) => (buf ? createHash('sha256').update(buf).digest('hex') : MISSING))
        this.#memo.set(abs, h)
        h.catch(() => {
          if (this.#memo.get(abs) === h) this.#memo.delete(abs)
        })
      }
      p.catch(() => {
        if (this.#data.get(abs) === p) this.#data.delete(abs)
      })
    }
    return p
  }

  /** A value derived from `path`'s contents (as `read` returns them), memoized per `tag`. */
  derive<T>(path: string, tag: string, fn: (data: Buffer | undefined) => T): Promise<T> {
    const key = `${tag}\0${this.#abs(path)}`
    let p = this.#derived.get(key) as Promise<T> | undefined
    if (!p) {
      p = this.read(path).then(fn)
      this.#derived.set(key, p)
      p.catch(() => {
        if (this.#derived.get(key) === p) this.#derived.delete(key)
      })
    }
    return p
  }

  /**
   * Sorted entries of a directory (noise and ignored entries left out), or
   * undefined if it does not exist / is not a directory.
   */
  listDir(path: string): Promise<readonly DirEntry[] | undefined> {
    const abs = this.#abs(path)
    let p = this.#dirs.get(abs)
    if (!p) {
      p = listEntries(abs, this.#ignore)
      this.#dirs.set(abs, p)
      p.catch(() => {
        if (this.#dirs.get(abs) === p) this.#dirs.delete(abs)
      })
    }
    return p
  }

  /** The memoized listing of `path`, if this instance has listed it; never reads. */
  peekDir(path: string): Promise<readonly DirEntry[] | undefined> | undefined {
    return this.#dirs.get(this.#abs(path))
  }
}

async function listEntries(
  abs: string,
  ignore: ((absPath: string) => boolean) | undefined,
): Promise<DirEntry[] | undefined> {
  let dirents
  try {
    dirents = await readdir(abs, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
  const out: DirEntry[] = []
  for (const d of dirents) {
    if (isListingNoise(d.name)) continue
    if (ignore?.(resolve(abs, d.name))) continue
    out.push([d.name, d.isFile() ? 'f' : d.isDirectory() ? 'd' : d.isSymbolicLink() ? 'l' : 'o'])
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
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

async function hashContents(abs: string): Promise<string> {
  try {
    const buf = await readFile(abs)
    return createHash('sha256').update(buf).digest('hex')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return MISSING
    throw err
  }
}

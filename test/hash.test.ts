import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Hash from '../src/hash.js'
import { hashListing, sha256Hex, toRootRelative } from '../src/hash.js'
import { FileHasher } from './support/hash.js'

describe('sha256Hex', () => {
  it('returns 64 lowercase hex chars', () => {
    expect(sha256Hex('a')).toMatch(/^[0-9a-f]{64}$/)
  })
  it('is unambiguous across part boundaries', () => {
    expect(sha256Hex('ab', 'c')).not.toBe(sha256Hex('a', 'bc'))
    expect(sha256Hex('abc')).not.toBe(sha256Hex('ab', 'c'))
    expect(sha256Hex('a', '')).not.toBe(sha256Hex('a'))
    expect(sha256Hex('', '')).not.toBe(sha256Hex(''))
    expect(sha256Hex()).not.toBe(sha256Hex(''))
  })
  it('is not a plain hash of the concatenation', () => {
    expect(sha256Hex('abc')).not.toBe(createHash('sha256').update('abc').digest('hex'))
  })
  it('treats strings as utf-8 bytes', () => {
    expect(sha256Hex('é')).toBe(sha256Hex(new TextEncoder().encode('é')))
  })
  it('is deterministic', () => {
    expect(sha256Hex('x', new Uint8Array([1, 2]))).toBe(sha256Hex('x', new Uint8Array([1, 2])))
  })
  it('keeps its encoding stable (every stored key depends on it)', () => {
    // Golden values from the original TextEncoder + writeBigUInt64BE implementation.
    expect(sha256Hex()).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('a')).toBe('3b196fd4907bedf51c3090e9835f2f7cb61e7ee1b2299ea3b8fed9b4183a822a')
    expect(sha256Hex('ab', 'c', 'é', new Uint8Array([0, 1, 255]), '')).toBe(
      'd5f1b78bb922baa5ee75a3829b8b13dfcc89325a28b4b4912fcbc4d6e33300b7',
    )
    const manual = createHash('sha256')
    for (const part of ['ab', '\u{1F600}x']) {
      const bytes = new TextEncoder().encode(part)
      const len = Buffer.alloc(8)
      len.writeBigUInt64BE(BigInt(bytes.byteLength))
      manual.update(len).update(bytes)
    }
    expect(sha256Hex('ab', '\u{1F600}x')).toBe(manual.digest('hex'))
  })
})

describe('hashListing', () => {
  it('keeps its encoding stable', () => {
    expect(hashListing([['a.ts', 'f'], ['b', 'd']])).toBe('b8e77dfeff0e1c54676fcf6c2012f085dddb07e9c614e2b6de2f48be38faeea8')
    expect(hashListing(undefined)).toBe('missing')
  })
  it('memoizes per listing without mixing up equal-length listings', () => {
    const a = [['x', 'f']] as const
    const b = [['y', 'f']] as const
    expect(hashListing(a)).toBe(hashListing(a))
    expect(hashListing(a)).not.toBe(hashListing(b))
    expect(hashListing([['x', 'f']])).toBe(hashListing(a))
  })
})

describe('toRootRelative', () => {
  it('relativizes absolute paths', () => {
    expect(toRootRelative('/r', '/r/src/a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r/', '/r/src/a.ts')).toBe('src/a.ts')
  })
  it('normalizes relative paths', () => {
    expect(toRootRelative('/r', './src/a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r', 'src/../src/./a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r', 'src/a.ts')).toBe('src/a.ts')
  })
  it('keeps paths outside root as ../', () => {
    expect(toRootRelative('/r/pkg', '/r/shared/x.ts')).toBe('../shared/x.ts')
  })
  it('returns clean relative paths unchanged and normalizes everything else as before', () => {
    expect(toRootRelative('/r', 'a')).toBe('a')
    expect(toRootRelative('/r', 'src/deep/a.test.ts')).toBe('src/deep/a.test.ts')
    expect(toRootRelative('/r', '.env')).toBe('.env')
    expect(toRootRelative('/r', '..')).toBe('..')
    expect(toRootRelative('/r', '../x')).toBe('../x')
    expect(toRootRelative('/r', 'a/../../x')).toBe('../x')
    expect(toRootRelative('/r', 'a//b')).toBe('a/b')
    expect(toRootRelative('/r', 'a/b/')).toBe('a/b')
    expect(toRootRelative('/r', 'a/.')).toBe('a')
    expect(toRootRelative('/r', '.')).toBe('.')
    expect(toRootRelative('/r', '')).toBe('.')
  })
  it('agrees with the general path for absolute paths under the root', () => {
    expect(toRootRelative('/r', '/r/src/a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r/', '/r/src/a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r/x/..', '/r/src/a.ts')).toBe('src/a.ts')
    expect(toRootRelative('/r', '/r')).toBe('.')
    expect(toRootRelative('/r', '/r/')).toBe('.')
    expect(toRootRelative('/r', '/rx/a.ts')).toBe('../rx/a.ts')
    expect(toRootRelative('/r', '/r/a/../../b.ts')).toBe('../b.ts')
    expect(toRootRelative('/r', '/r/a//b.ts')).toBe('a/b.ts')
    expect(toRootRelative('/', '/a/b.ts')).toBe('a/b.ts')
  })
  it('is independent of the root location', () => {
    expect(toRootRelative('/a/one', '/a/one/x/y.ts')).toBe(toRootRelative('/b/two', '/b/two/x/y.ts'))
  })
})

describe('FileHasher', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vcas-hash-'))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('hashes contents as plain sha256', async () => {
    await writeFile(join(dir, 'a.txt'), 'hello')
    const h = new FileHasher(dir)
    expect(await h.hashFile('a.txt')).toBe(createHash('sha256').update('hello').digest('hex'))
  })
  it('accepts absolute and relative paths to the same memo entry', async () => {
    await writeFile(join(dir, 'a.txt'), 'hello')
    const h = new FileHasher(dir)
    const a = await h.hashFile('a.txt')
    await writeFile(join(dir, 'a.txt'), 'changed')
    expect(await h.hashFile(join(dir, 'a.txt'))).toBe(a)
    expect(await new FileHasher(dir).hashFile('a.txt')).not.toBe(a)
  })
  it('returns "missing" for ENOENT and ENOTDIR', async () => {
    await writeFile(join(dir, 'file'), 'x')
    const h = new FileHasher(dir)
    expect(await h.hashFile('nope.ts')).toBe('missing')
    expect(await h.hashFile('file/child.ts')).toBe('missing')
  })
  it('rejects other errors (e.g. directory) without memoizing them', async () => {
    await mkdir(join(dir, 'd'))
    const h = new FileHasher(dir)
    await expect(h.hashFile('d')).rejects.toThrow()
    await rm(join(dir, 'd'), { recursive: true })
    await writeFile(join(dir, 'd'), 'now a file')
    expect(await h.hashFile('d')).toMatch(/^[0-9a-f]{64}$/)
  })
  it('content hash is independent of directory', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'vcas-hash2-'))
    try {
      await writeFile(join(dir, 'a.txt'), 'same')
      await writeFile(join(dir2, 'a.txt'), 'same')
      expect(await new FileHasher(dir).hashFile('a.txt')).toBe(await new FileHasher(dir2).hashFile('a.txt'))
    } finally {
      await rm(dir2, { recursive: true, force: true })
    }
  })
  it('shares one in-flight read for concurrent calls', async () => {
    let reads = 0
    const fs = FileSystem.makeNoop({ readFile: () => Effect.delay(Effect.sync(() => (reads++, new Uint8Array([120]))), 5) })
    const hash = await Effect.runPromise(
      Effect.gen(function* () {
        const h = yield* Hash.FileHasher.make(dir)
        const all = yield* Effect.forEach(['a.txt', join(dir, 'a.txt'), './a.txt'], (p) => h.hashFile(p), { concurrency: 'unbounded' })
        return new Set([...all, yield* h.hashFile('a.txt')])
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    )
    expect([...hash]).toEqual([createHash('sha256').update('x').digest('hex')])
    expect(reads).toBe(1)
  })
  it('exposes the resolved root', () => {
    expect(new FileHasher(dir + '/').root).toBe(dir)
  })
})

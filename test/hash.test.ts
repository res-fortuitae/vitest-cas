import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileHasher, sha256Hex, toRootRelative } from '../src/hash.js'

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
    await writeFile(join(dir, 'a.txt'), 'x')
    const h = new FileHasher(dir)
    const p1 = h.hashFile('a.txt')
    const p2 = h.hashFile(join(dir, 'a.txt'))
    const p3 = h.hashFile('./a.txt')
    expect(p1).toBe(p2)
    expect(p1).toBe(p3)
    expect(new Set(await Promise.all([p1, p2, p3])).size).toBe(1)
  })
  it('exposes the resolved root', () => {
    expect(new FileHasher(dir + '/').root).toBe(dir)
  })
})

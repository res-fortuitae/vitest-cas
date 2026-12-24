import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { manifestKey, nodeVersion } from '../src/fingerprint.js'
import { computeFingerprint, contentKey, FileHasher } from './support/hash.js'
import type { Fingerprint, FingerprintInput } from '../src/types.js'

const FILES: Record<string, string> = {
  'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  'vitest.config.ts': 'export default {}\n',
  'test/setup.ts': '// setup\n',
  'src/a.ts': 'export const a = 1\n',
  'src/b.ts': 'export const b = 2\n',
  'test/a.test.ts': "import { a } from '../src/a'\n",
  'fixtures/data.json': '{"x":1}\n',
  'fixtures/more/deep.txt': 'deep\n',
  'fixtures/node_modules/ignored.json': '{}\n',
}

const ENV_A = 'VCAS_TEST_ENV_A'
const ENV_B = 'VCAS_TEST_ENV_B'

const temps: string[] = []
async function makeRoot(files: Record<string, string> = FILES): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vcas-fp-'))
  temps.push(root)
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true })
    await writeFile(join(root, rel), content)
  }
  return root
}

function input(root: string, over: Partial<FingerprintInput> = {}): FingerprintInput {
  return {
    root,
    vitestVersion: '5.1.2',
    configFiles: ['vitest.config.ts', 'test/setup.ts'],
    env: [ENV_A],
    inputs: ['fixtures/**'],
    salt: 's1',
    ...over,
  }
}

async function keys(root: string, over: Partial<FingerprintInput> = {}, deps = ['src/a.ts', 'test/a.test.ts']) {
  const hasher = new FileHasher(root)
  const fp = await computeFingerprint(input(root, over), hasher)
  return {
    fp,
    manifest: manifestKey(fp, '', 'test/a.test.ts'),
    content: await contentKey(fp, '', 'test/a.test.ts', deps, hasher),
  }
}

beforeEach(() => {
  delete process.env[ENV_A]
  delete process.env[ENV_B]
})
afterEach(async () => {
  delete process.env[ENV_A]
  delete process.env[ENV_B]
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('cross-checkout stability', () => {
  it('same content in two different dirs => identical fingerprint, manifestKey, contentKey', async () => {
    process.env[ENV_A] = 'v'
    const r1 = await makeRoot()
    const r2 = await makeRoot()
    expect(r1).not.toBe(r2)
    const k1 = await keys(r1)
    const k2 = await keys(r2)
    expect(k1.fp).toEqual(k2.fp)
    expect(k1.manifest).toBe(k2.manifest)
    expect(k1.content).toBe(k2.content)
    for (const k of [k1.fp.key, k1.manifest, k1.content]) expect(k).toMatch(/^[0-9a-f]{64}$/)
  })
  it('absolute vs relative paths give the same keys', async () => {
    const root = await makeRoot()
    const h = new FileHasher(root)
    const fpRel = await computeFingerprint(input(root), h)
    const fpAbs = await computeFingerprint(
      input(root, { configFiles: [join(root, 'vitest.config.ts'), join(root, 'test/setup.ts')] }),
      new FileHasher(root),
    )
    expect(fpAbs.key).toBe(fpRel.key)
    const c1 = await contentKey(fpRel, '', 'test/a.test.ts', ['src/a.ts'], h)
    const c2 = await contentKey(fpRel, '', join(root, 'test/a.test.ts'), [join(root, 'src/a.ts'), './src/a.ts'], h)
    expect(c2).toBe(c1)
  })
  it('parts never contain the root dir', async () => {
    const root = await makeRoot()
    const { fp } = await keys(root)
    for (const v of Object.values(fp.parts)) expect(v).not.toContain(root)
  })
})

describe('fingerprint sensitivity', () => {
  it('exposes the expected parts', async () => {
    const root = await makeRoot()
    const { fp } = await keys(root)
    expect(Object.keys(fp.parts).sort()).toEqual(
      ['arch', 'config', 'env', 'envFiles', 'inputs', 'lockfile', 'node', 'options', 'platform', 'pmConfig', 'salt', 'schema', 'vite', 'vitest'].sort(),
    )
    expect(fp.parts.schema).toBe('vitest-cas/3')
    expect(fp.parts.node).toBe(/^v\d+\.\d+/.exec(process.version)![0])
    expect(fp.parts.vitest).toBe('5.1.2')
    expect(fp.parts.salt).toBe('s1')
  })

  it('config file change => different key', async () => {
    const root = await makeRoot()
    const before = await keys(root)
    await writeFile(join(root, 'test/setup.ts'), '// setup changed\n')
    const after = await keys(root)
    expect(after.fp.key).not.toBe(before.fp.key)
    expect(after.manifest).not.toBe(before.manifest)
    expect(after.content).not.toBe(before.content)
  })
  it('config file deleted => different key', async () => {
    const root = await makeRoot()
    const before = await keys(root)
    await unlink(join(root, 'test/setup.ts'))
    expect((await keys(root)).fp.key).not.toBe(before.fp.key)
  })
  it('config file list order/duplicates do not matter', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    const b = await keys(root, { configFiles: ['test/setup.ts', './vitest.config.ts', 'vitest.config.ts'] })
    expect(b.fp.key).toBe(a.fp.key)
  })
  it('lockfile change => different key', async () => {
    const root = await makeRoot()
    const before = await keys(root)
    await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n')
    expect((await keys(root)).fp.key).not.toBe(before.fp.key)
  })
  it('lockfile is found in an ancestor directory', async () => {
    const root = await makeRoot()
    const pkg = join(root, 'packages/p')
    await mkdir(pkg, { recursive: true })
    const before = await computeFingerprint(input(pkg, { configFiles: [], inputs: [] }), new FileHasher(pkg))
    expect(before.parts.lockfile).not.toBe('none')
    await writeFile(join(root, 'pnpm-lock.yaml'), 'changed\n')
    const after = await computeFingerprint(input(pkg, { configFiles: [], inputs: [] }), new FileHasher(pkg))
    expect(after.key).not.toBe(before.key)
  })
  it('lockfile kind matters (same content, different manager)', async () => {
    const r1 = await makeRoot({ 'pnpm-lock.yaml': 'x' })
    const r2 = await makeRoot({ 'yarn.lock': 'x' })
    const o = { configFiles: [], inputs: [] }
    const a = await computeFingerprint(input(r1, o), new FileHasher(r1))
    const b = await computeFingerprint(input(r2, o), new FileHasher(r2))
    expect(a.key).not.toBe(b.key)
  })
  it('env var value change => different key', async () => {
    const root = await makeRoot()
    process.env[ENV_A] = 'one'
    const a = await keys(root)
    process.env[ENV_A] = 'two'
    expect((await keys(root)).fp.key).not.toBe(a.fp.key)
  })
  it('unset env var differs from empty-string env var', async () => {
    const root = await makeRoot()
    const unset = await keys(root)
    process.env[ENV_A] = ''
    const empty = await keys(root)
    expect(empty.fp.key).not.toBe(unset.fp.key)
    expect(empty.fp.parts.env).not.toBe(unset.fp.parts.env)
  })
  it('env var values do not leak into parts', async () => {
    const root = await makeRoot()
    process.env[ENV_A] = 'super-secret-token'
    const { fp } = await keys(root)
    expect(JSON.stringify(fp)).not.toContain('super-secret-token')
  })
  it('env vars not in the allow-list are ignored', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    process.env[ENV_B] = 'x'
    expect((await keys(root)).fp.key).toBe(a.fp.key)
  })
  it('env values cannot be shifted between vars', async () => {
    const root = await makeRoot()
    process.env[ENV_A] = 'x'
    process.env[ENV_B] = ''
    const a = await keys(root, { env: [ENV_A, ENV_B] })
    process.env[ENV_A] = ''
    process.env[ENV_B] = 'x'
    const b = await keys(root, { env: [ENV_A, ENV_B] })
    expect(a.fp.key).not.toBe(b.fp.key)
  })
  it('env name order/duplicates do not matter', async () => {
    const root = await makeRoot()
    process.env[ENV_A] = 'a'
    process.env[ENV_B] = 'b'
    const a = await keys(root, { env: [ENV_A, ENV_B] })
    const b = await keys(root, { env: [ENV_B, ENV_A, ENV_B] })
    expect(b.fp.key).toBe(a.fp.key)
  })
  it('salt change => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    expect((await keys(root, { salt: 's2' })).fp.key).not.toBe(a.fp.key)
    expect((await keys(root, { salt: undefined })).fp.key).not.toBe(a.fp.key)
  })
  it('vitest version change => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    expect((await keys(root, { vitestVersion: '5.1.3' })).fp.key).not.toBe(a.fp.key)
  })
  it('input-glob file change => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await writeFile(join(root, 'fixtures/more/deep.txt'), 'deeper\n')
    expect((await keys(root)).fp.key).not.toBe(a.fp.key)
  })
  it('input-glob file added / removed => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await writeFile(join(root, 'fixtures/new.txt'), 'n')
    const b = await keys(root)
    expect(b.fp.key).not.toBe(a.fp.key)
    await unlink(join(root, 'fixtures/new.txt'))
    expect((await keys(root)).fp.key).toBe(a.fp.key)
  })
  it('input-glob files under node_modules are ignored', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await writeFile(join(root, 'fixtures/node_modules/ignored.json'), '{"changed":true}')
    expect((await keys(root)).fp.key).toBe(a.fp.key)
  })
  it('input patterns themselves are part of the key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    expect((await keys(root, { inputs: ['fixtures/**', 'nothing/**'] })).fp.key).not.toBe(a.fp.key)
    expect((await keys(root, { inputs: ['nothing/**', 'fixtures/**', 'fixtures/**'] })).fp.key).toBe(
      (await keys(root, { inputs: ['fixtures/**', 'nothing/**'] })).fp.key,
    )
  })
  it('files outside the input globs do not affect the fingerprint', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await writeFile(join(root, 'src/b.ts'), 'export const b = 3\n')
    expect((await keys(root)).fp.key).toBe(a.fp.key)
  })
})

describe('manifestKey', () => {
  const fp: Fingerprint = { key: 'a'.repeat(64), parts: {} }
  it('depends on fingerprint, project and file', () => {
    const base = manifestKey(fp, '', 'test/a.test.ts')
    expect(manifestKey({ key: 'b'.repeat(64), parts: {} }, '', 'test/a.test.ts')).not.toBe(base)
    expect(manifestKey(fp, 'browser', 'test/a.test.ts')).not.toBe(base)
    expect(manifestKey(fp, '', 'test/b.test.ts')).not.toBe(base)
    expect(manifestKey(fp, '', './test/a.test.ts')).toBe(base)
  })
  it('project/file boundary is unambiguous', () => {
    expect(manifestKey(fp, 'a', 'b/c.ts')).not.toBe(manifestKey(fp, 'a/b', 'c.ts'))
  })
})

describe('contentKey', () => {
  it('changing a single dep byte => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await writeFile(join(root, 'src/a.ts'), 'export const a = 2\n')
    const b = await keys(root)
    expect(b.content).not.toBe(a.content)
    expect(b.manifest).toBe(a.manifest)
    expect(b.fp.key).toBe(a.fp.key)
  })
  it('deleting a dep => different key; restoring it => same key', async () => {
    const root = await makeRoot()
    const a = await keys(root)
    await unlink(join(root, 'src/a.ts'))
    const b = await keys(root)
    expect(b.content).not.toBe(a.content)
    await writeFile(join(root, 'src/a.ts'), FILES['src/a.ts']!)
    expect((await keys(root)).content).toBe(a.content)
  })
  it('changing the test file => different key even if not listed in deps', async () => {
    const root = await makeRoot()
    const a = await keys(root, {}, ['src/a.ts'])
    await writeFile(join(root, 'test/a.test.ts'), '// changed\n')
    expect((await keys(root, {}, ['src/a.ts'])).content).not.toBe(a.content)
  })
  it('test file is always included (listing it explicitly changes nothing)', async () => {
    const root = await makeRoot()
    const a = await keys(root, {}, ['src/a.ts'])
    const b = await keys(root, {}, ['src/a.ts', 'test/a.test.ts'])
    expect(b.content).toBe(a.content)
  })
  it('dep order and duplicates do not matter', async () => {
    const root = await makeRoot()
    const a = await keys(root, {}, ['src/a.ts', 'src/b.ts'])
    const b = await keys(root, {}, ['src/b.ts', './src/a.ts', 'src/a.ts', 'src/b.ts'])
    expect(b.content).toBe(a.content)
  })
  it('adding a dep => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root, {}, ['src/a.ts'])
    const b = await keys(root, {}, ['src/a.ts', 'src/b.ts'])
    expect(b.content).not.toBe(a.content)
  })
  it('a missing dep vs no dep => different key', async () => {
    const root = await makeRoot()
    const a = await keys(root, {}, ['src/a.ts'])
    const b = await keys(root, {}, ['src/a.ts', 'src/gone.ts'])
    expect(b.content).not.toBe(a.content)
  })
  it('renaming a dep (same content) => different key', async () => {
    const r1 = await makeRoot()
    const r2 = await makeRoot({ ...FILES, 'src/c.ts': FILES['src/a.ts']! })
    const a = await keys(r1, {}, ['src/a.ts'])
    const b = await keys(r2, {}, ['src/c.ts'])
    expect(b.content).not.toBe(a.content)
  })
  it('depends on project, file and fingerprint', async () => {
    const root = await makeRoot()
    const h = new FileHasher(root)
    const fp = await computeFingerprint(input(root), h)
    const base = await contentKey(fp, '', 'test/a.test.ts', ['src/a.ts'], h)
    expect(await contentKey(fp, 'other', 'test/a.test.ts', ['src/a.ts'], h)).not.toBe(base)
    expect(await contentKey({ ...fp, key: 'f'.repeat(64) }, '', 'test/a.test.ts', ['src/a.ts'], h)).not.toBe(base)
    // same dep set, but a different file is "the test"
    expect(await contentKey(fp, '', 'src/a.ts', ['test/a.test.ts'], h)).not.toBe(base)
  })
  it('contentKey and manifestKey never collide for the same inputs', async () => {
    const root = await makeRoot()
    const h = new FileHasher(root)
    const fp = await computeFingerprint(input(root), h)
    expect(await contentKey(fp, '', 'test/a.test.ts', [], h)).not.toBe(manifestKey(fp, '', 'test/a.test.ts'))
  })
})

describe('node version granularity', () => {
  it('major / minor (default) / exact', () => {
    expect(nodeVersion('major', 'v24.16.0')).toBe('v24')
    expect(nodeVersion('minor', 'v24.16.0')).toBe('v24.16')
    expect(nodeVersion(undefined, 'v24.16.0')).toBe('v24.16')
    expect(nodeVersion('exact', 'v24.16.0')).toBe('v24.16.0')
  })

  it('patch releases share a fingerprint by default; exact splits them', async () => {
    const root = await makeRoot()
    const hasher = new FileHasher(root)
    const minor = await computeFingerprint(input(root), hasher)
    const exact = await computeFingerprint(input(root, { node: 'exact' }), hasher)
    const major = await computeFingerprint(input(root, { node: 'major' }), hasher)
    expect(minor.parts.node).toBe(nodeVersion('minor'))
    expect(exact.parts.node).toBe(process.version)
    expect(major.parts.node).toBe(nodeVersion('major'))
    expect(new Set([minor.key, exact.key, major.key]).size).toBe(3)
  })
})

describe('lockfile modes', () => {
  const lock = (v: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/vitest': { version: '5.1.2', integrity: 'sha512-v' },
        'node_modules/left-pad': { version: v, integrity: `sha512-${v}` },
      },
    })

  it('packages mode: a non-toolchain bump keeps H0; a toolchain bump or whole mode changes it', async () => {
    const root = await makeRoot({ ...FILES, 'pnpm-lock.yaml': '', 'package-lock.json': lock('1.0.0') })
    await unlink(join(root, 'pnpm-lock.yaml'))
    const fp = (over: Partial<FingerprintInput> = {}) => computeFingerprint(input(root, over), new FileHasher(root))
    const before = await fp()
    const beforeWhole = await fp({ lockfileMode: 'whole' })
    expect(before.parts.lockfile).toMatch(/^packages:/)
    expect(beforeWhole.parts.lockfile).toMatch(/^whole:/)
    expect(before.toolchainPackages).toContain('vitest')
    await writeFile(join(root, 'package-lock.json'), lock('1.0.1'))
    expect((await fp()).key).toBe(before.key)
    expect((await fp({ lockfileMode: 'whole' })).key).not.toBe(beforeWhole.key)
    // left-pad as a toolchain package (e.g. the config imports it)
    expect((await fp({ toolchainPackages: ['left-pad'] })).key).not.toBe((await fp()).key)
    // a project that cannot tell its tests' packages keys on the whole lockfile
    expect((await fp({ wholeLockfileReason: 'browser mode' })).parts.lockfile).toMatch(/^whole:/)
  })

  it('patch files and resolution-affecting package.json fields are part of H0', async () => {
    const root = await makeRoot({ ...FILES, 'package.json': JSON.stringify({ name: 'x', devDependencies: { a: '1' } }) })
    const fp = () => computeFingerprint(input(root), new FileHasher(root))
    const k0 = (await fp()).key
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { a: '2' } }))
    expect((await fp()).key).toBe(k0)
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { a: '2' }, resolutions: { b: '1' } }))
    const k1 = (await fp()).key
    expect(k1).not.toBe(k0)
    await mkdir(join(root, 'patches'), { recursive: true })
    await writeFile(join(root, 'patches', 'b+1.0.0.patch'), 'diff')
    const k2 = (await fp()).key
    expect(k2).not.toBe(k1)
    await writeFile(join(root, 'patches', 'b+1.0.0.patch'), 'diff2')
    expect((await fp()).key).not.toBe(k2)
  })
})


/**
 * Per-package lockfile keys (`--cas-lockfile=packages`, the default): a lockfile
 * change reruns exactly the tests that load an affected package (directly or
 * through the lockfile's dependency closure), while toolchain packages (vitest,
 * packages the config imports) rerun everything. In-process `runCached` against
 * fixture projects with real packages in node_modules; part of the matrix suite,
 * so every Vitest version's dependency capture is exercised.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { resolveCasOptions } from '../src/config.js'
import { runCached } from './support/runner.js'
import type { CasOptions } from '../src/types.js'
import { fixtureNodeModulesWith } from './vitest-env.js'

let tmp: string
let n = 0

const esm = (name: string, body: string) => ({
  'package.json': JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.js' }),
  'index.js': body,
})
const cjs = (name: string, body: string) => ({
  'package.json': JSON.stringify({ name, version: '1.0.0', main: 'index.js' }),
  'index.js': body,
})

const PACKAGES = {
  'dep-a': esm('dep-a', "import c from 'dep-c'\nexport const a = () => c.c() + 1\n"),
  'dep-c': cjs('dep-c', "exports.c = () => require('dep-e').zero\n"),
  'dep-e': cjs('dep-e', 'exports.zero = 0\n'),
  'dep-b': cjs('dep-b', "const s = require('dep-shared')\nexports.b = () => s.two\n"),
  'dep-shared': cjs('dep-shared', 'exports.two = 2\n'),
  '@sc/dep-d': esm('@sc/dep-d', 'export const d = () => 4\n'),
  unused: cjs('unused', 'exports.u = 1\n'),
  'cfg-dep': esm('cfg-dep', "export const timeout = 5000\n"),
}

/** name -> dependencies (lockfile edges) */
const EDGES: Record<string, string[]> = {
  'dep-a': ['dep-c'],
  'dep-b': ['dep-shared'],
  'dep-c': ['dep-e'],
  'dep-e': [],
  'dep-shared': [],
  '@sc/dep-d': [],
  unused: [],
  'cfg-dep': [],
  vitest: [],
}

type Versions = Record<string, string>
const BASE_VERSIONS: Versions = Object.fromEntries(Object.keys(EDGES).map((k) => [k, '1.0.0']))

function npmLock(v: Versions): string {
  const packages: Record<string, unknown> = {
    '': { name: 'fx', devDependencies: Object.fromEntries(Object.keys(EDGES).map((k) => [k, `^${v[k]}`])) },
  }
  for (const [name, deps] of Object.entries(EDGES)) {
    packages[`node_modules/${name}`] = {
      version: v[name],
      resolved: `https://registry.example/${name}/-/${name}-${v[name]}.tgz`,
      integrity: `sha512-${name}-${v[name]}`,
      // Ranges, as npm writes them: an in-range bump of a dependency leaves this entry alone.
      ...(deps.length && { dependencies: Object.fromEntries(deps.map((d) => [d, '^1.0.0'])) }),
    }
  }
  return JSON.stringify({ name: 'fx', lockfileVersion: 3, requires: true, packages }, null, 2) + '\n'
}

function pnpmLock(v: Versions): string {
  const q = (s: string) => `'${s}'`
  let out = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    devDependencies:\n"
  for (const name of Object.keys(EDGES)) out += `      ${q(name)}:\n        specifier: ^${v[name]}\n        version: ${v[name]}\n`
  out += '\npackages:\n\n'
  for (const name of Object.keys(EDGES)) out += `  ${q(`${name}@${v[name]}`)}:\n    resolution: {integrity: sha512-${name}-${v[name]}}\n\n`
  out += 'snapshots:\n\n'
  for (const [name, deps] of Object.entries(EDGES)) {
    out += `  ${q(`${name}@${v[name]}`)}:${deps.length ? '' : ' {}'}\n`
    if (deps.length) {
      out += '    dependencies:\n'
      for (const d of deps) out += `      ${d}: ${v[d]}\n`
    }
    out += '\n'
  }
  return out
}

function testFile(name: string, imports: string, expr: string, expected: number): string {
  return `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
${imports}
appendFileSync(new URL('../runs.log', import.meta.url), '${name}\\n')
test('${name}', async () => { expect(${expr}).toBe(${expected}) })
`
}

const FILES: Record<string, string> = {
  'vitest.config.ts': `import { defineConfig } from 'vitest/config'
import { timeout } from 'cfg-dep'
export default defineConfig({ cacheDir: '.vite-cache', test: { include: ['test/**/*.test.ts'], testTimeout: timeout } })
`,
  'src/local.ts': 'export const local = () => 7\n',
  'test/a.test.ts': testFile('a', "import { a } from 'dep-a'", 'a()', 1),
  'test/b.test.ts': testFile('b', "import { b } from 'dep-b'", 'b()', 2),
  'test/d.test.ts': testFile('d', '', "(await import('@sc/dep-d')).d()", 4),
  'test/n.test.ts': testFile('n', "import { local } from '../src/local.ts'", 'local()', 7),
}
const ALL = ['a', 'b', 'd', 'n']

interface Fx {
  dir: string
  cas: string
  lock: string
  render: (v: Versions) => string
}

async function fixture(lockName: string, render: (v: Versions) => string): Promise<Fx> {
  const dir = join(tmp, `fx-${++n}`)
  const devDependencies = Object.fromEntries(Object.keys(EDGES).map((k) => [k, '^1.0.0']))
  const files = { ...FILES, 'package.json': JSON.stringify({ name: 'fx', type: 'module', private: true, devDependencies }, null, 2), [lockName]: render(BASE_VERSIONS) }
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true })
    await writeFile(join(dir, rel), content)
  }
  await fixtureNodeModulesWith(dir, PACKAGES)
  return { dir, cas: join(tmp, `cas-${n}`), lock: join(dir, lockName), render }
}

async function run(fx: Fx, cas: Partial<CasOptions> = {}) {
  const logs: string[] = []
  const result = await runCached({
    root: fx.dir,
    filters: [],
    vitestOptions: { reporters: ['dot'] },
    cas: resolveCasOptions({ dir: fx.cas, dedupe: false, ...cas }, {}),
    log: (m) => logs.push(m),
  })
  const text = await readFile(join(fx.dir, 'runs.log'), 'utf8').catch(() => '')
  await rm(join(fx.dir, 'runs.log'), { force: true })
  const ran = text.split('\n').filter(Boolean).sort()
  expect(result.exitCode, logs.join('\n')).toBe(0)
  return { ...result, logs, ran }
}

async function bump(fx: Fx, over: Versions): Promise<void> {
  await writeFile(fx.lock, fx.render({ ...BASE_VERSIONS, ...over }))
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vitest-cas-lockpkgs-'))
})
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe.each([
  ['package-lock.json', npmLock],
  ['pnpm-lock.yaml', pnpmLock],
] as const)('per-package lockfile keys (%s)', { timeout: 180_000 }, (lockName, render) => {
  let fx: Fx
  beforeAll(async () => {
    fx = await fixture(lockName, render)
  })

  test('first run records everything; second run hits everything', async () => {
    expect((await run(fx)).ran).toEqual(ALL)
    expect((await run(fx)).ran).toEqual([])
  })

  test('bumping a package no test loads keeps every hit', async () => {
    await bump(fx, { unused: '1.0.1' })
    expect((await run(fx)).ran).toEqual([])
  })

  test('bumping a transitive dependency reruns exactly the tests that reach it', async () => {
    // dep-a -> dep-c -> dep-e: two levels below what the test imports.
    await bump(fx, { 'dep-e': '1.0.1' })
    expect((await run(fx)).ran).toEqual(['a'])
    await bump(fx, { 'dep-c': '1.1.0' })
    expect((await run(fx)).ran).toEqual(['a'])
    await bump(fx, { 'dep-c': '1.1.0', 'dep-shared': '1.0.5' })
    expect((await run(fx)).ran).toEqual(['b'])
  })

  test('bumping a directly (and dynamically) imported package reruns its importers only', async () => {
    await bump(fx, { 'dep-c': '1.1.0', 'dep-shared': '1.0.5', 'dep-b': '1.2.0' })
    expect((await run(fx)).ran).toEqual(['b'])
    await bump(fx, { 'dep-c': '1.1.0', 'dep-shared': '1.0.5', 'dep-b': '1.2.0', '@sc/dep-d': '2.0.0' })
    expect((await run(fx)).ran).toEqual(['d'])
  })

  test('bumping vitest or a package the config imports reruns everything', async () => {
    const now = { 'dep-c': '1.1.0', 'dep-shared': '1.0.5', 'dep-b': '1.2.0', '@sc/dep-d': '2.0.0' }
    await bump(fx, { ...now, vitest: '9.9.9' })
    expect((await run(fx)).ran).toEqual(ALL)
    await bump(fx, { ...now, vitest: '9.9.9', 'cfg-dep': '1.0.1' })
    expect((await run(fx)).ran).toEqual(ALL)
    expect((await run(fx)).ran).toEqual([])
  })

  test('--cas-lockfile=whole: any lockfile change reruns everything', async () => {
    expect((await run(fx, { lockfile: 'whole' })).ran).toEqual(ALL)
    expect((await run(fx, { lockfile: 'whole' })).ran).toEqual([])
    await bump(fx, { unused: '3.0.0' })
    expect((await run(fx, { lockfile: 'whole' })).ran).toEqual(ALL)
  })
})

describe('package.json and package-manager config (packages mode)', { timeout: 180_000 }, () => {
  test('a version-range change alone keeps hits; a new dependency, overrides or a patch file rerun everything', async () => {
    const fx = await fixture('package-lock.json', npmLock)
    expect((await run(fx)).ran).toEqual(ALL)
    const pjPath = join(fx.dir, 'package.json')
    const pj = JSON.parse(await readFile(pjPath, 'utf8'))
    // `npm i dep-b@^1.0.1`-style range edit: the lock entry decides what is installed.
    pj.devDependencies['dep-b'] = '^1.0.1'
    await writeFile(pjPath, JSON.stringify(pj, null, 2))
    expect((await run(fx)).ran).toEqual([])
    // A newly declared dependency can change what an optional import finds.
    pj.devDependencies['brand-new'] = '^1.0.0'
    await writeFile(pjPath, JSON.stringify(pj, null, 2))
    expect((await run(fx)).ran).toEqual(ALL)
    pj.overrides = { 'dep-c': '1.0.0' }
    await writeFile(pjPath, JSON.stringify(pj, null, 2))
    expect((await run(fx)).ran).toEqual(ALL)
    // patch-package style patches are applied after install, invisible to the lockfile.
    await mkdir(join(fx.dir, 'patches'), { recursive: true })
    await writeFile(join(fx.dir, 'patches', 'dep-shared+1.0.0.patch'), '--- a\n+++ b\n')
    expect((await run(fx)).ran).toEqual(ALL)
    expect((await run(fx)).ran).toEqual([])
  })

  test('an unparseable lockfile falls back to the whole-lockfile hash', async () => {
    const fx = await fixture('package-lock.json', npmLock)
    await writeFile(fx.lock, '{ not json')
    expect((await run(fx)).ran).toEqual(ALL)
    expect((await run(fx)).ran).toEqual([])
    await writeFile(fx.lock, '{ not json either')
    expect((await run(fx)).ran).toEqual(ALL)
  })
})

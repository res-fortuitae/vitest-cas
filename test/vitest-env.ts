/**
 * Which Vitest the fixture projects (the INNER runs) use. The outer test runner is
 * always the repo's own Vitest; `VITEST_CAS_MATRIX_ENV=<abs path to matrix/envs/x>`
 * makes fixtures symlink that env's node_modules instead of the repo's.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'

export const REPO = resolve(import.meta.dirname, '..')
export const MATRIX_ENV = process.env.VITEST_CAS_MATRIX_ENV ? resolve(process.env.VITEST_CAS_MATRIX_ENV) : undefined

/** The node_modules directory fixtures get symlinked to. */
export const FIXTURE_NODE_MODULES = join(MATRIX_ENV ?? REPO, 'node_modules')

export async function linkFixtureNodeModules(dir: string): Promise<void> {
  await symlink(FIXTURE_NODE_MODULES, join(dir, 'node_modules'), 'dir')
}

function readFixtureVitestVersion(): string {
  // vitest 3.x does not export ./package.json: resolve ./node and walk up.
  const req = createRequire(join(dirname(FIXTURE_NODE_MODULES), 'package.json'))
  let d = dirname(realpathSync(req.resolve('vitest/node')))
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8'))
      if (pkg.name === 'vitest') return String(pkg.version)
    } catch {}
    const up = dirname(d)
    if (up === d) throw new Error(`vitest package.json not found above ${d}`)
    d = up
  }
}

/** Version of the Vitest the fixtures run with, e.g. '4.1.12'. */
export const FIXTURE_VITEST_VERSION = readFixtureVitestVersion()

function cmp(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0)
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

/** Minimal range check: '>=5.1', '<5.1', '>=4.0 <5.0' (space = AND). */
export function vitestSatisfies(range: string, version = FIXTURE_VITEST_VERSION): boolean {
  return range
    .trim()
    .split(/\s+/)
    .every((c) => {
      const m = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/.exec(c)
      if (!m) throw new Error(`bad range ${range}`)
      const d = cmp(version, m[2]!)
      switch (m[1] ?? '=') {
        case '>=': return d >= 0
        case '<=': return d <= 0
        case '>': return d > 0
        case '<': return d < 0
        default: return d === 0
      }
    })
}

/**
 * `test` that only runs when the fixture Vitest satisfies `range`; skipped otherwise.
 * Only for tests of version-specific mechanics, not cache correctness.
 */
export function itIfVitest(range: string): typeof test.skipIf extends (c: any) => infer T ? T : never {
  return test.skipIf(!vitestSatisfies(range))
}

/**
 * A real `node_modules` directory for `dir`: symlinks to every entry of the fixture
 * node_modules (vitest & co.) plus the given packages, written as real directories
 * (`{ 'dep-a': { 'package.json': ..., 'index.js': ... } }`).
 */
export async function fixtureNodeModulesWith(dir: string, packages: Record<string, Record<string, string>>): Promise<void> {
  const { mkdir, readdir, writeFile } = await import('node:fs/promises')
  const nm = join(dir, 'node_modules')
  await mkdir(nm, { recursive: true })
  for (const e of await readdir(FIXTURE_NODE_MODULES)) {
    if (e.startsWith('@')) {
      await mkdir(join(nm, e), { recursive: true })
      for (const s of await readdir(join(FIXTURE_NODE_MODULES, e))) await symlink(join(FIXTURE_NODE_MODULES, e, s), join(nm, e, s), 'dir')
    } else await symlink(join(FIXTURE_NODE_MODULES, e), join(nm, e), 'dir')
  }
  for (const [name, files] of Object.entries(packages)) {
    for (const [rel, content] of Object.entries(files)) {
      const p = join(nm, name, rel)
      await mkdir(dirname(p), { recursive: true })
      await writeFile(p, content)
    }
  }
}

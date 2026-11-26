/**
 * Minimal cache-correctness smoke test, meant to pass against every Vitest in the
 * matrix (VITEST_CAS_MATRIX_ENV). Drives the built CLI (`pnpm build` first).
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { ALL, assertBuilt, casRun, linkNodeModules, summary, testFile, writeFixture, writeIn } from './e2e.helpers.js'
import { FIXTURE_VITEST_VERSION } from './vitest-env.js'

let tmp: string
let dir: string
let env: Record<string, string>

beforeAll(async () => {
  assertBuilt()
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'vitest-cas-smoke-')))
  dir = join(tmp, 'fx')
  await writeFixture(dir)
  await linkNodeModules(dir)
  env = { VITEST_CAS_DIR: join(tmp, 'cas') }
})

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe(`matrix smoke (fixture vitest ${FIXTURE_VITEST_VERSION})`, { timeout: 120_000 }, () => {
  test('first run: all miss, exit 0', async () => {
    const r = await casRun(dir, env)
    expect(r.code, r.stderr).toBe(0)
    expect(summary(r), r.stderr).toEqual({ hits: 0, total: 3, local: 0, remote: 0 })
    expect(r.ran).toEqual(ALL)
  })

  test('second run: all hit, nothing executes', async () => {
    const r = await casRun(dir, env)
    expect(r.code, r.stderr).toBe(0)
    expect(summary(r), r.stderr).toEqual({ hits: 3, total: 3, local: 3, remote: 0 })
    expect(r.ran).toEqual([])
  })

  test('editing a dependency re-runs only its dependents', async () => {
    await writeIn(dir, 'src/shared.ts', 'export const two = 1 + 1\n')
    const r = await casRun(dir, env)
    expect(r.code, r.stderr).toBe(0)
    expect(r.ran).toEqual(['c'])
    expect(summary(r)?.hits, r.stderr).toBe(2)
  })

  test('a failing test exits 1 and is never cached', async () => {
    await writeIn(dir, 'test/fail.test.ts', testFile('fail', '../src/a.ts', 'a', 42))
    const r = await casRun(dir, env)
    expect(r.code, r.stderr).toBe(1)
    expect(r.ran).toEqual(['fail'])
    const r2 = await casRun(dir, env)
    expect(r2.code, r2.stderr).toBe(1)
    expect(r2.ran).toEqual(['fail'])
    expect(summary(r2)?.hits, r2.stderr).toBe(3)
  })
})

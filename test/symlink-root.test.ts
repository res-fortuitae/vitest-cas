/**
 * Regression: a project root spelled through a symlink (macOS tmpdir: /var -> /private/var).
 *  - Vite reports real module paths while a given root can keep the spelled path; root-relative
 *    paths used to come out as `../../private/var/...`, so test files were not excluded from
 *    strict directory listings and adding a new test file made every other file miss (seen with
 *    Vitest 5.x on Vite 7).
 *  - Vitest 3.2 on Vite 6 cannot load any test file under a symlinked `--root` (upstream; plain
 *    `vitest run --root <symlink>` fails too): runCached hands Vitest the real path.
 * Uses the programmatic API with the unresolved root (the CLI gets a real cwd anyway).
 * Runs on every matrix env.
 */
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { resolveCasOptions } from '../src/config.js'
import { runCached } from './support/runner.js'
import { linkNodeModules, takeRuns, testFile, writeFixture, writeIn } from './e2e.helpers.js'
import { FIXTURE_VITEST_VERSION } from './vitest-env.js'

let tmp: string
let dir: string
let casDir: string

beforeAll(async () => {
  // Deliberately NOT realpath'd, and additionally reached through our own symlink, so the
  // spelled root differs from the real path on every OS.
  tmp = await mkdtemp(join(tmpdir(), 'vitest-cas-symlink-'))
  const real = join(tmp, 'real')
  await mkdir(real)
  await symlink(real, join(tmp, 'link'), 'dir')
  dir = join(tmp, 'link', 'fx')
  await writeFixture(dir)
  await linkNodeModules(dir)
  casDir = join(await realpath(tmp), 'cas')
})

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

async function run() {
  const logs: string[] = []
  const r = await runCached({
    root: dir,
    filters: [],
    vitestOptions: { reporters: ['dot'] },
    cas: resolveCasOptions({ dir: casDir }, {}),
    log: (m) => logs.push(m),
  })
  return { ...r, logs: logs.join('\n'), ran: await takeRuns(dir) }
}

describe(`symlinked root (fixture vitest ${FIXTURE_VITEST_VERSION})`, { timeout: 120_000 }, () => {
  test('runs, caches, and a new sibling test file does not invalidate the others', async () => {
    const first = await run()
    expect(first.exitCode, first.logs).toBe(0)
    expect(first.ran).toEqual(['a', 'b', 'c'])
    const second = await run()
    expect(second.hits.length, second.logs).toBe(3)
    expect(second.ran).toEqual([])

    await writeIn(dir, 'test/d.test.ts', testFile('d', '../src/a.ts', 'a', 1))
    const third = await run()
    expect(third.exitCode, third.logs).toBe(0)
    expect(third.ran).toEqual(['d'])
    expect(third.hits.length, third.logs).toBe(3)
  })
})

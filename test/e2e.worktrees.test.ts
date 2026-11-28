/**
 * Black-box e2e: two real `git worktree`s of one fixture repo share one local store
 * (VITEST_CAS_DIR), driven through the built CLI. Requires `pnpm build`.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { ALL, assertBuilt, casRun, cleanEnv, linkNodeModules, summary, testFile, writeFixture, writeIn } from './e2e.helpers.js'

const exec = promisify(execFile)

let tmp: string
let A: string // main worktree
let B: string // linked worktree
let casDir: string
let env: Record<string, string | undefined>

async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec(
    'git',
    ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env: cleanEnv({ GIT_CONFIG_NOSYSTEM: '1' }) },
  )
}

beforeAll(async () => {
  assertBuilt()
  tmp = await mkdtemp(join(tmpdir(), 'vitest-cas-e2e-wt-'))
  A = join(tmp, 'main')
  B = join(tmp, 'feature')
  casDir = join(tmp, 'cas')
  env = { VITEST_CAS_DIR: casDir }
  await writeFixture(A)
  await git(A, 'init', '-q', '-b', 'main')
  await git(A, 'add', '-A')
  await git(A, 'commit', '-q', '-m', 'fixture')
  await git(A, 'worktree', 'add', '-q', '-b', 'feature', B)
  await linkNodeModules(A)
  await linkNodeModules(B)
})

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe('worktrees sharing one local store', { timeout: 180_000 }, () => {
  test('1. worktree A runs everything; worktree B is served entirely from cache', async () => {
    const a = await casRun(A, env)
    expect(a.code, a.stderr).toBe(0)
    expect(a.ran).toEqual(ALL)
    expect(summary(a)).toEqual({ hits: 0, total: 3, local: 0, remote: 0 })
    expect(a.stderr).toContain('vitest-cas: recorded 3 passing test files')

    const b = await casRun(B, env)
    expect(b.code, b.stderr).toBe(0)
    expect(b.ran).toEqual([])
    expect(summary(b)).toEqual({ hits: 3, total: 3, local: 3, remote: 0 })
  })

  test('2. editing a transitive dep in B re-runs only its dependents; A still hits', async () => {
    await writeIn(B, 'src/shared.ts', 'export const two = 1 + 1\n')
    const b = await casRun(B, env)
    expect(b.code, b.stderr).toBe(0)
    expect(b.ran).toEqual(['c'])
    expect(summary(b)).toMatchObject({ hits: 2, total: 3 })

    const b2 = await casRun(B, env)
    expect(b2.ran).toEqual([])

    const a = await casRun(A, env)
    expect(a.code, a.stderr).toBe(0)
    expect(a.ran).toEqual([])
    expect(summary(a)).toMatchObject({ hits: 3, total: 3 })
  })

  test('3. a failing test exits 1 and is never cached', async () => {
    await writeIn(B, 'test/fail.test.ts', testFile('fail', '../src/a.ts', 'a', 42))
    try {
      for (let i = 0; i < 2; i++) {
        const r = await casRun(B, env)
        expect(r.code, r.stderr).toBe(1)
        expect(r.ran).toEqual(['fail'])
        expect(summary(r)).toEqual({ hits: 3, total: 4, local: 3, remote: 0 })
      }
    } finally {
      await rm(join(B, 'test/fail.test.ts'))
    }
  })

  test('4a. a value change of an env var listed in VITEST_CAS_ENV is a full miss', async () => {
    const withEnv = (v: string) => ({ ...env, VITEST_CAS_ENV: 'E2E_FLAVOR', E2E_FLAVOR: v })
    expect((await casRun(A, withEnv('one'))).ran).toEqual(ALL)
    expect((await casRun(A, withEnv('one'))).ran).toEqual([])
    // B differs from A only in src/shared.ts (scenario 2): only c is B-specific.
    expect((await casRun(B, withEnv('one'))).ran).toEqual(['c'])
    const r = await casRun(B, withEnv('two'))
    expect(r.code, r.stderr).toBe(0)
    expect(r.ran).toEqual(ALL)
    // An env var that is not listed does not matter.
    expect((await casRun(A, { ...withEnv('one'), UNLISTED: String(Math.random()) })).ran).toEqual([])
  })

  test('4b. with --cas-lockfile=whole, any lockfile change is a full miss', async () => {
    const lock = join(A, 'pnpm-lock.yaml')
    const original = await readFile(lock, 'utf8')
    const whole = { ...env, VITEST_CAS_LOCKFILE: 'whole' }
    expect((await casRun(A, whole)).ran).toEqual(ALL)
    expect((await casRun(A, whole)).ran).toEqual([])
    try {
      await writeIn(A, 'pnpm-lock.yaml', original + '# bumped\n')
      // Packages mode: no lock entry changed.
      expect((await casRun(A, env)).ran).toEqual([])
      const r = await casRun(A, whole)
      expect(r.code, r.stderr).toBe(0)
      expect(r.ran).toEqual(ALL)
    } finally {
      await writeIn(A, 'pnpm-lock.yaml', original)
    }
    expect((await casRun(A, whole)).ran).toEqual([])
  })

  test('4c. a vitest config change is a full miss', async () => {
    const cfg = join(B, 'vitest.config.ts')
    const original = await readFile(cfg, 'utf8')
    try {
      await writeIn(B, 'vitest.config.ts', original + '// tweak\n')
      const r = await casRun(B, env)
      expect(r.code, r.stderr).toBe(0)
      expect(r.ran).toEqual(ALL)
    } finally {
      await writeIn(B, 'vitest.config.ts', original)
    }
  })

  test('5. concurrent runs in A and B execute a slow test body exactly once', async () => {
    const slow = testFile('slow', '../src/a.ts', 'a', 1, 2_500)
    await writeIn(A, 'test/slow.test.ts', slow)
    await writeIn(B, 'test/slow.test.ts', slow)
    try {
      const [a, b] = await Promise.all([casRun(A, env, ['test/slow.test.ts']), casRun(B, env, ['test/slow.test.ts'])])
      expect(a.code, a.stderr).toBe(0)
      expect(b.code, b.stderr).toBe(0)
      expect([...a.ran, ...b.ran]).toEqual(['slow'])
      // The other process found the lease held, waited for it, then got a hit.
      const other = a.ran.length ? b : a
      expect(other.stderr).toMatch(/waiting on 1 running elsewhere/)
      expect(other.stderr).toContain('1/1 files run elsewhere were cached, running 0')
      expect(other.stderr).not.toMatch(/recorded 1 passing/)
    } finally {
      await rm(join(A, 'test/slow.test.ts'))
      await rm(join(B, 'test/slow.test.ts'))
    }
  })
})

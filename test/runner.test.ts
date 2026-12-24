import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { resolveCasOptions } from '../src/config.js'
import { runCached } from './support/runner.js'
import type { CasOptions } from '../src/types.js'
import { linkFixtureNodeModules } from './vitest-env.js'

let dir: string
let casDir: string

async function write(rel: string, content: string): Promise<void> {
  const p = join(dir, rel)
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, content)
}

/** Each test file appends its name to runs.log when it is executed. */
function testFile(name: string, importPath: string, fn: string, expected: number): string {
  return `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
import { ${fn} } from '${importPath}'
appendFileSync(new URL('../runs.log', import.meta.url), '${name}\\n')
test('${name}', () => { expect(${fn}()).toBe(${expected}) })
`
}

async function runsLog(): Promise<string[]> {
  const text = await readFile(join(dir, 'runs.log'), 'utf8').catch(() => '')
  await rm(join(dir, 'runs.log'), { force: true })
  return text.split('\n').filter(Boolean).sort()
}

async function run(cas: Partial<CasOptions> = {}, vitestOptions: Record<string, unknown> = {}) {
  const logs: string[] = []
  const result = await runCached({
    root: dir,
    filters: [],
    vitestOptions: { reporters: ['dot'], ...vitestOptions },
    cas: resolveCasOptions({ dir: casDir, dedupeTimeoutMs: 5_000, ...cas }, {}),
    log: (m) => logs.push(m),
  })
  return { ...result, logs, ran: await runsLog() }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vitest-cas-runner-'))
  casDir = join(dir, '.cas')
  await linkFixtureNodeModules(dir)
  await write('package.json', JSON.stringify({ name: 'fixture', type: 'module', private: true }))
  // cacheDir inside the fixture: the symlinked node_modules is shared with the repo.
  await write(
    'vitest.config.ts',
    `import { defineConfig } from 'vitest/config'
export default defineConfig({ cacheDir: '.vite-cache', test: { include: ['test/**/*.test.ts'] } })
`,
  )
  await write('src/a.ts', 'export const a = () => 1\n')
  await write('src/b.ts', 'export const b = () => 2\n')
  await write('src/shared.ts', 'export const two = 2\n')
  await write('src/c.ts', "import { two } from './shared.ts'\nexport const c = () => two + 1\n")
  await write('test/a.test.ts', testFile('a', '../src/a.ts', 'a', 1))
  await write('test/b.test.ts', testFile('b', '../src/b.ts', 'b', 2))
  await write('test/c.test.ts', testFile('c', '../src/c.ts', 'c', 3))
})

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

describe('runCached', { timeout: 120_000 }, () => {
  test('first run: all misses, all run and get recorded', async () => {
    const r = await run()
    expect(r.exitCode).toBe(0)
    expect(r.bypassed).toBeUndefined()
    expect(r.hits).toEqual([])
    expect(r.misses.sort()).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'])
    expect(r.ran).toEqual(['a', 'b', 'c'])
    expect(r.logs).toContain('vitest-cas: 0/3 test files served from cache (local 0, remote 0), running 3')
  })

  test('second run: all hits, vitest does not execute them', async () => {
    const r = await run()
    expect(r.exitCode).toBe(0)
    expect(r.hits.sort()).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'])
    expect(r.misses).toEqual([])
    expect(r.ran).toEqual([])
    expect(r.logs[0]).toBe('vitest-cas: 3/3 test files served from cache (local 3, remote 0), running 0')
  })

  test('editing a source file re-runs only the test that depends on it', async () => {
    await write('src/b.ts', 'export const b = () => 2 // edited\n')
    const r = await run()
    expect(r.exitCode).toBe(0)
    expect(r.misses).toEqual(['test/b.test.ts'])
    expect(r.ran).toEqual(['b'])
    expect(r.hits.sort()).toEqual(['test/a.test.ts', 'test/c.test.ts'])

    // a transitive dependency
    await write('src/shared.ts', 'export const two = 1 + 1\n')
    const r2 = await run()
    expect(r2.ran).toEqual(['c'])

    // reverting to previously-seen content hits again (content addressed)
    await write('src/b.ts', 'export const b = () => 2\n')
    const r3 = await run()
    expect(r3.ran).toEqual([])
    expect(r3.hits).toHaveLength(3)
  })

  test('a failing test is never cached', async () => {
    await write('test/fail.test.ts', testFile('fail', '../src/a.ts', 'a', 42))
    const r = await run()
    expect(r.exitCode).toBe(1)
    expect(r.misses).toEqual(['test/fail.test.ts'])
    expect(r.ran).toEqual(['fail'])

    const r2 = await run()
    expect(r2.exitCode).toBe(1)
    expect(r2.misses).toEqual(['test/fail.test.ts'])
    expect(r2.ran).toEqual(['fail'])
    expect(process.exitCode ?? 0).toBe(0) // the runner restores the caller's exit code

    await rm(join(dir, 'test/fail.test.ts'))
  })

  test('a file with only skipped tests is never cached', async () => {
    await write(
      'test/skipped.test.ts',
      `import { appendFileSync } from 'node:fs'
import { test } from 'vitest'
appendFileSync(new URL('../runs.log', import.meta.url), 'skipped\\n')
test.skip('nope', () => {})
`,
    )
    expect((await run()).ran).toEqual(['skipped'])
    expect((await run()).ran).toEqual(['skipped'])
    await rm(join(dir, 'test/skipped.test.ts'))
  })

  test('noCache globs and --no-read always run; -t bypasses the cache', async () => {
    const r = await run({ noCache: ['test/a.*'] })
    expect(r.ran).toEqual(['a'])
    expect(r.hits.sort()).toEqual(['test/b.test.ts', 'test/c.test.ts'])

    const r2 = await run({ read: false })
    expect(r2.ran).toEqual(['a', 'b', 'c'])

    const r3 = await run({}, { testNamePattern: 'a' })
    expect(r3.bypassed).toMatch(/test name pattern/)
    expect(r3.ran).toEqual(['a', 'b', 'c'])
  })

  test('a different salt is a different cache', async () => {
    const r = await run({ salt: 'other' })
    expect(r.ran).toEqual(['a', 'b', 'c'])
    expect((await run({ salt: 'other' })).ran).toEqual([])
  })
})

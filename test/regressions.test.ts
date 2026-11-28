/**
 * Regression tests for false hits (a cached "pass" for a file that would fail) and
 * related cache-correctness bugs found in review. Black-box through the built CLI
 * (`pnpm build` first); point them at another build with VITEST_CAS_TEST_CLI.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { glob, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { assertBuilt, CLI, casRun, cleanEnv, cli, linkNodeModules, serve, summary, takeRuns, testFile, writeIn } from './e2e.helpers.js'
import type { CliResult, ServeHandle } from './e2e.helpers.js'
import { itIfVitest } from './vitest-env.js'

let tmp: string
let n = 0
const servers: ServeHandle[] = []
const children: ChildProcess[] = []

const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fx', type: 'module', private: true }) + '\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'vitest.config.ts': `import { defineConfig } from 'vitest/config'
export default defineConfig({ cacheDir: '.vite-cache', test: { include: ['test/**/*.test.ts'] } })
`,
}

interface Fx {
  dir: string
  env: Record<string, string | undefined>
  cas: string
}

/** A fresh fixture project with its own local store. */
async function fixture(files: Record<string, string>, base = BASE): Promise<Fx> {
  const dir = join(tmp, `fx-${++n}`)
  for (const [rel, content] of Object.entries({ ...base, ...files })) await writeIn(dir, rel, content)
  await linkNodeModules(dir)
  const cas = join(tmp, `cas-${n}`)
  return { dir, cas, env: { VITEST_CAS_DIR: cas } }
}

function config(test: string): string {
  return `import { defineConfig } from 'vitest/config'
export default defineConfig({ cacheDir: '.vite-cache', test: { include: ['test/**/*.test.ts'], ${test} } })
`
}

/**
 * Vitest's own fsModuleCache keys transformed modules (with their resolved imports)
 * on id + content + config, so on its own it keeps serving a stale resolution after
 * these changes. Off here, so a real run shows the true outcome. (`test.fsModuleCache`
 * exists in 5.0+, where 5.0 defaults it to true; 4.1 has it under `experimental` and
 * off by default; older versions ignore the unknown key.)
 */
const NO_FS_CACHE = config('fsModuleCache: false')

const ok = (r: CliResult) => expect(r.code, r.stderr).toBe(0)
const fails = (r: CliResult) => expect(r.code, r.stderr).not.toBe(0)

/** `vitest-cas run` in the background; resolves like `cli`. */
function casRunBg(fx: Fx, extraEnv: Record<string, string | undefined> = {}, args: string[] = []) {
  const child = spawn(process.execPath, [CLI, 'run', '--reporter', 'dot', ...args], {
    cwd: fx.dir,
    env: cleanEnv({ ...fx.env, ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += String(d)))
  child.stderr.on('data', (d) => (stderr += String(d)))
  const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    child.once('exit', (code) => resolve({ code: code ?? 1, stdout, stderr })),
  )
  return { child, done }
}

/**
 * Dedupe lease keys by test file, as `vitest-cas explain` prints them (`lease key`;
 * builds that lease per file print only the manifest key, which is their lease key).
 * Lease keys are per content: recompute them after editing an input.
 */
async function manifestKeys(fx: Fx, filter = 'test'): Promise<Map<string, string>> {
  const r = await cli(fx.dir, ['explain', filter], fx.env)
  const out = new Map<string, string>()
  let file: string | undefined
  for (const line of r.stdout.split('\n')) {
    if (line && !line.startsWith(' ')) file = line.split(' ')[0]
    const m = /^ {2}(manifest|lease) key: ([0-9a-f]{64})$/.exec(line)
    if (m && file && (m[1] === 'lease' || !out.has(file))) out.set(file, m[2]!)
  }
  return out
}

/** Writes a lease file for `key` held by `pid` (as if another live vitest-cas held it). */
async function plantLease(cas: string, key: string, pid: number): Promise<void> {
  await mkdir(join(cas, 'v1', 'leases'), { recursive: true })
  await writeFile(join(cas, 'v1', 'leases', key), JSON.stringify({ pid, host: hostname(), at: Date.now(), id: 'planted' }))
}

async function waitFor(path: string, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${path}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

beforeAll(async () => {
  assertBuilt()
  // Real path: Vitest's own module cache misses some resolution changes under a
  // symlinked root (macOS /var -> /private/var), which would mask what is tested here.
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'vitest-cas-regressions-')))
})

afterAll(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  await Promise.all(servers.map((s) => s.stop()))
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe('regressions', { timeout: 180_000 }, () => {
  test('1. a result-affecting CLI option (--globals) is part of the key', async () => {
    const fx = await fixture({ 'test/g.test.ts': "test('uses globals', () => { expect(1).toBe(1) })\n" })
    ok(await casRun(fx.dir, fx.env, ['--globals']))
    ok(await casRun(fx.dir, fx.env, ['--globals'])) // hit
    const r = await casRun(fx.dir, fx.env)
    fails(r) // `test` is not defined without --globals
    expect(summary(r)?.hits).toBe(0)
    const ex = await cli(fx.dir, ['explain', 'test/g.test.ts'], fx.env)
    expect(ex.stdout).toMatch(/^ {4}options: [0-9a-f]{64}$/m)
    expect(ex.stdout).toContain('"globals":false')
  })

  test('2. typecheck specs are never served from the cache', async () => {
    const fx = await fixture({
      'vitest.config.ts': config(
        "typecheck: { enabled: true, include: ['test/**/*.test.ts'], tsconfig: './tsconfig.json' }",
      ),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true, allowImportingTsExtensions: true },
        include: ['src', 'test'],
      }),
      'src/types.ts': 'export type T = { n: number }\n',
      'test/a.test.ts': `import { test, expect, expectTypeOf } from 'vitest'
import type { T } from '../src/types.ts'
test('a', () => { const t: T = { n: 1 }; expectTypeOf(t.n).toEqualTypeOf<number>(); expect(t.n).toBe(1) })
`,
    })
    ok(await casRun(fx.dir, fx.env, ['--no-dedupe']))
    // A type-only change: the runtime spec does not see it, the typecheck must.
    await writeIn(fx.dir, 'src/types.ts', 'export type T = { n: string }\n')
    fails(await casRun(fx.dir, fx.env, ['--no-dedupe']))
    // The runtime and typecheck specs of one file have different keys: with dedupe
    // on, the process never waits on its own lease.
    await writeIn(fx.dir, 'src/types.ts', 'export type T = { n: number }\n')
    const start = Date.now()
    ok(await casRun(fx.dir, { ...fx.env, VITEST_CAS_DEDUPE_TIMEOUT_MS: '60000' }, ['--salt', 'fresh']))
    expect(Date.now() - start).toBeLessThan(30_000)
  })

  describe('3. inputs the dependency record misses (strict directory inputs)', () => {
    test('a new .env file', async () => {
      const fx = await fixture({
        'test/env.test.ts': "import { test, expect } from 'vitest'\ntest('env', () => { expect(import.meta.env.VITE_FLAG).toBeUndefined() })\n",
      })
      ok(await casRun(fx.dir, fx.env))
      await writeIn(fx.dir, '.env', 'VITE_FLAG=1\n')
      fails(await casRun(fx.dir, fx.env))
    })

    test('a new file matching import.meta.glob', async () => {
      const fx = await fixture({
        // Vitest 5.0 defaults fsModuleCache to true (5.1: false) and then serves a stale glob.
        'vitest.config.ts': NO_FS_CACHE,
        'src/plugins/a.ts': 'export const ok = true\n',
        'test/glob.test.ts': `import { test, expect } from 'vitest'
const mods = import.meta.glob<{ ok: boolean }>('../src/plugins/*.ts', { eager: true })
test('all plugins ok', () => { for (const m of Object.values(mods)) expect(m.ok).toBe(true) })
`,
      })
      ok(await casRun(fx.dir, fx.env))
      await writeIn(fx.dir, 'src/plugins/b.ts', 'export const ok = false\n')
      fails(await casRun(fx.dir, fx.env))
    })

    test('a package.json "imports" remap', async () => {
      const pkg = (target: string) => JSON.stringify({ name: 'fx', type: 'module', private: true, imports: { '#impl': target } })
      const fx = await fixture({
        'vitest.config.ts': NO_FS_CACHE,
        'package.json': pkg('./src/good.ts'),
        'src/good.ts': 'export const v = 1\n',
        'src/bad.ts': 'export const v = 2\n',
        'test/imp.test.ts': "import { test, expect } from 'vitest'\nimport { v } from '#impl'\ntest('imp', () => { expect(v).toBe(1) })\n",
      })
      ok(await casRun(fx.dir, fx.env))
      await writeIn(fx.dir, 'package.json', pkg('./src/bad.ts'))
      fails(await casRun(fx.dir, fx.env))
    })

    test('resolution shadowing by a new file', async () => {
      const fx = await fixture({
        'vitest.config.ts': NO_FS_CACHE,
        'src/mod.ts': 'export const v = 1\n',
        'test/resolve.test.ts': "import { test, expect } from 'vitest'\nimport { v } from '../src/mod'\ntest('resolve', () => { expect(v).toBe(1) })\n",
      })
      ok(await casRun(fx.dir, fx.env))
      await writeIn(fx.dir, 'src/mod.js', 'export const v = 2\n') // .js resolves before .ts
      fails(await casRun(fx.dir, fx.env))
    })

    test('a tsconfig.json change', async () => {
      const fx = await fixture({
        'vitest.config.ts': NO_FS_CACHE,
        'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022' } }),
        'test/fields.test.ts': `import { test, expect } from 'vitest'
test('define semantics', () => { class C { y!: number }; expect(Object.keys(new C())).toEqual(['y']) })
`,
      })
      ok(await casRun(fx.dir, fx.env))
      await writeIn(fx.dir, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', useDefineForClassFields: false } }))
      const r = await casRun(fx.dir, fx.env)
      expect(summary(r)?.hits).toBe(0)
      fails(r)
    })

    test('--no-cas-strict-dirs / VITEST_CAS_STRICT_DIRS=0 opt out (and a new sibling test file never invalidates)', async () => {
      const fx = await fixture({
        'src/a.ts': 'export const a = () => 1\n',
        'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1),
      })
      ok(await casRun(fx.dir, fx.env))
      ok(await casRun(fx.dir, fx.env, ['--no-cas-strict-dirs']))
      await takeRuns(fx.dir)
      // A new test file next to a cached one does not invalidate it, even in strict mode.
      await writeIn(fx.dir, 'test/z.test.ts', testFile('z', '../src/a.ts', 'a', 1))
      expect((await casRun(fx.dir, fx.env)).ran).toEqual(['z'])
      expect((await casRun(fx.dir, fx.env, ['--no-cas-strict-dirs'])).ran).toEqual(['z'])
      // An unrelated new source file is a miss in strict mode only.
      await writeIn(fx.dir, 'src/unrelated.ts', 'export {}\n')
      expect((await casRun(fx.dir, fx.env, ['--no-cas-strict-dirs'])).ran).toEqual([])
      expect((await casRun(fx.dir, { ...fx.env, VITEST_CAS_STRICT_DIRS: '0' })).ran).toEqual([])
      expect((await casRun(fx.dir, fx.env)).ran).toEqual(['a', 'z'])
    })
  })

  test('4. a dependency edited during the run is not recorded under its pre-run hash', async () => {
    const fx = await fixture({
      'src/a.ts': 'export const v = 1\n',
      'test/a.test.ts': `import { existsSync, writeFileSync } from 'node:fs'
import { test, expect } from 'vitest'
test('a', { timeout: 30_000 }, async () => {
  writeFileSync(new URL('../started.log', import.meta.url), '')
  while (!existsSync(new URL('../go.log', import.meta.url))) await new Promise((r) => setTimeout(r, 20))
  const { v } = await import('../src/a.ts')
  expect(v).toBe(1)
})
`,
    })
    const handshake = async (edit: () => Promise<void>, env = {}) => {
      await rm(join(fx.dir, 'started.log'), { force: true })
      await rm(join(fx.dir, 'go.log'), { force: true })
      const bg = casRunBg(fx, env)
      await waitFor(join(fx.dir, 'started.log'))
      await edit()
      await writeFile(join(fx.dir, 'go.log'), '')
      return bg.done
    }
    const r1 = await handshake(async () => {})
    expect(r1.code, r1.stderr).toBe(0)
    // Start with a failing a.ts (a miss); fix it while the test is running.
    await writeIn(fx.dir, 'src/a.ts', 'export const v = 2\n')
    const r2 = await handshake(() => writeIn(fx.dir, 'src/a.ts', 'export const v = 1\n'))
    expect(r2.code, r2.stderr).toBe(0)
    // Back to the failing content: must run (and fail), not hit.
    await writeIn(fx.dir, 'src/a.ts', 'export const v = 2\n')
    await writeFile(join(fx.dir, 'go.log'), '')
    const r3 = await casRun(fx.dir, fx.env)
    fails(r3)
    expect(r2.stderr).toContain('not cached: inputs changed during run')
  })

  test('5. env vars matching envPrefix (VITE_) and TZ are part of the key by default', async () => {
    const fx = await fixture({
      'test/env.test.ts': `import { test, expect } from 'vitest'
test('no flag', () => { expect(import.meta.env.VITE_FEATURE).toBeUndefined() })
`,
      'test/tz.test.ts': `import { test, expect } from 'vitest'
test('utc', () => { expect(new Date(0).getTimezoneOffset()).toBe(0) })
`,
    })
    ok(await casRun(fx.dir, { ...fx.env, TZ: 'UTC' }))
    fails(await casRun(fx.dir, { ...fx.env, TZ: 'UTC', VITE_FEATURE: '1' }))
    fails(await casRun(fx.dir, { ...fx.env, TZ: 'America/New_York' }))
  })

  // Forges Vitest's own on-disk dependency record (experimental.recordDependencies, 5.0.4+).
  // Below that vitest-cas uses its injected collector, whose record travels in the test
  // module's meta of this very run: there is no shared file to forge.
  itIfVitest('>=5.0.4')('6. dependency lists come from this process, not a concurrently rewritten dependencies.json', async () => {
    const fx = await fixture({
      'src/a.ts': 'export const a = () => 1\n',
      'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1),
    })
    ok(await casRun(fx.dir, fx.env, ['--salt', 's0'])) // creates Vitest's cache dir
    const depsFiles: string[] = []
    for await (const p of glob('.vite-cache/vitest/*/dependencies.json', { cwd: fx.dir })) depsFiles.push(join(fx.dir, p))
    expect(depsFiles.length).toBeGreaterThan(0)
    // Another Vitest in this worktree keeps writing a record for test/a.test.ts that lacks src/a.ts.
    const far = Date.now() + 1e9
    const forged = JSON.stringify({
      version: 2,
      projects: {
        '': {
          modules: ['test/a.test.ts', 'vitest.config.ts'],
          config: { at: far, deps: [1] },
          files: { 'test/a.test.ts': { at: far, deps: [0] } },
        },
      },
    })
    const timer = setInterval(() => {
      for (const f of depsFiles) {
        try {
          writeFileSync(`${f}.forge`, forged)
          renameSync(`${f}.forge`, f)
        } catch {}
      }
    }, 1)
    try {
      ok(await casRun(fx.dir, fx.env, ['--salt', 's1']))
    } finally {
      clearInterval(timer)
    }
    await writeIn(fx.dir, 'src/a.ts', 'export const a = () => 2\n')
    const r = await casRun(fx.dir, fx.env, ['--salt', 's1'])
    fails(r)
    expect(r.ran).toEqual(['a'])
  })

  describe('7. flaky and runtime-skipped tests are not cached', () => {
    test('a test that needed a retry', async () => {
      const fx = await fixture({
        'test/flaky.test.ts': `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
appendFileSync(new URL('../runs.log', import.meta.url), 'flaky\\n')
let attempt = 0
test('flaky', { retry: 2 }, () => { expect(attempt++).toBeGreaterThan(0) })
`,
      })
      const r1 = await casRun(fx.dir, fx.env)
      ok(r1)
      expect((await casRun(fx.dir, fx.env)).ran).toEqual(['flaky'])
      expect(r1.stderr).toContain('not cached: test/flaky.test.ts: a test needed retries (flaky)')
    })

    test('a test skipped at runtime (ctx.skip / skipIf)', async () => {
      const fx = await fixture({
        'test/skip.test.ts': `import { test, expect } from 'vitest'
test('always', () => { expect(1).toBe(1) })
test('only with FEATURE', (ctx) => { if (!process.env.FEATURE) ctx.skip(); expect(1).toBe(2) })
test.skipIf(!process.env.FEATURE)('skipIf', () => { expect(1).toBe(2) })
`,
      })
      ok(await casRun(fx.dir, fx.env))
      fails(await casRun(fx.dir, { ...fx.env, FEATURE: '1' }))
    })
  })

  describe('8. in-flight dedupe never waits for the full timeout', () => {
    const files = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `test/t${i + 1}.test.ts`,
        `import { test, expect } from 'vitest'\ntest('t${i + 1}', async () => { await new Promise((r) => setTimeout(r, 1500)); expect(1).toBe(1) })\n`,
      ]),
    )

    test('two concurrent runs with split leases (each holds half, waits on the other half)', async () => {
      const a = await fixture(files)
      const b = await fixture(files)
      b.env = a.env // one machine, one local store, two worktrees
      const keys = await manifestKeys(a)
      expect(keys.size).toBe(12)
      const env = { VITEST_CAS_DEDUPE_TIMEOUT_MS: '30000' }
      const start = Date.now()
      const ra = casRunBg(a, env)
      const rb = casRunBg(b, env)
      // Deterministic split: A "holds" t1..t6, B "holds" t7..t12 (as their own leases).
      const sorted = [...keys.keys()].sort((x, y) => Number(/\d+/.exec(x)![0]) - Number(/\d+/.exec(y)![0]))
      for (const [i, f] of sorted.entries()) await plantLease(a.cas, keys.get(f)!, i < 6 ? ra.child.pid! : rb.child.pid!)
      const [x, y] = await Promise.all([ra.done, rb.done])
      const elapsed = Date.now() - start
      expect(x.code, x.stderr).toBe(0)
      expect(y.code, y.stderr).toBe(0)
      expect(elapsed).toBeLessThan(15_000)
      // Every file ran exactly once overall; the rest were served from the other's results.
      ok(await casRun(a.dir, a.env))
      expect(summary(await casRun(b.dir, a.env))?.hits).toBe(12)
    })

    test('two concurrent runs racing for the same leases', async () => {
      const a = await fixture(files)
      const b = await fixture(files)
      b.env = a.env
      const env = { VITEST_CAS_DEDUPE_TIMEOUT_MS: '30000' }
      const start = Date.now()
      const [x, y] = await Promise.all([casRunBg(a, env).done, casRunBg(b, env).done])
      expect(x.code, x.stderr).toBe(0)
      expect(y.code, y.stderr).toBe(0)
      expect(Date.now() - start).toBeLessThan(15_000)
    })
  })

  test('9. manifests merge local and remote entries (local copy neither hides nor overwrites remote ones)', async () => {
    const server = await serve(join(tmp, `server-${++n}`))
    servers.push(server)
    const files = {
      'src/pick.ts': "export const pick: string = 'y'\n",
      'src/x.ts': 'export const v = 1\n',
      'src/y.ts': 'export const v = 1\n',
      'test/a.test.ts': `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
import { pick } from '../src/pick.ts'
appendFileSync(new URL('../runs.log', import.meta.url), 'a\\n')
const { v } = pick === 'x' ? await import('../src/x.ts') : await import('../src/y.ts')
test('a', () => { expect(v).toBe(1) })
`,
    }
    const m1 = await fixture(files)
    const m2 = await fixture(files)
    const remote = { VITEST_CAS_REMOTE_URL: server.url }
    // Machine 2 records the "y" dependency set (locally and remotely).
    ok(await casRun(m2.dir, { ...m2.env, ...remote }))
    // Machine 1 (CI) records the "x" dependency set.
    await writeIn(m1.dir, 'src/pick.ts', "export const pick: string = 'x'\n")
    const c = await casRun(m1.dir, { ...m1.env, ...remote })
    ok(c)
    expect(c.ran).toEqual(['a'])
    // Machine 2 switches to "x": its own local manifest (only "y") must not hide CI's entry.
    await writeIn(m2.dir, 'src/pick.ts', "export const pick: string = 'x'\n")
    const r = await casRun(m2.dir, { ...m2.env, ...remote })
    ok(r)
    expect(r.ran).toEqual([])
    expect(summary(r)).toMatchObject({ hits: 1, remote: 1 })
  })

  test('10. a remote without a signature key prints a one-time warning', async () => {
    const fx = await fixture({ 'src/a.ts': 'export const a = () => 1\n', 'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1) })
    const r = await casRun(fx.dir, { ...fx.env, VITEST_CAS_REMOTE_URL: 'http://127.0.0.1:9' })
    ok(r)
    expect(r.stderr.match(/remote cache results are not signed/g)).toHaveLength(1)
    const signed = await casRun(fx.dir, { ...fx.env, VITEST_CAS_REMOTE_URL: 'http://127.0.0.1:9', VITEST_CAS_SIGNATURE_KEY: 'k' })
    expect(signed.stderr).not.toContain('not signed')
  })

  describe('11. exit code', () => {
    test('respects dangerouslyIgnoreUnhandledErrors', async () => {
      const fx = await fixture({
        'test/u.test.ts': `import { test, expect } from 'vitest'
test('passes, but leaks a rejection', async () => {
  void Promise.reject(new Error('boom'))
  await new Promise((r) => setTimeout(r, 50))
  expect(1).toBe(1)
})
`,
      })
      fails(await casRun(fx.dir, fx.env))
      ok(await casRun(fx.dir, fx.env, ['--dangerouslyIgnoreUnhandledErrors']))
    })

    test('--bail in the first batch skips the files waited on from elsewhere', async () => {
      const fx = await fixture({
        'src/a.ts': 'export const a = () => 1\n',
        'test/fail.test.ts': testFile('fail', '../src/a.ts', 'a', 42),
        'test/ok.test.ts': testFile('ok', '../src/a.ts', 'a', 1),
      })
      const keys = await manifestKeys(fx)
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
      children.push(holder)
      try {
        await plantLease(fx.cas, keys.get('test/ok.test.ts')!, holder.pid!)
        const r = await casRun(fx.dir, { ...fx.env, VITEST_CAS_DEDUPE_TIMEOUT_MS: '1500' }, ['--bail', '1'])
        fails(r)
        expect(r.ran).toEqual(['fail'])
      } finally {
        holder.kill('SIGKILL')
      }
    })
  })

  test('12. explain validates records exactly like lookup', async () => {
    const fx = await fixture({ 'src/a.ts': 'export const a = () => 1\n', 'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1) })
    ok(await casRun(fx.dir, fx.env))
    const ex = await cli(fx.dir, ['explain', 'test/a.test.ts'], fx.env)
    const key = /content key ([0-9a-f]{64}): HIT/.exec(ex.stdout)?.[1]
    expect(key, ex.stdout).toBeDefined()
    // A well-formed passing record, but for another file.
    const blob = join(fx.cas, 'v1', 'blobs', key!.slice(0, 2), key!)
    const record = JSON.parse(await readFile(blob, 'utf8'))
    await writeFile(blob, JSON.stringify({ ...record, file: 'test/other.test.ts' }))
    const ex2 = await cli(fx.dir, ['explain', 'test/a.test.ts'], fx.env)
    expect(ex2.stdout).toContain('=> MISS (would run)')
    expect((await casRun(fx.dir, fx.env)).ran).toEqual(['a'])
  })

  // The during-run checks are shared by every file recorded after one run: one verdict
  // per input must still reject every file that depends on it.
  describe('13. an input changed during the run rejects every file that depends on it', () => {
    const waiting = (name: string) => `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { test, expect } from 'vitest'
appendFileSync(new URL('../runs.log', import.meta.url), '${name}\\n')
test('${name}', { timeout: 30_000 }, async () => {
  writeFileSync(new URL('../started-${name}.log', import.meta.url), '')
  while (!existsSync(new URL('../go.log', import.meta.url))) await new Promise((r) => setTimeout(r, 20))
  const { v } = await import('../src/shared.ts')
  expect(typeof v).toBe('number')
})
`
    const during = async (edit: (fx: Fx) => Promise<void>) => {
      const fx = await fixture({ 'src/shared.ts': 'export const v = 1\n', 'test/a.test.ts': waiting('a'), 'test/b.test.ts': waiting('b') })
      const bg = casRunBg(fx)
      await waitFor(join(fx.dir, 'started-a.log'))
      await waitFor(join(fx.dir, 'started-b.log'))
      await edit(fx)
      await writeFile(join(fx.dir, 'go.log'), '')
      const r = await bg.done
      expect(r.code, r.stderr).toBe(0)
      await takeRuns(fx.dir)
      expect(r.stderr).toContain('not cached: inputs changed during run (2 files)')
      expect(r.stderr).not.toContain('vitest-cas: recorded')
      // Nothing was recorded: both run again (and are recorded now).
      const again = await casRun(fx.dir, fx.env)
      expect(again.ran).toEqual(['a', 'b'])
      expect((await casRun(fx.dir, fx.env)).ran).toEqual([])
    }
    test('a shared dependency is modified', () => during((fx) => writeIn(fx.dir, 'src/shared.ts', 'export const v = 2\n')))
    test('a file appears next to a shared dependency (strict dirs)', () => during((fx) => writeIn(fx.dir, 'src/extra.ts', 'export {}\n')))
  })

  // A process that waits on another's lease may have to run those files in a second
  // Vitest run; a json/junit/html report would then describe only that last batch.
  test('14. a report-writing reporter gets every executed file in one report (no wait-then-rerun)', async () => {
    const fx = await fixture({
      'src/a.ts': 'export const a = () => 1\n',
      'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1),
      'test/b.test.ts': testFile('b', '../src/a.ts', 'a', 1),
    })
    const keys = await manifestKeys(fx)
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    children.push(holder)
    const report = join(tmp, `report-${n}.json`)
    try {
      // Another live process "is running" test/a.test.ts and never records it.
      await plantLease(fx.cas, keys.get('test/a.test.ts')!, holder.pid!)
      const r = await casRun(fx.dir, { ...fx.env, VITEST_CAS_DEDUPE_TIMEOUT_MS: '1500' }, ['--reporter=json', `--outputFile=${report}`])
      ok(r)
      expect(r.ran).toEqual(['a', 'b'])
      const files = JSON.parse(await readFile(report, 'utf8')).testResults.map((t: { name: string }) => t.name.split('/').pop())
      expect(files.sort()).toEqual(['a.test.ts', 'b.test.ts'])
      expect(r.stderr).toContain('not waiting on 1 files running elsewhere: the json reporter needs a single Vitest run')
    } finally {
      holder.kill('SIGKILL')
    }
    // Terminal-only reporters still wait (dedupe unchanged).
    const holder2 = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    children.push(holder2)
    try {
      await writeIn(fx.dir, 'src/a.ts', 'export const a = () => 1 // changed\n')
      await plantLease(fx.cas, (await manifestKeys(fx)).get('test/a.test.ts')!, holder2.pid!)
      const r = await casRun(fx.dir, { ...fx.env, VITEST_CAS_DEDUPE_TIMEOUT_MS: '1500' }, ['--reporter=dot'])
      ok(r)
      expect(r.stderr).toContain('waiting on 1 running elsewhere')
    } finally {
      holder2.kill('SIGKILL')
    }
  })
})

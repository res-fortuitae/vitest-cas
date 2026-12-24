/**
 * Black-box e2e (built CLI) for the offline upload queue, server-side signature
 * verification, the writer self-check, cross-machine in-flight dedupe and
 * per-content local leases. "Machines" are checkouts with separate local stores
 * sharing one in-process `vitest-cas serve`. Requires `pnpm build`.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { startCasServer } from './support/server.js'
import type { CasServerOptions } from './support/server.js'
import { ALL, assertBuilt, casRun, cleanEnv, cli, CLI, linkNodeModules, summary, takeRuns, writeFixture, writeIn } from './e2e.helpers.js'

let tmp: string
let n = 0
const closers: Array<() => Promise<void>> = []
const children: ChildProcess[] = []

const fresh = (label: string) => join(tmp, `${label}-${++n}`)

async function checkout(extra: Record<string, string> = {}): Promise<string> {
  const d = fresh('repo')
  await writeFixture(d)
  for (const [rel, content] of Object.entries(extra)) await writeIn(d, rel, content)
  await linkNodeModules(d)
  return d
}

async function server(opts: Partial<CasServerOptions> = {}) {
  const s = await startCasServer({ dir: fresh('server'), port: 0, ...opts })
  closers.push(() => s.close())
  return s
}

async function pendingCount(casDir: string): Promise<number> {
  return (await readdir(join(casDir, 'v1', 'pending')).catch(() => [])).length
}

function bg(cwd: string, env: Record<string, string | undefined>, args: string[] = []) {
  const child = spawn(process.execPath, [CLI, 'run', '--reporter', 'dot', ...args], { cwd, env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  let stderr = ''
  let stdout = ''
  child.stdout.on('data', (d) => (stdout += String(d)))
  child.stderr.on('data', (d) => (stderr += String(d)))
  const done = new Promise<{ code: number; stderr: string; stdout: string }>((r) => child.once('exit', (code) => r({ code: code ?? 1, stderr, stdout })))
  return { child, done, stderr: () => stderr }
}

async function until(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** A test file that sleeps `ms` only when FX_SLOW is set (not part of any key). */
function slowTest(name: string, ms: number): string {
  return `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
import { a } from '../src/a.ts'
appendFileSync(new URL('../runs.log', import.meta.url), '${name}\\n')
test('${name}', { timeout: 120_000 }, async () => {
  if (process.env.FX_SLOW) await new Promise((r) => setTimeout(r, ${ms}))
  expect(a()).toBe(1)
})
`
}

beforeAll(async () => {
  assertBuilt()
  tmp = await mkdtemp(join(tmpdir(), 'vitest-cas-e2e-features-'))
})

afterAll(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  for (const c of closers) await c()
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe('offline upload queue', { timeout: 180_000 }, () => {
  test('results recorded while the remote was down are uploaded by the next online run; another machine then hits', async () => {
    const M1 = await checkout()
    const m1 = fresh('m1')
    const down = await startCasServer({ dir: fresh('server'), port: 0 })
    const deadUrl = down.url
    await down.close()

    const offline = await casRun(M1, { VITEST_CAS_DIR: m1, VITEST_CAS_REMOTE_URL: deadUrl })
    expect(offline.code, offline.stderr).toBe(0)
    expect(offline.ran).toEqual(ALL)
    expect(await pendingCount(m1)).toBe(6) // 3 results + 3 manifests

    const s = await server()
    const online = await casRun(M1, { VITEST_CAS_DIR: m1, VITEST_CAS_REMOTE_URL: s.url })
    expect(online.code, online.stderr).toBe(0)
    expect(online.ran).toEqual([])
    expect(online.stderr).toContain('uploaded 6 results queued while the remote was unavailable')
    expect(await pendingCount(m1)).toBe(0)

    const M2 = await checkout()
    const other = await casRun(M2, { VITEST_CAS_DIR: fresh('m2'), VITEST_CAS_REMOTE_URL: s.url }, ['--remote-readonly'])
    expect(other.ran).toEqual([])
    expect(summary(other)).toEqual({ hits: 3, total: 3, local: 0, remote: 3 })
  })

  test('`vitest-cas sync` pushes the queue now; a read-only machine never queues', async () => {
    const M1 = await checkout()
    const m1 = fresh('m1')
    const down = await startCasServer({ dir: fresh('server'), port: 0 })
    await down.close()
    expect((await casRun(M1, { VITEST_CAS_DIR: m1, VITEST_CAS_REMOTE_URL: down.url })).ran).toEqual(ALL)
    const ro = fresh('ro')
    expect((await casRun(M1, { VITEST_CAS_DIR: ro, VITEST_CAS_REMOTE_URL: down.url }, ['--remote-readonly'])).ran).toEqual(ALL)
    expect(await pendingCount(ro)).toBe(0)

    const s = await server()
    const sync = await cli(M1, ['sync'], { VITEST_CAS_DIR: m1, VITEST_CAS_REMOTE_URL: s.url })
    expect(sync.code, sync.stderr).toBe(0)
    expect(sync.stdout).toContain('uploaded 6, already on the remote 0, dropped 0 (expired or gone), 0 still queued')
    const other = await casRun(await checkout(), { VITEST_CAS_DIR: fresh('m2'), VITEST_CAS_REMOTE_URL: s.url })
    expect(summary(other)).toMatchObject({ hits: 3, remote: 3 })
  })
})

describe('signatures', { timeout: 180_000 }, () => {
  test('serve --signature-key rejects uploads with the wrong key (one clear error), accepts the right one', async () => {
    const s = await server({ signatureKey: 'ci-key' })
    const M = await checkout()
    const wrong = await casRun(M, { VITEST_CAS_DIR: fresh('m'), VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_SIGNATURE_KEY: 'typo' })
    expect(wrong.code, wrong.stderr).toBe(0)
    expect(wrong.ran).toEqual(ALL)
    expect(wrong.stderr.match(/rejected the x-artifact-tag signature/g)).toHaveLength(1)
    expect(await pendingCount(join(tmp, `m-${n}`))).toBe(0) // refused uploads are not queued

    const right = await casRun(M, { VITEST_CAS_DIR: fresh('m'), VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_SIGNATURE_KEY: 'ci-key' })
    expect(right.ran).toEqual(ALL) // nothing was uploaded by the wrong writer
    const reader = await casRun(M, { VITEST_CAS_DIR: fresh('m'), VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_SIGNATURE_KEY: 'ci-key' }, ['--remote-readonly'])
    expect(summary(reader)).toMatchObject({ hits: 3, remote: 3 })
  })

  test('self-check: a writer with the wrong key on a third-party remote does not replace correctly signed results', async () => {
    const s = await server() // no server-side verification
    const M = await checkout()
    const env = (key: string) => ({ VITEST_CAS_DIR: fresh('m'), VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_SIGNATURE_KEY: key })
    expect((await casRun(M, env('ci-key'))).ran).toEqual(ALL)
    const typo = await casRun(M, env('typo'))
    expect(typo.code, typo.stderr).toBe(0)
    expect(typo.ran).toEqual(ALL)
    expect(typo.stderr.match(/signature self-check/g)).toHaveLength(1)
    const reader = await casRun(M, env('ci-key'), ['--remote-readonly'])
    expect(reader.ran).toEqual([])
    expect(summary(reader)).toMatchObject({ hits: 3, remote: 3 })
  })
})

describe('cross-machine in-flight dedupe (--cas-remote-dedupe)', { timeout: 180_000 }, () => {
  const SLOW = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`test/s${i}.test.ts`, slowTest(`s${i}`, 1500)]))
  const SLOW_ALL = Array.from({ length: 6 }, (_, i) => `s${i}`).sort()

  test('two machines running the same new code at once: every file runs exactly once in total', async () => {
    const s = await server()
    const A = await checkout(SLOW)
    const B = await checkout(SLOW)
    const env = (dir: string) => ({ VITEST_CAS_DIR: dir, VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_REMOTE_DEDUPE: '1', FX_SLOW: '1' })
    const [a, b] = await Promise.all([bg(A, env(fresh('ma')), ['test/s']).done, bg(B, env(fresh('mb')), ['test/s']).done])
    expect(a.code, a.stderr).toBe(0)
    expect(b.code, b.stderr).toBe(0)
    const ran = [...(await takeRuns(A)), ...(await takeRuns(B))].sort()
    expect(ran).toEqual(SLOW_ALL)
    expect(`${a.stderr}${b.stderr}`).toMatch(/\d+ of them were running on other machines/)
  })

  test('the holder crashes: its leases expire and the waiter runs the files itself', async () => {
    const s = await server()
    const A = await checkout(SLOW)
    const B = await checkout(SLOW)
    const base = { VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_REMOTE_DEDUPE: '1', VITEST_CAS_REMOTE_LEASE_TTL_MS: '1500' }
    const holder = bg(A, { ...base, VITEST_CAS_DIR: fresh('ma'), FX_SLOW: '1' }, ['test/s0', 'test/s1'])
    await until(async () => (await readFile(join(A, 'runs.log'), 'utf8').catch(() => '')).length > 0, 'the holder to start its tests')
    const waiter = bg(B, { ...base, VITEST_CAS_DIR: fresh('mb') }, ['test/s0', 'test/s1'])
    await until(() => /2 of them were running on other machines/.test(waiter.stderr()), 'the waiter to defer to the holder')
    holder.child.kill('SIGKILL')
    const w = await waiter.done
    expect(w.code, w.stderr).toBe(0)
    expect(await takeRuns(B)).toEqual(['s0', 's1'])
    expect(w.stderr).toContain('0/2 files run elsewhere were cached, running 2')
  })
})

describe('remote dedupe shares the work; uploads run in the background', { timeout: 180_000 }, () => {
  test('two machines starting together each run a share (leases are claimed in chunks)', async () => {
    const files = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`test/w${i}.test.ts`, slowTest(`w${i}`, 100)]))
    const s = await server()
    const A = await checkout(files)
    const B = await checkout(files)
    const env = (dir: string) => ({ VITEST_CAS_DIR: dir, VITEST_CAS_REMOTE_URL: s.url, VITEST_CAS_REMOTE_DEDUPE: '1', FX_SLOW: '1' })
    const [a, b] = await Promise.all([bg(A, env(fresh('ma')), ['--maxWorkers=1', 'test/w']).done, bg(B, env(fresh('mb')), ['--maxWorkers=1', 'test/w']).done])
    expect(a.code, a.stderr).toBe(0)
    expect(b.code, b.stderr).toBe(0)
    const ra = await takeRuns(A)
    const rb = await takeRuns(B)
    expect([...ra, ...rb].sort()).toEqual(Object.keys(files).map((f) => f.slice(5, -8)).sort())
    // chunks of 16 (maxWorkers 1): the first machine cannot take everything at once
    expect(Math.min(ra.length, rb.length)).toBeGreaterThanOrEqual(16)
  })

  test('the record phase does not wait for uploads (slow PUTs); everything is uploaded by the end', async () => {
    const s = await server()
    const up = new URL(s.url)
    const http = await import('node:http')
    const proxy = http.createServer((req, res) => {
      const u = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
        setTimeout(() => {
          res.writeHead(ur.statusCode ?? 502, ur.headers)
          ur.pipe(res)
        }, req.method === 'PUT' ? 400 : 0)
      })
      req.pipe(u)
    })
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
    closers.push(() => new Promise<void>((r) => proxy.close(() => r())))
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    const M = await checkout()
    const r = await casRun(M, { VITEST_CAS_DIR: fresh('m'), VITEST_CAS_REMOTE_URL: url, VITEST_CAS_TIMING: '1' })
    expect(r.code, r.stderr).toBe(0)
    const record = Number(/record=([\d.]+)ms/.exec(r.stderr)?.[1])
    expect(record).toBeLessThan(400)
    const other = await casRun(await checkout(), { VITEST_CAS_DIR: fresh('m2'), VITEST_CAS_REMOTE_URL: s.url })
    expect(summary(other)).toEqual({ hits: 3, total: 3, local: 0, remote: 3 })
  })
})

describe('local leases are per content', { timeout: 180_000 }, () => {
  // Earlier, leases were per test file: two worktrees with different edits to the
  // same dependency waited on each other although neither could use the other's result.
  test('two worktrees with different edits do not wait on each other', async () => {
    const A = await checkout({ 'test/slow.test.ts': slowTest('slow', 4000) })
    const B = await checkout({ 'test/slow.test.ts': slowTest('slow', 4000) })
    const env = { VITEST_CAS_DIR: fresh('shared') }
    expect((await casRun(A, env)).ran).toEqual([...ALL, 'slow'].sort())
    expect((await casRun(B, env)).ran).toEqual([])
    await writeIn(A, 'src/a.ts', 'export const a = () => 1 // edit in A\n')
    await writeIn(B, 'src/a.ts', 'export const a = () => 1 // edit in B\n')
    const a = bg(A, { ...env, FX_SLOW: '1' }, ['test/slow'])
    await until(() => existsSync(join(A, 'runs.log')), 'A to start the slow test')
    const b = await casRun(B, env, ['test/slow'])
    expect(b.code, b.stderr).toBe(0)
    expect(b.ran).toEqual(['slow'])
    expect(b.stderr).not.toContain('waiting on')
    expect((await a.done).code).toBe(0)
  })
})

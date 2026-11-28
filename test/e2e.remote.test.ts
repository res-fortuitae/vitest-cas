/**
 * Black-box e2e: two "machines" (two checkouts, two separate VITEST_CAS_DIRs) share
 * results through `vitest-cas serve` (Turborepo remote-cache protocol), driven
 * through the built CLI. Requires `pnpm build`.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { ALL, assertBuilt, casRun, linkNodeModules, serve, summary, writeFixture } from './e2e.helpers.js'
import type { ServeHandle } from './e2e.helpers.js'

let tmp: string
let M1: string // checkout on machine 1 (CI)
let M2: string // checkout on machine 2 (developer)
const servers: ServeHandle[] = []
let n = 0

/** A fresh, empty directory (a new machine's local store, or a new server's store). */
function freshDir(label: string): string {
  return join(tmp, `${label}-${++n}`)
}

async function startServer(args: string[] = []): Promise<ServeHandle> {
  const s = await serve(freshDir('server'), args)
  servers.push(s)
  return s
}

async function countBlobs(casDir: string): Promise<number> {
  const root = join(casDir, 'v1', 'blobs')
  let count = 0
  for (const sub of await readdir(root).catch(() => [])) count += (await readdir(join(root, sub))).length
  return count
}

beforeAll(async () => {
  assertBuilt()
  tmp = await mkdtemp(join(tmpdir(), 'vitest-cas-e2e-remote-'))
  M1 = join(tmp, 'machine1', 'repo')
  M2 = join(tmp, 'machine2', 'checkout') // different absolute path: keys are root-relative
  for (const d of [M1, M2]) {
    await writeFixture(d)
    await linkNodeModules(d)
  }
})

/** An HTTP server that answers 404 to everything (or never answers) and counts requests. */
async function countingServer(opts: { hang?: boolean } = {}): Promise<{ url: string; requests(): number; close(): Promise<void> }> {
  let n = 0
  const s = http.createServer((_req, res) => {
    n++
    if (opts.hang) return
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    requests: () => n,
    close: () =>
      new Promise<void>((r) => {
        s.close(() => r())
        s.closeAllConnections()
      }),
  }
}

afterAll(async () => {
  await Promise.all(servers.map((s) => s.stop()))
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe('remote cache between machines', { timeout: 180_000 }, () => {
  test('6. machine 2 (read-only) gets remote hits, backfills its local store, then works offline', async () => {
    const server = await startServer()
    const m1 = { VITEST_CAS_DIR: freshDir('m1'), VITEST_CAS_REMOTE_URL: server.url }
    const w = await casRun(M1, m1)
    expect(w.code, w.stderr).toBe(0)
    expect(w.ran).toEqual(ALL)

    const m2Dir = freshDir('m2')
    const m2 = { VITEST_CAS_DIR: m2Dir, VITEST_CAS_REMOTE_URL: server.url }
    const r = await casRun(M2, m2, ['--remote-readonly'])
    expect(r.code, r.stderr).toBe(0)
    expect(r.ran).toEqual([])
    expect(summary(r)).toEqual({ hits: 3, total: 3, local: 0, remote: 3 })
    expect(await countBlobs(m2Dir)).toBeGreaterThan(0)

    await server.stop()
    const offline = await casRun(M2, m2, ['--remote-readonly'])
    expect(offline.code, offline.stderr).toBe(0)
    expect(offline.ran).toEqual([])
    expect(summary(offline)).toEqual({ hits: 3, total: 3, local: 3, remote: 0 })
  })

  test('6b. a read-only machine never uploads', async () => {
    const server = await startServer()
    const ro = await casRun(M2, { VITEST_CAS_DIR: freshDir('ro'), VITEST_CAS_REMOTE_URL: server.url }, ['--remote-readonly'])
    expect(ro.code, ro.stderr).toBe(0)
    expect(ro.ran).toEqual(ALL)
    // A third machine sees nothing on the server.
    const third = await casRun(M1, { VITEST_CAS_DIR: freshDir('third'), VITEST_CAS_REMOTE_URL: server.url })
    expect(third.ran).toEqual(ALL)
  })

  test('7. server token: the right token hits; a wrong token is a graceful miss', async () => {
    const server = await startServer(['--token', 'good-token'])
    const remote = (token: string) => ({ VITEST_CAS_REMOTE_URL: server.url, VITEST_CAS_TOKEN: token })
    const w = await casRun(M1, { VITEST_CAS_DIR: freshDir('m1'), ...remote('good-token') })
    expect(w.code, w.stderr).toBe(0)
    expect(w.ran).toEqual(ALL)

    const bad = await casRun(M2, { VITEST_CAS_DIR: freshDir('m2'), ...remote('bad-token') }, ['--remote-readonly'])
    expect(bad.code, bad.stderr).toBe(0)
    expect(bad.ran).toEqual(ALL)
    expect(summary(bad)).toMatchObject({ hits: 0, remote: 0 })
    expect(bad.stderr).toContain('HTTP 401')
    // One message, not one per request (bench/machines M5 printed 2000 lines for 500 files).
    expect(bad.stderr.match(/HTTP 401/g)).toHaveLength(1)

    const good = await casRun(M2, { VITEST_CAS_DIR: freshDir('m2'), ...remote('good-token') }, ['--remote-readonly'])
    expect(good.ran).toEqual([])
    expect(summary(good)).toMatchObject({ hits: 3, remote: 3 })
  })

  test('8. VITEST_CAS_SIGNATURE_KEY mismatch is a miss; the matching key hits', async () => {
    const server = await startServer()
    const remote = (key: string) => ({ VITEST_CAS_REMOTE_URL: server.url, VITEST_CAS_SIGNATURE_KEY: key })
    const w = await casRun(M1, { VITEST_CAS_DIR: freshDir('m1'), ...remote('ci-key') })
    expect(w.code, w.stderr).toBe(0)
    expect(w.ran).toEqual(ALL)

    const bad = await casRun(M2, { VITEST_CAS_DIR: freshDir('m2'), ...remote('other-key') }, ['--remote-readonly'])
    expect(bad.code, bad.stderr).toBe(0)
    expect(bad.ran).toEqual(ALL)
    expect(summary(bad)).toMatchObject({ hits: 0, remote: 0 })
    expect(bad.stderr).toContain('invalid x-artifact-tag signature')
    expect(bad.stderr.match(/invalid x-artifact-tag signature/g)).toHaveLength(1)

    const good = await casRun(M2, { VITEST_CAS_DIR: freshDir('m2'), ...remote('ci-key') }, ['--remote-readonly'])
    expect(good.ran).toEqual([])
    expect(summary(good)).toMatchObject({ hits: 3, remote: 3 })
  })

  // Regression (bench/machines M8): with everything in the local store, each lookup still
  // fetched the remote manifest, one round trip per test file (4.3s instead of 0.2s for
  // 500 files at 100ms RTT).
  test('10. a warm local store needs no round trips to the remote', async () => {
    const server = await startServer()
    const store = freshDir('m2')
    const w = await casRun(M1, { VITEST_CAS_DIR: freshDir('m1'), VITEST_CAS_REMOTE_URL: server.url })
    expect(w.code, w.stderr).toBe(0)
    const pull = await casRun(M2, { VITEST_CAS_DIR: store, VITEST_CAS_REMOTE_URL: server.url })
    expect(summary(pull)).toMatchObject({ hits: 3, remote: 3 })
    const counter = await countingServer()
    try {
      const r = await casRun(M2, { VITEST_CAS_DIR: store, VITEST_CAS_REMOTE_URL: counter.url })
      expect(r.code, r.stderr).toBe(0)
      expect(summary(r)).toEqual({ hits: 3, total: 3, local: 3, remote: 0 })
      expect(counter.requests()).toBe(0)
    } finally {
      await counter.close()
    }
  })

  // Regression (bench/machines M6c, packets to the server dropped): the run waited 10s
  // (warm local store) to 20s (cold) for timeouts before falling back.
  test('11. a remote that never answers delays the run by the first-contact timeout only', async () => {
    const hang = await countingServer({ hang: true })
    try {
      const t0 = Date.now()
      const r = await casRun(M1, { VITEST_CAS_DIR: freshDir('m1'), VITEST_CAS_REMOTE_URL: hang.url })
      expect(r.code, r.stderr).toBe(0)
      expect(r.ran).toEqual(ALL)
      expect(r.stderr).toContain('remote cache disabled for this process')
      expect(Date.now() - t0).toBeLessThan(8_000)
    } finally {
      await hang.close()
    }
  })

  test('9. server down: tests still run and pass, with a warning (fail-open)', async () => {
    const server = await startServer()
    await server.stop()
    const r = await casRun(M1, { VITEST_CAS_DIR: freshDir('m1'), VITEST_CAS_REMOTE_URL: server.url })
    expect(r.code, r.stderr).toBe(0)
    expect(r.ran).toEqual(ALL)
    expect(r.stderr).toMatch(/vitest-cas remote:\S+: (batch )?GET .*failed/)
    expect(r.stderr).toContain('remote cache disabled for this process')
  })
})

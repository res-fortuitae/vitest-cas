#!/usr/bin/env node
// Real-hardware benchmark: one step of the scenario chain, run on a GitHub-hosted runner
// (or, for `mac-r5`, on the Mac that hosts the server). See bench/real/bench-real.yml and
// bench/real/hub.mjs.
//
//   BENCH_URL=https://<tunnel> BENCH_TOKEN=... BENCH_SESSION=<run id>-<attempt> \
//     node bench/real/job.mjs <a|b|c|r3x|r3y|r6|r6read|mac-r5> --tgz vitest-cas.tgz --out results/
//
// Every job generates the synthetic projects with bench/gen.mjs (seed 1; 500 and 100 test
// files), installs them with `npm ci` from the committed lockfiles in bench/real/locks/,
// unpacks the same packed vitest-cas into node_modules/vitest-cas and commits the project
// with fixed git dates, at a path that differs per job. Each checked run is compared
// against ground truth as in bench/machines/run.mjs: the generated bench-setup.ts side
// channel (every executed test file; also catches files executed twice), the set expected
// from the generator's dependency graph, the exit code, Vitest's JSON report (when the
// json reporter is used), the "N/M served from cache (local L, remote R), running K" line
// (L and R checked), passed-test counts against a plain base run, and the server's blob
// count per namespace (GET /_bench/stats on the hub).
//
// Writes <out>/<job>.json. Exits 0 even when checks fail (the collector decides), unless
// the job itself crashed.

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tgz: { type: 'string' },
    out: { type: 'string', default: 'bench-real-results' },
    reps: { type: 'string', default: '3' },
    root: { type: 'string' },
  },
})
const JOB = positionals[0]
const REPS = Number(args.reps)
const BASE = (process.env.BENCH_URL ?? '').replace(/\/+$/, '')
const TOKEN = process.env.BENCH_TOKEN ?? ''
const SIGKEY = createHash('sha256').update(`vitest-cas-bench-sig:${TOKEN}`).digest('hex')
const SESSION = process.env.BENCH_SESSION ?? 'local'
const OUT = path.resolve(args.out)
const TGZ = path.resolve(args.tgz ?? path.join(REPO, 'bench/real/vitest-cas.tgz'))
const HOME = os.homedir()
const ROOT = path.resolve(args.root ?? path.join(HOME, 'bench-real'))
if (!BASE || !TOKEN) throw new Error('BENCH_URL and BENCH_TOKEN are required')

const t0job = Date.now()
const log = (m) => process.stderr.write(`[${JOB} +${((Date.now() - t0job) / 1000).toFixed(1)}s] ${m}\n`)
const sh = (c, a, o = {}) => execFileSync(c, a, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...o }).trim()
const sorted = (s) => [...s].sort()
const union = (...sets) => new Set(sets.flatMap((s) => [...s]))
const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b)
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : undefined
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const gitEnv = {
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

// ---- results ------------------------------------------------------------------------------
const result = { job: JOB, session: SESSION, startedAt: new Date().toISOString(), machine: {}, projects: {}, rtt: {}, checks: [], runs: [], timings: {}, notes: [] }
const save = () => {
  mkdirSync(OUT, { recursive: true })
  result.finishedAt = new Date().toISOString()
  result.jobSeconds = (Date.now() - t0job) / 1000
  writeFileSync(path.join(OUT, `${JOB}.json`), JSON.stringify(result, null, 2))
}
const timing = (key, ms) => (result.timings[key] ??= []).push(+ms.toFixed(1))

// ---- hub ----------------------------------------------------------------------------------
const hubHeaders = { authorization: `Bearer ${TOKEN}` }
async function hubStats() {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`${BASE}/_bench/stats`, { headers: hubHeaders, signal: AbortSignal.timeout(15_000) })
      if (r.ok) return await r.json()
    } catch {}
    await sleep(1000)
  }
  throw new Error('hub stats unavailable')
}
async function barrier(id, n = 2) {
  const t = Date.now()
  for (;;) {
    try {
      const r = await fetch(`${BASE}/_bench/barrier?id=${encodeURIComponent(`${SESSION}-${id}`)}&n=${n}&who=${JOB}`, { headers: hubHeaders, signal: AbortSignal.timeout(70_000) })
      const j = await r.json()
      if (j.released) {
        log(`barrier ${id}: released after ${((Date.now() - t) / 1000).toFixed(1)}s (${j.arrived.join(', ')})`)
        return { waitedMs: Date.now() - t, releasedAt: j.releasedAt, localNow: Date.now() }
      }
    } catch (e) {
      log(`barrier ${id}: ${e}`)
      await sleep(1000)
    }
    if (Date.now() - t > 15 * 60_000) throw new Error(`barrier ${id} timed out`)
  }
}

/** RTT probes through the tunnel: sequential requests on one keep-alive connection, plus fresh connections. */
async function measureRtt(label, n = 30) {
  const https = await import(BASE.startsWith('https') ? 'node:https' : 'node:http')
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 })
  const u = new URL(`${BASE}/_bench/ping`)
  const once = (ag) =>
    new Promise((resolve, reject) => {
      const t = performance.now()
      const req = https.request(u, { method: 'GET', headers: hubHeaders, agent: ag }, (res) => {
        res.resume()
        res.on('end', () => resolve({ ms: performance.now() - t, status: res.statusCode }))
      })
      req.on('error', reject)
      req.setTimeout(15_000, () => req.destroy(new Error('timeout')))
      req.end()
    })
  const warm = []
  await once(agent) // opens the connection
  for (let i = 0; i < n; i++) warm.push((await once(agent)).ms)
  agent.destroy()
  const cold = []
  for (let i = 0; i < 5; i++) {
    const a = new https.Agent({ keepAlive: false })
    cold.push((await once(a)).ms)
    a.destroy()
  }
  let trace
  try {
    const r = await fetch(`${new URL(BASE).origin}/cdn-cgi/trace`, { signal: AbortSignal.timeout(10_000) })
    const t = await r.text()
    trace = Object.fromEntries(t.split('\n').filter((l) => /^(colo|loc|http|tls|warp)=/.test(l)).map((l) => l.split('=')))
  } catch {}
  const s = [...warm].sort((a, b) => a - b)
  const r = { label, n, medianMs: +median(warm).toFixed(1), p10Ms: +s[Math.floor(n * 0.1)].toFixed(1), p90Ms: +s[Math.floor(n * 0.9)].toFixed(1), minMs: +s[0].toFixed(1), maxMs: +s[n - 1].toFixed(1), newConnectionMedianMs: +median(cold).toFixed(1), cloudflare: trace }
  result.rtt[label] = r
  log(`RTT ${label}: median ${r.medianMs} ms (p10 ${r.p10Ms}, p90 ${r.p90Ms}), new connection ${r.newConnectionMedianMs} ms, edge ${trace?.colo ?? '?'}`)
  return r
}

async function machineInfo() {
  const m = { hostname: os.hostname(), platform: `${process.platform}-${process.arch}`, node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memGiB: +(os.totalmem() / 2 ** 30).toFixed(1), runner: process.env.RUNNER_NAME, imageOS: process.env.ImageOS, imageVersion: process.env.ImageVersion }
  try {
    const r = await fetch('http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01', { headers: { Metadata: 'true' }, signal: AbortSignal.timeout(2000) })
    if (r.ok) {
      const j = await r.json()
      m.azure = { location: j.location, vmSize: j.vmSize }
    }
  } catch {}
  result.machine = m
  log(`machine: ${JSON.stringify(m)}`)
}

// ---- projects -----------------------------------------------------------------------------
const projects = {}
function setupProject(name, dir) {
  const t = performance.now()
  const n = name.split('-')[1]
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(path.dirname(dir), { recursive: true })
  sh(process.execPath, [path.join(REPO, 'bench', 'gen.mjs'), '--files', n, '--out', dir, '--runs-log', '--seed', '1'])
  cpSync(path.join(HERE, 'locks', `${name}.package-lock.json`), path.join(dir, 'package-lock.json'))
  sh('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })
  const pkg = path.join(dir, 'node_modules', 'vitest-cas')
  mkdirSync(pkg, { recursive: true })
  sh('tar', ['xzf', TGZ, '-C', pkg, '--strip-components=1'])
  const git = (...a) => sh('git', ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, env: { ...process.env, ...gitEnv } })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', name)
  const graph = JSON.parse(readFileSync(`${dir}.graph.json`, 'utf8'))
  const meta = JSON.parse(readFileSync(`${dir}.meta.json`, 'utf8'))
  const memo = new Map()
  const closure = (mod) => {
    let s = memo.get(mod)
    if (s) return s
    s = new Set([mod])
    memo.set(mod, s)
    for (const d of graph.modules[mod] ?? []) for (const x of closure(d)) s.add(x)
    return s
  }
  const testDeps = new Map(Object.entries(graph.tests).map(([f, imps]) => [f, union(...imps.map(closure))]))
  const p = {
    name,
    n: Number(n),
    dir,
    meta,
    git,
    all: new Set(testDeps.keys()),
    dependents: (...mods) => new Set([...testDeps].filter(([, deps]) => mods.some((m) => deps.has(m))).map(([f]) => f)),
    info: {
      dir,
      head: git('rev-parse', 'HEAD'),
      lockfileSha: createHash('sha256').update(readFileSync(path.join(dir, 'package-lock.json'))).digest('hex'),
      vitest: JSON.parse(readFileSync(path.join(dir, 'node_modules/vitest/package.json'), 'utf8')).version,
      vitestCas: JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version,
      tgzSha: createHash('sha256').update(readFileSync(TGZ)).digest('hex'),
      setupMs: Math.round(performance.now() - t),
    },
  }
  projects[name] = p
  result.projects[name] = p.info
  log(`${name} at ${dir}: head ${p.info.head.slice(0, 8)}, lockfile ${p.info.lockfileSha.slice(0, 12)}, setup ${(p.info.setupMs / 1000).toFixed(1)}s`)
  return p
}

/** Deterministic edit (same bytes on every machine), committed with fixed dates. */
function applyEdit(p, file, tag) {
  appendFileSync(path.join(p.dir, file), `\n// bench edit: ${tag}\n`)
  p.git('add', '-A')
  p.git('commit', '-q', '-m', `edit ${tag}`)
}

// ---- runs ---------------------------------------------------------------------------------
let seq = 0
/** Local store per project (a machine's ~/.cache/vitest-cas; projects never share keys anyway). */
const storeOf = (p) => path.join(ROOT, `cas-store-${p.name}`)
const wipeStore = (p) => rmSync(storeOf(p), { recursive: true, force: true })
const remoteUrl = (ns, { nobatch = false } = {}) => `${BASE}/s/${ns}${nobatch ? '/nobatch' : ''}`
const salt = (scn, p) => `${SESSION}-${scn}-${p.n}`

function parseServed(stderr) {
  const m = /vitest-cas: (\d+)\/(\d+) test files served from cache \(local (\d+), remote (\d+)\), running (\d+)(?:, waiting on (\d+) running elsewhere)?(?:, waiting on (\d+) running on other machines)?/.exec(stderr)
  if (!m) return undefined
  const r = { firstHits: +m[1], hits: +m[1], total: +m[2], local: +m[3], remote: +m[4], firstRan: +m[5], ran: +m[5], waitingLocal: +(m[6] ?? 0), waitingRemote: +(m[7] ?? 0) }
  const late = /vitest-cas: (\d+)\/(\d+) files run elsewhere were cached, running (\d+)/.exec(stderr)
  if (late) {
    r.lateHits = +late[1]
    r.hits += +late[1]
    r.ran += +late[3]
  }
  r.recorded = [...stderr.matchAll(/vitest-cas: recorded (\d+) passing/g)].reduce((a, x) => a + +x[1], 0)
  const up = /vitest-cas: uploaded (\d+) results? queued/.exec(stderr)
  r.queuedUploaded = up ? +up[1] : 0
  return r
}
function parseTiming(stderr) {
  const m = /vitest-cas: timing: (.*)/.exec(stderr)
  if (!m) return undefined
  return Object.fromEntries([...m[1].matchAll(/(\w+)=([\d.]+)ms/g)].map((x) => [x[1], Number(x[2])]))
}

/** Runs plain vitest (mode 'plain') or vitest-cas. remote: undefined (none) or a URL. */
function run(p, { mode = 'cas', remote, salt: s, extra = [], reporter = 'json', label = mode, env = {} } = {}) {
  const id = `${String(++seq).padStart(3, '0')}-${p.name}-${label}`.replace(/[^\w.-]+/g, '_')
  const tmp = path.join(ROOT, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const runsLog = path.join(tmp, `runs-${id}.log`)
  const reportFile = path.join(tmp, `report-${id}.json`)
  rmSync(runsLog, { force: true })
  rmSync(reportFile, { force: true })
  const bin = mode === 'plain' ? path.join(p.dir, 'node_modules/vitest/vitest.mjs') : path.join(p.dir, 'node_modules/vitest-cas/dist/cli.js')
  const rep = reporter === 'json' ? ['--reporter=json', `--outputFile=${reportFile}`] : [`--reporter=${reporter}`]
  const argv = [bin, 'run', ...extra, ...rep]
  const fullEnv = { PATH: process.env.PATH, HOME, FORCE_COLOR: '0', NO_COLOR: '1', CI: process.env.CI ?? '', BENCH_RUNS_LOG: runsLog }
  if (mode === 'cas') {
    Object.assign(fullEnv, { VITEST_CAS_DIR: storeOf(p), VITEST_CAS_TIMING: '1', VITEST_CAS_SALT: s ?? '' })
    if (remote) Object.assign(fullEnv, { VITEST_CAS_REMOTE_URL: remote, VITEST_CAS_TOKEN: TOKEN, VITEST_CAS_SIGNATURE_KEY: SIGKEY })
  }
  Object.assign(fullEnv, env)
  return new Promise((resolve, reject) => {
    const t = performance.now()
    const child = spawn(process.execPath, argv, { cwd: p.dir, env: fullEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code, signal) => {
      const wallMs = performance.now() - t
      const lines = existsSync(runsLog) ? readFileSync(runsLog, 'utf8').split('\n').filter(Boolean) : []
      const report = new Map()
      if (existsSync(reportFile)) {
        const real = realpathSync(p.dir)
        const r = JSON.parse(readFileSync(reportFile, 'utf8'))
        for (const tr of r.testResults ?? []) {
          report.set(path.relative(real, tr.name).split(path.sep).join('/'), { status: tr.status === 'passed' ? 'passed' : 'failed', passed: (tr.assertionResults ?? []).filter((a) => a.status === 'passed').length })
        }
      }
      const logDir = path.join(OUT, 'logs')
      mkdirSync(logDir, { recursive: true })
      const redact = (x) => x.split(TOKEN).join('<token>').split(SIGKEY).join('<sigkey>')
      writeFileSync(path.join(logDir, `${JOB}-${id}.log`), redact(`$ node ${argv.join(' ')}\n# cwd ${p.dir}\n# remote ${remote ?? '-'} salt ${s ?? '-'}\n# exit ${code} wall ${wallMs.toFixed(0)}ms\n--- stderr\n${stderr}\n--- stdout (tail)\n${stdout.slice(-3000)}`))
      const executed = new Set(lines)
      const r = { id, label, project: p.name, mode, exit: code ?? (signal ? 128 : -1), wallMs, executed, dupes: lines.filter((l, i) => lines.indexOf(l) !== i), report, served: mode === 'cas' ? parseServed(stderr) : undefined, timing: parseTiming(stderr), stderr }
      result.runs.push({ id, label, project: p.name, mode, exit: r.exit, wallMs: +wallMs.toFixed(1), executed: executed.size, dupes: r.dupes.length, served: r.served, timing: r.timing })
      log(`${id}: exit ${r.exit}, ${(wallMs / 1000).toFixed(2)}s, executed ${executed.size}${r.served ? `, served ${r.served.hits}/${r.served.total} (local ${r.served.local}, remote ${r.served.remote}) ran ${r.served.ran}` : ''}`)
      resolve(r)
    })
  })
}

const baseCounts = new Map()
function check(scn, name, r, expect = {}, extra = []) {
  const checks = []
  const add = (what, ok, detail = '') => checks.push({ what, ok: !!ok, detail })
  if (expect.executed) {
    const missing = sorted(expect.executed).filter((f) => !r.executed.has(f))
    const surplus = sorted(r.executed).filter((f) => !expect.executed.has(f))
    add('executed set', !missing.length && !surplus.length, missing.length || surplus.length ? `missing ${missing.length} [${missing.slice(0, 4)}], extra ${surplus.length} [${surplus.slice(0, 4)}]` : `${r.executed.size} files`)
  }
  add('no file executed twice', !r.dupes.length, r.dupes.slice(0, 4).join(', '))
  if ('exit' in expect) add('exit code', r.exit === expect.exit, `expected ${expect.exit}, got ${r.exit}`)
  if (r.report.size && expect.executed) {
    const rep = new Set(r.report.keys())
    const same = rep.size === r.executed.size && [...rep].every((f) => r.executed.has(f))
    add('json report lists exactly the executed files', same, `${rep.size} in report`)
    const base = baseCounts.get(r.project)
    if (base) {
      const bad = [...r.report].filter(([f, s]) => s.status === 'passed' && base.get(f) !== s.passed)
      add('passed-test counts match the plain base run', !bad.length, bad.slice(0, 3).map(([f]) => f).join(', '))
    }
  }
  if (r.mode === 'cas' && expect.served !== false) {
    const s = r.served
    add('served line present', !!s)
    if (s) {
      for (const k of ['total', 'local', 'remote', 'ran', 'recorded', 'firstRan']) {
        if (k in expect) add(`served.${k}`, s[k] === expect[k], `expected ${expect[k]}, got ${s[k]}`)
      }
    }
  }
  for (const [what, ok, detail] of extra) add(what, ok, detail)
  const ok = checks.every((c) => c.ok)
  result.checks.push({ scenario: scn, name, run: r.id, ok, checks })
  if (!ok) log(`CHECK FAILED ${scn} ${name}: ${checks.filter((c) => !c.ok).map((c) => `${c.what}: ${c.detail}`).join('; ')}`)
  return ok
}
const note = (s) => {
  result.notes.push(s)
  log(`note: ${s}`)
}
const countPending = (p) => {
  try {
    return readdirSync(path.join(storeOf(p), 'v1', 'pending')).filter((f) => !f.startsWith('.')).length
  } catch {
    return 0
  }
}

async function plainBase(p, reps) {
  for (let i = 0; i < reps; i++) {
    const r = await run(p, { mode: 'plain', label: `plain-${i + 1}` })
    if (i === 0) baseCounts.set(p.name, new Map([...r.report].map(([f, s]) => [f, s.passed])))
    check('base', `plain vitest run ${i + 1} (${p.name})`, r, { executed: p.all, exit: 0 }, [['every file passed', [...r.report.values()].every((s) => s.status === 'passed') && r.report.size === p.n, `${r.report.size} files`]])
    timing(`${p.name}:plain`, r.wallMs)
  }
}

/** Blob-count delta of namespace `ns` around `fn`. */
async function withDelta(ns, fn) {
  const before = (await hubStats())[ns]
  const r = await fn()
  const after = (await hubStats())[ns]
  const req = {}
  for (const k of new Set([...Object.keys(before.requests), ...Object.keys(after.requests)])) {
    const d = (after.requests[k] ?? 0) - (before.requests[k] ?? 0)
    if (d) req[k] = d
  }
  return { r, delta: after.blobs - before.blobs, before: before.blobs, after: after.blobs, requests: req }
}

// ---- jobs ---------------------------------------------------------------------------------
const jobs = {
  // R1 writer: cold runs that upload; plain baselines on this VM.
  async a() {
    const P = setupProject('synth-500', path.join(ROOT, 'a/work/synth-500/proj'))
    const Q = setupProject('synth-100', path.join(ROOT, 'a/work/synth-100/proj'))
    await measureRtt('a')
    for (const p of [P, Q]) await plainBase(p, REPS)
    for (const p of [P, Q]) {
      // cold, no remote
      for (let i = 0; i < REPS; i++) {
        wipeStore(p)
        const r = await run(p, { salt: `${salt('nr', p)}-${i}`, label: `cold-noremote-${i + 1}` })
        check('R1', `A cold, no remote ${i + 1} (${p.name})`, r, { executed: p.all, exit: 0, local: 0, remote: 0, ran: p.n, recorded: p.n })
        timing(`${p.name}:cold-noremote`, r.wallMs)
      }
      // cold + upload. Rep 1 is what B, C read (namespace r1); reps 2.. go to r1x.
      for (let i = 0; i < REPS; i++) {
        wipeStore(p)
        const ns = i === 0 ? 'r1' : 'r1x'
        const s = i === 0 ? salt('r1', p) : `${salt('r1x', p)}-${i}`
        const { r, delta, requests } = await withDelta(ns, () => run(p, { remote: remoteUrl(ns), salt: s, label: `cold-upload-${i + 1}` }))
        check('R1', `A cold run + upload ${i + 1} (${p.name})`, r, { executed: p.all, exit: 0, local: 0, remote: 0, ran: p.n, recorded: p.n }, [['server gained exactly 2 blobs per file (result + manifest)', delta === 2 * p.n, `delta ${delta}, requests ${JSON.stringify(requests)}`]])
        timing(`${p.name}:cold-upload`, r.wallMs)
        result.runs.at(-1).requests = requests
      }
    }
  },

  // R1 reader, R4 latency/batching, then R2 edits.
  async b() {
    const P = setupProject('synth-500', path.join(ROOT, 'srv/b/checkout-synth-500'))
    const Q = setupProject('synth-100', path.join(ROOT, 'srv/b/checkout-synth-100'))
    await measureRtt('b-before')
    for (const p of [P, Q]) await plainBase(p, REPS)
    for (const p of [P, Q]) {
      const s = salt('r1', p)
      const variants = [
        ['remote-hits', 'R1', {}, 'batch-get'],
        ['remote-hits-dedupe', 'R1', { extra: ['--cas-remote-dedupe'] }, 'batch-get, --cas-remote-dedupe'],
        ['remote-hits-nobatch', 'R4', { nobatch: true }, 'per-key GETs'],
      ]
      for (const [label, scn, o, desc] of variants) {
        for (let i = 0; i < REPS; i++) {
          wipeStore(p)
          const { r, delta, requests } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1', { nobatch: o.nobatch }), salt: s, extra: o.extra ?? [], label: `${label}-${i + 1}` }))
          const extra = [['hits upload nothing (server blob count unchanged)', delta === 0, `delta ${delta}`]]
          if (o.nobatch) extra.push(['per-key path used (no successful batch-get)', !requests.batch && (requests['nobatch:get'] ?? 0) >= 2 * p.n, JSON.stringify(requests)])
          // (one GET is the signature canary, read once per process)
          else extra.push(['batched lookups used (no per-key GETs besides the signature canary)', (requests.batch ?? 0) > 0 && (requests.get ?? 0) <= 1, JSON.stringify(requests)])
          check(scn, `B all remote hits, empty local store, ${desc}, ${i + 1} (${p.name})`, r, { executed: new Set(), exit: 0, local: 0, remote: p.n, ran: 0, recorded: 0 }, extra)
          timing(`${p.name}:${label}`, r.wallMs)
          if (r.timing?.lookup) timing(`${p.name}:${label}:lookupMs`, r.timing.lookup)
          result.runs.at(-1).requests = requests
        }
      }
      // warm local store, remote configured; and no remote
      for (const [label, remote] of [['local-hits-remote', remoteUrl('r1')], ['local-hits-noremote', undefined]]) {
        for (let i = 0; i < REPS; i++) {
          const { r, delta, requests } = await withDelta('r1', () => run(p, { remote, salt: s, label: `${label}-${i + 1}` }))
          check('R4', `B all local hits, ${remote ? 'remote configured' : 'no remote'}, ${i + 1} (${p.name})`, r, { executed: new Set(), exit: 0, local: p.n, remote: 0, ran: 0 }, [['no blobs written', delta === 0, `delta ${delta}`]])
          timing(`${p.name}:${label}`, r.wallMs)
          result.runs.at(-1).requests = requests
        }
      }
    }
    await measureRtt('b-after')

    // R2: edits on B (warm local store: local hits for the rest), uploaded for C.
    const p = P
    const s = salt('r1', p)
    const leaf = p.meta.leaf.file
    const core = p.meta.coreMid.file
    applyEdit(p, leaf, 'leaf')
    const dl = p.dependents(leaf)
    {
      const { r, delta } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1'), salt: s, label: 'r2-leaf' }))
      check('R2', `B edits leaf ${leaf}: only its ${dl.size} dependents run`, r, { executed: dl, exit: 0, local: p.n - dl.size, remote: 0, ran: dl.size, recorded: dl.size }, [['server gained one result blob per rerun file', delta === dl.size, `delta ${delta}`]])
      timing('synth-500:r2-leaf', r.wallMs)
    }
    applyEdit(p, core, 'core')
    const dc = p.dependents(core)
    {
      const { r, delta } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1'), salt: s, label: 'r2-core' }))
      check('R2', `B edits widely imported ${core}: only its ${dc.size} dependents run`, r, { executed: dc, exit: 0, local: p.n - dc.size, remote: 0, ran: dc.size, recorded: dc.size }, [['server gained one result blob per rerun file', delta === dc.size, `delta ${delta}`]])
      timing('synth-500:r2-core', r.wallMs)
    }
    result.r2 = { leaf, leafDependents: dl.size, core, coreDependents: dc.size }
  },

  // R2 follower (applies B's edits, 100% hits) and R5 reader (Mac-written results).
  async c() {
    const P = setupProject('synth-500', path.join(ROOT, 'opt/c/src/synth-500'))
    const Q = setupProject('synth-100', path.join(ROOT, 'opt/c/src/synth-100'))
    await measureRtt('c')
    await plainBase(P, 1)
    await plainBase(Q, 1)
    const p = P
    const s = salt('r1', p)
    applyEdit(p, p.meta.leaf.file, 'leaf')
    for (let i = 0; i < REPS; i++) {
      wipeStore(p)
      const { r, delta } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1'), salt: s, label: `r2-leaf-hits-${i + 1}` }))
      check('R2', `C applies B's leaf edit, empty local store: 100% remote hits ${i + 1}`, r, { executed: new Set(), exit: 0, local: 0, remote: p.n, ran: 0 }, [['no blobs written', delta === 0, `delta ${delta}`]])
      timing('synth-500:r2c-leaf-remote-hits', r.wallMs)
    }
    applyEdit(p, p.meta.coreMid.file, 'core')
    const dc = p.dependents(p.meta.coreMid.file)
    {
      // warm local store from the leaf state: the core edit's dependents come from B's uploads
      const { r, delta } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1'), salt: s, label: 'r2-core-hits-warm' }))
      check('R2', `C applies B's core edit, warm local store: ${dc.size} remote hits, rest local`, r, { executed: new Set(), exit: 0, local: p.n - dc.size, remote: dc.size, ran: 0 }, [['no blobs written', delta === 0, `delta ${delta}`]])
      timing('synth-500:r2c-core-warm', r.wallMs)
    }
    for (let i = 0; i < REPS; i++) {
      wipeStore(p)
      const { r } = await withDelta('r1', () => run(p, { remote: remoteUrl('r1'), salt: s, label: `r2-core-hits-${i + 1}` }))
      check('R2', `C applies B's core edit, empty local store: 100% remote hits ${i + 1}`, r, { executed: new Set(), exit: 0, local: 0, remote: p.n, ran: 0 })
      timing('synth-500:r2c-core-remote-hits', r.wallMs)
    }

    // R5: the Mac uploaded synth-100 under salt r5-fixed to namespace r5 before this workflow.
    wipeStore(Q)
    const st = (await hubStats()).r5
    result.r5 = { serverBlobsBefore: st.blobs }
    const { r, delta } = await withDelta('r5', () => run(Q, { remote: remoteUrl('r5'), salt: 'r5-fixed', label: 'r5-linux-reads-darwin' }))
    check('R5', 'linux runner reads results the darwin Mac uploaded: 0 hits', r, { executed: Q.all, exit: 0, local: 0, remote: 0, ran: Q.n, recorded: Q.n }, [
      ['the Mac had uploaded 2 blobs per file', st.blobs === 2 * Q.n, `server had ${st.blobs}`],
      ['linux results stored side by side (2 more per file)', delta === 2 * Q.n, `delta ${delta}`],
    ])
    result.r5.explain = explain(Q, 'r5-fixed')
  },

  async r3x() {
    await r3()
  },
  async r3y() {
    await r3()
  },

  // R6: offline upload queue.
  async r6() {
    const Q = setupProject('synth-100', path.join(ROOT, 'w6/synth-100'))
    await plainBase(Q, 1)
    // 6a: remote refusing connections; the next run (real URL) uploads the queue.
    wipeStore(Q)
    let st = await hubStats()
    let r = await run(Q, { remote: `http://127.0.0.1:9/s/r6`, salt: salt('r6', Q), label: 'r6-refused' })
    const q1 = countPending(Q)
    check('R6', 'remote refusing connections: all run, exit 0, results queued', r, { executed: Q.all, exit: 0, local: 0, remote: 0, ran: Q.n, recorded: Q.n }, [
      ['2 queue entries per file (result + manifest)', q1 === 2 * Q.n, `${q1} pending`],
      ['nothing reached the server', st.r6.blobs === 0, `server r6 ${st.r6.blobs}`],
    ])
    timing('synth-100:r6-refused', r.wallMs)
    {
      const d = await withDelta('r6', () => run(Q, { remote: remoteUrl('r6'), salt: salt('r6', Q), label: 'r6-next-run' }))
      r = d.r
      check('R6', 'next run with the real remote: local hits, uploads the queue', r, { executed: new Set(), exit: 0, local: Q.n, remote: 0, ran: 0 }, [
        ['queue drained', countPending(Q) === 0, `${countPending(Q)} pending`],
        ['server gained the 2 blobs per file', d.delta === 2 * Q.n, `delta ${d.delta}`],
        ['"uploaded N results queued" logged', r.served?.queuedUploaded > 0, `uploaded ${r.served?.queuedUploaded}`],
      ])
      timing('synth-100:r6-next-run', r.wallMs)
    }
    // 6b: remote blackholed (packets dropped), then `vitest-cas sync`.
    wipeStore(Q)
    st = await hubStats()
    r = await run(Q, { remote: `http://192.0.2.1:3939/s/r6b`, salt: salt('r6b', Q), label: 'r6-blackholed' })
    const q2 = countPending(Q)
    check('R6', 'remote blackholed: all run, exit 0, results queued', r, { executed: Q.all, exit: 0, local: 0, remote: 0, ran: Q.n, recorded: Q.n }, [['2 queue entries per file', q2 === 2 * Q.n, `${q2} pending`], ['nothing reached the server', st.r6b.blobs === 0, `${st.r6b.blobs}`]])
    timing('synth-100:r6-blackholed', r.wallMs)
    const t = performance.now()
    let syncOut
    let syncExit = 0
    try {
      syncOut = sh(process.execPath, [path.join(Q.dir, 'node_modules/vitest-cas/dist/cli.js'), 'sync', '--cas-dir', storeOf(Q), '--remote-url', remoteUrl('r6b')], {
        cwd: Q.dir,
        env: { PATH: process.env.PATH, HOME, VITEST_CAS_TOKEN: TOKEN, VITEST_CAS_SIGNATURE_KEY: SIGKEY },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      syncExit = e.status ?? 1
      syncOut = `${e.stdout}\n${e.stderr}`
    }
    const syncMs = performance.now() - t
    timing('synth-100:r6-sync', syncMs)
    st = await hubStats()
    const syncCheck = [
      ['sync exit 0', syncExit === 0, `exit ${syncExit}: ${String(syncOut).split(TOKEN).join('<token>').slice(0, 300)}`],
      ['queue drained', countPending(Q) === 0, `${countPending(Q)} pending`],
      ['server has the 2 blobs per file', st.r6b.blobs === 2 * Q.n, `${st.r6b.blobs}`],
    ]
    result.checks.push({ scenario: 'R6', name: '`vitest-cas sync` uploads the queue', run: 'sync', ok: syncCheck.every((c) => c[1]), checks: syncCheck.map(([what, ok, detail]) => ({ what, ok: !!ok, detail })) })
    log(`sync: exit ${syncExit} in ${(syncMs / 1000).toFixed(2)}s; ${String(syncOut).split(TOKEN).join('<token>').slice(0, 200)}`)
  },

  async r6read() {
    const Q = setupProject('synth-100', path.join(ROOT, 'w7/synth-100'))
    await plainBase(Q, 1)
    for (const ns of ['r6', 'r6b']) {
      wipeStore(Q)
      const r = await run(Q, { remote: remoteUrl(ns), salt: salt(ns, Q), label: `${ns}-reader` })
      check('R6', `a following job gets 100% remote hits from the ${ns === 'r6' ? 'next-run' : 'sync'} upload`, r, { executed: new Set(), exit: 0, local: 0, remote: Q.n, ran: 0 })
    }
  },

  // R5 writer, on the Mac (darwin-arm64), against the hub on localhost.
  async 'mac-r5'() {
    const Q = setupProject('synth-100', path.join(ROOT, 'mac/synth-100'))
    wipeStore(Q)
    const { r, delta } = await withDelta('r5', () => run(Q, { remote: remoteUrl('r5'), salt: 'r5-fixed', label: 'r5-darwin-writes' }))
    check('R5', 'Mac (darwin) cold run uploads', r, { executed: Q.all, exit: 0, local: 0, remote: 0, ran: Q.n, recorded: Q.n }, [['server gained 2 blobs per file', delta === 2 * Q.n, `delta ${delta}`]])
    result.r5 = { explain: explain(Q, 'r5-fixed') }
  },
}

function explain(p, s) {
  try {
    const out = sh(process.execPath, [path.join(p.dir, 'node_modules/vitest-cas/dist/cli.js'), 'explain', 'test/f0/t0.test.ts'], {
      cwd: p.dir,
      env: { PATH: process.env.PATH, HOME, VITEST_CAS_DIR: storeOf(p), VITEST_CAS_SALT: s, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const fp = {}
    let inFp = false
    for (const line of out.split('\n')) {
      if (/^\s+fingerprint:/.test(line)) inFp = true
      else if (inFp && /^\s{4}\w+:/.test(line)) {
        const [k, ...v] = line.trim().split(':')
        fp[k] = v.join(':').trim()
      } else if (inFp) inFp = false
    }
    return fp
  } catch (e) {
    return { error: String(e).slice(0, 300) }
  }
}

// R3: two runners on the same cold code at the same moment (barrier on the hub).
async function r3() {
  const P = setupProject('synth-500', path.join(ROOT, `${JOB}/repo/synth-500`))
  await measureRtt(JOB)
  await plainBase(P, 1)
  result.r3 = []
  for (let i = 0; i < REPS; i++) {
    for (const [mode, ns, extra] of [['dedupe', 'r3d', ['--cas-remote-dedupe']], ['nodedupe', 'r3n', []]]) {
      wipeStore(P)
      const b = await barrier(`r3-${mode}-${i}`)
      const startedAt = Date.now()
      // default reporter: a json reporter would make vitest-cas run everything instead of waiting
      const r = await run(P, { remote: remoteUrl(ns), salt: `${salt(ns, P)}-${i}`, extra, reporter: 'default', label: `r3-${mode}-${i + 1}` })
      const s = r.served
      const consistent = s && s.firstHits + s.firstRan + s.waitingRemote + s.waitingLocal === P.n && s.hits + s.ran === P.n
      const extraChecks = [['served line adds up (hits + ran = total)', consistent, JSON.stringify(s)]]
      if (mode === 'nodedupe') extraChecks.push(['without dedupe this job runs everything', r.executed.size === P.n, `${r.executed.size}`])
      check('R3', `${JOB} ${mode} cold run ${i + 1}`, r, { exit: 0, total: P.n }, extraChecks)
      timing(`synth-500:r3-${mode}`, r.wallMs)
      result.r3.push({ rep: i, mode, executed: sorted(r.executed), wallMs: +r.wallMs.toFixed(1), served: s, barrierWaitMs: b.waitedMs, startedAt, releasedAt: b.releasedAt })
    }
  }
}

if (!jobs[JOB]) throw new Error(`unknown job ${JOB}`)
mkdirSync(ROOT, { recursive: true })
await machineInfo()
try {
  await jobs[JOB]()
} catch (e) {
  result.error = String(e?.stack ?? e).split(TOKEN).join('<token>')
  log(`ERROR ${result.error}`)
  save()
  process.exit(1)
}
const failed = result.checks.filter((c) => !c.ok)
result.summary = { checks: result.checks.length, passed: result.checks.length - failed.length, failed: failed.map((c) => `${c.scenario}: ${c.name}`) }
save()
log(`done: ${result.summary.passed}/${result.summary.checks} checked runs passed`)

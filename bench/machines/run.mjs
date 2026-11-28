#!/usr/bin/env node
// End-to-end validation (and timing) of vitest-cas across DIFFERENT machines, simulated
// with Docker containers (OrbStack on the author's Mac; any Docker with linux/arm64 or
// linux/amd64 works):
//
//   pnpm build && pnpm bench:machines                 # everything (~1 h)
//   node bench/machines/run.mjs --only M1,M2 --reps 3
//   node bench/machines/run.mjs --keep                 # leave the containers up afterwards
//
// Topology (one Docker network):
//   cas-server  `vitest-cas serve` (Turborepo protocol), write token + read-only token,
//               its own storage dir (/srv/cas-store, inside the container)
//   machine-a   node 24, project at /home/a/work/proj,  local store /home/a/.cache/vitest-cas
//   machine-b   node 24, project at /srv/b/checkout,    local store /var/tmp/b-cas
//   machine-c   node 22, project at /opt/c/src/proj,    local store /root/.cache/c-cas
//   (the Mac host itself, darwin, for one platform check)
// Each machine has its own filesystem: own copy of the project at a different absolute
// path, own `npm ci` from one shared package-lock.json (generated once, in Linux), own
// local store. vitest-cas is the same `npm pack` tarball everywhere.
//
// Ground truth for every checked run (as in bench/worktrees.mjs): the generated
// bench-setup.ts appends each executing test file to $BENCH_RUNS_LOG; that set must equal
// the set expected from the generator's dependency graph, Vitest's JSON report, and
// vitest-cas's "N/M served from cache (local L, remote R), running K" line, where L and R
// are checked too. Some steps also check the server's blob count / content digest, and
// a plain `vitest run` oracle in the same state (per-file pass/fail, passed-test counts,
// exit code). Every executed passing file's passed-test count is compared with a plain
// run of the base commit on that machine.
//
// Writes bench/results/machines-<date>.{json,md}. Exits 1 if any check fails.

import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const WORK = path.join(REPO, 'bench', '.work', 'machines')
const CTX = path.join(WORK, 'ctx')
const LOGS = path.join(WORK, 'logs')

const ALL = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'X1', 'X2', 'X3', 'M10', 'M11', 'M12', 'M13']
const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    reps: { type: 'string', default: '5' },
    keep: { type: 'boolean', default: false },
    rebuild: { type: 'boolean', default: false },
    out: { type: 'string' },
    latencies: { type: 'string', default: '0,10,20,50,100,200,300,500' },
    // packet loss cases (percent, at 20 ms RTT) of M8
    losses: { type: 'string', default: '1,2,5' },
    // latencies of M8's per-key pass (server without the batch endpoint, like a third-party Turbo remote)
    'perkey-latencies': { type: 'string', default: '0,20,50,100,300' },
    // measure another build: a `npm pack` tarball of vitest-cas (e.g. an older commit)
    tgz: { type: 'string' },
  },
})
const REPS = Number(args.reps)
const selected = args.only ? args.only.split(',') : ALL
const want = (s) => selected.includes(s)

const NET = 'vcas-net'
const PORT = 3939
const HOST_PORT = 39390
const REMOTE = `http://cas-server:${PORT}`
const WRITE_TOKEN = 'bench-write-token-7d1f'
const READ_TOKEN = 'bench-read-token-93ab'
const SIGKEY = 'bench-signature-key-2c55'
const SERVER_DIR = '/srv/cas-store'
const PROJECTS = ['synth-500', 'synth-100']
const MAIN = 'synth-500'
// synth-100 plus two npm dependencies (M10): `ms`, imported by the test files of group
// f0, and `left-pad`, imported by nothing. Lockfile variants bump one package each.
const DEPS_PROJECT = 'synth-100d'
const DEPS = { ms: '2.1.2', 'left-pad': '1.2.0' }
const VARIANTS = { 'left-pad': { 'left-pad': '1.3.0' }, ms: { ms: '2.1.3' }, vitest: { vitest: '5.1.1' } }
const ALL_PROJECTS = [...PROJECTS, DEPS_PROJECT]
const CANARY_KEY = '9e4a7bab4bce5d69f91fe5927389ca14cf8024feaa93f3d9a397846bbc0f4653' // SIGNATURE_CANARY_KEY

// ---- helpers ------------------------------------------------------------------------------

const log = (m) => process.stderr.write(`[mx] ${m}\n`)
const now = () => performance.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sorted = (s) => [...s].sort()
const setEq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))
const union = (...sets) => new Set(sets.flatMap((s) => [...s]))
const minus = (a, b) => new Set([...a].filter((x) => !b.has(x)))
const inter = (a, b) => new Set([...a].filter((x) => b.has(x)))
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : undefined
}
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts }).trim()
const docker = (...a) => sh('docker', a)
const dockerQuiet = (...a) => {
  try {
    return docker(...a)
  } catch {
    return undefined
  }
}
/** `docker exec` a shell script in container `c` (cwd `w`). */
const dsh = (c, script, { w, input } = {}) => sh('docker', ['exec', '-i', ...(w ? ['-w', w] : []), c, 'sh', '-c', script], { input: input ?? '' })
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64')

// ---- build context + images ---------------------------------------------------------------

function prepare() {
  mkdirSync(CTX, { recursive: true })
  rmSync(path.join(CTX, 'vitest-cas.tgz'), { force: true })
  if (args.tgz) {
    log(`using vitest-cas from ${args.tgz}`)
    cpSync(path.resolve(args.tgz), path.join(CTX, 'vitest-cas.tgz'))
  } else {
    log('building vitest-cas (pnpm build) and packing it')
    sh('pnpm', ['build'], { cwd: REPO })
    const packed = sh('npm', ['pack', '--silent', '--pack-destination', CTX], { cwd: REPO }).split('\n').pop()
    renameSync(path.join(CTX, packed), path.join(CTX, 'vitest-cas.tgz'))
  }
  cpSync(path.join(HERE, 'agent.mjs'), path.join(CTX, 'agent.mjs'))
  mkdirSync(path.join(CTX, 'projects'), { recursive: true })
  mkdirSync(path.join(WORK, 'gen'), { recursive: true })
  for (const name of PROJECTS) {
    const n = name.split('-')[1]
    const gen = path.join(WORK, 'gen', name)
    const proj = path.join(CTX, 'projects', name)
    if (args.rebuild || !existsSync(`${gen}.graph.json`) || !existsSync(path.join(proj, 'package-lock.json'))) {
      log(`generating ${name}`)
      sh(process.execPath, [path.join(REPO, 'bench', 'gen.mjs'), '--files', n, '--out', gen, '--runs-log'])
      rmSync(proj, { recursive: true, force: true })
      cpSync(gen, proj, { recursive: true })
      // One lockfile, generated once in Linux, used by `npm ci` on every machine.
      log(`${name}: generating package-lock.json in a node:24 Linux container`)
      sh('docker', ['run', '--rm', '-v', `${proj}:/p`, '-w', '/p', 'node:24-bookworm-slim', 'npm', 'install', '--package-lock-only', '--no-audit', '--no-fund', '--loglevel=error'])
    }
  }
  // M10: synth-100 + npm dependencies, and one lockfile variant per bumped package.
  const dgen = path.join(WORK, 'gen', DEPS_PROJECT)
  const dproj = path.join(CTX, 'projects', DEPS_PROJECT)
  const variantsDir = path.join(CTX, 'variants')
  if (args.rebuild || !existsSync(`${dgen}.graph.json`) || !existsSync(path.join(dproj, 'package-lock.json')) || !existsSync(path.join(variantsDir, `${DEPS_PROJECT}-vitest`, 'package-lock.json'))) {
    log(`generating ${DEPS_PROJECT} (synth-100 + ${Object.keys(DEPS).join(', ')}) and its lockfile variants`)
    rmSync(dgen, { recursive: true, force: true })
    sh(process.execPath, [path.join(REPO, 'bench', 'gen.mjs'), '--files', '100', '--out', dgen, '--runs-log'])
    const pj = JSON.parse(readFileSync(path.join(dgen, 'package.json'), 'utf8'))
    pj.dependencies = { ...DEPS }
    writeFileSync(path.join(dgen, 'package.json'), JSON.stringify(pj, null, 2) + '\n')
    for (const t of readdirSync(path.join(dgen, 'test', 'f0'))) {
      const f = path.join(dgen, 'test', 'f0', t)
      writeFileSync(f, readFileSync(f, 'utf8') + `\nimport ms from 'ms'\nit('uses ms', () => {\n  expect(ms('1s')).toBe(1000)\n})\n`)
    }
    rmSync(dproj, { recursive: true, force: true })
    cpSync(dgen, dproj, { recursive: true })
    const lock = (dir) => sh('docker', ['run', '--rm', '-v', `${dir}:/p`, '-w', '/p', 'node:24-bookworm-slim', 'npm', 'install', '--package-lock-only', '--no-audit', '--no-fund', '--loglevel=error'])
    lock(dproj)
    rmSync(variantsDir, { recursive: true, force: true })
    for (const [v, bump] of Object.entries(VARIANTS)) {
      const vd = path.join(variantsDir, `${DEPS_PROJECT}-${v}`)
      mkdirSync(vd, { recursive: true })
      const vp = JSON.parse(readFileSync(path.join(dproj, 'package.json'), 'utf8'))
      for (const [name, ver] of Object.entries(bump)) {
        if (vp.dependencies?.[name]) vp.dependencies[name] = ver
        else vp.devDependencies[name] = ver
      }
      writeFileSync(path.join(vd, 'package.json'), JSON.stringify(vp, null, 2) + '\n')
      cpSync(path.join(dproj, 'package-lock.json'), path.join(vd, 'package-lock.json'))
      lock(vd)
    }
  }
  mkdirSync(variantsDir, { recursive: true })
  for (const node of ['24', '22', ...(want('M11') ? ['24.22.2', '24.21.0'] : [])]) {
    log(`docker build vcas-bench:node${node}`)
    sh('docker', ['build', '-q', '-t', `vcas-bench:node${node}`, '--build-arg', `NODE=${node}`, '-f', path.join(HERE, 'Dockerfile'), CTX])
  }
}

function loadGraph(name) {
  const gen = path.join(WORK, 'gen', name)
  const graph = JSON.parse(readFileSync(`${gen}.graph.json`, 'utf8'))
  const meta = JSON.parse(readFileSync(`${gen}.meta.json`, 'utf8'))
  const memo = new Map()
  const closure = (mod) => {
    let s = memo.get(mod)
    if (s) return s
    s = new Set([mod])
    memo.set(mod, s)
    for (const d of graph.modules[mod] ?? []) for (const x of closure(d)) s.add(x)
    return s
  }
  const testDeps = new Map(Object.entries(graph.tests).map(([t, imps]) => [t, union(...imps.map(closure))]))
  const p = { name, meta, graph, allTests: new Set(testDeps.keys()), testDeps }
  p.dependents = (...mods) => new Set([...testDeps].filter(([, deps]) => mods.some((m) => deps.has(m))).map(([t]) => t))
  p.dirDependents = (dir) => new Set([...testDeps].filter(([, deps]) => [...deps].some((m) => path.posix.dirname(m) === dir)).map(([t]) => t))
  const feats = Object.keys(graph.modules).filter((m) => m.startsWith('src/features/'))
  const cores = Object.keys(graph.modules).filter((m) => m.startsWith('src/core/'))
  /** Module of `pool` whose dependent count is closest to `target`, not in `exclude` (nor in their dirs, for features). */
  p.closest = (pool, target, exclude = []) =>
    pool
      .filter((m) => !exclude.includes(m) && (pool === cores || !exclude.some((e) => path.posix.dirname(e) === path.posix.dirname(m))))
      .map((m) => [m, p.dependents(m).size])
      .filter(([, c]) => c > 0)
      .sort((a, b) => Math.abs(a[1] - target) - Math.abs(b[1] - target) || (a[0] < b[0] ? -1 : 1))[0][0]
  p.feats = feats
  p.cores = cores
  return p
}

// ---- containers ---------------------------------------------------------------------------

const gitEnvArgs = ['GIT_AUTHOR_NAME=bench', 'GIT_AUTHOR_EMAIL=bench@example.invalid', 'GIT_COMMITTER_NAME=bench', 'GIT_COMMITTER_EMAIL=bench@example.invalid', 'GIT_AUTHOR_DATE=2026-01-02T00:00:00Z', 'GIT_COMMITTER_DATE=2026-01-02T00:00:00Z'].flatMap((e) => ['-e', e])

const MACHINES = {
  A: { name: 'A', container: 'vcas-a', hostname: 'machine-a', image: 'vcas-bench:node24', root: '/home/a/work', store: '/home/a/.cache/vitest-cas' },
  B: { name: 'B', container: 'vcas-b', hostname: 'machine-b', image: 'vcas-bench:node24', root: '/srv/b', store: '/var/tmp/b-cas' },
  C: { name: 'C', container: 'vcas-c', hostname: 'machine-c', image: 'vcas-bench:node22', root: '/opt/c/src', store: '/root/.cache/c-cas' },
  // M11: same major and minor as A (24.22.3) but another patch; another minor.
  D: { name: 'D', container: 'vcas-d', hostname: 'machine-d', image: 'vcas-bench:node24.22.2', root: '/work/d', store: '/work/d-cas', only: ['synth-100'] },
  E: { name: 'E', container: 'vcas-e', hostname: 'machine-e', image: 'vcas-bench:node24.21.0', root: '/work/e', store: '/work/e-cas', only: ['synth-100'] },
}
// Per machine, a different path layout for each project.
const projDir = (m, project) => ({ A: `${m.root}/${project}/proj`, B: `${m.root}/checkout-${project}`, C: `${m.root}/${project}`, D: `${m.root}/${project}`, E: `${m.root}/p-${project}` })[m.name]

function teardown() {
  for (const c of ['vcas-server', ...Object.values(MACHINES).map((m) => m.container)]) dockerQuiet('rm', '-f', c)
  dockerQuiet('network', 'rm', NET)
}

const server = {
  container: 'vcas-server',
  ip: undefined,
  boot() {
    docker('run', '-d', '--name', this.container, '--hostname', 'cas-server', '--network', NET, '--network-alias', 'cas-server', '-p', `127.0.0.1:${HOST_PORT}:${PORT}`, 'vcas-bench:node24')
    this.ip = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, this.container)
  },
  /** Server flags of the next start (e.g. `--signature-key K`, `--no-extensions`); kept across restarts. */
  flags: [],
  async start(flags = this.flags) {
    this.flags = flags
    dsh(this.container, `nohup node /opt/vitest-cas/dist/cli.js serve --host 0.0.0.0 --port ${PORT} --cas-dir ${SERVER_DIR} --token ${WRITE_TOKEN} --readonly-token ${READ_TOKEN} ${flags.map(q).join(' ')} >/var/log/cas-serve.log 2>&1 &`)
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${HOST_PORT}/v8/artifacts/status`, { headers: { Authorization: `Bearer ${READ_TOKEN}` } })
        if (res.ok) return
      } catch {}
      await sleep(100)
    }
    throw new Error('cas server did not start')
  },
  /** Stops the whole container (its name stops resolving), then brings it back with the same storage. */
  stopContainer() {
    docker('stop', '-t', '1', this.container)
  },
  async startContainer() {
    docker('start', this.container)
    this.ip = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, this.container)
    await this.start()
  },
  kill() {
    dsh(this.container, `pkill -KILL -f '[c]li.js serve' || true; while pgrep -f '[c]li.js serve' >/dev/null; do sleep 0.05; done`)
  },
  async wipe(flags = this.flags) {
    this.kill()
    dsh(this.container, `rm -rf ${SERVER_DIR}`)
    await this.start(flags)
  },
  /** Restarts the server process with other flags (storage kept). */
  async restart(flags = []) {
    this.kill()
    await this.start(flags)
  },
  /** Number of blobs (results + manifests; not .tag sidecars, not the signature canary). */
  count() {
    return Number(dsh(this.container, `mkdir -p ${SERVER_DIR} && find ${SERVER_DIR} -type f -path '*/v1/blobs/*' ! -name '*.tag' ! -name '*.tmp' ! -name ${CANARY_KEY} | wc -l`))
  },
  hasCanary() {
    return dsh(this.container, `test -f ${SERVER_DIR}/v1/blobs/${CANARY_KEY.slice(0, 2)}/${CANARY_KEY} && echo yes || echo no`) === 'yes'
  },
  /** Digest over every blob path + content (sidecars included): detects any write. */
  digest() {
    return dsh(this.container, `mkdir -p ${SERVER_DIR} && cd ${SERVER_DIR} && find . -type f | LC_ALL=C sort | xargs -r sha256sum | sha256sum | cut -c1-16`)
  },
  blobPath: (key) => `${SERVER_DIR}/v1/blobs/${key.slice(0, 2)}/${key}`,
}

let seq = 0
/** Starts machine `m` and sets up every project in it. */
function bootMachine(m) {
  docker('run', '-d', '--name', m.container, '--hostname', m.hostname, '--network', NET, '--cap-add', 'NET_ADMIN', ...gitEnvArgs, m.image)
  m.projects = {}
  for (const project of m.only ?? (m.name === 'C' ? PROJECTS : ALL_PROJECTS)) {
    const dir = projDir(m, project)
    const info = JSON.parse(sh('docker', ['exec', m.container, 'node', '/opt/bench/agent.mjs', 'setup', b64({ project, dir })]))
    m.projects[project] = { dir, info }
    log(`${m.name} (${info.hostname}, node ${info.node}, ${info.platform}) ${project} at ${dir}: head ${info.head.slice(0, 8)}, lockfile ${info.lockfileSha.slice(0, 12)}, npm ci+setup ${(info.installMs / 1000).toFixed(1)}s`)
  }
  m.info = (m.projects[MAIN] ?? Object.values(m.projects)[0]).info
}

/** Runs vitest-cas (mode 'cas') or plain vitest (mode 'plain') on machine `m`. */
function run(m, { mode = 'cas', project = MAIN, env = {}, extra = [], reporter = 'json', label = mode, remote = true, onSpawn } = {}) {
  const id = `${String(++seq).padStart(3, '0')}-${m.name}-${project}-${label}`.replace(/[^\w.-]+/g, '_')
  const dir = m.projects[project].dir
  let fullEnv = {}
  if (mode === 'cas') {
    fullEnv = { VITEST_CAS_DIR: m.store, VITEST_CAS_TIMING: '1' }
    if (remote) Object.assign(fullEnv, { VITEST_CAS_REMOTE_URL: REMOTE, VITEST_CAS_TOKEN: WRITE_TOKEN, VITEST_CAS_SIGNATURE_KEY: SIGKEY })
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete fullEnv[k]
    else fullEnv[k] = v
  }
  if (m.host && fullEnv.VITEST_CAS_REMOTE_URL === REMOTE) fullEnv.VITEST_CAS_REMOTE_URL = `http://127.0.0.1:${HOST_PORT}`
  const payload = b64({ cwd: dir, mode, env: fullEnv, extra, reporter, id })
  return new Promise((resolve, reject) => {
    const child = m.host
      ? spawn(process.execPath, [path.join(HERE, 'agent.mjs'), 'run', payload], { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('docker', ['exec', m.container, 'node', '/opt/bench/agent.mjs', 'run', payload], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    const during = (onSpawn ? Promise.resolve().then(() => onSpawn({ id, runsLog: m.host ? path.join(os.tmpdir(), `runs-${id}.log`) : `/tmp/runs-${id}.log` })) : Promise.resolve()).catch((e) => ({ error: String(e?.stack ?? e) }))
    child.on('close', async (code) => {
      const duringResult = await during
      let r
      try {
        r = JSON.parse(stdout.trim().split('\n').pop())
      } catch {
        return reject(new Error(`agent run failed on ${m.name} (${code}): ${stderr.slice(-2000)}`))
      }
      mkdirSync(LOGS, { recursive: true })
      writeFileSync(path.join(LOGS, `${id}.log`), `# ${m.name} ${mode} ${JSON.stringify(fullEnv)} ${extra.join(' ')}\n# exit ${r.exit} wall ${r.wallMs.toFixed(0)}ms\n--- stderr\n${r.stderr}\n--- stdout (tail)\n${r.stdoutTail}`)
      const executedLines = r.executed
      const executed = new Set(executedLines)
      const dupes = executedLines.filter((l, i) => executedLines.indexOf(l) !== i)
      const report = new Map(Object.entries(r.report))
      resolve({ kind: mode, machine: m.name, project, id, exit: r.exit, signal: r.signal, wallMs: r.wallMs, stderr: r.stderr, executed, dupes, report, noReport: reporter !== 'json', served: parseServed(r.stderr), timing: parseTiming(r.stderr), duringResult })
    })
  })
}

function parseServed(stderr) {
  const m = /vitest-cas: (\d+)\/(\d+) test files served from cache \(local (\d+), remote (\d+)\), running (\d+)(?:, waiting on (\d+) running elsewhere)?/.exec(stderr)
  if (!m) return undefined
  const r = { hits: +m[1], firstHits: +m[1], total: +m[2], local: +m[3], remote: +m[4], ran: +m[5], waiting: +(m[6] ?? 0), remoteWaiting: 0 }
  // remote dedupe: of the files it meant to run, these were claimed by other machines
  const other = /vitest-cas: (\d+) of them were running on other machines/.exec(stderr)
  if (other) {
    r.remoteWaiting = +other[1]
    r.ran -= r.remoteWaiting
  }
  const late = /vitest-cas: (\d+)\/(\d+) files run elsewhere were cached, running (\d+)/.exec(stderr)
  if (late) {
    r.hits += +late[1]
    r.ran += +late[3]
  }
  const rec = /vitest-cas: recorded (\d+) passing/.exec(stderr)
  r.recorded = rec ? +rec[1] : 0
  return r
}

function parseTiming(stderr) {
  const m = /vitest-cas: timing: (.*)/.exec(stderr)
  if (!m) return undefined
  return Object.fromEntries([...m[1].matchAll(/(\w+)=([\d.]+)ms/g)].map((x) => [x[1], Number(x[2])]))
}

// ---- checks ---------------------------------------------------------------------------------

const rows = []
const benches = []
let failures = 0
const baseCounts = new Map() // `${machine}:${project}` -> Map(file -> passed tests) from a plain base run

/**
 * Checks one run. expect: { executed: Set, exit, failed?: Set, total?, local?, remote?, recorded? }.
 */
function check(scenario, name, r, expect, { oracle, extraChecks = [], note, record = true } = {}) {
  const checks = []
  const add = (what, ok, detail = '') => checks.push({ what, ok: !!ok, detail })
  const exp = expect.executed
  const act = r.executed
  const missing = sorted(exp).filter((f) => !act.has(f))
  const extra = sorted(act).filter((f) => !exp.has(f))
  add('executed set', !missing.length && !extra.length, missing.length || extra.length ? `missing ${missing.length} [${missing.slice(0, 4).join(', ')}], extra ${extra.length} [${extra.slice(0, 4).join(', ')}]` : '')
  if (r.dupes?.length) add('no file executed twice', false, r.dupes.slice(0, 4).join(', '))
  add('exit code', r.exit === expect.exit, `expected ${expect.exit}, got ${r.exit}`)
  const failed = new Set([...r.report].filter(([, s]) => s.status === 'failed').map(([f]) => f))
  const expFailed = expect.failed ?? new Set()
  if (r.noReport) {
    // Terminal reporter (dedupe waits only without report-writing reporters): exit 0 = nothing failed.
    if (expFailed.size && expect.exit === 0) add('failed set', false, 'needs the JSON report')
  } else {
    add('failed set', setEq(failed, expFailed), `expected ${expFailed.size} failing, got ${failed.size}`)
    const rep = new Set(r.report.keys())
    add('JSON report = runs.log', setEq(rep, act), `report ${rep.size}, runs.log ${act.size}`)
  }
  // Passed-test counts of executed passing files = plain base run on this machine.
  const base = baseCounts.get(`${r.machine}:${r.project}`)
  if (base) {
    const bad = [...r.report].filter(([f, s]) => s.status === 'passed' && base.has(f) && base.get(f) !== s.passed).map(([f, s]) => `${f} ${s.passed}/${base.get(f)}`)
    add('passed-test counts = plain base run', !bad.length, bad.slice(0, 3).join(', '))
  }
  if (r.kind === 'cas') {
    const s = r.served
    if (!s) add('"served" line present', false)
    else {
      add('"served" line consistent', s.ran === act.size && s.hits + s.ran === s.total && s.local + s.remote === s.firstHits, `hits ${s.hits} (local ${s.local}, remote ${s.remote}) + ran ${s.ran} / ${s.total}, executed ${act.size}`)
      if (expect.total !== undefined) add('total test files', s.total === expect.total, `expected ${expect.total}, got ${s.total}`)
      if (expect.local !== undefined) add('local hits', s.local === expect.local, `expected ${expect.local}, got ${s.local}`)
      if (expect.remote !== undefined) add('remote hits', s.remote === expect.remote, `expected ${expect.remote}, got ${s.remote}`)
      if (expect.recorded !== undefined) add('recorded', s.recorded === expect.recorded, `expected ${expect.recorded}, got ${s.recorded}`)
    }
  }
  for (const c of extraChecks) add(c.what, c.ok, c.detail ?? '')
  if (oracle) {
    const mism = []
    for (const [f, o] of oracle.report) {
      const c = r.report.get(f)
      const casStatus = c?.status ?? (act.has(f) ? 'failed' : 'passed')
      if (casStatus !== o.status) mism.push(`${f}: cas ${casStatus}, plain ${o.status}`)
      else if (c && c.passed !== o.passed) mism.push(`${f}: cas passed ${c.passed} tests, plain ${o.passed}`)
    }
    const total = expect.total ?? r.served?.total
    add('oracle: plain vitest agrees per file', !mism.length && (total === undefined || oracle.report.size === total), mism.slice(0, 4).join('; ') || `plain ran ${oracle.report.size}`)
    add('oracle: same exit code', oracle.exit === r.exit, `plain ${oracle.exit}, cas ${r.exit}`)
  }
  const ok = checks.every((c) => c.ok)
  if (record) {
    if (!ok) failures++
    rows.push({ scenario, step: name, machine: r.machine, project: r.project, expectedExecuted: exp.size, actualExecuted: act.size, expectedExit: expect.exit, exit: r.exit, served: r.served, casMs: r.wallMs, plainMs: oracle?.wallMs, oracle: !!oracle, ok, checks, note, log: r.id })
    const bad = checks.filter((c) => !c.ok)
    log(`${ok ? 'PASS' : 'FAIL'} ${scenario} ${name} [${r.machine}] executed ${act.size}/${exp.size} exit ${r.exit}${r.served ? ` local ${r.served.local} remote ${r.served.remote}` : ''} ${(r.wallMs / 1000).toFixed(2)}s` + (bad.length ? ` -- ${bad.map((c) => `${c.what}: ${c.detail}`).join(' | ')}` : ''))
  }
  return { ok, checks }
}

/** A check that is not about one run (server state, explain output, ...). */
function fact(scenario, name, ok, detail = '', machine = '-') {
  if (!ok) failures++
  rows.push({ scenario, step: name, machine, ok, checks: [{ what: name, ok, detail }], fact: true, note: detail })
  log(`${ok ? 'PASS' : 'FAIL'} ${scenario} ${name}${detail ? ` -- ${detail}` : ''}`)
}

/**
 * Benchmark: `reps` times (prep(); run; check). Every repetition is checked; one row
 * records the aggregate. Returns the median wall time.
 */
async function bench(scenario, name, m, reps, { prep, opts = {}, expect, extra = {} } = {}) {
  const samples = []
  const results = []
  let ok = true
  const fails = []
  for (let i = 0; i < reps; i++) {
    if (prep) await prep(i)
    const r = await run(m, { label: `${scenario}-${name}-${i}`, ...opts })
    results.push(r)
    samples.push(r.wallMs)
    if (expect) {
      const c = check(scenario, name, r, typeof expect === 'function' ? expect(i) : expect, { record: false })
      if (!c.ok) {
        ok = false
        fails.push(`rep ${i}: ${c.checks.filter((x) => !x.ok).map((x) => `${x.what}: ${x.detail}`).join(' | ')} (${r.id})`)
      }
    }
  }
  const med = median(samples)
  const timing = results[0]?.timing ? Object.fromEntries(Object.keys(results[0].timing).map((k) => [k, median(results.map((r) => r.timing?.[k] ?? 0))])) : undefined
  const b = { scenario, name, machine: m.name, project: opts.project ?? MAIN, mode: opts.mode ?? 'cas', reps, medianMs: med, minMs: Math.min(...samples), maxMs: Math.max(...samples), samples, timing, checked: !!expect, ok, fails, ...extra }
  benches.push(b)
  if (expect) {
    if (!ok) failures++
    rows.push({ scenario, step: `${name} (x${reps}, benchmark)`, machine: m.name, project: b.project, expectedExecuted: (typeof expect === 'function' ? expect(0) : expect).executed.size, actualExecuted: results[0].executed.size, expectedExit: (typeof expect === 'function' ? expect(0) : expect).exit, exit: results[0].exit, served: results[0].served, casMs: med, ok, checks: [{ what: `all ${reps} repetitions`, ok, detail: fails.join('; ') }], bench: true })
  }
  log(`${expect ? (ok ? 'PASS' : 'FAIL') : 'TIME'} ${scenario} ${name} [${m.name}] median ${(med / 1000).toFixed(2)}s (min ${(b.minMs / 1000).toFixed(2)}, max ${(b.maxMs / 1000).toFixed(2)}, n=${reps})${fails.length ? ` -- ${fails.join('; ')}` : ''}`)
  return b
}

// ---- machine state --------------------------------------------------------------------------

const gitIn = (m, project, script) => dsh(m.container, script, { w: m.projects[project].dir })
function resetProject(m, project = MAIN) {
  gitIn(m, project, `git checkout -q -f main 2>/dev/null; git reset -q --hard ${m.projects[project].info.head} && git clean -fdq`)
}
const clearLocal = (m) => dsh(m.container, `rm -rf ${m.store}`)
const localCount = (m) => Number(dsh(m.container, `mkdir -p ${m.store} && find ${m.store} -type f -path '*/v1/blobs/*' ! -name '*.tmp' | wc -l`))
const appendEdit = (m, rel, tag, project = MAIN) => gitIn(m, project, `printf '\\n// bench edit %s\\n' ${q(tag)} >> ${q(rel)}`)
const breakFile = (m, rel, tag, project = MAIN) => gitIn(m, project, `printf "\\nthrow new Error('bench: broken (%s)')\\n" ${q(tag)} >> ${q(rel)}`)
const commit = (m, msg, project = MAIN) => gitIn(m, project, `git add -A && git -c commit.gpgsign=false commit -qm ${q(msg)}`)
/** Moves the last `n` commits of `from` onto `to` as patches (`git format-patch | git am`). */
function transfer(from, to, n = 1, project = MAIN) {
  const patch = gitIn(from, project, `git format-patch -${n} --stdout HEAD`)
  dsh(to.container, 'git -c commit.gpgsign=false am -q', { w: to.projects[project].dir, input: patch + '\n' })
}
const resetAll = (ms, project = MAIN) => ms.forEach((m) => resetProject(m, project))
function netem(m, spec) {
  dsh(m.container, `tc qdisc del dev eth0 root 2>/dev/null; ${spec ? `tc qdisc add dev eth0 root netem ${spec}` : 'true'}`)
}
function blackhole(m, on) {
  const rule = `OUTPUT -d ${server.ip} -p tcp --dport ${PORT} -j DROP`
  dsh(m.container, on ? `iptables -A ${rule}` : `iptables -D ${rule} 2>/dev/null || true`)
}
/** `vitest-cas explain <file>` on machine m: fingerprint key + parts, content/manifest keys, hit. */
function explain(m, file, { project = MAIN, env = {} } = {}) {
  const e = { VITEST_CAS_DIR: m.store, VITEST_CAS_REMOTE_URL: m.host ? `http://127.0.0.1:${HOST_PORT}` : REMOTE, VITEST_CAS_TOKEN: WRITE_TOKEN, VITEST_CAS_SIGNATURE_KEY: SIGKEY, ...env }
  if (m.host) {
    const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME, FORCE_COLOR: '0', NO_COLOR: '1', ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null)) }
    return parseExplainOut(sh(process.execPath, ['node_modules/vitest-cas/dist/cli.js', 'explain', file], { cwd: m.projects[project].dir, env: cleanEnv }))
  }
  const envArgs = Object.entries(e).filter(([, v]) => v !== null).flatMap(([k, v]) => ['-e', `${k}=${v}`])
  const out = sh('docker', ['exec', '-w', m.projects[project].dir, ...envArgs, m.container, 'node', 'node_modules/vitest-cas/dist/cli.js', 'explain', file])
  return parseExplainOut(out)
}
function parseExplainOut(out) {
  const fp = /fingerprint: ([0-9a-f]+)/.exec(out)?.[1]
  const parts = {}
  for (const m of out.matchAll(/^ {4}(\w+): (.*)$/gm)) parts[m[1]] = m[2]
  const contentKeys = [...out.matchAll(/content key ([0-9a-f]{64}): (HIT|miss)/g)].map((m) => ({ key: m[1], hit: m[2] === 'HIT' }))
  return { fp, parts, manifestKey: /manifest key: ([0-9a-f]{64})/.exec(out)?.[1], contentKeys, hit: /=> HIT/.test(out), raw: out }
}

/** The Mac host itself as a (darwin) machine: same project, same lockfile, its own npm ci. */
function setupHost() {
  const dir = path.join(WORK, 'host', MAIN)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(path.dirname(dir), { recursive: true })
  cpSync(path.join(CTX, 'projects', MAIN), dir, { recursive: true })
  const t0 = now()
  sh('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })
  const pkg = path.join(dir, 'node_modules', 'vitest-cas')
  mkdirSync(pkg, { recursive: true })
  sh('tar', ['xzf', path.join(CTX, 'vitest-cas.tgz'), '-C', pkg, '--strip-components=1'])
  const H = { name: 'H', host: true, hostname: os.hostname(), store: path.join(WORK, 'host', 'store'), projects: { [MAIN]: { dir, info: {} } } }
  H.info = { node: process.version, platform: `${process.platform}-${process.arch}`, installMs: now() - t0 }
  rmSync(H.store, { recursive: true, force: true })
  return H
}

// ---- main ---------------------------------------------------------------------------------------

const started = new Date()
const outBase = args.out ? path.resolve(args.out) : path.join(REPO, 'bench', 'results', `machines-${started.toISOString().slice(0, 10)}`)
const results = { startedAt: started.toISOString(), host: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: `${process.platform} ${os.release()}`, node: process.version }, args, machines: {}, rows, benches }
const save = () => {
  results.finishedAt = new Date().toISOString()
  results.failures = failures
  mkdirSync(path.dirname(outBase), { recursive: true })
  writeFileSync(`${outBase}.json`, JSON.stringify(results, null, 2) + '\n')
  writeFileSync(`${outBase}.md`, markdown(results))
}

const fmtS = (ms) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(2)}s`)
function markdown(res) {
  const L = []
  const pass = res.rows.filter((r) => r.ok).length
  L.push(`# vitest-cas across machines: ${pass}/${res.rows.length} checks passed`, '')
  L.push(`Host: ${res.host.cpu}, ${res.host.cores} cores, ${res.host.platform}. Started ${res.startedAt}.`, '')
  L.push('| machine | hostname | node | platform | project dir | lockfile sha256 |', '|---|---|---|---|---|---|')
  for (const [k, m] of Object.entries(res.machines)) L.push(`| ${k} | ${m.hostname} | ${m.node} | ${m.platform} | \`${m.dir}\` | ${m.lockfileSha?.slice(0, 12)} |`)
  L.push('')
  for (const sc of [...new Set(res.rows.map((r) => r.scenario))]) {
    const rs = res.rows.filter((r) => r.scenario === sc)
    L.push(`## ${sc}: ${rs.filter((r) => r.ok).length}/${rs.length} passed`, '')
    L.push('| | step | machine | expected run | actual run | exit (exp/act) | local/remote hits | wall | plain (oracle) |', '|---|---|---|---:|---:|:---:|---:|---:|---:|')
    for (const r of rs) {
      if (r.fact) L.push(`| ${r.ok ? 'PASS' : '**FAIL**'} | ${r.step.replace(/\|/g, '\\|')} | ${r.machine} | | | | | | |`)
      else L.push(`| ${r.ok ? 'PASS' : '**FAIL**'} | ${r.step.replace(/\|/g, '\\|')}${r.note ? ` (${r.note})` : ''} | ${r.machine} | ${r.expectedExecuted} | ${r.actualExecuted} | ${r.expectedExit}/${r.exit} | ${r.served ? `${r.served.local}/${r.served.remote}` : '–'} | ${fmtS(r.casMs)}${r.bench ? ' (median)' : ''} | ${fmtS(r.plainMs)} |`)
    }
    for (const r of rs.filter((x) => !x.ok)) L.push('', `FAIL ${r.step}: ${r.checks.filter((c) => !c.ok).map((c) => `${c.what} (${c.detail})`).join('; ')}`)
    L.push('')
  }
  L.push('## Benchmarks (wall time measured inside the container)', '')
  L.push('| scenario | what | machine | project | median | min | max | n | checked |', '|---|---|---|---|---:|---:|---:|---:|:---:|')
  for (const b of res.benches) L.push(`| ${b.scenario} | ${b.name} | ${b.machine} | ${b.project} | ${fmtS(b.medianMs)} | ${fmtS(b.minMs)} | ${fmtS(b.maxMs)} | ${b.reps} | ${b.checked ? (b.ok ? 'PASS' : '**FAIL**') : ''} |`)
  L.push('')
  return L.join('\n')
}

// Scenario bodies are in scenarios.mjs (same directory) to keep this file about plumbing.
const ctx = { setupHost, rmSync, args, DEPS_PROJECT, DEPS, VARIANTS, CANARY_KEY, SERVER_DIR, ALL_PROJECTS, REPS, want, MAIN, PROJECTS, WRITE_TOKEN, READ_TOKEN, SIGKEY, REMOTE, HOST_PORT, PORT, MACHINES, server, run, check, fact, bench, resetProject, resetAll, clearLocal, localCount, appendEdit, breakFile, commit, transfer, netem, blackhole, explain, parseExplainOut, gitIn, dsh, q, sh, log, sleep, now, median, union, minus, inter, setEq, sorted, baseCounts, WORK, REPO, CTX, loadGraph, benches, rows }

let exitCode = 0
try {
  prepare()
  teardown()
  docker('network', 'create', NET)
  server.boot()
  await server.start()
  const needed = { C: want('M7'), D: want('M11'), E: want('M11') }
  for (const m of Object.values(MACHINES)) if (needed[m.name] ?? true) bootMachine(m)
  for (const m of Object.values(MACHINES)) if (m.info) results.machines[m.name] = { ...m.info, dir: (m.projects[MAIN] ?? Object.values(m.projects)[0]).dir }
  ctx.projects = Object.fromEntries(ALL_PROJECTS.map((p) => [p, loadGraph(p)]))
  const { runScenarios } = await import('./scenarios.mjs')
  await runScenarios(ctx, save)
} catch (err) {
  failures++
  exitCode = 1
  rows.push({ scenario: '-', step: `harness error: ${err.message}`, machine: '-', ok: false, fact: true, checks: [{ what: 'harness', ok: false, detail: err.stack }] })
  log(`ERROR: ${err.stack}`)
} finally {
  save()
  if (!args.keep) teardown()
}
process.stdout.write(markdown(results) + '\n')
log(`${rows.filter((r) => r.ok).length}/${rows.length} checks passed; wrote ${outBase}.json and .md`)
process.exit(failures || exitCode ? 1 : 0)

#!/usr/bin/env node
// Mutation-testing correctness harness for vitest-cas. Needs no knowledge of the
// dependency graph, so it runs on real projects.
//
//   pnpm build && pnpm bench:mutation                         # remeda, valibot, jotai; 150 trials each
//   node bench/mutation.mjs --projects remeda --trials 60 --seed 7
//   node bench/mutation.mjs --cas-cli ../other-build/dist/cli.js
//   node bench/mutation.mjs --resume                          # continue an interrupted run
//   node bench/mutation.mjs --projects jotai --only-trials 17,42   # replay trials (same seed)
//   node bench/mutation.mjs --projects jotai --kinds json,asset --trials 10
//   node bench/mutation.mjs --projects jotai --kinds glob-new-file --cas-args=--no-cas-strict-dirs   # negative control
//   node bench/mutation.mjs --render bench/results/mutation-2026-11-27.json
//
// Property: vitest-cas never serves from its cache a test file whose result would change.
// Per trial, starting from a clean checkout and a warm store (all hits):
//   1. pick a seeded random mutation (bench/mutation/mutators.mjs): a top-level throw or
//      a semantic change in a source module, a shadowing .js file, a new file, a
//      tsconfig / package.json / JSON fixture / asset / .d.ts / setup file / config /
//      .env change, a new file in an import.meta.glob directory;
//   2. `vitest-cas run --cas-verbose --reporter=json`: ran = files in its JSON report,
//      served = its "cached:" lines;
//   3. plain `vitest run --reporter=json` on the same tree (the oracle);
//   4. every file whose result (status and passed/failed/skipped/todo counts) differs
//      from the clean baseline must not be in `served`. One that is, is a violation; it
//      is confirmed by a second plain run and recorded with its patch and the output of
//      `vitest-cas explain`. Precision: files cas ran whose result did not change;
//   5. revert (git checkout + git clean, also on crash or Ctrl-C).
// A fraction of trials (--shared) then applies the same mutation in a second git
// worktree sharing the store and runs vitest-cas there: a file failing under the
// mutation must run there too (results recorded by the first worktree may be served).
//
// Projects (bench/mutation/projects.mjs) are cloned into bench/.work at pinned commits.
// With the overlay on (default; --no-overlay), a local commit adds a test with a JSON
// fixture, raw assets, a CSS import, an import.meta.glob directory and a .d.ts.
// Writes bench/results/mutation-<date>.{json,md}; per-trial data (resumable) in
// bench/.work/mutation/<project>/trials.jsonl. Exits 1 if any violation was found.

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { PROJECTS } from './mutation/projects.mjs'
import { kindTable, makeMutation, targets } from './mutation/mutators.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const WORK = path.join(HERE, '.work')
const MWORK = path.join(WORK, 'mutation')
const OVERLAY = path.join(HERE, 'mutation', 'overlay')

const { values: args } = parseArgs({
  options: {
    projects: { type: 'string', default: 'remeda,valibot,jotai' },
    trials: { type: 'string', default: '150' },
    seed: { type: 'string', default: '1' },
    'cas-cli': { type: 'string' },
    shared: { type: 'string', default: '0.2' }, // fraction of trials also run in a second worktree
    'timeout-ms': { type: 'string', default: '600000' }, // per process (jotai #60 runs ~300 s until a worker OOMs, with or without vitest-cas)
    'warm-check-every': { type: 'string', default: '25' }, // re-verify the clean tree is all hits
    resume: { type: 'boolean', default: false },
    'only-trials': { type: 'string' },
    // extra vitest-cas flags, e.g. `--no-cas-strict-dirs` as a negative control
    'cas-args': { type: 'string' },
    kinds: { type: 'string' }, // restrict to these mutation kinds (comma-separated)
    overlay: { type: 'boolean', default: true },
    'no-overlay': { type: 'boolean', default: false },
    out: { type: 'string' },
    render: { type: 'string' },
  },
})
const CAS_CLI = path.resolve(args['cas-cli'] ?? path.join(REPO, 'dist', 'cli.js'))
const TRIALS = Number(args.trials)
const SEED = Number(args.seed)
const SHARED = Number(args.shared)
const TIMEOUT = Number(args['timeout-ms'])
const WARM_EVERY = Number(args['warm-check-every'])
const USE_OVERLAY = args.overlay && !args['no-overlay']
const CAS_ARGS = args['cas-args'] ? args['cas-args'].split(/\s+/).filter(Boolean) : []
const KINDS = args.kinds ? new Set(args.kinds.split(',')) : undefined
const ONLY = args['only-trials'] ? new Set(args['only-trials'].split(',').map(Number)) : undefined

// ---- helpers ----------------------------------------------------------------------------

const log = (m) => process.stderr.write(`[mut] ${m}\n`)
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20, ...opts }).trim()
const now = () => performance.now()
const sorted = (s) => [...s].sort()
const median = (a) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y)
  if (!s.length) return undefined
  const m = (s.length - 1) / 2
  return (s[Math.floor(m)] + s[Math.ceil(m)]) / 2
}
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}
const git = (dir, ...a) => sh('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { env: gitEnv })

function baseEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('VITEST_CAS_') || ['CI', 'VITEST', 'TEST', 'NODE_OPTIONS', 'GITHUB_ACTIONS'].includes(k)) delete env[k]
  return { ...env, FORCE_COLOR: '0', NO_COLOR: '1', ...extra }
}

/** mulberry32, seeded from (seed, project, trial) so a trial is reproducible on its own. */
function rngFor(...parts) {
  let a = createHash('sha256').update(parts.join(':')).digest().readUInt32LE(0)
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Hash of the vitest-cas build under test (every file next to the CLI). */
function buildHash() {
  const h = createHash('sha256')
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else if (/\.[cm]?js$/.test(e.name)) h.update(e.name).update(readFileSync(f))
    }
  }
  walk(path.dirname(CAS_CLI))
  return h.digest('hex').slice(0, 16)
}

let current // the running child, killed on Ctrl-C
/** Spawns node in its own process group; kills the group after the timeout. */
function runNode(argv, { cwd, env, logFile, timeoutMs = TIMEOUT }) {
  return new Promise((resolve, reject) => {
    const t0 = now()
    const child = spawn(process.execPath, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    current = child
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, timeoutMs)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      current = undefined
      // stray workers of a killed or crashed run
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
      const wallMs = now() - t0
      mkdirSync(path.dirname(logFile), { recursive: true })
      writeFileSync(logFile, `$ node ${argv.join(' ')}\n# cwd ${cwd}\n# exit ${code} ${signal ?? ''}${timedOut ? ' TIMEOUT' : ''}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`)
      resolve({ exit: code ?? 128, timedOut, wallMs, stdout, stderr })
    })
  })
}

/** Per-file result from a Vitest JSON report: rel path -> { status, sig }. */
function readReport(file, cwd) {
  const out = new Map()
  if (!existsSync(file)) return { files: out, ok: false }
  let rep
  try {
    rep = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { files: out, ok: false }
  }
  const real = realpathSync(cwd)
  for (const t of rep.testResults ?? []) {
    let rel = path.relative(real, t.name)
    if (rel.startsWith('..')) rel = path.relative(cwd, t.name)
    rel = rel.split(path.sep).join('/')
    const c = { passed: 0, failed: 0, skipped: 0, todo: 0 }
    for (const a of t.assertionResults ?? []) {
      if (a.status === 'passed') c.passed++
      else if (a.status === 'failed') c.failed++
      else if (a.status === 'todo') c.todo++
      else c.skipped++
    }
    const status = t.status === 'passed' ? 'passed' : 'failed'
    out.set(rel, { status, sig: `${status} p${c.passed} f${c.failed} s${c.skipped} t${c.todo}` })
  }
  return { files: out, ok: true }
}

function parseCas(stderr) {
  const served = new Set()
  for (const m of stderr.matchAll(/^ {2}cached: (.+)$/gm)) served.add(m[1].trim())
  const line = /vitest-cas: (\d+)\/(\d+) test files served from cache \(local (\d+), remote (\d+)\), running (\d+)/.exec(stderr)
  const rec = /vitest-cas: recorded (\d+) passing/.exec(stderr)
  return {
    served,
    line: line ? { hits: +line[1], total: +line[2], local: +line[3], remote: +line[4], running: +line[5] } : undefined,
    recorded: rec ? +rec[1] : 0,
    bypassed: /vitest-cas: cache bypassed/.test(stderr),
  }
}

// ---- projects ---------------------------------------------------------------------------

function vitestBin(cwd) {
  const req = createRequire(path.join(cwd, 'package.json'))
  const pkg = req.resolve('vitest/package.json')
  return { bin: path.join(path.dirname(pkg), 'vitest.mjs'), version: JSON.parse(readFileSync(pkg, 'utf8')).version }
}

function install(p, dir) {
  const [cmd, a] = p.install
  log(`${p.name}: ${cmd} ${a.join(' ')} in ${path.relative(REPO, dir)}`)
  sh(cmd, a, { cwd: dir, env: { ...process.env, CI: '1' } })
}

/** Clone, pin, overlay commit, install; second worktree. Sets p.base, p.repoDir, p.wt2. */
function setupProject(p) {
  p.repoDir = path.join(WORK, p.repo)
  // replays (--only-trials) and restricted runs (--kinds, --cas-args) keep their store,
  // logs and trials apart from the main run's
  const variant = [ONLY && 'replay', KINDS && 'kinds', CAS_ARGS.length && 'casargs'].filter(Boolean).join('-')
  p.dir = path.join(MWORK, variant ? `${p.name}-${variant}` : p.name)
  mkdirSync(p.dir, { recursive: true })
  if (!existsSync(path.join(p.repoDir, '.git'))) {
    log(`${p.name}: cloning ${p.url}`)
    sh('git', ['clone', '-q', p.url, p.repoDir])
  }
  try {
    git(p.repoDir, 'cat-file', '-e', `${p.commit}^{commit}`)
  } catch {
    git(p.repoDir, 'fetch', '-q', 'origin', p.commit)
  }
  git(p.repoDir, 'checkout', '-q', '--force', '--detach', p.commit)
  git(p.repoDir, 'clean', '-fdq')
  p.base = p.commit
  if (USE_OVERLAY) {
    const dest = path.join(p.repoDir, p.cwd, p.overlayDir)
    rmSync(dest, { recursive: true, force: true })
    cpSync(OVERLAY, dest, { recursive: true })
    git(p.repoDir, 'add', '-A', '--', path.join(p.cwd, p.overlayDir))
    git(p.repoDir, 'commit', '-q', '--no-verify', '-m', 'vitest-cas mutation harness overlay')
    p.base = git(p.repoDir, 'rev-parse', 'HEAD') // deterministic: fixed parent, tree, author and dates
    git(p.repoDir, 'checkout', '-q', '--detach', p.base)
  }
  if (!existsSync(path.join(p.repoDir, 'node_modules'))) install(p, p.repoDir)
  p.cwdAbs = path.join(p.repoDir, p.cwd)
  p.vitest = vitestBin(p.cwdAbs)

  p.wt2 = path.join(MWORK, p.name, 'wt2')
  if (SHARED > 0) {
    if (!existsSync(path.join(p.wt2, '.git'))) {
      rmSync(p.wt2, { recursive: true, force: true })
      git(p.repoDir, 'worktree', 'prune')
      git(p.repoDir, 'worktree', 'add', '-q', '--detach', p.wt2, p.base)
    }
    resetTree(p, p.wt2)
    if (!existsSync(path.join(p.wt2, 'node_modules'))) install(p, p.wt2)
  }
}

const trees = new Set() // checkouts to restore on exit
/** Back to the base commit: no local changes, no untracked files (ignored files kept). */
function resetTree(p, dir) {
  trees.add(JSON.stringify([dir, p.base]))
  git(dir, 'reset', '-q')
  git(dir, 'checkout', '-q', '--force', '--detach', p.base)
  git(dir, 'clean', '-fdq')
  const dirty = git(dir, 'status', '--porcelain')
  if (dirty) throw new Error(`${dir} still dirty after reset:\n${dirty}`)
}
function resetAllTrees() {
  for (const t of trees) {
    const [dir, base] = JSON.parse(t)
    try {
      git(dir, 'reset', '-q')
      git(dir, 'checkout', '-q', '--force', '--detach', base)
      git(dir, 'clean', '-fdq')
    } catch (e) {
      log(`warning: could not reset ${dir}: ${e.message}`)
    }
  }
}
let exiting = false
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (exiting) return
    exiting = true
    log(`${sig}: reverting mutations`)
    try {
      if (current) process.kill(-current.pid, 'SIGKILL')
    } catch {}
    resetAllTrees()
    process.exit(130)
  })
}
process.on('uncaughtException', (e) => {
  log(`crash: ${e.stack ?? e}; reverting mutations`)
  resetAllTrees()
  process.exit(2)
})

function applyOps(dir, p, ops) {
  for (const op of ops) {
    const f = path.join(dir, p.cwd, op.rel)
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, op.content)
  }
}

/** The mutation as a patch for `git apply` (new files included). */
function patchOf(p) {
  const added = git(p.repoDir, 'ls-files', '--others', '--exclude-standard')
    .split('\n')
    .filter(Boolean)
  if (added.length) git(p.repoDir, 'add', '-N', '--', ...added)
  const diff = git(p.repoDir, 'diff', '--no-color', '--no-ext-diff')
  if (added.length) git(p.repoDir, 'reset', '-q', '--', ...added)
  return `${diff}\n`
}

// ---- runs -------------------------------------------------------------------------------

function runners(p) {
  const reports = path.join(p.dir, 'reports')
  const logs = path.join(p.dir, 'logs')
  const store = path.join(p.dir, 'store')
  const reportFile = (id) => path.join(reports, `${id}.json`)
  const cwdOf = (dir) => path.join(dir, p.cwd)
  const cas = async (dir, id, extra = []) => {
    const rf = reportFile(id)
    rmSync(rf, { force: true })
    const r = await runNode([CAS_CLI, 'run', '--cas-verbose', ...CAS_ARGS, ...extra, ...p.vitestArgs, '--reporter=json', `--outputFile=${rf}`], {
      cwd: cwdOf(dir),
      env: baseEnv({ VITEST_CAS_DIR: store }),
      logFile: path.join(logs, `${id}.log`),
    })
    const rep = readReport(rf, cwdOf(dir))
    return { ...r, report: rep.files, reportOk: rep.ok, ran: new Set(rep.files.keys()), ...parseCas(r.stderr), log: path.relative(REPO, path.join(logs, `${id}.log`)) }
  }
  const plain = async (dir, id) => {
    const rf = reportFile(id)
    rmSync(rf, { force: true })
    const r = await runNode([vitestBin(cwdOf(dir)).bin, 'run', ...p.vitestArgs, '--reporter=json', `--outputFile=${rf}`], {
      cwd: cwdOf(dir),
      env: baseEnv(),
      logFile: path.join(logs, `${id}.log`),
    })
    const rep = readReport(rf, cwdOf(dir))
    return { ...r, report: rep.files, reportOk: rep.ok, log: path.relative(REPO, path.join(logs, `${id}.log`)) }
  }
  const explain = async (dir, id, file) => {
    const r = await runNode([CAS_CLI, 'explain', file, ...CAS_ARGS, ...p.vitestArgs], {
      cwd: cwdOf(dir),
      env: baseEnv({ VITEST_CAS_DIR: store }),
      logFile: path.join(logs, `${id}.log`),
      timeoutMs: 120_000,
    })
    // the serialized options line is long and only useful when comparing fingerprints
    const out = r.stdout.replace(/^ {2}options: .*$/m, '  options: (omitted)')
    return `${out}${r.stderr ? `\n--- stderr\n${r.stderr}` : ''}`.slice(0, 6000)
  }
  return { cas, plain, explain, store, reports, logs }
}

const sigOf = (report, f) => report.get(f)?.sig ?? 'absent'

// ---- the harness ------------------------------------------------------------------------

async function runProject(name) {
  if (!PROJECTS[name]) throw new Error(`unknown project ${name} (known: ${Object.keys(PROJECTS).join(', ')})`)
  const p = { name, ...PROJECTS[name] }
  const t0 = now()
  setupProject(p)
  const R = runners(p)
  const casBuild = buildHash()
  const trialsFile = path.join(p.dir, 'trials.jsonl')
  const header = { header: true, project: name, seed: SEED, kinds: args.kinds ?? null, casArgs: CAS_ARGS.join(' '), commit: p.commit, base: p.base, overlay: USE_OVERLAY, casBuild, vitestArgs: p.vitestArgs }
  let done = new Map()
  let state
  if (args.resume && existsSync(trialsFile)) {
    const lines = readFileSync(trialsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const h = lines.find((l) => l.header)
    const same = h && ['seed', 'kinds', 'casArgs', 'commit', 'base', 'overlay', 'casBuild'].every((k) => h[k] === header[k])
    if (same) {
      state = lines.find((l) => l.setup)
      for (const l of lines) if (l.trial !== undefined) done.set(l.trial, l)
      log(`${name}: resuming, ${done.size} trials done`)
    } else log(`${name}: --resume: ${trialsFile} is for another seed/commit/build, starting over`)
  }
  resetTree(p, p.repoDir)
  if (!state) {
    done = new Map()
    rmSync(R.store, { recursive: true, force: true })
    rmSync(R.logs, { recursive: true, force: true })
    rmSync(R.reports, { recursive: true, force: true })
    writeFileSync(trialsFile, `${JSON.stringify(header)}\n`)
    log(`${name}: baseline (vitest ${p.vitest.version}, base ${p.base.slice(0, 10)})`)
    const b1 = await R.plain(p.repoDir, 'baseline-1')
    const b2 = await R.plain(p.repoDir, 'baseline-2')
    if (!b1.reportOk) throw new Error(`${name}: baseline produced no report (${b1.log})`)
    const flaky = sorted([...new Set([...b1.report.keys(), ...b2.report.keys()])].filter((f) => sigOf(b1.report, f) !== sigOf(b2.report, f)))
    const failing = sorted([...b1.report].filter(([, v]) => v.status !== 'passed').map(([f]) => f))
    log(`${name}: ${b1.report.size} test files, ${failing.length} failing, ${flaky.length} flaky in baseline (${(b1.wallMs / 1000).toFixed(1)}s)`)
    const cold = await R.cas(p.repoDir, 'cold')
    const warm = await R.cas(p.repoDir, 'warm')
    log(`${name}: cold ran ${cold.ran.size} (exit ${cold.exit}), warm served ${warm.served.size} ran ${warm.ran.size} (exit ${warm.exit})`)
    if (warm.exit !== 0 || b1.exit !== 0) log(`${name}: WARNING: clean tree does not pass (plain exit ${b1.exit}, cas warm exit ${warm.exit})`)
    state = {
      setup: true,
      vitest: p.vitest.version,
      testFiles: b1.report.size,
      tests: [...b1.report.values()].reduce((s, v) => s + Number(/p(\d+)/.exec(v.sig)[1]), 0),
      baseline: Object.fromEntries(b1.report.entries()),
      baselineExit: b1.exit,
      baselineFailing: failing,
      baselineFlaky: flaky,
      baselineMs: b1.wallMs,
      cold: { ran: cold.ran.size, exit: cold.exit, recorded: cold.recorded, ms: cold.wallMs },
      warm: { served: warm.served.size, ran: warm.ran.size, exit: warm.exit, ms: warm.wallMs },
      uncacheable: sorted(warm.ran),
    }
    appendFileSync(trialsFile, `${JSON.stringify(state)}\n`)
  }
  const baseline = new Map(Object.entries(state.baseline))
  const uncacheable = new Set(state.uncacheable)

  const files = git(p.cwdAbs, 'ls-files', '.').split('\n').filter(Boolean)
  const t = targets(p, files, p.cwdAbs)
  log(
    `${name}: targets: ${t.modules.length} modules, ${t.dts.length} .d.ts, ${t.json.length} json, ${t.assets.length} assets, ${t.globDirs.length} glob dirs, ${t.tsconfigs.length} tsconfigs, setup ${t.setupFiles.length}, configs ${t.vitestConfigs.length}; kinds: ${kindTable(t)
      .map(([k]) => k)
      .join(' ')}`,
  )

  const warmChecks = []
  let sinceWarm = 0
  for (let i = 0; i < TRIALS; i++) {
    if (ONLY && !ONLY.has(i)) continue
    if (done.has(i)) continue
    if (WARM_EVERY > 0 && sinceWarm >= WARM_EVERY) {
      sinceWarm = 0
      resetTree(p, p.repoDir)
      const w = await R.cas(p.repoDir, `warmcheck-${i}`)
      const extra = sorted([...w.ran].filter((f) => !uncacheable.has(f)))
      warmChecks.push({ before: i, ran: w.ran.size, extra })
      appendFileSync(trialsFile, `${JSON.stringify({ warmCheck: true, before: i, ran: w.ran.size, extra, exit: w.exit })}\n`)
      log(`${name}: warm check before trial ${i}: ran ${w.ran.size}${extra.length ? ` (${extra.length} beyond the uncacheable set: ${extra.slice(0, 5).join(', ')})` : ''}`)
    }
    sinceWarm++
    const rec = await trial(p, R, i, baseline, uncacheable, t, files)
    done.set(i, rec)
    appendFileSync(trialsFile, `${JSON.stringify(rec)}\n`)
  }
  resetTree(p, p.repoDir)
  if (SHARED > 0) resetTree(p, p.wt2)
  const all = readFileSync(trialsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return {
    name,
    url: p.url,
    commit: p.commit,
    base: p.base,
    overlay: USE_OVERLAY,
    cwd: p.cwd,
    vitestArgs: p.vitestArgs,
    casBuild,
    setup: { ...state, baseline: undefined },
    warmChecks: all.filter((l) => l.warmCheck),
    trials: all
      .filter((l) => l.trial !== undefined && (!ONLY || ONLY.has(l.trial)))
      .sort((a, b) => a.trial - b.trial)
      // full lists stay in trials.jsonl
      .map(({ changed, ...x }) => ({ ...x, changedCount: changed.length, changedSample: changed.slice(0, 10) })),
    wallMs: now() - t0,
  }
}

async function trial(p, R, i, baseline, uncacheable, t, files) {
  const id = `${p.name}-${i}`
  const rng = rngFor(SEED, p.name, i)
  resetTree(p, p.repoDir)
  const m = makeMutation({ rng, cwd: p.cwdAbs, files, t, id, kinds: KINDS })
  const shared = SHARED > 0 && rng() < SHARED
  applyOps(p.repoDir, p, m.ops)
  const patch = patchOf(p)
  const tag = `t${String(i).padStart(3, '0')}`
  const c = await R.cas(p.repoDir, `${tag}-cas`)
  const o = await R.plain(p.repoDir, `${tag}-plain`)

  const all = new Set([...baseline.keys(), ...o.report.keys(), ...c.served, ...c.ran])
  const changedOf = (rep) => new Set([...all].filter((f) => sigOf(rep, f) !== sigOf(baseline, f)))
  const changed = changedOf(o.report)
  const failing = new Set([...changed].filter((f) => o.report.get(f)?.status !== 'passed'))
  const candidates = [...changed].filter((f) => c.served.has(f))
  const unaccounted = [...changed].filter((f) => !c.served.has(f) && !c.ran.has(f))
  const violations = []
  let confirm
  if (candidates.length) {
    // A second oracle run: a file whose result flips back to the baseline is flaky.
    confirm = await R.plain(p.repoDir, `${tag}-plain-confirm`)
    for (const f of candidates) {
      const confirmed = sigOf(confirm.report, f) !== sigOf(baseline, f)
      violations.push({ file: f, where: 'wt1', baseline: sigOf(baseline, f), mutant: sigOf(o.report, f), confirm: sigOf(confirm.report, f), confirmed })
    }
    for (const v of violations.filter((x) => x.confirmed).slice(0, 3)) v.explain = await R.explain(p.repoDir, `${tag}-explain`, v.file)
  }
  // Neither run nor served: fine only if the cas run failed as a whole.
  if (unaccounted.length && c.exit === 0) {
    for (const f of unaccounted) violations.push({ file: f, where: 'wt1', kind: 'missing', baseline: sigOf(baseline, f), mutant: sigOf(o.report, f), confirmed: true })
  }
  const wasted = [...c.ran].filter((f) => !changed.has(f))
  const disagree = [...c.ran].filter((f) => c.report.get(f)?.sig !== o.report.get(f)?.sig)
  const rec = {
    trial: i,
    kind: m.kind,
    variant: m.variant,
    target: m.target,
    description: m.description,
    shared,
    changed: sorted(changed),
    failing: failing.size,
    ran: c.ran.size,
    served: c.served.size,
    servedLine: c.line,
    recorded: c.recorded,
    wasted: wasted.length,
    wastedCacheable: wasted.filter((f) => !uncacheable.has(f)).length,
    casExit: c.exit,
    plainExit: o.exit,
    exitMismatch: (c.exit === 0) !== (o.exit === 0),
    disagree: disagree.slice(0, 20),
    disagreeCount: disagree.length,
    casMs: Math.round(c.wallMs),
    plainMs: Math.round(o.wallMs),
    timedOut: c.timedOut || o.timedOut || undefined,
    casReportOk: c.reportOk,
    plainReportOk: o.reportOk,
    logs: { cas: c.log, plain: o.log },
  }

  if (shared) {
    // Same mutation in a second worktree sharing the store, after WT1 recorded its passes.
    resetTree(p, p.wt2)
    applyOps(p.wt2, p, m.ops)
    const c2 = await R.cas(p.wt2, `${tag}-cas-wt2`)
    const ran1 = c.ran
    const bad2 = [...changed].filter((f) => c2.served.has(f) && (failing.has(f) || !ran1.has(f)))
    if (bad2.length && !confirm) confirm = await R.plain(p.repoDir, `${tag}-plain-confirm`) // WT1 is still mutated
    for (const f of bad2) {
      const confirmed = sigOf(confirm.report, f) !== sigOf(baseline, f)
      violations.push({ file: f, where: 'wt2', baseline: sigOf(baseline, f), mutant: sigOf(o.report, f), confirmed })
    }
    const unacc2 = [...changed].filter((f) => !c2.served.has(f) && !c2.ran.has(f))
    if (unacc2.length && c2.exit === 0) for (const f of unacc2) violations.push({ file: f, where: 'wt2', kind: 'missing', confirmed: true })
    rec.wt2 = {
      ran: c2.ran.size,
      served: c2.served.size,
      // a pass recorded by WT1 may be served; a failure may not
      ideal: [...c2.ran].filter((f) => failing.has(f) || uncacheable.has(f)).length,
      wasted: [...c2.ran].filter((f) => !failing.has(f) && !uncacheable.has(f)).length,
      exit: c2.exit,
      exitMismatch: (c2.exit === 0) !== (o.exit === 0),
      ms: Math.round(c2.wallMs),
      timedOut: c2.timedOut || undefined,
      log: c2.log,
    }
    resetTree(p, p.wt2)
  }

  rec.violations = violations
  if (violations.length) rec.patch = patch
  else rec.patch = patch.length <= 4000 ? patch : `${patch.slice(0, 4000)}\n... (truncated)\n`
  resetTree(p, p.repoDir)
  const confirmed = violations.filter((v) => v.confirmed)
  log(
    `${p.name} #${i} ${m.kind}/${m.variant} ${m.target}: changed ${changed.size} (failing ${failing.size}), cas ran ${c.ran.size} served ${c.served.size}` +
      (shared ? ` | wt2 ran ${rec.wt2.ran}` : '') +
      ` | exit cas ${c.exit} plain ${o.exit}` +
      (confirmed.length ? ` | VIOLATION ${confirmed.map((v) => `${v.where}:${v.file}`).join(', ')}` : '') +
      (violations.length > confirmed.length ? ` | ${violations.length - confirmed.length} unconfirmed (flaky)` : '') +
      (rec.timedOut ? ' | TIMEOUT' : ''),
  )
  return rec
}

// ---- report -----------------------------------------------------------------------------

function summarize(pr) {
  const tr = pr.trials
  const v = tr.flatMap((x) => x.violations.filter((y) => y.confirmed).map((y) => ({ trial: x.trial, ...y })))
  const unconf = tr.flatMap((x) => x.violations.filter((y) => !y.confirmed).map((y) => ({ trial: x.trial, ...y })))
  const changedFiles = tr.reduce((s, x) => s + x.changedCount, 0)
  const caught = changedFiles - v.filter((x) => x.where === 'wt1').length
  const ran = tr.reduce((s, x) => s + x.ran, 0)
  const useful = tr.reduce((s, x) => s + (x.ran - x.wasted), 0)
  const byKind = {}
  for (const x of tr) {
    const k = (byKind[x.kind] ??= { trials: 0, effective: 0, changed: 0, ran: 0, wasted: 0, wastedCacheable: 0, violations: 0 })
    k.trials++
    if (x.changedCount) k.effective++
    k.changed += x.changedCount
    k.ran += x.ran
    k.wasted += x.wasted
    k.wastedCacheable += x.wastedCacheable
    k.violations += x.violations.filter((y) => y.confirmed).length
  }
  const sh = tr.filter((x) => x.wt2)
  return {
    trials: tr.length,
    effective: tr.filter((x) => x.changedCount).length,
    changedFiles,
    violations: v.length,
    violationsWt2: v.filter((x) => x.where === 'wt2').length,
    unconfirmed: unconf.length,
    recall: changedFiles ? caught / changedFiles : 1,
    filesRan: ran,
    filesNeeded: useful,
    precision: ran ? useful / ran : 1,
    wasted: tr.reduce((s, x) => s + x.wasted, 0),
    wastedCacheable: tr.reduce((s, x) => s + x.wastedCacheable, 0),
    exitMismatches: tr.filter((x) => x.exitMismatch).length,
    disagreeTrials: tr.filter((x) => x.disagreeCount).length,
    timeouts: tr.filter((x) => x.timedOut).length,
    shared: { trials: sh.length, ran: sh.reduce((s, x) => s + x.wt2.ran, 0), ideal: sh.reduce((s, x) => s + x.wt2.ideal, 0), exitMismatches: sh.filter((x) => x.wt2.exitMismatch).length },
    medianCasMs: median(tr.map((x) => x.casMs)),
    medianPlainMs: median(tr.map((x) => x.plainMs)),
    byKind,
    violationList: v,
    unconfirmedList: unconf,
  }
}

const pct = (x) => `${(x * 100).toFixed(1)}%`
const s1 = (ms) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(1)}s`)

function markdown(res) {
  const L = []
  L.push(`# vitest-cas mutation harness: ${res.startedAt.slice(0, 10)}`, '')
  L.push(
    `Seed ${res.seed}, ${res.trialsPerProject} trials per project, shared-worktree fraction ${res.sharedFraction}, overlay ${res.overlay ? 'on' : 'off'}. vitest-cas build \`${res.casCli}\` (${res.casBuild})${res.casArgs?.length ? ` with \`${res.casArgs.join(' ')}\`` : ''}${res.kinds ? `, kinds ${res.kinds}` : ''}, vitest-cas commit ${res.machine.vitestCasCommit?.slice(0, 10)}${res.machine.vitestCasDirty ? ' (src dirty)' : ''}. ${res.machine.cpu}, ${res.machine.os}, Node ${res.machine.node}.`,
    '',
  )
  L.push('| project | vitest | test files | trials | effective | changed files | violations | recall | precision | wasted (cacheable) | exit mismatches | median cas / plain |')
  L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const pr of res.projects) {
    const s = pr.summary
    L.push(
      `| ${pr.name} \`${pr.commit.slice(0, 7)}\` | ${pr.setup.vitest} | ${pr.setup.testFiles} | ${s.trials} | ${s.effective} | ${s.changedFiles} | ${s.violations} | ${pct(s.recall)} | ${pct(s.precision)} | ${s.wasted} (${s.wastedCacheable}) | ${s.exitMismatches} | ${s1(s.medianCasMs)} / ${s1(s.medianPlainMs)} |`,
    )
  }
  L.push(
    '',
    '- **effective**: trials where at least one test file changed result under plain Vitest. **changed files**: sum over trials.',
    '- **recall**: changed files vitest-cas ran (did not serve from cache). Must be 100%.',
    '- **precision**: files vitest-cas ran whose result did change / files it ran. **wasted**: ran with an unchanged result; *cacheable* leaves out files that run even on a clean tree (never recorded: skipped tests, typecheck, ...).',
    '',
  )
  for (const pr of res.projects) {
    const s = pr.summary
    L.push(`## ${pr.name}`, '')
    L.push(
      `${pr.url} at \`${pr.commit}\`${pr.overlay ? ` + overlay commit \`${pr.base.slice(0, 10)}\`` : ''}, Vitest root \`${pr.cwd}\`, args \`${pr.vitestArgs.join(' ') || '(none)'}\`. Vitest ${pr.setup.vitest}, ${pr.setup.testFiles} test files, ${pr.setup.tests} passing tests. Baseline \`vitest run\` ${s1(pr.setup.baselineMs)}; cas cold ran ${pr.setup.cold.ran}, warm served ${pr.setup.warm.served}/${pr.setup.warm.served + pr.setup.warm.ran} (always run: ${pr.setup.uncacheable.length ? pr.setup.uncacheable.join(', ') : 'none'}). Baseline failing: ${pr.setup.baselineFailing.length}, flaky between two baseline runs: ${pr.setup.baselineFlaky.length ? pr.setup.baselineFlaky.join(', ') : 'none'}. Harness wall time ${s1(pr.wallMs)}.`,
      '',
    )
    L.push('| kind | trials | effective | changed files | cas ran | wasted (cacheable) | violations |')
    L.push('|---|---:|---:|---:|---:|---:|---:|')
    for (const [k, b] of Object.entries(s.byKind).sort((a, b2) => b2[1].trials - a[1].trials)) L.push(`| ${k} | ${b.trials} | ${b.effective} | ${b.changed} | ${b.ran} | ${b.wasted} (${b.wastedCacheable}) | ${b.violations} |`)
    L.push('')
    L.push(
      `Shared-store trials (second worktree, after the first recorded its passes): ${s.shared.trials}, files run there ${s.shared.ran} (failing or always-run: ${s.shared.ideal}), exit mismatches ${s.shared.exitMismatches}. Warm checks of the clean tree: ${pr.warmChecks.length ? pr.warmChecks.map((w) => `before #${w.before} ran ${w.ran}${w.extra.length ? ` (+${w.extra.length})` : ''}`).join(', ') : 'none'}. Trials where cas and plain disagree on a file both ran: ${s.disagreeTrials}. Timeouts: ${s.timeouts}. Unconfirmed (flaky) candidates: ${s.unconfirmed}.`,
      '',
    )
    const to = pr.trials.filter((x) => x.timedOut)
    if (to.length) L.push(`Timed out (killed after the per-process timeout; ran set unknown, served set still checked): ${to.map((x) => `#${x.trial} ${x.kind}/${x.variant} ${x.target}`).join('; ')}.`, '')
    const top = [...pr.trials].sort((a, b) => b.wastedCacheable - a.wastedCacheable).filter((x) => x.wastedCacheable).slice(0, 5)
    if (top.length) L.push(`Most wasted reruns: ${top.map((x) => `#${x.trial} ${x.kind}/${x.variant} ${x.target} (ran ${x.ran}, changed ${x.changedCount})`).join('; ')}.`, '')
    if (s.violationList.length) {
      L.push(`### Violations (${s.violationList.length})`, '')
      for (const v of s.violationList) {
        const tr = pr.trials.find((x) => x.trial === v.trial)
        L.push(`#### ${pr.name} trial ${v.trial} (${v.where}): \`${v.file}\``, '')
        L.push(`Mutation: ${tr.kind}/${tr.variant}: ${tr.description}. Baseline \`${v.baseline}\`, under the mutation \`${v.mutant}\`${v.confirm ? ` (confirm run \`${v.confirm}\`)` : ''}${v.kind ? `, ${v.kind}` : ''}; served from cache.`, '')
        L.push(`Reproduce: \`node bench/mutation.mjs --projects ${pr.name} --seed ${res.seed} --trials ${v.trial + 1} --only-trials ${v.trial}${pr.overlay ? '' : ' --no-overlay'}${res.kinds ? ` --kinds ${res.kinds}` : ''}${res.casArgs?.length ? ` --cas-args='${res.casArgs.join(' ')}'` : ''}${res.casCli !== 'dist/cli.js' ? ` --cas-cli ${res.casCli}` : ''}\`, or by hand at \`${pr.base}\`:`, '')
        L.push('```diff', tr.patch.trimEnd(), '```', '')
        if (v.explain) L.push('`vitest-cas explain` in the mutated tree:', '', '```', v.explain.trimEnd(), '```', '')
      }
    }
  }
  return `${L.join('\n')}\n`
}

function machine() {
  const v = (cmd, a) => {
    try {
      return sh(cmd, a)
    } catch {
      return undefined
    }
  }
  return {
    cpu: os.cpus()[0]?.model,
    cores: os.cpus().length,
    os: process.platform === 'darwin' ? `macOS ${v('sw_vers', ['-productVersion'])}` : `${os.type()} ${os.release()}`,
    node: process.version,
    vitestCasCommit: v('git', ['-C', REPO, 'rev-parse', 'HEAD']),
    vitestCasDirty: !!v('git', ['-C', REPO, 'status', '--porcelain', 'src']),
  }
}

// ---- main -------------------------------------------------------------------------------

if (args.render) {
  const f = path.resolve(args.render)
  writeFileSync(f.replace(/\.json$/, '.md'), markdown(JSON.parse(readFileSync(f, 'utf8'))))
  process.exit(0)
}
if (!existsSync(CAS_CLI)) throw new Error(`${CAS_CLI} missing: run \`pnpm build\` first`)

const started = new Date()
const res = {
  startedAt: started.toISOString(),
  seed: SEED,
  trialsPerProject: TRIALS,
  sharedFraction: SHARED,
  overlay: USE_OVERLAY,
  casCli: path.relative(REPO, CAS_CLI) || CAS_CLI,
  casBuild: buildHash(),
  casArgs: CAS_ARGS,
  kinds: args.kinds,
  machine: machine(),
  projects: [],
}
const outBase = args.out ? path.resolve(args.out) : path.join(HERE, 'results', `mutation-${started.toISOString().slice(0, 10)}`)
mkdirSync(path.dirname(outBase), { recursive: true })
const save = () => {
  res.finishedAt = new Date().toISOString()
  writeFileSync(`${outBase}.json`, `${JSON.stringify(res, null, 2)}\n`)
  writeFileSync(`${outBase}.md`, markdown(res))
}
for (const name of args.projects.split(',')) {
  const pr = await runProject(name)
  pr.summary = summarize(pr)
  res.projects.push(pr)
  save()
  const s = pr.summary
  log(`${name}: ${s.trials} trials, ${s.effective} effective, ${s.changedFiles} changed files, violations ${s.violations}, recall ${pct(s.recall)}, precision ${pct(s.precision)}`)
}
save()
resetAllTrees()
log(`wrote ${outBase}.json and ${outBase}.md`)
const total = res.projects.reduce((s, x) => s + x.summary.violations, 0)
process.exit(total ? 1 : 0)

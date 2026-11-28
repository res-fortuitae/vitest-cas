#!/usr/bin/env node
// End-to-end validation (and timing) of the parallel-worktree story: several git
// worktrees of the same code sharing one local vitest-cas store.
//
//   pnpm build && pnpm bench:worktrees                  # synth-500 (all), synth-2000 (timing subset), remeda (subset)
//   node bench/worktrees.mjs --project synth --size 500 --only S2,C4
//   node bench/worktrees.mjs --project remeda
//   node bench/worktrees.mjs --oracle required          # plain-vitest oracle only where the spec asks for it
//
// Every vitest-cas run is checked against ground truth:
//   synth:  the exact set of test files that executed comes from a side channel: the
//           generated `bench-setup.ts` appends each executing test file to $BENCH_RUNS_LOG
//           (even when its imports fail). It is compared with the set expected from
//           the generator's dependency graph (`<project>.graph.json`), and with Vitest's
//           JSON report and vitest-cas's own "N/M served from cache, running K" line.
//   remeda: executed = Vitest's JSON report. Expected dependents of an edited file come
//           from vitest-cas's records of the warm run (`vitest-cas explain`: the
//           dependency list of each file's hit entry, i.e. what Vitest recorded).
// Oracle: plain `vitest run` in the same worktree state; its per-file pass/fail must equal
// vitest-cas's (files served from cache count as passed), and so must the exit code.
// Exits 1 if any check fails. Writes bench/results/<date>-worktrees.{json,md}.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const WORK = path.join(HERE, '.work', 'worktrees')
const REMEDA = { url: 'https://github.com/remeda/remeda', commit: 'b7d47c0acee6a7ae55f1e2312d275e50a0612e73' }

const SEQ = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12', 'S13', 'S14', 'S15']
const CONC = ['C1', 'C2', 'C3', 'C4', 'C5']
const ALL = [...SEQ, ...CONC]
const SUBSETS = {
  'synth-500': ALL,
  'synth-2000': ['S1', 'S2', 'S3', 'C1', 'C2', 'C3'], // the timing-relevant ones
  remeda: ['S1', 'S2', 'S3', 'S6', 'S7', 'S10', 'C1'],
}
// Steps that must be checked against plain vitest even with --oracle required.
const REQUIRED_ORACLE = new Set(['S2', 'S3', 'S5', 'S9', 'S10', 'S11', 'C4'])

const { values: args } = parseArgs({
  options: {
    project: { type: 'string', default: 'all' }, // synth | remeda | all
    size: { type: 'string' }, // synth size(s), e.g. 500 or 500,2000
    only: { type: 'string' },
    oracle: { type: 'string', default: 'all' }, // all | required
    regen: { type: 'boolean', default: false },
    out: { type: 'string' },
    // validate another vitest-cas build (e.g. a deliberately broken one, as a negative control)
    'cas-cli': { type: 'string' },
  },
})
const CAS_CLI = path.resolve(args['cas-cli'] ?? path.join(REPO, 'dist', 'cli.js'))
if (!existsSync(CAS_CLI)) throw new Error(`${CAS_CLI} missing: run \`pnpm build\` first`)
if (!['all', 'required'].includes(args.oracle)) throw new Error('--oracle all|required')

// ---- helpers ------------------------------------------------------------------------------

const log = (m) => process.stderr.write(`[wt] ${m}\n`)
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...opts }).trim()
const now = () => performance.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sorted = (s) => [...s].sort()
const setEq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))
const union = (...sets) => new Set(sets.flatMap((s) => [...s]))

function baseEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('VITEST_CAS_') || k.startsWith('BENCH_') || ['CI', 'VITEST', 'TEST', 'NODE_OPTIONS'].includes(k)) delete env[k]
  return { ...env, FORCE_COLOR: '0', NO_COLOR: '1', ...extra }
}

const gitEnv = {
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}
const git = (cwd, ...a) => sh('git', ['-c', 'commit.gpgsign=false', ...a], { cwd, env: { ...process.env, ...gitEnv } })

/** Spawns node, resolves { exit, wallMs, stdout, stderr }; `during(child)` runs alongside. */
function runNode(argv, { cwd, env, logFile, during }) {
  return new Promise((resolve, reject) => {
    const t0 = now()
    const child = spawn(process.execPath, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    const duringP = during ? during(child) : Promise.resolve()
    child.on('close', async (code) => {
      const wallMs = now() - t0
      const duringResult = await duringP.catch((e) => ({ error: String(e) }))
      mkdirSync(path.dirname(logFile), { recursive: true })
      writeFileSync(logFile, `$ node ${argv.join(' ')}\n# cwd ${cwd}\n# exit ${code}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`)
      resolve({ exit: code, wallMs, stdout, stderr, duringResult })
    })
  })
}

function parseServed(stderr) {
  const m = /vitest-cas: (\d+)\/(\d+) test files served from cache \(local (\d+), remote (\d+)\), running (\d+)(?:, waiting on (\d+) running elsewhere)?/.exec(stderr)
  if (!m) return undefined
  const r = { hits: +m[1], total: +m[2], ran: +m[5], waiting: +(m[6] ?? 0) }
  const late = /vitest-cas: (\d+)\/(\d+) files run elsewhere were cached, running (\d+)/.exec(stderr)
  if (late) {
    r.hits += +late[1]
    r.ran += +late[3]
    r.waitedHits = +late[1]
  }
  const nc = /not cached: inputs changed during run \((\d+) files?\)/.exec(stderr)
  if (nc) r.changedDuringRun = +nc[1]
  const rec = /vitest-cas: recorded (\d+) passing/.exec(stderr)
  r.recorded = rec ? +rec[1] : 0
  return r
}

/** Per-file status from a Vitest JSON report (paths relative to `cwd`). */
function readReport(file, cwd) {
  const out = new Map()
  if (!existsSync(file)) return out
  const real = realpathSync(cwd)
  const rep = JSON.parse(readFileSync(file, 'utf8'))
  for (const t of rep.testResults ?? []) {
    let rel = path.relative(real, t.name)
    if (rel.startsWith('..')) rel = path.relative(cwd, t.name)
    out.set(rel.split(path.sep).join('/'), t.status === 'passed' ? 'passed' : 'failed')
  }
  return out
}

// ---- projects -------------------------------------------------------------------------------

function vitestBin(cwd) {
  // Not require.resolve: Node caches resolutions per process, and S15 swaps the
  // installed vitest version under the same path.
  const direct = path.join(cwd, 'node_modules', 'vitest')
  if (existsSync(direct)) return path.join(realpathSync(direct), 'vitest.mjs')
  const req = createRequire(path.join(cwd, 'package.json'))
  return path.join(path.dirname(req.resolve('vitest/package.json')), 'vitest.mjs')
}

function synthProject(n) {
  const dir = path.join(WORK, `synth-${n}`)
  const repo = path.join(dir, 'repo')
  const graphFile = `${repo}.graph.json`
  const p = {
    name: `synth-${n}`,
    kind: 'synth',
    dir,
    repo,
    vitestArgs: [],
    hasRunsLog: true,
    setup() {
      if (args.regen || !existsSync(path.join(repo, '.git')) || !existsSync(graphFile)) {
        log(`generating synth-${n} (with runs.log side channel)`)
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dir, { recursive: true })
        sh(process.execPath, [path.join(HERE, 'gen.mjs'), '--files', String(n), '--out', repo, '--runs-log'])
        sh('pnpm', ['install', '--prefer-offline', '--config.confirmModulesPurge=false'], { cwd: repo })
        git(repo, 'init', '-q', '-b', 'main')
        git(repo, 'add', '-A')
        git(repo, 'commit', '-q', '-m', `synthetic project (${n} test files)`)
      }
      p.base = git(repo, 'rev-parse', 'HEAD')
      const graph = JSON.parse(readFileSync(graphFile, 'utf8'))
      p.meta = JSON.parse(readFileSync(`${repo}.meta.json`, 'utf8'))
      p.allTests = new Set(Object.keys(graph.tests))
      // test file -> transitive module set
      const memo = new Map()
      const closure = (mod) => {
        let s = memo.get(mod)
        if (s) return s
        s = new Set([mod])
        memo.set(mod, s)
        for (const d of graph.modules[mod] ?? []) for (const x of closure(d)) s.add(x)
        return s
      }
      p.testDeps = new Map(Object.entries(graph.tests).map(([t, imps]) => [t, union(...imps.map(closure))]))
      p.dependents = (...mods) => new Set([...p.testDeps].filter(([, deps]) => mods.some((m) => deps.has(m))).map(([t]) => t))
      p.dirDependents = (dir) => new Set([...p.testDeps].filter(([, deps]) => [...deps].some((m) => path.posix.dirname(m) === dir)).map(([t]) => t))
      const feats = Object.keys(graph.modules).filter((m) => m.startsWith('src/features/'))
      const closest = (target, exclude) =>
        feats
          .filter((m) => !exclude.includes(m) && !exclude.some((e) => path.posix.dirname(e) === path.posix.dirname(m)))
          .map((m) => [m, p.dependents(m).size])
          .filter(([, c]) => c > 0)
          .sort((a, b) => Math.abs(a[1] - target) - Math.abs(b[1] - target) || (a[0] < b[0] ? -1 : 1))[0][0]
      const leaf = p.meta.leaf.file
      const core = p.meta.coreMid.file
      const del = closest(10, [leaf])
      const brk = closest(15, [leaf, del])
      const other = closest(5, [leaf, del, brk])
      p.files = { leaf, core, del, brk, other, test: sorted(p.allTests)[7], newTestDir: path.posix.dirname(sorted(p.allTests)[0]) }
    },
    worktreeInstall(wt) {
      sh('pnpm', ['install', '--prefer-offline', '--frozen-lockfile'], { cwd: wt })
    },
    cwd: (wt) => wt,
    configFile: 'vitest.config.ts',
    lockfile: 'pnpm-lock.yaml',
  }
  return p
}

function remedaProject() {
  const dir = path.join(WORK, 'remeda')
  const repo = path.join(HERE, '.work', 'remeda') // shared with bench/run.mjs
  const p = {
    name: 'remeda',
    kind: 'remeda',
    dir,
    repo,
    vitestArgs: ['--project', 'runtime', '--project', 'prop'],
    hasRunsLog: false,
    setup() {
      if (!existsSync(path.join(repo, '.git'))) {
        log('cloning remeda')
        sh('git', ['clone', '-q', REMEDA.url, repo])
      }
      sh('git', ['checkout', '-q', '--detach', REMEDA.commit], { cwd: repo })
      if (!existsSync(path.join(repo, 'node_modules', 'vitest'))) p.worktreeInstall(repo)
      p.base = REMEDA.commit
      p.meta = { url: REMEDA.url, commit: REMEDA.commit }
      p.files = {
        leaf: 'src/capitalize.ts', // own test + the 6 test files importing the `remeda` barrel
        core: 'src/internal/purryByArity.ts', // imported by ~70 modules
        brk: 'src/capitalize.ts',
        test: 'src/capitalize.test.ts',
      }
      // allTests / testDeps are filled from `vitest-cas explain` after the first warm run.
    },
    worktreeInstall(wt) {
      sh('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '-w', 'packages/remeda', '--include-workspace-root'], { cwd: wt })
    },
    cwd: (wt) => path.join(wt, 'packages/remeda'),
    configFile: 'vitest.config.ts',
    lockfile: '../../package-lock.json',
  }
  p.dependents = (...mods) => new Set([...p.testDeps].filter(([, deps]) => mods.some((m) => deps.has(m))).map(([t]) => t))
  return p
}

// ---- the harness ----------------------------------------------------------------------------

const rows = []
let failures = 0

async function benchProject(p) {
  p.setup()
  const store = path.join(p.dir, 'store')
  const logs = path.join(p.dir, 'logs')
  const reports = path.join(p.dir, 'reports')
  rmSync(store, { recursive: true, force: true })
  rmSync(logs, { recursive: true, force: true })
  rmSync(reports, { recursive: true, force: true })
  let seq = 0

  const wts = []
  const worktree = (k) => {
    if (wts[k]) return wts[k]
    const wt = path.join(p.dir, `wt${k}`)
    if (!existsSync(path.join(wt, '.git'))) {
      rmSync(wt, { recursive: true, force: true })
      sh('git', ['worktree', 'prune'], { cwd: p.repo })
      sh('git', ['worktree', 'add', '-q', '--detach', wt, p.base], { cwd: p.repo })
    }
    const t0 = now()
    if (!existsSync(path.join(p.cwd(wt), 'node_modules')) && !existsSync(path.join(wt, 'node_modules'))) p.worktreeInstall(wt)
    wts[k] = { k, name: `WT${k}`, dir: wt, cwd: p.cwd(wt), runsLog: path.join(p.dir, `runs-wt${k}.log`), installMs: now() - t0 }
    reset(wts[k])
    return wts[k]
  }
  /**
   * One discarded plain run per worktree before anything is timed: the first process
   * from a new path pays Node/Vite first-run costs (see BENCHMARKS.md), which would
   * otherwise land on whichever scenario happens to run there first.
   */
  const warmUp = async (w) => {
    if (w.warmedUp) return
    w.warmedUp = true
    await plain(w, { label: 'warmup' })
  }
  /** Back to the base commit, no local changes, no untracked files (ignored files kept). */
  const reset = (w) => {
    git(w.dir, 'checkout', '-q', '--force', '--detach', p.base)
    git(w.dir, 'clean', '-fdq')
    try {
      git(w.dir, 'branch', '-D', `diverged-wt${w.k}`)
    } catch {}
  }
  const file = (w, rel) => path.join(w.cwd, rel)
  const read = (w, rel) => readFileSync(file(w, rel), 'utf8')
  const write = (w, rel, s) => writeFileSync(file(w, rel), s)
  const appendEdit = (w, rel, tag) => write(w, rel, read(w, rel) + `\n// bench edit ${tag}\n`)
  const breakFile = (w, rel, tag) => write(w, rel, read(w, rel) + `\nthrow new Error('bench: broken (${tag})')\n`)

  const executedOf = (w, report) => {
    if (!p.hasRunsLog) return { set: new Set(report.keys()), dupes: [] }
    const lines = existsSync(w.runsLog) ? readFileSync(w.runsLog, 'utf8').split('\n').filter(Boolean) : []
    const set = new Set(lines)
    const dupes = lines.filter((l, i) => lines.indexOf(l) !== i)
    return { set, dupes, lines }
  }

  /** One `vitest-cas run` in worktree `w`. */
  // json: Vitest's JSON report gives per-file pass/fail. A report-writing reporter makes
  // vitest-cas run everything in one batch instead of waiting on other processes'
  // leases, so the dedupe scenarios use `dot` (ground truth: runs.log + exit code).
  const cas = async (w, { extra = [], env = {}, during, label = 'cas', json = true } = {}) => {
    const id = `${String(++seq).padStart(3, '0')}-${w.name}-${label}`
    const reportFile = path.join(reports, `${id}.json`)
    rmSync(w.runsLog, { force: true })
    // Without a report: synth uses runs.log; remeda parses the (terminal-only) verbose reporter.
    const reporter = json ? ['--reporter=json', `--outputFile=${reportFile}`] : [p.hasRunsLog ? '--reporter=dot' : '--reporter=verbose']
    const r = await runNode([CAS_CLI, 'run', ...extra, ...p.vitestArgs, ...reporter], {
      cwd: w.cwd,
      env: baseEnv({ VITEST_CAS_DIR: store, VITEST_CAS_TIMING: '1', BENCH_RUNS_LOG: w.runsLog, ...env }),
      logFile: path.join(logs, `${id}.log`),
      during,
    })
    const report = json ? readReport(reportFile, w.cwd) : new Map()
    const ex = json || p.hasRunsLog ? executedOf(w, report) : { set: verboseFiles(r.stdout), dupes: [] }
    return { kind: 'cas', wt: w.name, id, ...r, report, noReport: !json, executed: ex.set, dupes: ex.dupes, served: parseServed(r.stderr) }
  }
  /** Plain `vitest run` (the project's own Vitest) in worktree `w`. */
  const plain = async (w, { env = {}, label = 'plain' } = {}) => {
    const id = `${String(++seq).padStart(3, '0')}-${w.name}-${label}`
    const reportFile = path.join(reports, `${id}.json`)
    rmSync(w.runsLog, { force: true })
    const r = await runNode([vitestBin(w.cwd), 'run', ...p.vitestArgs, '--reporter=json', `--outputFile=${reportFile}`], {
      cwd: w.cwd,
      env: baseEnv({ BENCH_RUNS_LOG: w.runsLog, ...env }),
      logFile: path.join(logs, `${id}.log`),
    })
    const report = readReport(reportFile, w.cwd)
    return { kind: 'plain', wt: w.name, id, ...r, report, executed: executedOf(w, report).set }
  }

  /**
   * Records one checked step. `expect.executed` is the exact set that must execute,
   * `expect.failed` the exact set that must fail (default: none), `expect.exit` the exit code.
   */
  const step = (scenario, name, run, expect, { oracle, extraChecks = [], plainRef } = {}) => {
    const checks = []
    const add = (what, ok, detail = '') => checks.push({ what, ok, detail })
    const exp = expect.executed
    const act = run.executed
    const missing = sorted(exp).filter((f) => !act.has(f))
    const extra = sorted(act).filter((f) => !exp.has(f))
    add('executed set', missing.length === 0 && extra.length === 0, missing.length || extra.length ? `missing ${missing.length} [${missing.slice(0, 5).join(', ')}], extra ${extra.length} [${extra.slice(0, 5).join(', ')}]` : '')
    if (run.dupes?.length) add('no file executed twice', false, run.dupes.slice(0, 5).join(', '))
    add('exit code', run.exit === expect.exit, `expected ${expect.exit}, got ${run.exit}`)
    const failed = new Set([...run.report].filter(([, s]) => s === 'failed').map(([f]) => f))
    const expFailed = expect.failed ?? new Set()
    if (run.noReport) {
      // Without a report, exit 0 means no executed file failed.
      if (expFailed.size) add('failed set', false, 'needs the JSON report')
    } else add('failed set', setEq(failed, expFailed), `expected ${expFailed.size} failing, got ${failed.size}`)
    if (p.hasRunsLog && !run.noReport) {
      // Vitest's own report must list exactly the files the side channel saw.
      const rep = new Set(run.report.keys())
      add('JSON report = runs.log', setEq(rep, act), `report ${rep.size}, runs.log ${act.size}`)
    }
    if (run.served) {
      add('"served" line consistent', run.served.ran === act.size && run.served.hits + run.served.ran === run.served.total, `hits ${run.served.hits} + ran ${run.served.ran} / ${run.served.total}, executed ${act.size}`)
    } else add('"served" line present', false)
    for (const c of extraChecks) add(c.what, c.ok, c.detail ?? '')
    if (oracle) {
      // Plain vitest in the same state: same pass/fail per file (hits count as passed), same exit code.
      const all = new Set(oracle.report.keys())
      const allOk = !p.allTests || setEq(all, p.allTests)
      const mism = []
      for (const f of all) {
        const casStatus = run.report.get(f) ?? (act.has(f) ? (run.noReport && run.exit === 0 ? 'passed' : 'failed') : 'passed')
        if (casStatus !== oracle.report.get(f)) mism.push(`${f}: cas ${casStatus}, plain ${oracle.report.get(f)}`)
      }
      add('oracle: plain vitest agrees per file', allOk && mism.length === 0, allOk ? mism.slice(0, 5).join('; ') : `plain ran ${all.size} files, expected ${p.allTests.size}`)
      add('oracle: same exit code', oracle.exit === run.exit, `plain ${oracle.exit}, cas ${run.exit}`)
    }
    const ok = checks.every((c) => c.ok)
    if (!ok) failures++
    const ref = oracle ?? plainRef
    const row = {
      project: p.name,
      scenario,
      step: name,
      wt: run.wt,
      expectedExecuted: exp.size,
      actualExecuted: act.size,
      expectedExit: expect.exit,
      exit: run.exit,
      casMs: run.wallMs,
      plainMs: ref?.wallMs,
      speedup: ref ? ref.wallMs / run.wallMs : undefined,
      oracle: !!oracle,
      ok,
      checks,
      served: run.served,
      log: run.id,
    }
    rows.push(row)
    const bad = checks.filter((c) => !c.ok)
    log(`${ok ? 'PASS' : 'FAIL'} ${p.name} ${scenario} ${name} [${run.wt}] executed ${act.size}/${exp.size} exit ${run.exit}` + (bad.length ? ` -- ${bad.map((c) => `${c.what}: ${c.detail}`).join(' | ')}` : ''))
    return row
  }
  const wantOracle = (scenario) => args.oracle === 'all' || REQUIRED_ORACLE.has(scenario)
  /** cas run + (optional) plain oracle in the same state + checks. */
  const checked = async (scenario, name, w, expect, opts = {}) => {
    const run = await cas(w, opts)
    const oracle = (opts.oracle ?? wantOracle(scenario)) ? await plain(w, { env: opts.env }) : undefined
    step(scenario, name, run, expect, { oracle, extraChecks: opts.extraChecks?.(run) ?? [], plainRef: opts.plainRef ?? plainRef() })
    return run
  }
  const none = new Set()
  const exec = (set) => ({ executed: set, exit: 0 })

  const WT1 = worktree(1)
  const WT2 = worktree(2)
  await warmUp(WT1)
  await warmUp(WT2)
  const resetAll = () => wts.filter(Boolean).forEach(reset)
  let fullPlainMs // plain `vitest run` wall time, base state (reference for steps without an oracle)
  const plainRef = () => (fullPlainMs ? { wallMs: fullPlainMs } : undefined)

  /** Store warm for the base commit (unchecked unless S1 ran). Fills remeda's dependency map. */
  let warm = false
  const ensureWarm = async () => {
    if (warm) return
    resetAll()
    const r = await cas(WT1, { label: 'prime' })
    if (r.exit !== 0) throw new Error(`priming run failed (${r.id})`)
    await afterWarm()
  }
  const afterWarm = async () => {
    warm = true
    if (!fullPlainMs) fullPlainMs = (await plain(WT1, { label: 'plain-ref' })).wallMs
    if (p.kind === 'remeda' && !p.testDeps) {
      const r = await runNode([CAS_CLI, 'explain', 'src', ...p.vitestArgs], {
        cwd: WT1.cwd,
        env: baseEnv({ VITEST_CAS_DIR: store }),
        logFile: path.join(logs, 'explain.log'),
      })
      p.testDeps = parseExplain(r.stdout)
      p.allTests = new Set(p.testDeps.keys())
      log(`remeda: ${p.allTests.size} test files, dependency lists from vitest-cas explain`)
    }
  }

  const want = (s) => selected.includes(s)
  const selected = args.only ? args.only.split(',').filter((s) => SUBSETS[p.name].includes(s) || p.name.startsWith('synth')) : SUBSETS[p.name]
  log(`${p.name}: ${selected.join(' ')}`)

  // ---------------- sequential ----------------
  if (want('S1')) {
    resetAll()
    rmSync(store, { recursive: true, force: true })
    const cold = await cas(WT1, { label: 'cold' })
    await afterWarm() // remeda: the test file set is known from the records only now
    step('S1', 'WT1 cold run', cold, exec(p.allTests), { plainRef: plainRef() })
    await checked('S1', 'WT2 run (same commit, shared store)', WT2, exec(none))
  }

  const S2_6 = ['S2', 'S3', 'S4', 'S5', 'S6'].filter(want)
  if (S2_6.length) {
    await ensureWarm()
    resetAll()
    const { leaf, core } = p.files
    const leafDeps = p.dependents(leaf)
    const coreDeps = p.dependents(core)
    // S2..S6 build on each other: run the chain up to the last selected step.
    const last = Math.max(...S2_6.map((s) => Number(s.slice(1))))
    appendEdit(WT2, leaf, 'S2')
    await checked('S2', `WT2 edits leaf ${leaf}`, WT2, exec(leafDeps))
    await checked('S2', 'WT1 run (unedited)', WT1, exec(none))
    if (last >= 3) {
      appendEdit(WT2, core, 'S3')
      await checked('S3', `WT2 edits core ${core} (${coreDeps.size} dependents)`, WT2, exec(coreDeps))
    }
    if (last >= 4) {
      write(WT1, leaf, read(WT2, leaf))
      if (last >= 3) write(WT1, core, read(WT2, core))
      await checked('S4', 'WT1 applies the identical edits', WT1, exec(none))
    }
    if (last >= 5) {
      appendEdit(WT1, core, 'S5-different')
      await checked('S5', 'WT1 applies a different edit to the core file', WT1, exec(coreDeps))
      git(WT1.dir, 'checkout', '-q', '--', '.')
    }
    if (last >= 6) {
      git(WT2.dir, 'checkout', '-q', '--', '.')
      await checked('S6', 'WT2 reverts its edits', WT2, exec(none))
      await checked('S6', 'WT1 (reverted) run', WT1, exec(none))
    }
    resetAll()
  }

  if (want('S7')) {
    await ensureWarm()
    resetAll()
    appendEdit(WT2, p.files.test, 'S7')
    await checked('S7', `WT2 edits test file ${p.files.test}`, WT2, exec(new Set([p.files.test])))
    await checked('S7', 'WT2 re-run', WT2, exec(none))
    reset(WT2)
    await checked('S7', 'WT2 reverted', WT2, exec(none))
  }

  if (want('S8') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const newTest = `${p.files.newTestDir}/t_new.test.ts`
    const imp = path.posix.relative(p.files.newTestDir, p.files.leaf.replace(/\.ts$/, ''))
    const fn = p.files.leaf.replace(/^src\//, '').replace(/\.ts$/, '').replace(/[^a-zA-Z0-9]/g, '_')
    write(WT2, newTest, `import { expect, it } from 'vitest'\nimport { ${fn} } from '${imp.startsWith('.') ? imp : `./${imp}`}'\n\nit('new test', () => {\n  expect(${fn}(1)).toBeGreaterThanOrEqual(0)\n})\n`)
    await checked('S8', `WT2 adds test file ${newTest}`, WT2, exec(new Set([newTest])), { oracle: false })
    await checked('S8', 'WT2 re-run', WT2, exec(none), { oracle: false })
    unlinkSync(file(WT2, newTest))
    await checked('S8', 'WT2 removes the new test file', WT2, exec(none))
    // A new, unimported source file next to used modules.
    const dir = path.posix.dirname(p.files.leaf)
    const dirDeps = p.dirDependents(dir)
    await checked('S8', 'WT2 prime --no-cas-strict-dirs (all run)', WT2, exec(p.allTests), { extra: ['--no-cas-strict-dirs'], oracle: false })
    write(WT2, `${dir}/bench_extra.ts`, 'export const benchExtra = 1\n')
    await checked('S8', `WT2 adds ${dir}/bench_extra.ts, strict dirs: dependents of ${dir}/ rerun`, WT2, exec(dirDeps))
    await checked('S8', 'same, --no-cas-strict-dirs: nothing reruns', WT2, exec(none), { extra: ['--no-cas-strict-dirs'], oracle: false })
    unlinkSync(file(WT2, `${dir}/bench_extra.ts`))
    await checked('S8', 'WT2 removes it: all hits', WT2, exec(none), { oracle: false })
    resetAll()
  }

  if (want('S9') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const m = p.files.del
    const deps = p.dependents(m)
    const dirDeps = p.dirDependents(path.posix.dirname(m))
    unlinkSync(file(WT2, m))
    // strict dirs: the directory listing changed, so every dependent of that directory
    // reruns; only the dependents of the deleted module fail.
    await checked('S9', `WT2 deletes ${m} (${deps.size} dependents, ${dirDeps.size} of its dir)`, WT2, { executed: dirDeps, failed: deps, exit: 1 })
    await checked('S9', 'WT2 re-run: failures were not cached', WT2, { executed: deps, failed: deps, exit: 1 }, { oracle: false })
    await checked('S9', 'WT1 unaffected', WT1, exec(none), { oracle: false })
    reset(WT2)
    await checked('S9', 'WT2 restores the file', WT2, exec(none), { oracle: false })
  }

  if (want('S10')) {
    await ensureWarm()
    resetAll()
    const m = p.files.brk
    const deps = p.dependents(m)
    breakFile(WT2, m, 'S10')
    await checked('S10', `WT2 breaks ${m} (${deps.size} dependents)`, WT2, { executed: deps, failed: deps, exit: 1 })
    await checked('S10', 'WT2 re-run: still executed (never cached)', WT2, { executed: deps, failed: deps, exit: 1 }, { oracle: false })
    await checked('S10', 'WT1 still all hits', WT1, exec(none), { oracle: false })
    reset(WT2)
    await checked('S10', 'WT2 reverted', WT2, exec(none), { oracle: false })
  }

  if (want('S11') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const a = p.files.leaf
    const b = p.files.other
    const branch = `diverged-wt${WT2.k}`
    git(WT2.dir, 'checkout', '-q', '-b', branch)
    appendEdit(WT2, a, 'S11')
    appendEdit(WT2, b, 'S11')
    git(WT2.dir, 'commit', '-q', '-am', 'diverge: change 2 files')
    await checked('S11', `WT2 on a diverged branch (${a}, ${b})`, WT2, exec(p.dependents(a, b)))
    git(WT2.dir, 'checkout', '-q', '--detach', p.base)
    await checked('S11', 'WT2 back on the base commit', WT2, exec(none))
    await checked('S11', 'WT1 run', WT1, exec(none), { oracle: false })
    resetAll()
  }

  if (want('S12') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    write(WT2, p.configFile, read(WT2, p.configFile).replace("include: ['test/**/*.test.ts'],", "include: ['test/**/*.test.ts'],\n    testTimeout: 7000,"))
    await checked('S12', 'WT2 changes vitest.config.ts', WT2, exec(p.allTests))
    await checked('S12', 'WT1 still all hits', WT1, exec(none), { oracle: false })
    reset(WT2)
    await checked('S12', 'WT2 reverted', WT2, exec(none), { oracle: false })
  }

  if (want('S13') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    // Per-package lockfile keys (default): a change outside every lock entry reruns nothing.
    const WHOLE = ['--cas-lockfile', 'whole']
    await checked('S13', 'WT1 --cas-lockfile=whole, base lockfile (separate key space: all run)', WT1, exec(p.allTests), { extra: WHOLE, oracle: false })
    write(WT2, p.lockfile, read(WT2, p.lockfile) + '\n# bench: lockfile change\n')
    await checked('S13', 'WT2 adds a comment to the lockfile (no lock entry changes): all hits', WT2, exec(none), { oracle: false })
    await checked('S13', 'same lockfile, --cas-lockfile=whole: everything reruns', WT2, exec(p.allTests), { extra: WHOLE, oracle: false })
    await checked('S13', 'WT1 still all hits', WT1, exec(none), { oracle: false })
    reset(WT2)
    await checked('S13', 'WT2 reverted', WT2, exec(none), { oracle: false })
    await checked('S13', 'WT2 reverted, --cas-lockfile=whole: all hits', WT2, exec(none), { extra: WHOLE, oracle: false })
  }

  if (want('S14') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const env = (v) => ({ VITEST_CAS_ENV: 'BENCH_FLAG', BENCH_FLAG: v })
    await checked('S14', 'WT1 with VITEST_CAS_ENV=BENCH_FLAG, BENCH_FLAG=a (new key: all run)', WT1, exec(p.allTests), { env: env('a'), oracle: false })
    await checked('S14', 'WT2 with BENCH_FLAG=b: full miss', WT2, exec(p.allTests), { env: env('b'), oracle: false })
    await checked('S14', 'WT2 with BENCH_FLAG=a: all hits', WT2, exec(none), { env: env('a'), oracle: false })
    await checked('S14', 'WT2 with BENCH_FLAG unlisted: base results hit', WT2, exec(none), { oracle: false })
  }

  // Real dependency bumps (pnpm install): only the tests loading the bumped package rerun.
  if (want('S15') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const DEPS = { ms: '2.1.2', 'left-pad': '1.2.0' }
    const msTests = new Set(sorted(p.allTests).filter((t) => t.startsWith(`${p.files.newTestDir}/`)))
    const pnpmInstall = (w, frozen) => sh('pnpm', ['install', '--prefer-offline', frozen ? '--frozen-lockfile' : '--no-frozen-lockfile', '--config.confirmModulesPurge=false'], { cwd: w.dir })
    const setDep = (w, name, ver) => {
      const pj = JSON.parse(read(w, 'package.json'))
      if (pj.dependencies?.[name]) pj.dependencies[name] = ver
      else pj.devDependencies[name] = ver
      write(w, 'package.json', JSON.stringify(pj, null, 2) + '\n')
      pnpmInstall(w, false)
    }
    if (!p.depsBase) {
      // A commit on top of the base: package.json gains `ms` (imported by the test files of
      // one directory) and `left-pad` (imported by nothing).
      const pj = JSON.parse(read(WT2, 'package.json'))
      pj.dependencies = { ...DEPS }
      write(WT2, 'package.json', JSON.stringify(pj, null, 2) + '\n')
      for (const t of msTests) write(WT2, t, read(WT2, t) + `\nimport ms from 'ms'\nit('uses ms', () => {\n  expect(ms('1s')).toBe(1000)\n})\n`)
      pnpmInstall(WT2, false)
      git(WT2.dir, 'add', '-A')
      git(WT2.dir, 'commit', '-q', '-m', 'bench: add ms and left-pad')
      p.depsBase = git(WT2.dir, 'rev-parse', 'HEAD')
    }
    const toDeps = (w) => {
      git(w.dir, 'checkout', '-q', '--force', '--detach', p.depsBase)
      git(w.dir, 'clean', '-fdq')
      pnpmInstall(w, true)
    }
    toDeps(WT1)
    toDeps(WT2)
    await checked('S15', 'WT1 on a commit adding ms + left-pad to package.json (dependencies added: everything reruns)', WT1, exec(p.allTests), { oracle: false })
    await checked('S15', 'WT2 on the same commit: all hits', WT2, exec(none), { oracle: false })
    const lockHas = (w, s) => [{ what: `lockfile has ${s}`, ok: read(w, p.lockfile).includes(s) }]
    setDep(WT2, 'left-pad', '1.3.0')
    await checked('S15', 'WT2 bumps left-pad 1.2.0 -> 1.3.0 (imported by no test): all hits', WT2, exec(none), { extraChecks: () => lockHas(WT2, 'left-pad@1.3.0') })
    toDeps(WT2)
    setDep(WT2, 'ms', '2.1.3')
    await checked('S15', `WT2 bumps ms 2.1.2 -> 2.1.3: exactly the ${msTests.size} test files importing it rerun`, WT2, exec(msTests), { extraChecks: () => lockHas(WT2, 'ms@2.1.3') })
    await checked('S15', 'WT1 (still ms 2.1.2): all hits', WT1, exec(none), { oracle: false })
    toDeps(WT2)
    setDep(WT2, 'vitest', '5.1.1')
    await checked('S15', 'WT2 bumps vitest 5.1.2 -> 5.1.1: everything reruns', WT2, exec(p.allTests), { extraChecks: () => lockHas(WT2, 'vitest@5.1.1') })
    toDeps(WT2)
    await checked('S15', 'WT2 back on the deps commit: all hits', WT2, exec(none), { oracle: false })
    resetAll()
    for (const w of [WT1, WT2]) pnpmInstall(w, true)
  }

  // ---------------- concurrent ----------------
  /** Runs vitest-cas cold in all `ws` at once; checks each file ran exactly once in total. */
  const concurrentCold = async (scenario, ws) => {
    if (!p.allTests) await ensureWarm() // remeda: learn the test file set first
    ws.forEach(reset)
    rmSync(store, { recursive: true, force: true })
    warm = false
    const t0 = now()
    const runs = await Promise.all(ws.map((w) => cas(w, { label: 'cold', json: false })))
    const wallMs = now() - t0
    const t1 = now()
    const plains = await Promise.all(ws.map((w) => plain(w, { label: 'plain-parallel' })))
    const plainMs = now() - t1
    const counts = new Map()
    for (const r of runs) for (const f of r.executed) counts.set(f, (counts.get(f) ?? 0) + 1)
    const all = p.allTests
    const twice = [...counts].filter(([, c]) => c > 1).map(([f]) => f)
    const never = sorted(all).filter((f) => !counts.has(f))
    const split = runs.map((r) => r.executed.size).join('/')
    const checks = [
      { what: 'each file executed exactly once in total', ok: twice.length === 0 && never.length === 0 && [...counts.keys()].every((f) => all.has(f)), detail: `twice ${twice.length}, never ${never.length}` },
      { what: 'all exit 0', ok: runs.every((r) => r.exit === 0), detail: runs.map((r) => r.exit).join('/') },
      { what: 'plain runs pass', ok: plains.every((r) => r.exit === 0), detail: plains.map((r) => r.exit).join('/') },
      ...runs.map((r) => ({ what: `${r.wt}: "served" line consistent`, ok: !!r.served && r.served.ran === r.executed.size && r.served.hits + r.served.ran === r.served.total, detail: JSON.stringify(r.served) })),
      ...runs.map((r) => ({ what: `${r.wt}: no file twice`, ok: !r.dupes?.length, detail: r.dupes?.slice(0, 3).join(', ') })),
    ]
    const ok = checks.every((c) => c.ok)
    if (!ok) failures++
    rows.push({
      project: p.name,
      scenario,
      step: `${ws.length} worktrees cold at once (split ${split})`,
      wt: ws.map((w) => w.name).join('+'),
      expectedExecuted: all.size,
      actualExecuted: [...counts.values()].reduce((a, b) => a + b, 0),
      expectedExit: 0,
      exit: Math.max(...runs.map((r) => r.exit)),
      casMs: wallMs,
      plainMs,
      speedup: plainMs / wallMs,
      plainLabel: `${ws.length} plain runs in parallel`,
      ok,
      checks,
      split,
      log: runs.map((r) => r.id).join(','),
    })
    log(`${ok ? 'PASS' : 'FAIL'} ${p.name} ${scenario} split ${split} wall ${(wallMs / 1000).toFixed(2)}s vs plain ${(plainMs / 1000).toFixed(2)}s` + (ok ? '' : ` -- ${checks.filter((c) => !c.ok).map((c) => `${c.what}: ${c.detail}`).join(' | ')}`))
    await afterWarm()
  }

  if (want('C1')) await concurrentCold('C1', [WT1, WT2])
  if (want('C2')) {
    for (const k of [3, 4]) await warmUp(worktree(k))
    await concurrentCold('C2', [WT1, WT2, wts[3], wts[4]])
  }

  if (want('C3')) {
    await ensureWarm()
    resetAll()
    const core = p.files.core
    const deps = p.dependents(core)
    appendEdit(WT2, core, 'C3')
    const t0 = now()
    const dot = { json: false }
    const [r1, r2] = await Promise.all([cas(WT1, { label: 'warm', ...dot }), cas(WT2, { label: 'edited', ...dot })])
    const wallMs = now() - t0
    const [o1, o2] = wantOracle('C3') ? await Promise.all([plain(WT1), plain(WT2)]) : []
    step('C3', 'WT1 warm run, concurrently with WT2', r1, exec(none), { oracle: o1, plainRef: plainRef() })
    step('C3', `WT2 edited ${core}, concurrently with WT1`, r2, exec(deps), { oracle: o2, plainRef: plainRef() })
    rows[rows.length - 1].note = `both done in ${(wallMs / 1000).toFixed(2)}s`
    resetAll()
  }

  if (want('C4')) {
    await ensureWarm()
    resetAll()
    const core = p.files.core
    const deps = p.dependents(core)
    appendEdit(WT1, core, 'C4-wt1')
    appendEdit(WT2, core, 'C4-wt2')
    // Same manifest keys, different contents. Leases are per content key, so neither
    // process waits on the other: both run their own files at once.
    const dot = { json: false }
    const t0 = now()
    const [r1, r2] = await Promise.all([cas(WT1, { label: 'edit-a', ...dot }), cas(WT2, { label: 'edit-b', ...dot })])
    const bothMs = now() - t0
    const [o1, o2] = await Promise.all([plain(WT1), plain(WT2)])
    const noWait = (r) => [{ what: 'did not wait on the other worktree (per-content leases)', ok: r.served?.waiting === 0 && !/files run elsewhere were cached/.test(r.stderr), detail: `waiting ${r.served?.waiting}` }]
    step('C4', `WT1 edit A of ${core}, concurrently`, r1, exec(deps), { oracle: o1, extraChecks: noWait(r1) })
    step('C4', `WT2 edit B of ${core}, concurrently`, r2, exec(deps), { oracle: o2, extraChecks: noWait(r2) })
    rows[rows.length - 1].note = `both done in ${(bothMs / 1000).toFixed(2)}s`
    await checked('C4', 'WT1 re-run alone (edit A)', WT1, exec(none), { oracle: false })
    await checked('C4', 'WT2 re-run alone (edit B)', WT2, exec(none), { oracle: false })
    if (p.hasRunsLog) {
      // Same race with --reporter=json: one complete report per process (regression test 14).
      appendEdit(WT1, core, 'C4-json-wt1')
      appendEdit(WT2, core, 'C4-json-wt2')
      const [j1, j2] = await Promise.all([cas(WT1, { label: 'json-a' }), cas(WT2, { label: 'json-b' })])
      for (const [w, j] of [['WT1', j1], ['WT2', j2]]) {
        step('C4', `${w} again with --reporter=json (complete report)`, j, exec(deps), {
          plainRef: plainRef(),
          extraChecks: [{ what: 'single Vitest run (no second batch)', ok: !/files run elsewhere were cached/.test(j.stderr), detail: '' }],
        })
      }
    }
    resetAll()
  }

  if (want('C5') && p.kind === 'synth') {
    await ensureWarm()
    resetAll()
    const core = p.files.core
    const deps = p.dependents(core)
    appendEdit(WT2, core, 'C5')
    const content = read(WT2, core)
    // Mid-run: once test files are executing, rewrite the dependency (same bytes, new mtime).
    const during = async (child) => {
      const t0 = now()
      while (child.exitCode === null && now() - t0 < 60_000) {
        if (existsSync(WT2.runsLog) && readFileSync(WT2.runsLog, 'utf8').length > 0) {
          await sleep(50)
          write(WT2, core, content)
          return { rewroteAtMs: now() - t0, stillRunning: child.exitCode === null }
        }
        await sleep(10)
      }
      return { rewroteAtMs: undefined }
    }
    await checked('C5', `WT2 run; ${core} rewritten while it runs`, WT2, exec(deps), {
      during,
      oracle: false,
      extraChecks: (r) => [
        { what: 'edit landed during the run', ok: !!r.duringResult?.stillRunning, detail: JSON.stringify(r.duringResult) },
        { what: 'dependents not cached ("inputs changed during run")', ok: r.served?.changedDuringRun === deps.size, detail: `reported ${r.served?.changedDuringRun}, expected ${deps.size}` },
      ],
    })
    await checked('C5', 'WT2 next run: those files execute again', WT2, exec(deps), { oracle: false })
    await checked('C5', 'WT2 run after that: all hits', WT2, exec(none), { oracle: false })
    resetAll()
  }

  return { name: p.name, meta: p.meta, files: p.files, base: p.base, fullPlainMs, worktreeInstallMs: wts.filter(Boolean).map((w) => w.installMs) }
}

/** Test files the verbose reporter printed results for (`✓ |project| file > test`). */
function verboseFiles(stdout) {
  const out = new Set()
  for (const m of stdout.matchAll(/^ +[✓×↓] (?:\|[^|]+\| )?(\S+) /gm)) out.add(m[1])
  return out
}

/** `vitest-cas explain` output -> test file -> dependency set of its hit entry. */
function parseExplain(stdout) {
  const out = new Map()
  let file
  let inHit = false
  for (const line of stdout.split('\n')) {
    const head = /^(?:\|[^|]*\| )?(\S+) \(pool /.exec(line)
    if (head) {
      file = head[1]
      out.set(file, new Set())
      inHit = false
      continue
    }
    const entry = /^ {2}\[\d+\] content key [0-9a-f]+: (HIT|miss)/.exec(line)
    if (entry) {
      inHit = entry[1] === 'HIT' && out.get(file).size === 0
      continue
    }
    if (inHit && /^ {6}\S/.test(line) && !/ tests, \d+ms, by /.test(line)) out.get(file).add(line.trim())
  }
  return out
}

// ---- report -----------------------------------------------------------------------------------

const fmtS = (ms) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(2)}s`)
function markdown(res) {
  const lines = []
  for (const proj of res.projects) {
    const pr = res.rows.filter((r) => r.project === proj.name)
    const pass = pr.filter((r) => r.ok).length
    lines.push(`### ${proj.name}: ${pass}/${pr.length} steps passed`, '')
    lines.push('| | scenario | step | expected run | actual run | exit (exp/act) | vitest-cas | plain vitest | speedup | oracle |')
    lines.push('|---|---|---|---:|---:|:---:|---:|---:|---:|:---:|')
    for (const r of pr) {
      lines.push(
        `| ${r.ok ? 'PASS' : '**FAIL**'} | ${r.scenario} | ${r.step.replace(/\|/g, '\\|')} [${r.wt}] | ${r.expectedExecuted} | ${r.actualExecuted} | ${r.expectedExit}/${r.exit} | ${fmtS(r.casMs)} | ${fmtS(r.plainMs)}${r.plainLabel ? '¹' : ''} | ${r.speedup ? `${r.speedup.toFixed(1)}×` : '–'} | ${r.oracle ? 'yes' : ''} |`,
      )
    }
    lines.push(
      '',
      '"plain vitest": the oracle run in the same state when the step has one, otherwise a plain run of the base commit.',
      '¹ the same number of plain `vitest run`s started at the same moment in the same worktrees (total wall).',
    )
    const failed = pr.filter((r) => !r.ok)
    for (const r of failed) lines.push('', `FAIL ${r.scenario} ${r.step}: ${r.checks.filter((c) => !c.ok).map((c) => `${c.what} (${c.detail})`).join('; ')}`)
    lines.push('')
  }
  return lines.join('\n')
}

// ---- main -------------------------------------------------------------------------------------

const projects = []
if (args.project === 'all' || args.project === 'synth') {
  const sizes = args.size ? args.size.split(',').map(Number) : args.project === 'synth' ? [500] : [500, 2000]
  for (const n of sizes) projects.push(synthProject(n))
}
if (args.project === 'all' || args.project === 'remeda') projects.push(remedaProject())
if (!projects.length) throw new Error('--project synth|remeda|all')
for (const p of projects) SUBSETS[p.name] ??= ALL

const started = new Date()
const results = {
  startedAt: started.toISOString(),
  machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, ramBytes: os.totalmem(), node: process.version, platform: `${process.platform} ${os.release()}` },
  args,
  projects: [],
  rows,
}
const outBase = args.out ? path.resolve(args.out) : path.join(HERE, 'results', `${started.toISOString().slice(0, 10)}-worktrees`)
mkdirSync(path.dirname(outBase), { recursive: true })
const save = () => {
  results.finishedAt = new Date().toISOString()
  results.failures = failures
  writeFileSync(`${outBase}.json`, JSON.stringify(results, null, 2) + '\n')
  writeFileSync(`${outBase}.md`, markdown(results))
}
for (const p of projects) {
  try {
    results.projects.push(await benchProject(p))
  } catch (err) {
    failures++
    rows.push({ project: p.name, scenario: '-', step: `harness error: ${err.message}`, wt: '-', expectedExecuted: 0, actualExecuted: 0, expectedExit: 0, exit: -1, ok: false, checks: [{ what: 'harness', ok: false, detail: err.stack }] })
    results.projects.push({ name: p.name, error: String(err.stack) })
    log(`ERROR ${p.name}: ${err.stack}`)
  }
  save()
}
save()
process.stdout.write(markdown(results) + '\n')
log(`${rows.length - rows.filter((r) => !r.ok).length}/${rows.length} steps passed; wrote ${outBase}.json and ${outBase}.md`)
process.exit(failures ? 1 : 0)

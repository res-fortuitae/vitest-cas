#!/usr/bin/env node
// Runs INSIDE a bench machine container (see bench/machines/run.mjs). One JSON result
// on stdout per invocation; the host driver parses it.
//
//   node /opt/bench/agent.mjs setup <base64 json {project, dir}>
//   node /opt/bench/agent.mjs run   <base64 json {cwd, mode, env, extra, reporter, id}>
// (`run` also works on the host, for the darwin check.)
//
// `run` times the process from inside the container (no `docker exec` overhead in the
// numbers), and collects the ground truth: the runs.log side channel written by the
// generated bench-setup.ts (every test file that executed) and Vitest's JSON report.

import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const [cmd, arg] = process.argv.slice(2)
const opts = arg ? JSON.parse(Buffer.from(arg, 'base64').toString('utf8')) : {}
const SEED = '/opt/seed'
const gitEnv = {
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}
const sh = (c, a, o = {}) => execFileSync(c, a, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...o }).trim()
const out = (v) => process.stdout.write(JSON.stringify(v) + '\n')

/** A clean env: nothing from the image that could enter a key, plus the run's own vars. */
function cleanEnv(extra) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME ?? '/root', FORCE_COLOR: '0', NO_COLOR: '1' }
  return { ...env, ...extra }
}

if (cmd === 'setup') {
  const t0 = performance.now()
  const { project, dir } = opts
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(path.dirname(dir), { recursive: true })
  cpSync(path.join(SEED, 'projects', project), dir, { recursive: true })
  // Native binaries for linux-arm64 come from this install, from the shared lockfile.
  sh('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })
  // vitest-cas: the same packed tarball on every machine, unpacked into node_modules
  // (not in the lockfile, so it does not change the lockfile part of the key).
  const pkg = path.join(dir, 'node_modules', 'vitest-cas')
  mkdirSync(pkg, { recursive: true })
  sh('tar', ['xzf', path.join(SEED, 'vitest-cas.tgz'), '-C', pkg, '--strip-components=1'])
  const git = (...a) => sh('git', ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, env: { ...process.env, ...gitEnv } })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', `${project}`)
  out({
    dir,
    realDir: realpathSync(dir),
    head: git('rev-parse', 'HEAD'),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    hostname: os.hostname(),
    vitest: JSON.parse(readFileSync(path.join(dir, 'node_modules/vitest/package.json'), 'utf8')).version,
    lockfileSha: sh('sha256sum', [path.join(dir, 'package-lock.json')]).split(' ')[0],
    installMs: performance.now() - t0,
  })
} else if (cmd === 'run') {
  const { cwd, mode, env = {}, extra = [], reporter = 'json', id } = opts
  const tmp = os.tmpdir()
  const runsLog = path.join(tmp, `runs-${id}.log`)
  const reportFile = path.join(tmp, `report-${id}.json`)
  rmSync(runsLog, { force: true })
  rmSync(reportFile, { force: true })
  const bin = mode === 'plain' ? path.join(cwd, 'node_modules/vitest/vitest.mjs') : path.join(cwd, 'node_modules/vitest-cas/dist/cli.js')
  const rep = reporter === 'json' ? ['--reporter=json', `--outputFile=${reportFile}`] : [`--reporter=${reporter}`]
  const argv = [bin, 'run', ...extra, ...rep]
  const t0 = performance.now()
  const child = spawn(process.execPath, argv, { cwd, env: cleanEnv({ BENCH_RUNS_LOG: runsLog, ...env }), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  child.on('close', (code, signal) => {
    const wallMs = performance.now() - t0
    const lines = existsSync(runsLog) ? readFileSync(runsLog, 'utf8').split('\n').filter(Boolean) : []
    const report = {}
    let numPassedTests
    let numFailedTests
    if (existsSync(reportFile)) {
      const real = realpathSync(cwd)
      const r = JSON.parse(readFileSync(reportFile, 'utf8'))
      numPassedTests = r.numPassedTests
      numFailedTests = r.numFailedTests
      for (const t of r.testResults ?? []) {
        const rel = path.relative(real, t.name).split(path.sep).join('/')
        report[rel] = {
          status: t.status === 'passed' ? 'passed' : 'failed',
          passed: (t.assertionResults ?? []).filter((a) => a.status === 'passed').length,
        }
      }
    }
    const logDir = path.join(tmp, 'bench-logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(path.join(logDir, `${id}.log`), `$ node ${argv.join(' ')}\n# cwd ${cwd}\n# exit ${code}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`)
    out({ exit: code ?? (signal ? 128 : -1), signal, wallMs, executed: lines, report, numPassedTests, numFailedTests, stderr, stdoutTail: stdout.slice(-4000) })
  })
} else {
  process.stderr.write(`agent: unknown command ${cmd}\n`)
  process.exit(2)
}

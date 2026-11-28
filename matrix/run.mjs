#!/usr/bin/env node
// Runs the e2e + runner + regression + smoke suites with each matrix env's Vitest in the
// fixtures (VITEST_CAS_MATRIX_ENV). The outer runner stays the repo's own Vitest.
// Usage: node matrix/run.mjs [--only v4.1-vite8[,...]] [--suite smoke|all] [-- <extra vitest args>]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ENVS_DIR, selectCombos } from './combos.mjs'

const REPO = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
const dashdash = argv.indexOf('--')
const own = dashdash === -1 ? argv : argv.slice(0, dashdash)
const extra = dashdash === -1 ? [] : argv.slice(dashdash + 1)
const suiteArg = own.find((a) => a.startsWith('--suite='))?.slice(8) ?? (own.includes('--suite') ? own[own.indexOf('--suite') + 1] : 'all')
const SUITES = {
  smoke: ['test/matrix.smoke.test.ts'],
  all: ['test/matrix.smoke.test.ts', 'test/symlink-root.test.ts', 'test/runner.test.ts', 'test/regressions.test.ts', 'test/e2e.worktrees.test.ts', 'test/e2e.remote.test.ts', 'test/lockfile.packages.test.ts', 'test/e2e.remote-features.test.ts'],
}
const files = SUITES[suiteArg]
if (!files) throw new Error(`unknown --suite ${suiteArg} (smoke|all)`)
const combos = selectCombos(own)

const build = spawnSync('pnpm', ['build'], { cwd: REPO, stdio: 'inherit' })
if (build.status !== 0) process.exit(build.status ?? 1)

const outDir = join(REPO, 'matrix', 'envs', '.results')
mkdirSync(outDir, { recursive: true })
const rows = []
for (const c of combos) {
  const env = join(ENVS_DIR, c.name)
  if (!existsSync(join(env, 'node_modules', 'vitest'))) {
    rows.push({ name: c.name, status: 'NOT SET UP', detail: 'run pnpm test:matrix:setup' })
    continue
  }
  process.stdout.write(`\n== ${c.name} (vitest ${c.vitest}, vite ${c.vite})\n`)
  const json = join(outDir, `${c.name}.json`)
  rmSync(json, { force: true })
  const r = spawnSync(
    'pnpm',
    ['exec', 'vitest', 'run', '--config', 'vitest.config.ts', '--reporter=dot', '--reporter=json', `--outputFile.json=${json}`, ...files, ...extra],
    { cwd: REPO, stdio: 'inherit', env: { ...process.env, VITEST_CAS_MATRIX_ENV: env } },
  )
  rows.push({ name: c.name, status: r.status === 0 ? 'PASS' : 'FAIL', ...summarize(json) })
}

function summarize(json) {
  try {
    const data = JSON.parse(readFileSync(json, 'utf8'))
    // First failure in suite order (smoke first), not the report's file order.
    const rank = (name) => { const i = files.findIndex((f) => name.endsWith(f)); return i === -1 ? files.length : i }
    data.testResults.sort((a, b) => rank(a.name) - rank(b.name))
    const failed = data.testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === 'failed').map((a) => ({ file: f.name, a })))
    const first = failed[0]
    const fileErr = data.testResults.find((f) => f.status === 'failed' && f.message)?.message
    const msg = first ? `${first.a.fullName}: ${first.a.failureMessages?.[0] ?? ''}` : (fileErr ?? '')
    return {
      counts: `${data.numPassedTests}/${data.numTotalTests} passed, ${data.numFailedTests} failed, ${data.numPendingTests} skipped`,
      detail: msg.replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter(Boolean).slice(0, 2).join(' | ').slice(0, 300),
    }
  } catch {
    return { detail: 'no json report' }
  }
}

process.stdout.write('\n== matrix results\n')
for (const r of rows) process.stdout.write(`${r.name.padEnd(12)} ${r.status.padEnd(10)} ${r.counts ?? ''}\n${r.detail ? `             ${r.detail}\n` : ''}`)
writeFileSync(join(outDir, 'summary.json'), JSON.stringify(rows, null, 2))
process.exitCode = rows.every((r) => r.status === 'PASS') ? 0 : 1

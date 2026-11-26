#!/usr/bin/env node
// Creates matrix/envs/<name>/ (package.json + pnpm-workspace.yaml) and runs `pnpm install` in each.
// Usage: node matrix/setup.mjs [--only v4.1-vite8[,...]]
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENVS_DIR, selectCombos } from './combos.mjs'

const combos = selectCombos(process.argv.slice(2))
let failed = 0
for (const c of combos) {
  const dir = join(ENVS_DIR, c.name)
  mkdirSync(dir, { recursive: true })
  const pkg = {
    name: `vitest-cas-matrix-${c.name}`,
    private: true,
    type: 'module',
    devDependencies: { vitest: c.vitest, vite: c.vite, '@types/node': '^24.0.0' },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  // Own workspace root (never picks up the repo), vite forced via overrides.
  writeFileSync(
    join(dir, 'pnpm-workspace.yaml'),
    `overrides:\n  vite: ${c.vite}\nallowBuilds:\n  esbuild: true\n`,
  )
  process.stdout.write(`\n== ${c.name}: vitest@${c.vitest} vite@${c.vite}\n`)
  try {
    execFileSync('pnpm', ['install', '--prefer-offline', '--reporter=append-only'], { cwd: dir, stdio: 'inherit' })
    const v = (p) => JSON.parse(execFileSync(process.execPath, ['-p', `JSON.stringify(require('${p}/package.json').version)`], { cwd: dir, encoding: 'utf8' }))
    process.stdout.write(`   installed vite ${v('vite')}\n`)
  } catch (e) {
    failed++
    process.stderr.write(`   install failed for ${c.name}: ${e.message}\n`)
  }
}
process.exitCode = failed ? 1 : 0

#!/usr/bin/env node
// Generates a deterministic synthetic Vitest project for benchmarking vitest-cas.
//
//   node bench/gen.mjs --files 500 --out bench/.work/synth-500 [--work-ms 20] [--seed 1]
//
// Layout (all paths relative to --out):
//   src/core/c<i>.ts          ~10% of the modules; imported widely (Zipf-biased choice)
//   src/features/f<g>/m<j>.ts feature modules; each imports 1–3 core modules and 0–2
//                             earlier modules of its own group (the graph is a DAG)
//   test/f<g>/t<j>.test.ts    one test file per feature module; imports its own module
//                             plus 4–19 others (same group, other groups, core), i.e.
//                             5–20 direct imports. Each file has 3–5 cheap tests and one
//                             test that burns --work-ms of CPU.
//   vitest.config.ts, package.json (vitest pinned), .gitignore
//   bench-setup.ts            only with --runs-log: a setup file that appends the running
//                             test file's root-relative path to $BENCH_RUNS_LOG (if set),
//                             also when the test file fails to import. Ground truth for
//                             "which files executed" in bench/worktrees.mjs.
//
// Also writes `<out>.graph.json`: every module's and test file's direct imports
// (root-relative paths), from which exact dependent sets are computed.
//
// Writes `<out>.meta.json` next to the project (not inside it, so the project's
// directory listings stay identical to what is committed) with the leaf and core
// modules the benchmark edits (a leaf, the most depended-on core module and a core
// module reaching ~40% of the test files) and how many test files depend on each.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    files: { type: 'string', default: '100' },
    out: { type: 'string' },
    'work-ms': { type: 'string', default: '20' },
    seed: { type: 'string', default: '1' },
    'vitest-version': { type: 'string', default: '5.1.2' },
    'group-size': { type: 'string', default: '20' },
    'runs-log': { type: 'boolean', default: false },
  },
})

const N = Number(values.files)
const WORK_MS = Number(values['work-ms'])
const GROUP = Number(values['group-size'])
if (!values.out) throw new Error('--out is required')
const out = path.resolve(values.out)

// mulberry32: small, fast, deterministic.
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = rng(Number(values.seed))
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)) // inclusive
/** Zipf-ish index in [0, n): low indices are far more popular. */
const zipf = (n) => Math.min(n - 1, Math.floor(n * rand() ** 2.5))

const nCore = Math.max(2, Math.round(N * 0.1))
const nFeat = N // one feature module per test file
const groups = Math.ceil(nFeat / GROUP)

/** module id -> { file, imports: module ids } */
const modules = new Map()
const coreId = (i) => `core/c${i}`
const featId = (k) => `features/f${Math.floor(k / GROUP)}/m${k % GROUP}`

for (let i = 0; i < nCore; i++) {
  // core modules import a couple of lower-numbered core modules (utility layering)
  const imports = new Set()
  if (i > 0) for (let n = int(0, 2); n > 0; n--) imports.add(coreId(zipf(i)))
  modules.set(coreId(i), { imports: [...imports] })
}
for (let k = 0; k < nFeat; k++) {
  const imports = new Set()
  for (let n = int(1, 3); n > 0; n--) imports.add(coreId(zipf(nCore)))
  const inGroup = k % GROUP
  for (let n = inGroup ? int(0, 2) : 0; n > 0; n--) imports.add(featId(k - inGroup + int(0, inGroup - 1)))
  modules.set(featId(k), { imports: [...imports] })
}

/** test index -> direct imports */
const tests = []
for (let k = 0; k < nFeat; k++) {
  const imports = new Set([featId(k)])
  const want = int(5, 20)
  const g = Math.floor(k / GROUP)
  while (imports.size < want) {
    const r = rand()
    if (r < 0.4) {
      const lo = g * GROUP
      const hi = Math.min(nFeat, lo + GROUP) - 1
      imports.add(featId(int(lo, hi)))
    } else if (r < 0.7) imports.add(featId(int(0, nFeat - 1)))
    else imports.add(coreId(zipf(nCore)))
  }
  tests.push({ group: g, idx: k % GROUP, imports: [...imports] })
}

// ---- write files ----------------------------------------------------------------
rmSync(out, { recursive: true, force: true })
const write = (rel, content) => {
  const abs = path.join(out, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}
const ident = (id) => id.replace(/[^a-zA-Z0-9]/g, '_')
const relImport = (fromFile, id) => {
  let r = path.posix.relative(path.posix.dirname(fromFile), `src/${id}`)
  if (!r.startsWith('.')) r = `./${r}`
  return r // extensionless, as in most TS codebases
}

for (const [id, m] of modules) {
  const file = `src/${id}.ts`
  const name = ident(id)
  const lines = m.imports.map((d) => `import { ${ident(d)} } from '${relImport(file, d)}'`)
  const seed = (Math.floor(rand() * 1e9) >>> 0) | 1
  const deps = m.imports.map((d) => `${ident(d)}(x)`).join(' ^ ')
  lines.push(
    '',
    `/** ${id}: deterministic integer mixer. */`,
    `export function ${name}(x: number): number {`,
    `  let h = Math.imul(x ^ ${seed}, 0x9e3779b1) >>> 0`,
    deps ? `  h = (h ^ ${deps}) >>> 0` : '',
    `  return (h ^ (h >>> 13)) >>> 0`,
    `}`,
    '',
    `export const ${name}_label = ${JSON.stringify(id)}`,
    '',
  )
  write(file, lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n'))
}

for (const t of tests) {
  const file = `test/f${t.group}/t${t.idx}.test.ts`
  const names = t.imports.map(ident)
  const nCheap = int(3, 5)
  const lines = [
    `import { describe, expect, it } from 'vitest'`,
    ...t.imports.map((d) => `import { ${ident(d)}, ${ident(d)}_label } from '${relImport(file, d)}'`),
    '',
    `const fns = [${names.join(', ')}]`,
    `const labels = [${names.map((n) => `${n}_label`).join(', ')}]`,
    '',
    `describe('${file}', () => {`,
  ]
  for (let i = 0; i < nCheap; i++) {
    const x = int(1, 1e6)
    lines.push(
      `  it('cheap ${i}', () => {`,
      `    const a = fns.map((f) => f(${x}))`,
      `    expect(a.map((f, i) => fns[i]!(${x}))).toEqual(a.map((v) => v))`,
      `    expect(a.every((v) => Number.isInteger(v) && v >= 0)).toBe(true)`,
      `  })`,
    )
  }
  lines.push(
    `  it('labels', () => {`,
    `    expect(new Set(labels).size).toBe(${t.imports.length})`,
    `  })`,
    `  it('work', () => {`,
    `    // Burn ~WORK_MS of CPU through the imported functions.`,
    `    const until = performance.now() + ${WORK_MS}`,
    `    let acc = 1`,
    `    let n = 0`,
    `    while (performance.now() < until) {`,
    `      for (let i = 0; i < 256; i++) acc = fns[(acc + i) % fns.length]!(acc + i)`,
    `      n++`,
    `    }`,
    `    expect(n).toBeGreaterThan(0)`,
    `    expect(acc).toBeGreaterThanOrEqual(0)`,
    `  })`,
    `})`,
    '',
  )
  write(file, lines.join('\n'))
}

const setupLine = values['runs-log'] ? `\n    setupFiles: ['./bench-setup.ts'],` : ''
write(
  'vitest.config.ts',
  `import { defineConfig } from 'vitest/config'\n\nexport default defineConfig({\n  test: {\n    include: ['test/**/*.test.ts'],${setupLine}\n  },\n})\n`,
)
if (values['runs-log']) {
  write(
    'bench-setup.ts',
    `// Benchmark side channel: records every test file that executes (bench/worktrees.mjs).
import { appendFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

const log = process.env.BENCH_RUNS_LOG
const testPath = expect.getState().testPath
if (log && testPath) {
  const root = fileURLToPath(new URL('.', import.meta.url))
  appendFileSync(log, relative(root, testPath).split('\\\\').join('/') + '\\n')
}
`,
  )
}
write(
  'package.json',
  JSON.stringify(
    {
      name: `synth-${N}`,
      private: true,
      type: 'module',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: values['vitest-version'] },
    },
    null,
    2,
  ) + '\n',
)
write('.gitignore', 'node_modules\n')

// ---- meta: dependents of each module (transitively) -------------------------------
const dependents = new Map([...modules.keys()].map((id) => [id, new Set()]))
const closure = (id, seen = new Set()) => {
  if (seen.has(id)) return seen
  seen.add(id)
  for (const d of modules.get(id).imports) closure(d, seen)
  return seen
}
tests.forEach((t, i) => {
  const all = new Set()
  for (const d of t.imports) closure(d, all)
  for (const d of all) dependents.get(d).add(i)
})
const count = (id) => dependents.get(id).size
const feats = [...modules.keys()].filter((id) => id.startsWith('features/'))
const imported = new Set([...modules.values()].flatMap((m) => m.imports))
// Leaf: a feature module no other module imports, with the fewest dependent test files.
const leaf = feats.filter((id) => !imported.has(id) && count(id) > 0).sort((a, b) => count(a) - count(b) || (a < b ? -1 : 1))[0]
const cores = [...modules.keys()].filter((id) => id.startsWith('core/'))
// Hub: the most widely depended-on core module (usually reaches ~every test file).
const core = [...cores].sort((a, b) => count(b) - count(a) || (a < b ? -1 : 1))[0]
// Mid: the core module whose fan-out is closest to 40% of the test files.
const dist = (id) => Math.abs(count(id) - 0.4 * N)
const coreMid = [...cores].sort((a, b) => dist(a) - dist(b) || (a < b ? -1 : 1))[0]
const directImports = tests.map((t) => t.imports.length)
const transitive = tests.map((t) => {
  const s = new Set()
  for (const d of t.imports) closure(d, s)
  return s.size
})
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length
const meta = {
  files: N,
  workMs: WORK_MS,
  seed: Number(values.seed),
  modules: modules.size,
  coreModules: nCore,
  featureModules: nFeat,
  groups,
  avgDirectImports: Number(avg(directImports).toFixed(2)),
  avgTransitiveModules: Number(avg(transitive).toFixed(2)),
  leaf: { file: `src/${leaf}.ts`, dependentTests: count(leaf) },
  core: { file: `src/${core}.ts`, dependentTests: count(core) },
  coreMid: { file: `src/${coreMid}.ts`, dependentTests: count(coreMid) },
}
writeFileSync(`${out}.meta.json`, JSON.stringify(meta, null, 2) + '\n')
const graph = {
  modules: Object.fromEntries([...modules].map(([id, m]) => [`src/${id}.ts`, m.imports.map((d) => `src/${d}.ts`)])),
  tests: Object.fromEntries(tests.map((t) => [`test/f${t.group}/t${t.idx}.test.ts`, t.imports.map((d) => `src/${d}.ts`)])),
}
writeFileSync(`${out}.graph.json`, JSON.stringify(graph) + '\n')
process.stdout.write(JSON.stringify(meta) + '\n')

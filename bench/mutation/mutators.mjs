// Mutation operators for bench/mutation.mjs. Each operator looks at the clean checkout
// (tracked files only) and returns a mutation: a list of file writes relative to the
// Vitest root, plus a description. Nothing here knows the dependency graph: whether a
// mutation changes any test file's result is decided by running plain Vitest.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** Relative weights; a kind with no applicable target in a project is left out. */
export const KIND_WEIGHTS = {
  throw: 24, // append a top-level `throw` to a source module
  semantic: 22, // change a constant, operator or return value
  'export-rename': 5, // rename an exported declaration (importers break)
  comment: 6, // append a comment (equivalent mutant: measures wasted reruns)
  'shadow-js': 6, // add foo.js next to foo.ts (shadows extensionless / .js imports)
  'new-file': 3, // add an unrelated module to a source directory
  tsconfig: 6, // corrupt it, drop `paths`, change `jsx`, add compiler options
  'package-json': 4, // `type`, `imports`, `version`, corrupt
  json: 5, // JSON fixture: change a value, corrupt it, reformat it
  asset: 4, // raw text / CSS asset: change it
  'glob-new-file': 4, // add a file to a directory read by import.meta.glob
  dts: 2, // change a .d.ts (type-only: results never change)
  setup: 2, // a setup file: throw, or a harmless global
  'env-file': 1, // add a .env file (harmless, but part of every key)
  'vitest-config': 2, // throw in the config, or a harmless comment
}

const TEST_RE = /(?:^|\/)__tests__\/|[._-](?:test|spec|test-d|test-prop|bench)\.[cm]?[jt]sx?$/
const MODULE_RE = /\.[cm]?[jt]sx?$/
const DTS_RE = /\.d\.[cm]?ts$/
const ASSET_RE = /\.(?:css|txt|svg|html|md)$/

const under = (roots, f) => roots.some((r) => r === '.' || f === r || f.startsWith(`${r}/`))

/** Mutation targets of a project, from its tracked files (paths relative to the Vitest root). */
export function targets(project, files, cwd) {
  const inSrc = files.filter((f) => under(project.srcRoots, f) && !f.includes('node_modules/'))
  const modules = inSrc.filter((f) => MODULE_RE.test(f) && !DTS_RE.test(f) && !TEST_RE.test(f))
  const globDirs = new Set()
  for (const f of inSrc.filter((x) => MODULE_RE.test(x))) {
    const src = readFileSync(path.join(cwd, f), 'utf8')
    for (const m of src.matchAll(/import\.meta\.glob(?:<[^>]*>)?\(\s*['"](\.{1,2}\/[^'"]*)['"]/g)) {
      const dir = path.posix.dirname(path.posix.join(path.posix.dirname(f), m[1]))
      if (!dir.includes('*') && files.some((x) => path.posix.dirname(x) === dir)) globDirs.add(dir)
    }
  }
  const top = files.filter((f) => !f.includes('/'))
  return {
    modules,
    dts: inSrc.filter((f) => DTS_RE.test(f)),
    json: inSrc.filter((f) => f.endsWith('.json') && !/(?:^|\/)(?:package|tsconfig[^/]*|jsconfig)\.json$/.test(f)),
    assets: inSrc.filter((f) => ASSET_RE.test(f)),
    globDirs: [...globDirs].sort(),
    tsconfigs: files.filter((f) => /(?:^|\/)tsconfig[^/]*\.json$/.test(f) && (top.includes(f) || under(project.srcRoots, f))),
    packageJson: files.includes('package.json') ? ['package.json'] : [],
    setupFiles: project.setupFiles.filter((f) => files.includes(f)),
    vitestConfigs: top.filter((f) => /^vite(?:st)?\.config\.[cm]?[jt]s$/.test(f)),
    srcDirs: [...new Set(modules.map((f) => path.posix.dirname(f)))].sort(),
  }
}

function weightedPick(rng, entries) {
  const total = entries.reduce((s, [, w]) => s + w, 0)
  let x = rng() * total
  for (const [k, w] of entries) if ((x -= w) < 0) return k
  return entries[entries.length - 1][0]
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)]

const available = (t) => ({
  throw: t.modules.length,
  semantic: t.modules.length,
  'export-rename': t.modules.length,
  comment: t.modules.length,
  'shadow-js': t.modules.filter((f) => /\.tsx?$/.test(f)).length,
  'new-file': t.srcDirs.length,
  tsconfig: t.tsconfigs.length,
  'package-json': t.packageJson.length,
  json: t.json.length,
  asset: t.assets.length,
  'glob-new-file': t.globDirs.length,
  dts: t.dts.length,
  setup: t.setupFiles.length,
  'env-file': 1,
  'vitest-config': t.vitestConfigs.length,
})

/** Kinds and weights that apply to these targets. */
export function kindTable(t) {
  const av = available(t)
  return Object.entries(KIND_WEIGHTS).filter(([k]) => av[k] > 0)
}

/**
 * A random mutation. `ctx`: { rng, cwd, files (tracked, relative to cwd), t (targets), id, kinds? }.
 * Returns { kind, variant, target, description, ops: [{ rel, content }] }.
 */
export function makeMutation(ctx) {
  const table = kindTable(ctx.t).filter(([k]) => !ctx.kinds || ctx.kinds.has(k))
  if (!table.length) throw new Error(`none of the kinds ${[...ctx.kinds].join(', ')} applies`)
  for (let attempt = 0; attempt < 50; attempt++) {
    const kind = weightedPick(ctx.rng, table)
    const m = OPS[kind](ctx)
    if (m) return { kind, ...m }
  }
  throw new Error('no applicable mutation found in 50 attempts')
}

const read = (ctx, rel) => readFileSync(path.join(ctx.cwd, rel), 'utf8')
const isTs = (f) => /\.[cm]?tsx?$/.test(f)
const tracked = (ctx, rel) => ctx.files.includes(rel) || existsSync(path.join(ctx.cwd, rel))

/** Lines that are comments, imports or re-exports are never mutated semantically. */
function codeLines(src) {
  const lines = src.split('\n')
  const out = []
  let inBlock = false
  lines.forEach((line, i) => {
    const t = line.trim()
    if (inBlock) {
      if (t.includes('*/')) inBlock = false
      return
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true
      return
    }
    if (!t || t.startsWith('//') || t.startsWith('*')) return
    if (/^(?:import|export\s+(?:\*|\{[^}]*\})\s+from)\b/.test(t) || /\bfrom\s+['"]/.test(t) || /\brequire\(/.test(t)) return
    out.push(i)
  })
  return { lines, idx: out }
}

const balanced = (s) => {
  let n = 0
  for (const c of s) {
    if ('([{'.includes(c)) n++
    else if (')]}'.includes(c)) n--
    if (n < 0) return false
  }
  return n === 0
}

/** All single-site semantic edits of a module: [{ line, col, from, to, op }]. */
function semanticSites(src, ts) {
  const { lines, idx } = codeLines(src)
  const sites = []
  const add = (i, m, to, op) => sites.push({ line: i, col: m.index, from: m[0], to, op })
  for (const i of idx) {
    const line = lines[i]
    // strip trailing `// ...` comments for the matchers below (rough, but only ever narrows)
    const code = line.replace(/\s\/\/.*$/, '')
    for (const m of code.matchAll(/(?<![\w$.'"`])(\d+)(?![\w.'"`])/g)) add(i, m, String(Number(m[1]) + 1), 'number+1')
    for (const m of code.matchAll(/\b(true|false)\b/g)) add(i, m, m[1] === 'true' ? 'false' : 'true', 'bool-flip')
    for (const m of code.matchAll(/ (===|!==) /g)) add(i, m, m[1] === '===' ? ' !== ' : ' === ', 'eq-flip')
    for (const m of code.matchAll(/ (<=|>=|<|>) /g)) add(i, m, ` ${{ '<': '<=', '<=': '<', '>': '>=', '>=': '>' }[m[1]]} `, 'boundary')
    for (const m of code.matchAll(/ (&&|\|\|) /g)) add(i, m, m[1] === '&&' ? ' || ' : ' && ', 'logic-flip')
    for (const m of code.matchAll(/ ([+-]) (?!=)/g)) add(i, m, m[1] === '+' ? ' - ' : ' + ', 'arith-flip')
    for (const m of code.matchAll(/'([A-Za-z][^'\\\n]{0,40})'|"([A-Za-z][^"\\\n]{0,40})"/g)) {
      const q = m[0][0]
      add(i, m, `${q}${m[1] ?? m[2]}_mutant${q}`, 'string')
    }
    const r = /\breturn ([^;\n]+?);?\s*$/.exec(code)
    if (r && balanced(r[1]) && !/[,({[=+\-*/?:&|]$/.test(r[1].trim()) && r[1].trim() !== 'undefined') {
      add(i, r, ts ? 'return undefined as any;' : 'return undefined;', 'return-undefined')
    }
  }
  return { lines, sites }
}

const OPS = {
  throw(ctx) {
    const rel = pick(ctx.rng, ctx.t.modules)
    return {
      variant: 'append-throw',
      target: rel,
      description: `append a top-level throw to ${rel}`,
      ops: [{ rel, content: `${read(ctx, rel)}\nthrow new Error('vitest-cas mutant ${ctx.id}')\n` }],
    }
  },
  semantic(ctx) {
    const rel = pick(ctx.rng, ctx.t.modules)
    const src = read(ctx, rel)
    const { lines, sites } = semanticSites(src, isTs(rel))
    if (!sites.length) return undefined
    const s = pick(ctx.rng, sites)
    const line = lines[s.line]
    lines[s.line] = line.slice(0, s.col) + s.to + line.slice(s.col + s.from.length)
    return {
      variant: s.op,
      target: rel,
      description: `${rel}:${s.line + 1}: ${s.op}: ${JSON.stringify(s.from.trim())} -> ${JSON.stringify(s.to.trim())}`,
      ops: [{ rel, content: lines.join('\n') }],
    }
  },
  'export-rename'(ctx) {
    const rel = pick(ctx.rng, ctx.t.modules)
    const src = read(ctx, rel)
    const decls = [...src.matchAll(/^export (?:default )?(?:async )?(?:function\*?|const|let|class) ([A-Za-z_$][\w$]*)/gm)]
    if (!decls.length) return undefined
    const m = pick(ctx.rng, decls)
    const at = m.index + m[0].length
    return {
      variant: 'rename',
      target: rel,
      description: `rename export ${m[1]} -> ${m[1]}__mutant in ${rel}`,
      ops: [{ rel, content: `${src.slice(0, at)}__mutant${src.slice(at)}` }],
    }
  },
  comment(ctx) {
    const rel = pick(ctx.rng, ctx.t.modules)
    return {
      variant: 'append-comment',
      target: rel,
      description: `append a comment to ${rel} (equivalent mutant)`,
      ops: [{ rel, content: `${read(ctx, rel)}\n// vitest-cas mutant ${ctx.id}: comment only\n` }],
    }
  },
  'shadow-js'(ctx) {
    const rel = pick(ctx.rng, ctx.t.modules.filter((f) => /\.tsx?$/.test(f)))
    const base = rel.replace(/\.tsx?$/, '')
    const isIndex = path.posix.basename(base) === 'index' && path.posix.dirname(rel) !== '.'
    const useDir = isIndex && ctx.rng() < 0.5
    const shadow = useDir ? `${path.posix.dirname(rel)}.js` : `${base}.js`
    if (tracked(ctx, shadow)) return undefined
    return {
      variant: useDir ? 'dir-shadow' : 'sibling-shadow',
      target: shadow,
      description: `add ${shadow} (throws), shadowing ${useDir ? `the directory ${path.posix.dirname(rel)}/` : rel} for extensionless or .js imports`,
      ops: [{ rel: shadow, content: `throw new Error('vitest-cas mutant ${ctx.id}: ${shadow} shadows ${rel}')\n` }],
    }
  },
  'new-file'(ctx) {
    const dir = pick(ctx.rng, ctx.t.srcDirs)
    const rel = `${dir === '.' ? '' : `${dir}/`}mutant_${ctx.id.replace(/\W/g, '_')}.ts`
    return {
      variant: 'unrelated-module',
      target: rel,
      description: `add an unrelated module ${rel}`,
      ops: [{ rel, content: 'export const mutant = 1\n' }],
    }
  },
  tsconfig(ctx) {
    const rel = pick(ctx.rng, ctx.t.tsconfigs)
    const src = read(ctx, rel)
    const variants = [['corrupt', `${src}\n}{ "mutant": \n`]]
    if (/"paths"\s*:/.test(src)) variants.push(['drop-paths', src.replace(/"paths"(\s*:)/, '"paths_mutant"$1')])
    if (/"jsx"\s*:\s*"react-jsx"/.test(src)) variants.push(['jsx-preserve', src.replace(/"jsx"(\s*:\s*)"react-jsx"/, '"jsx"$1"preserve"')])
    if (/"compilerOptions"\s*:\s*\{/.test(src)) {
      variants.push([
        'add-options',
        src.replace(/"compilerOptions"(\s*:\s*)\{/, '"compilerOptions"$1{ "useDefineForClassFields": false, "experimentalDecorators": true,'),
      ])
    }
    if (/"verbatimModuleSyntax"\s*:\s*true/.test(src)) variants.push(['verbatim-off', src.replace(/"verbatimModuleSyntax"(\s*:\s*)true/, '"verbatimModuleSyntax"$1false')])
    const [variant, content] = pick(ctx.rng, variants)
    return { variant, target: rel, description: `${rel}: ${variant}`, ops: [{ rel, content }] }
  },
  'package-json'(ctx) {
    const rel = 'package.json'
    const src = read(ctx, rel)
    const variants = [['corrupt', src.replace(/\}\s*$/, '')]]
    if (/"type"\s*:\s*"module"/.test(src)) variants.push(['type-commonjs', src.replace(/"type"(\s*:\s*)"module"/, '"type"$1"commonjs"')])
    else variants.push(['type-module', src.replace(/^\{/, '{\n  "type": "module",')])
    if (!/"imports"\s*:/.test(src)) variants.push(['add-imports', src.replace(/^\{/, '{\n  "imports": { "#vitest-cas-mutant": "./mutant.js" },')])
    if (/"version"\s*:\s*"[^"]*"/.test(src)) variants.push(['version', src.replace(/"version"(\s*:\s*)"[^"]*"/, '"version"$1"0.0.0-mutant"')])
    const [variant, content] = pick(ctx.rng, variants)
    return { variant, target: rel, description: `${rel}: ${variant}`, ops: [{ rel, content }] }
  },
  json(ctx) {
    const rel = pick(ctx.rng, ctx.t.json)
    const src = read(ctx, rel)
    const variants = [['corrupt', src.replace(/\}\s*$/, '')]]
    if (/:\s*-?\d/.test(src)) variants.push(['number+1', src.replace(/(:\s*)(-?\d+)/, (_, a, n) => `${a}${Number(n) + 1}`)])
    if (/:\s*"/.test(src)) variants.push(['string', src.replace(/(:\s*)"([^"]*)"/, '$1"$2_mutant"')])
    try {
      variants.push(['reformat', `${JSON.stringify(JSON.parse(src), null, 4)}\n`])
    } catch {}
    const [variant, content] = pick(ctx.rng, variants)
    return { variant, target: rel, description: `${rel}: ${variant}${variant === 'reformat' ? ' (equivalent)' : ''}`, ops: [{ rel, content }] }
  },
  asset(ctx) {
    const rel = pick(ctx.rng, ctx.t.assets)
    const src = read(ctx, rel)
    const variants = [['append-line', `${src}mutant ${ctx.id}\n`]]
    if (/[A-Za-z]{3,}/.test(src)) variants.push(['replace-word', src.replace(/[A-Za-z]{3,}/, 'mutant')])
    if (rel.endsWith('.css')) variants.push(['css-comment', `${src}/* vitest-cas mutant ${ctx.id} */\n`])
    const [variant, content] = pick(ctx.rng, variants)
    return { variant, target: rel, description: `${rel}: ${variant}`, ops: [{ rel, content }] }
  },
  'glob-new-file'(ctx) {
    const dir = pick(ctx.rng, ctx.t.globDirs)
    const rel = `${dir}/mutant_${ctx.id.replace(/\W/g, '_')}.ts`
    return {
      variant: 'new-match',
      target: rel,
      description: `add ${rel} to a directory read by import.meta.glob`,
      ops: [{ rel, content: 'export const value = 100\n' }],
    }
  },
  dts(ctx) {
    const rel = pick(ctx.rng, ctx.t.dts)
    const src = read(ctx, rel)
    const variants = [['append-interface', `${src}\nexport interface VitestCasMutant { x: string }\n`]]
    if (/\bnumber\b/.test(src)) variants.push(['number-to-string', src.replace(/\bnumber\b/, 'string')])
    const [variant, content] = pick(ctx.rng, variants)
    return { variant, target: rel, description: `${rel}: ${variant} (type-only)`, ops: [{ rel, content }] }
  },
  setup(ctx) {
    const rel = pick(ctx.rng, ctx.t.setupFiles)
    const src = read(ctx, rel)
    const harmless = ctx.rng() < 0.3
    return {
      variant: harmless ? 'harmless-global' : 'append-throw',
      target: rel,
      description: `${rel}: ${harmless ? 'set an unused global' : 'append a top-level throw'}`,
      ops: [{ rel, content: harmless ? `${src}\n;(globalThis as any).__vitestCasMutant = 1\n` : `${src}\nthrow new Error('vitest-cas mutant ${ctx.id}')\n` }],
    }
  },
  'env-file'(ctx) {
    if (tracked(ctx, '.env')) return undefined
    const prefixed = ctx.rng() < 0.5
    return {
      variant: prefixed ? 'vite-prefixed' : 'unprefixed',
      target: '.env',
      description: `add .env with ${prefixed ? 'VITE_CAS_MUTANT' : 'CAS_MUTANT'}=1 (harmless)`,
      ops: [{ rel: '.env', content: `${prefixed ? 'VITE_CAS_MUTANT' : 'CAS_MUTANT'}=1\n` }],
    }
  },
  'vitest-config'(ctx) {
    const rel = pick(ctx.rng, ctx.t.vitestConfigs)
    const src = read(ctx, rel)
    const harmless = ctx.rng() < 0.5
    return {
      variant: harmless ? 'comment' : 'append-throw',
      target: rel,
      description: `${rel}: ${harmless ? 'append a comment (harmless)' : 'append a top-level throw'}`,
      ops: [{ rel, content: harmless ? `${src}\n// vitest-cas mutant ${ctx.id}\n` : `${src}\nthrow new Error('vitest-cas mutant ${ctx.id}')\n` }],
    }
  },
}

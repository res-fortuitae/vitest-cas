/**
 * Lockfile parsing for per-package keys (`--cas-lockfile=packages`).
 *
 * Every supported lockfile is reduced to one model: package name -> the instances
 * of that name in the lockfile (one per resolved version / peer variant), each with
 * a hash of its lock entry (version, integrity / resolution, dependencies...) and
 * the names it depends on (dependencies, optional and peer dependencies). Names,
 * not versions, are the unit: a test that loaded `foo` depends on every instance of
 * `foo` and on the closure of their dependencies, which over-approximates (safe).
 *
 * Supported: package-lock.json / npm-shrinkwrap.json v2/v3, pnpm-lock.yaml v5–v9,
 * yarn.lock v1 and berry, bun.lock (text). Anything else (bun.lockb, npm v1,
 * unparseable files) returns undefined and the caller hashes the whole lockfile.
 */
import { isBuiltin } from 'node:module'
import { sha256Hex } from './hash.js'
import { stableStringify } from './options.js'

export interface LockInstance {
  /** the lock entry's own key (e.g. `foo@1.2.3`, `node_modules/foo`) */
  id: string
  /** hash of the lock entry */
  hash: string
  /** names this instance depends on (dependencies, optional, peer) */
  deps: string[]
}

export interface LockIndex {
  /** lockfile kind and format version, e.g. `pnpm@9.0`, `npm@3`, `yarn@1`, `yarn-berry@8`, `bun@1` */
  format: string
  /** hash of lockfile-wide settings that can change any package (overrides, patches, settings) */
  global: string
  packages: Map<string, LockInstance[]>
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function keysOf(...maps: unknown[]): string[] {
  const out = new Set<string>()
  for (const m of maps) if (isObject(m)) for (const k of Object.keys(m)) out.add(k)
  return [...out]
}

function add(index: Map<string, LockInstance[]>, name: string, inst: LockInstance): void {
  let list = index.get(name)
  if (!list) index.set(name, (list = []))
  list.push(inst)
}

/** `name@version...` -> `name` (scoped names keep their leading `@`). */
export function nameFromSpec(spec: string): string | undefined {
  const at = spec.indexOf('@', 1)
  const name = at === -1 ? spec : spec.slice(0, at)
  return name ? name : undefined
}

/** Parses a lockfile by its file name; undefined when unsupported or malformed. */
export function parseLockfile(fileName: string, text: string): LockIndex | undefined {
  try {
    switch (fileName) {
      case 'package-lock.json':
      case 'npm-shrinkwrap.json':
        return parseNpm(JSON.parse(text))
      case 'pnpm-lock.yaml':
        return parsePnpm(text)
      case 'yarn.lock':
        return /^__metadata:/m.test(text) ? parseBerry(text) : parseYarnV1(text)
      case 'bun.lock':
        return parseBun(JSON.parse(stripJsonc(text)))
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------- npm

function parseNpm(raw: unknown): LockIndex | undefined {
  if (!isObject(raw) || !isObject(raw.packages)) return undefined
  const version = Number(raw.lockfileVersion)
  if (version !== 2 && version !== 3) return undefined
  const packages = new Map<string, LockInstance[]>()
  const all = raw.packages
  for (const [key, entry] of Object.entries(all)) {
    if (key === '' || !isObject(entry)) continue
    const i = key.lastIndexOf('node_modules/')
    const name = typeof entry.name === 'string' ? entry.name : i === -1 ? undefined : key.slice(i + 'node_modules/'.length)
    if (!name) continue // a workspace directory (its files are tracked as files)
    // A link's dependencies are those of its target entry.
    const target = entry.link === true && typeof entry.resolved === 'string' ? all[entry.resolved] : undefined
    const deps = keysOf(entry.dependencies, entry.optionalDependencies, entry.peerDependencies)
    if (isObject(target)) deps.push(...keysOf(target.dependencies, target.optionalDependencies, target.peerDependencies))
    add(packages, name, {
      id: key,
      hash: sha256Hex('npm', key, stableStringify(entry), isObject(target) ? stableStringify(target) : ''),
      deps: [...new Set(deps)],
    })
  }
  return { format: `npm@${version}`, global: sha256Hex('npm-global', String(version)), packages }
}

// --------------------------------------------------------------------------- pnpm

/** pnpm package key -> name: v6+ `/name@ver(peers)` / v9 `name@ver(peers)`, v5 `/name/ver_peers`. */
function pnpmKeyName(key: string): string | undefined {
  let k = key.startsWith('/') ? key.slice(1) : key
  const paren = k.indexOf('(')
  if (paren !== -1) k = k.slice(0, paren)
  const at = k.indexOf('@', 1)
  if (at !== -1) return k.slice(0, at)
  // v5: `name/version` or `@scope/name/version`
  const segs = k.split('/')
  if (segs.length < 2) return undefined
  return segs.slice(0, -1).join('/')
}

const PNPM_GLOBAL_FIELDS = [
  'lockfileVersion',
  'settings',
  'overrides',
  'patchedDependencies',
  'packageExtensionsChecksum',
  'pnpmfileChecksum',
  'neverBuiltDependencies',
  'onlyBuiltDependencies',
  'ignoredOptionalDependencies',
] as const

function parsePnpm(text: string): LockIndex | undefined {
  const docs = splitYamlDocuments(text).map(parseYaml)
  // pnpm 10 may prepend an env lockfile document; the main one has importers/packages.
  const mainIdx = docs.findLastIndex((d) => isObject(d) && (d.importers !== undefined || d.packages !== undefined || d.snapshots !== undefined))
  const main = docs[mainIdx === -1 ? docs.length - 1 : mainIdx]
  if (!isObject(main) || main.lockfileVersion === undefined) return undefined
  const version = String(main.lockfileVersion)
  const major = Number.parseInt(version, 10)
  if (!(major >= 5)) return undefined
  const globals: Record<string, unknown> = {}
  for (const f of PNPM_GLOBAL_FIELDS) if (main[f] !== undefined) globals[f] = main[f]
  const others = docs.filter((_, i) => i !== (mainIdx === -1 ? docs.length - 1 : mainIdx))
  const packages = new Map<string, LockInstance[]>()
  for (const section of ['packages', 'snapshots'] as const) {
    const map = main[section]
    if (map === undefined || map === null) continue
    if (!isObject(map)) return undefined
    for (const [key, entry] of Object.entries(map)) {
      const name = pnpmKeyName(key)
      if (!name) continue
      const e = isObject(entry) ? entry : {}
      add(packages, name, {
        id: `${section}:${key}`,
        hash: sha256Hex('pnpm', section, key, stableStringify(e)),
        deps: keysOf(e.dependencies, e.optionalDependencies, e.peerDependencies),
      })
    }
  }
  return { format: `pnpm@${version}`, global: sha256Hex('pnpm-global', stableStringify(globals), stableStringify(others)), packages }
}

// -------------------------------------------------------------------------- yarn

function unquote(s: string): string {
  const t = s.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return JSON.parse(t) as string
  return t
}

/** yarn.lock v1: blocks of `"a@^1", a@^1.1:` headers with indented bodies. */
function parseYarnV1(text: string): LockIndex | undefined {
  if (!/# yarn lockfile v1/.test(text)) return undefined
  const packages = new Map<string, LockInstance[]>()
  const lines = text.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim() || line.startsWith('#') || /^\s/.test(line)) {
      i++
      continue
    }
    if (!line.endsWith(':')) return undefined
    const header = line.slice(0, -1)
    const specs = splitTopLevel(header, ',').map(unquote).filter(Boolean)
    const body: string[] = []
    i++
    while (i < lines.length && (lines[i]!.startsWith(' ') || !lines[i]!.trim())) {
      if (lines[i]!.trim()) body.push(lines[i]!)
      i++
    }
    const deps: string[] = []
    let inDeps = false
    for (const b of body) {
      const indent = b.length - b.trimStart().length
      const t = b.trim()
      if (indent <= 2) inDeps = t === 'dependencies:' || t === 'optionalDependencies:' || t === 'peerDependencies:'
      else if (inDeps) {
        const m = /^("(?:[^"\\]|\\.)*"|\S+)\s/.exec(t)
        if (m) deps.push(unquote(m[1]!))
      }
    }
    const names = new Set(specs.map((s) => nameFromSpec(s)).filter((n): n is string => !!n))
    const hash = sha256Hex('yarn1', header, ...body.map((b) => b.trim()))
    for (const name of names) add(packages, name, { id: header, hash, deps })
  }
  return { format: 'yarn@1', global: sha256Hex('yarn1-global'), packages }
}

/** yarn berry (2+): YAML with `__metadata`. */
function parseBerry(text: string): LockIndex | undefined {
  const doc = parseYaml(text)
  if (!isObject(doc) || !isObject(doc.__metadata)) return undefined
  const packages = new Map<string, LockInstance[]>()
  for (const [key, entry] of Object.entries(doc)) {
    if (key === '__metadata' || !isObject(entry)) continue
    const resolution = typeof entry.resolution === 'string' ? entry.resolution : undefined
    const names = new Set<string>()
    const fromRes = resolution ? nameFromSpec(resolution) : undefined
    if (fromRes) names.add(fromRes)
    else for (const s of key.split(',')) {
      const n = nameFromSpec(s.trim())
      if (n) names.add(n)
    }
    const inst: LockInstance = {
      id: key,
      hash: sha256Hex('berry', key, stableStringify(entry)),
      deps: keysOf(entry.dependencies, entry.peerDependencies),
    }
    for (const n of names) add(packages, n, inst)
  }
  const meta = doc.__metadata as Record<string, unknown>
  return { format: `yarn-berry@${String(meta.version ?? '?')}`, global: sha256Hex('berry-global', stableStringify(meta)), packages }
}

// --------------------------------------------------------------------------- bun

/** Removes comments and trailing commas (outside strings) from JSONC. */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]!
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else if (c === ',') {
      let j = i + 1
      for (;;) {
        while (j < text.length && /\s/.test(text[j]!)) j++
        if (text[j] === '/' && text[j + 1] === '/') while (j < text.length && text[j] !== '\n') j++
        else if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2)
          j = end === -1 ? text.length : end + 2
        } else break
      }
      if (text[j] === '}' || text[j] === ']') i++
      else {
        out += c
        i++
      }
    } else {
      out += c
      i++
    }
  }
  return out
}

function parseBun(raw: unknown): LockIndex | undefined {
  if (!isObject(raw) || !isObject(raw.packages) || raw.lockfileVersion === undefined) return undefined
  const packages = new Map<string, LockInstance[]>()
  for (const [key, entry] of Object.entries(raw.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const name = nameFromSpec(entry[0])
    if (!name) continue
    const meta = entry.find((x, i) => i > 0 && isObject(x)) as Record<string, unknown> | undefined
    add(packages, name, {
      id: key,
      hash: sha256Hex('bun', key, stableStringify(entry)),
      deps: keysOf(meta?.dependencies, meta?.optionalDependencies, meta?.peerDependencies),
    })
  }
  const globals = { lockfileVersion: raw.lockfileVersion, overrides: raw.overrides, patchedDependencies: raw.patchedDependencies, trustedDependencies: raw.trustedDependencies }
  return { format: `bun@${String(raw.lockfileVersion)}`, global: sha256Hex('bun-global', stableStringify(globals)), packages }
}

// ---------------------------------------------------------------------- closure

export interface PackagesHash {
  hash: string
  /** names reached that the lockfile does not list */
  missing: string[]
  /** every name in the closure, sorted */
  names: string[]
}

/** Names reachable from `roots` through the lockfile's dependency edges (roots included). */
export function closure(index: LockIndex, roots: Iterable<string>): Set<string> {
  const seen = new Set<string>()
  const queue: string[] = []
  for (const r of roots) if (!seen.has(r)) seen.add(r), queue.push(r)
  while (queue.length) {
    const name = queue.pop()!
    for (const inst of index.packages.get(name) ?? []) {
      for (const d of inst.deps) if (!seen.has(d)) seen.add(d), queue.push(d)
    }
  }
  return seen
}

const hashMemo = new WeakMap<LockIndex, Map<string, PackagesHash>>()

/** Hash of every lock instance of the closure of `roots` (memoized per index and root set). */
export function hashPackages(index: LockIndex, roots: Iterable<string>): PackagesHash {
  const sortedRoots = [...new Set(roots)].sort()
  const memoKey = sortedRoots.join('\0')
  let memo = hashMemo.get(index)
  if (!memo) hashMemo.set(index, (memo = new Map()))
  const hit = memo.get(memoKey)
  if (hit) return hit
  const names = [...closure(index, sortedRoots)].sort()
  const parts: string[] = ['vitest-cas:packages', String(names.length)]
  const missing: string[] = []
  for (const n of names) {
    const insts = index.packages.get(n)
    if (!insts) {
      missing.push(n)
      parts.push(n, 'absent')
      continue
    }
    const hashes = insts.map((i) => i.hash).sort()
    parts.push(n, String(hashes.length), ...hashes)
  }
  const out = { hash: sha256Hex(...parts), missing, names }
  memo.set(memoKey, out)
  return out
}

// ----------------------------------------------------------- paths and imports

/**
 * The package a file inside `node_modules` belongs to: the segment after the last
 * `node_modules/` (two for a scope). `undefined` if the path is not inside
 * `node_modules`, `null` if it is but cannot be attributed to a package (e.g.
 * `node_modules/.vite/deps/...`, `node_modules/.cache/...`).
 */
export function packageOfPath(path: string): string | null | undefined {
  const p = path.replace(/\\/g, '/')
  const i = p.lastIndexOf('/node_modules/')
  const start = i !== -1 ? i + '/node_modules/'.length : p.startsWith('node_modules/') ? 'node_modules/'.length : -1
  if (start === -1) return undefined
  const segs = p.slice(start).split('/')
  const first = segs[0] ?? ''
  if (!first || first.startsWith('.')) return null
  if (first.startsWith('@')) {
    const second = segs[1]
    if (!second || segs.length < 3) return null
    return `${first}/${second}`
  }
  if (segs.length < 2) return null
  return first
}

const IMPORT_RES = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*[,)]/g,
  /\brequire(?:\.resolve)?\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
]

/** Package name of a bare module specifier (`@a/b/c` -> `@a/b`, `x/y` -> `x`), undefined for relative / builtin / URL specifiers. */
export function packageOfSpecifier(spec: string): string | undefined {
  if (!spec || /^[./#\\]/.test(spec) || spec.includes(':') || spec.startsWith('\0')) return undefined
  const segs = spec.split('/')
  const name = spec.startsWith('@') ? (segs.length >= 2 ? `${segs[0]}/${segs[1]}` : undefined) : segs[0]
  if (!name || isBuiltin(name)) return undefined
  return name
}

/** Package names a JS/TS source imports statically or with literal `import()` / `require()`. */
export function bareImports(source: string): string[] {
  const out = new Set<string>()
  for (const re of IMPORT_RES) {
    re.lastIndex = 0
    for (const m of source.matchAll(re)) {
      const name = packageOfSpecifier(m[2]!)
      if (name) out.add(name)
    }
  }
  return [...out].sort()
}

// ------------------------------------------------------------------ mini YAML

/** Splits on top-level `sep` outside quotes and brackets. */
function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | undefined
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote) {
      cur += c
      if (c === '\\' && quote === '"') cur += s[++i] ?? ''
      else if (c === quote) quote = undefined
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth--
    if (c === sep && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

export function splitYamlDocuments(text: string): string[] {
  return text.split(/^---[ \t]*$/m).filter((d) => d.split(/\r?\n/).some((l) => l.trim() && !l.trimStart().startsWith('#')))
}

interface YLine {
  indent: number
  text: string
  n: number
}

class YamlError extends Error {}

function parseQuoted(s: string, pos: number): { value: string; end: number } {
  const q = s[pos]
  if (q === "'") {
    let out = ''
    let i = pos + 1
    for (;;) {
      if (i >= s.length) throw new YamlError('unterminated string')
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          out += "'"
          i += 2
          continue
        }
        return { value: out, end: i + 1 }
      }
      out += s[i++]
    }
  }
  let i = pos + 1
  while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1
  if (i >= s.length) throw new YamlError('unterminated string')
  return { value: JSON.parse(s.slice(pos, i + 1)) as string, end: i + 1 }
}

function plainScalar(s: string): string | null {
  const t = s.trim()
  if (t === '' || t === '~' || t === 'null') return null
  return t
}

function stripComment(s: string): string {
  // ` #` outside quotes starts a comment.
  let quote: string | undefined
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = undefined
    } else if (c === '"' || c === "'") quote = c
    else if (c === '#' && (i === 0 || s[i - 1] === ' ')) return s.slice(0, i).trimEnd()
  }
  return s
}

/** A flow value (`{a: b}`, `[a, b]`, quoted or plain scalar) starting at `pos`. */
function parseFlow(s: string, pos: number, inFlow: boolean): { value: unknown; end: number } {
  while (s[pos] === ' ') pos++
  const c = s[pos]
  if (c === '{' || c === '[') {
    const close = c === '{' ? '}' : ']'
    const out: unknown = c === '{' ? {} : []
    pos++
    for (;;) {
      while (s[pos] === ' ') pos++
      if (s[pos] === close) return { value: out, end: pos + 1 }
      if (pos >= s.length) throw new YamlError('unterminated flow collection')
      if (c === '{') {
        let key: string
        if (s[pos] === '"' || s[pos] === "'") {
          const q = parseQuoted(s, pos)
          key = q.value
          pos = q.end
          while (s[pos] === ' ') pos++
          if (s[pos] !== ':') throw new YamlError('expected :')
          pos++
        } else {
          const m = /^([^:,{}[\]]+?)\s*:(?=\s|$|[,}])/.exec(s.slice(pos))
          if (!m) throw new YamlError('bad flow key')
          key = m[1]!.trim()
          pos += m[0].length
        }
        const v = parseFlow(s, pos, true)
        ;(out as Record<string, unknown>)[key] = v.value
        pos = v.end
      } else {
        const v = parseFlow(s, pos, true)
        ;(out as unknown[]).push(v.value)
        pos = v.end
      }
      while (s[pos] === ' ') pos++
      if (s[pos] === ',') pos++
      else if (s[pos] !== close) throw new YamlError('expected , or close')
    }
  }
  if (c === '"' || c === "'") return parseQuoted(s, pos)
  let end = pos
  if (inFlow) while (end < s.length && !',}]'.includes(s[end]!)) end++
  else end = s.length
  return { value: plainScalar(s.slice(pos, end)), end }
}

function scalarOrFlow(text: string): unknown {
  const t = text.trim()
  if (t === '|' || t === '>' || /^[|>][-+0-9]*$/.test(t) || t.startsWith('&') || t.startsWith('*') || t.startsWith('!')) {
    throw new YamlError('unsupported YAML feature')
  }
  const r = parseFlow(t, 0, false)
  if (t[0] === '{' || t[0] === '[' || t[0] === '"' || t[0] === "'") {
    if (t.slice(r.end).trim()) throw new YamlError('trailing characters')
  }
  return r.value
}

function splitKey(text: string): { key: string; rest: string } {
  if (text[0] === '"' || text[0] === "'") {
    const q = parseQuoted(text, 0)
    const after = text.slice(q.end)
    if (!after.startsWith(':')) throw new YamlError('expected : after key')
    return { key: q.value, rest: after.slice(1).trim() }
  }
  const m = /^(.*?):(?:\s+(.*))?$/.exec(text)
  if (!m || m[1] === undefined) throw new YamlError(`bad mapping line ${JSON.stringify(text)}`)
  if (m[1].startsWith('? ')) throw new YamlError('complex keys unsupported')
  return { key: m[1].trim(), rest: (m[2] ?? '').trim() }
}

/**
 * Minimal block-YAML parser for machine-written lockfiles (pnpm, yarn berry):
 * block mappings and sequences, plain / quoted scalars, single-line flow
 * collections. Scalars stay strings. Throws on anything else.
 */
export function parseYaml(text: string): unknown {
  const lines: YLine[] = []
  text.split(/\r?\n/).forEach((raw, n) => {
    if (raw.includes('\t') && /^\s*\t/.test(raw)) throw new YamlError('tab indentation')
    const content = stripComment(raw)
    if (!content.trim() || content.trimStart().startsWith('#')) return
    lines.push({ indent: content.length - content.trimStart().length, text: content.trim(), n })
  })
  let i = 0
  const isSeq = (t: string) => t === '-' || t.startsWith('- ')
  const node = (): unknown => {
    const first = lines[i]!
    return isSeq(first.text) ? seq(first.indent) : map(first.indent)
  }
  const map = (ind: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {}
    while (i < lines.length && lines[i]!.indent === ind && !isSeq(lines[i]!.text)) {
      const { key, rest } = splitKey(lines[i]!.text)
      i++
      if (rest !== '') obj[key] = scalarOrFlow(rest)
      else if (i < lines.length && lines[i]!.indent > ind) obj[key] = node()
      else if (i < lines.length && lines[i]!.indent === ind && isSeq(lines[i]!.text)) obj[key] = seq(ind)
      else obj[key] = null
    }
    if (i < lines.length && lines[i]!.indent > ind) throw new YamlError(`unexpected indent at line ${lines[i]!.n + 1}`)
    return obj
  }
  const seq = (ind: number): unknown[] => {
    const arr: unknown[] = []
    while (i < lines.length && lines[i]!.indent === ind && isSeq(lines[i]!.text)) {
      const rest = lines[i]!.text.slice(1).trim()
      i++
      if (rest === '') arr.push(i < lines.length && lines[i]!.indent > ind ? node() : null)
      else if (/^[^'"{[][^:]*:(\s|$)/.test(rest) || /^['"].*['"]:(\s|$)/.test(rest)) throw new YamlError('mapping in sequence item unsupported')
      else arr.push(scalarOrFlow(rest))
    }
    return arr
  }
  if (!lines.length) return null
  if (lines[0]!.indent !== 0) throw new YamlError('document must start at column 0')
  const out = node()
  if (i < lines.length) throw new YamlError(`unexpected content at line ${lines[i]!.n + 1}`)
  return out
}

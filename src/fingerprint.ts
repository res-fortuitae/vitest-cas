import * as Effect from 'effect/Effect'
import { glob, stat } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { hashListing, MISSING, sha256Hex, toRootRelative } from './hash.js'
import type { FileHasher, HashError } from './hash.js'
import { hashPackages, parseLockfile } from './lockfile.js'
import type { LockIndex } from './lockfile.js'
import { Memo } from './Memo.js'
import { stableStringify } from './options.js'
import type { Fingerprint, FingerprintInput, NodeGranularity } from './types.js'

export const SCHEMA = 'vitest-cas/3'

/**
 * Prefix of the package entries of a dependency set (`\0pkg:<name>`, or `\0pkg:*`
 * for "the whole lockfile"). A NUL never occurs in a real path, so these can share
 * manifest entries with file paths.
 */
export const PKG_PREFIX = '\0pkg:'
/** Package entry meaning "key on the whole lockfile" (packages could not be determined). */
export const PKG_WHOLE = `${PKG_PREFIX}*`

export function isPackageEntry(dep: string): boolean {
  return dep.startsWith(PKG_PREFIX)
}

/** Lockfiles probed in each directory, in priority order. */
export const LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
] as const

/** Order in which fingerprint parts enter the key. Never reorder without bumping SCHEMA. */
const PART_ORDER = [
  'schema',
  'vitest',
  'vite',
  'node',
  'platform',
  'arch',
  'lockfile',
  'pmConfig',
  'config',
  'options',
  'envFiles',
  'env',
  'inputs',
  'salt',
] as const

/** Code-unit comparison: locale independent, identical on every machine. */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp)
}

/** Light normalization for paths that should already be root-relative. */
function normRel(path: string): string {
  let p = sep === '\\' ? path.replace(/\\/g, '/') : path
  while (p.startsWith('./')) p = p.slice(2)
  return p
}

/** Files under `cwd` matching `pattern`. Node's own glob: the matches are part of stored keys. */
const globFiles = (pattern: string, options: { cwd: string; exclude?: (path: string) => boolean }) =>
  Effect.promise(async () => {
    const out: string[] = []
    for await (const entry of glob(pattern, options)) out.push(entry)
    return out
  })

const statOf = (path: string) => Effect.promise(() => stat(path).catch(() => undefined))

/** Hash over sorted, deduped (relPath, contentHash) pairs, domain-tagged. */
const hashFileSet = Effect.fnUntraced(function* (tag: string, relPaths: string[], hasher: FileHasher) {
  const rels = sortedUnique(relPaths)
  const hashes = yield* hasher.hashFiles(rels)
  const parts: string[] = [tag, String(rels.length)]
  rels.forEach((r, i) => parts.push(r, hashes[i]!))
  return sha256Hex(...parts)
})

/** The first lockfile found from `root` up through its ancestors. */
export const findLockfile = Effect.fnUntraced(function* (root: string, hasher: FileHasher) {
  let dir = resolve(root)
  for (;;) {
    for (const name of LOCKFILES) {
      const h = yield* hasher.hashFile(join(dir, name))
      if (h !== MISSING) return { dir, name, hash: h }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
})

export interface LoadedLockfile {
  dir: string
  name: string
  /** absolute path */
  path: string
  /** content hash */
  hash: string
  /** `name` + content: the whole-lockfile key part */
  wholeHash: string
  /** parsed entries; undefined for bun.lockb, npm v1 and unparseable lockfiles */
  index?: LockIndex
}

const lockMemos = new WeakMap<FileHasher, Memo<'lockfile', LoadedLockfile | undefined, HashError>>()

/** The lockfile for `root` (see `findLockfile`), parsed; memoized per hasher. */
export const loadLockfile = (root: string, hasher: FileHasher): Effect.Effect<LoadedLockfile | undefined, HashError> =>
  Effect.suspend(() => {
    let memo = lockMemos.get(hasher)
    if (!memo) lockMemos.set(hasher, (memo = new Memo()))
    return memo.get('lockfile', () => readLockfile(root, hasher))
  })

const readLockfile = Effect.fnUntraced(function* (root: string, hasher: FileHasher) {
  const found = yield* findLockfile(root, hasher)
  if (!found) return undefined
  const path = join(found.dir, found.name)
  const data = yield* hasher.read(path)
  // Location is deliberately not hashed (may be outside the checkout); name + content are.
  const out: LoadedLockfile = { ...found, path, wholeHash: sha256Hex('vitest-cas:lockfile', found.name, found.hash) }
  const index = data ? parseLockfile(found.name, data.toString('utf8')) : undefined
  if (index) out.index = index
  return out
})

/** Always-toolchain packages; a trailing `*` matches every lockfile name with that prefix. */
export const TOOLCHAIN_PACKAGES = ['vitest', 'vite', 'vite-node', '@vitest/*'] as const

function expandNames(index: LockIndex, names: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const n of names) {
    if (n.endsWith('*')) {
      const prefix = n.slice(0, -1)
      for (const k of index.packages.keys()) if (k.startsWith(prefix)) out.add(k)
    } else out.add(n)
  }
  return [...out].sort(cmp)
}

/** Lockfile part and, in packages mode, the toolchain closure (names excluded from per-test package sets). */
const lockfilePart = Effect.fnUntraced(function* (root: string, input: FingerprintInput, hasher: FileHasher) {
  const lock = yield* loadLockfile(root, hasher)
  if (!lock) return { part: 'none', toolchain: undefined }
  const mode = input.lockfileMode ?? 'packages'
  if (mode === 'whole' || !lock.index || input.wholeLockfileReason) return { part: `whole:${lock.wholeHash}`, toolchain: undefined }
  const roots = expandNames(lock.index, [...TOOLCHAIN_PACKAGES, ...(input.toolchainPackages ?? [])])
  const pk = hashPackages(lock.index, roots)
  return {
    part: `packages:${sha256Hex('vitest-cas:lockfile-packages', lock.name, lock.index.format, lock.index.global, String(roots.length), ...roots, pk.hash)}`,
    toolchain: pk.names,
  }
})

/** package.json fields that change how packages resolve or what they contain, for every package. */
const PM_FIELDS = ['overrides', 'resolutions', 'pnpm', 'patchedDependencies', 'packageManager', 'workspaces'] as const

/**
 * Package-manager configuration that can change installed packages without
 * (necessarily) changing their lock entries: resolution-affecting package.json
 * fields of the root and the lockfile directory, patch files (`patches/`,
 * `.yarn/patches/`, `patchedDependencies` targets), `pnpm-workspace.yaml` and
 * `.pnpmfile.cjs`. Part of the key in both lockfile modes.
 */
const hashPmConfig = Effect.fnUntraced(function* (root: string, hasher: FileHasher) {
  const lock = yield* findLockfile(root, hasher)
  const dirs = [...new Set([resolve(root), ...(lock ? [lock.dir] : [])])]
  const parts: string[] = ['vitest-cas:pm-config']
  const files = new Set<string>()
  for (const dir of dirs) {
    const label = dir === resolve(root) ? '<root>' : '<workspace>'
    const pj = yield* hasher.read(join(dir, 'package.json'))
    let fields: Record<string, unknown> = {}
    if (pj) {
      try {
        const parsed = JSON.parse(pj.toString('utf8')) as Record<string, unknown>
        for (const f of PM_FIELDS) if (parsed[f] !== undefined) fields[f] = parsed[f]
      } catch {
        fields = { $raw: sha256Hex(pj) }
      }
    }
    parts.push(label, stableStringify(fields))
    const patched = [fields.patchedDependencies, (fields.pnpm as Record<string, unknown> | undefined)?.patchedDependencies]
    for (const m of patched) {
      if (m && typeof m === 'object') for (const v of Object.values(m)) if (typeof v === 'string') files.add(resolve(dir, v))
    }
    for (const f of ['pnpm-workspace.yaml', '.pnpmfile.cjs']) files.add(join(dir, f))
    for (const pd of ['patches', '.yarn/patches']) {
      const found = yield* Effect.catchCause(globFiles('**/*', { cwd: join(dir, pd) }), () => Effect.succeed<string[]>([]))
      for (const e of found) files.add(join(dir, pd, e))
    }
  }
  const rels = [...files].map((f) => toRootRelative(root, f)).sort(cmp)
  const hashes = yield* Effect.forEach(
    rels,
    (r) => Effect.flatMap(statOf(resolve(root, r)), (s) => (s?.isDirectory() ? Effect.succeed('dir') : hasher.hashFile(r))),
    { concurrency: 'unbounded' },
  )
  rels.forEach((r, i) => {
    if (hashes[i] !== MISSING) parts.push(r, hashes[i]!)
  })
  return sha256Hex(...parts)
})

/** `process.version` at the configured granularity: `v24`, `v24.16` (default) or `v24.16.0`. */
export function nodeVersion(granularity: NodeGranularity = 'minor', version: string = process.version): string {
  if (granularity === 'exact') return version
  const m = /^v?(\d+)\.(\d+)/.exec(version)
  if (!m) return version
  return granularity === 'major' ? `v${m[1]}` : `v${m[1]}.${m[2]}`
}

/**
 * Env vars that are always part of the key. `CI` is deliberately not one of them:
 * it would split every CI-produced result from every developer machine. Add it
 * (or anything else) with VITEST_CAS_ENV.
 */
export const DEFAULT_ENV = ['NODE_OPTIONS', 'TZ', 'LANG', 'LC_ALL'] as const

/** Names of the env vars that enter the key: defaults, explicit names, and set vars matching a prefix. */
export function envNames(explicit: string[], prefixes: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const names = new Set<string>([...DEFAULT_ENV, ...explicit])
  const pre = prefixes.filter(Boolean)
  if (pre.length) for (const k of Object.keys(env)) if (pre.some((p) => k.startsWith(p))) names.add(k)
  return sortedUnique(names)
}

/** Names + contents of the `.env*` files in `envDir` (Vite loads `.env`, `.env.local`, `.env.[mode]`...). */
const hashEnvFiles = Effect.fnUntraced(function* (envDir: string | undefined, hasher: FileHasher) {
  if (!envDir) return 'none'
  const entries = (yield* hasher.listDir(envDir)) ?? []
  const names = entries.filter(([n, t]) => n.startsWith('.env') && t !== 'd').map(([n]) => n)
  const hashes = yield* hasher.hashFiles(names.map((n) => join(envDir, n)))
  const parts: string[] = ['vitest-cas:envfiles', String(names.length)]
  names.forEach((n, i) => parts.push(n, hashes[i]!))
  return sha256Hex(...parts)
})

function hashEnv(names: string[]): string {
  const sorted = sortedUnique(names)
  const parts: string[] = ['vitest-cas:env', String(sorted.length)]
  for (const name of sorted) {
    const value = process.env[name]
    // "0" = unset, "1" + value = set (possibly empty); unset and "" differ.
    if (value === undefined) parts.push(name, '0')
    else parts.push(name, '1', value)
  }
  return sha256Hex(...parts)
}

function isInNodeModules(p: string): boolean {
  return p.split(/[\\/]/).includes('node_modules')
}

const hashInputs = Effect.fnUntraced(function* (root: string, patterns: string[], hasher: FileHasher) {
  const pats = sortedUnique(patterns)
  const files = new Set<string>()
  for (const pattern of pats) {
    for (const entry of yield* globFiles(pattern, { cwd: root, exclude: (p: string) => isInNodeModules(p) })) {
      const rel = toRootRelative(root, entry)
      if (isInNodeModules(rel)) continue
      const s = yield* statOf(resolve(root, rel))
      // No stat (dangling symlink etc.): keep it, it hashes as "missing".
      if (!s || s.isFile()) files.add(rel)
    }
  }
  // Patterns are part of the key too: changing the glob list is a config change.
  const fileSetHash = yield* hashFileSet('vitest-cas:inputs', [...files], hasher)
  return sha256Hex('vitest-cas:inputs', String(pats.length), ...pats, fileSetHash)
})

/**
 * Toolchain fingerprint (H0). Only root-relative paths, file contents and the
 * explicit values listed in PART_ORDER enter the key: never the root directory,
 * mtimes or hostnames. Env values are hashed, not exposed in `parts`.
 */
export const computeFingerprint = Effect.fn('vitest-cas.fingerprint')(function* (input: FingerprintInput, hasher: FileHasher) {
  const root = resolve(input.root)
  const configRels = input.configFiles.map((f) => toRootRelative(root, f))
  const [lock, pmConfig, config, inputs, envFiles] = yield* Effect.all(
    [
      lockfilePart(root, input, hasher),
      hashPmConfig(root, hasher),
      hashFileSet('vitest-cas:config', configRels, hasher),
      hashInputs(root, input.inputs, hasher),
      hashEnvFiles(input.envDir === undefined ? undefined : resolve(root, input.envDir), hasher),
    ],
    { concurrency: 'unbounded' },
  )
  const parts: Record<(typeof PART_ORDER)[number], string> = {
    schema: SCHEMA,
    vitest: input.vitestVersion,
    vite: input.viteVersion ?? 'unknown',
    node: nodeVersion(input.node),
    platform: process.platform,
    arch: process.arch,
    lockfile: lock.part,
    pmConfig,
    config,
    options: sha256Hex('vitest-cas:options', input.options ?? ''),
    envFiles,
    env: hashEnv(envNames(input.env, input.envPrefixes ?? [])),
    inputs,
    salt: input.salt ?? '',
  }
  const keyParts: string[] = ['vitest-cas:fingerprint']
  for (const name of PART_ORDER) keyParts.push(name, parts[name])
  const fp: Fingerprint = { key: sha256Hex(...keyParts), parts: { ...parts } }
  if (lock.toolchain) fp.toolchainPackages = lock.toolchain
  return fp
})

/** True if content keys of `fp` include per-package lock entries (packages mode with a parsed lockfile). */
export function keysPackages(fp: Fingerprint): boolean {
  return fp.parts.lockfile?.startsWith('packages:') ?? false
}

/** Key of the manifest blob for (H0, project, test file[, scope]). `file` must be root-relative. */
export function manifestKey(fp: Fingerprint, project: string, file: string, scope?: string): string {
  const parts = ['vitest-cas:manifest', fp.key, project, normRel(file)]
  if (scope !== undefined) parts.push('scope', scope)
  return sha256Hex(...parts)
}

export interface ContentKeyOptions {
  /**
   * Also hash, for every dependency, the listing (names + types) of its directory
   * and each ancestor up to the root, and the contents of every `package.json`,
   * `tsconfig*.json` and `jsconfig.json` in those directories.
   */
  strictDirs?: boolean
  /** Extra key discriminator, e.g. the pool (`forks`, `typescript`, ...). */
  scope?: string
}

const DIR_CONFIG_FILE = /^(package\.json|tsconfig.*\.json|jsconfig\.json)$/

function hasNodeModules(rel: string): boolean {
  return rel.split('/').includes('node_modules')
}

/**
 * Root-relative directories whose listings guard `deps` in strict mode: each dep's
 * directory and its ancestors up to the root (`.`). For a dep outside the root the
 * walk stops below the first directory that contains the root. Directories inside
 * `node_modules` are skipped. Sorted, deduped.
 */
export function inputDirs(deps: string[]): string[] {
  const out = new Set<string>()
  const outsideStop = /^\.\.(\/\.\.)*$/
  for (const dep of deps) {
    const rel = normRel(dep)
    if (rel === '.' || hasNodeModules(rel)) continue
    let d = posix.dirname(rel)
    if (rel.startsWith('../')) {
      while (d !== '.' && !outsideStop.test(d) && !out.has(d)) {
        out.add(d)
        d = posix.dirname(d)
      }
    } else {
      for (;;) {
        if (out.has(d)) break
        out.add(d)
        if (d === '.' || d === '/') break
        d = posix.dirname(d)
      }
    }
  }
  return sortedUnique(out)
}

/** Config-like files (package.json, tsconfig*.json, jsconfig.json) listed in `dirs`. */
export const dirConfigFiles = Effect.fnUntraced(function* (dirs: string[], hasher: FileHasher) {
  const listings = yield* hasher.listDirs(dirs)
  const out: string[] = []
  dirs.forEach((d, i) => {
    for (const [name, type] of listings[i] ?? []) {
      if (type !== 'd' && DIR_CONFIG_FILE.test(name)) out.push(d === '.' ? name : `${d}/${name}`)
    }
  })
  return sortedUnique(out)
})

/**
 * Hash of a `package.json` with its dependency maps reduced to their names: the
 * resolved versions come from the lockfile (per package), so a version-range
 * bump does not invalidate tests that do not load that package, while adding or
 * removing a dependency still does. Unparseable files hash raw.
 */
export function packageJsonHash(hasher: FileHasher, rel: string): Effect.Effect<string, HashError> {
  return hasher.derive(rel, 'package.json-names', (data) => {
    if (!data) return MISSING
    try {
      const pj = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      if (!pj || typeof pj !== 'object' || Array.isArray(pj)) throw new Error('not an object')
      const out: Record<string, unknown> = { ...pj }
      for (const f of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const v = out[f]
        if (v && typeof v === 'object' && !Array.isArray(v)) out[f] = Object.keys(v).sort(cmp)
      }
      return sha256Hex('vitest-cas:package.json', stableStringify(out))
    } catch {
      return sha256Hex('vitest-cas:package.json-raw', data)
    }
  })
}

/**
 * The per-package part of a content key: the lock entries of the closure of
 * `names` (see `hashPackages`). `*`, a name the lockfile does not list, or a
 * lockfile that cannot be parsed (any more) adds the whole-lockfile hash.
 */
export const packagesPart = Effect.fnUntraced(function* (root: string, names: string[], hasher: FileHasher) {
  const lock = yield* loadLockfile(root, hasher)
  const roots = sortedUnique(names.filter((n) => n !== '*'))
  if (!lock) return sha256Hex('vitest-cas:pkgs', 'no-lockfile', ...roots)
  let whole = names.includes('*') || !lock.index
  let pk = ''
  if (lock.index) {
    const index = lock.index
    if (roots.some((r) => !index.packages.has(r))) whole = true
    pk = hashPackages(index, roots).hash
  }
  return sha256Hex('vitest-cas:pkgs', String(roots.length), ...roots, pk, whole ? lock.wholeHash : '')
})

/**
 * Key of the result blob: H0 + project + test file + sorted, deduped
 * (relPath, contentHash) of every dependency (the test file is always included).
 * Missing deps hash as "missing". With `strictDirs`, the directory listings and
 * directory config files of `inputDirs(deps)` are part of the key too. Package
 * entries (`PKG_PREFIX`) add the lock entries of those packages (`packagesPart`).
 */
export const contentKey = Effect.fnUntraced(function* (
  fp: Fingerprint,
  project: string,
  file: string,
  deps: readonly string[],
  hasher: FileHasher,
  opts: ContentKeyOptions = {},
) {
  const rel = toRootRelative(hasher.root, file)
  const pkgs: string[] = []
  const files: string[] = [rel]
  for (const d of deps) {
    if (isPackageEntry(d)) pkgs.push(d.slice(PKG_PREFIX.length))
    else files.push(toRootRelative(hasher.root, d))
  }
  const all = sortedUnique(files)
  const hashes = yield* hasher.hashFiles(all)
  const parts: string[] = ['vitest-cas:content', fp.key, project, rel, String(all.length)]
  all.forEach((d, i) => parts.push(d, hashes[i]!))
  if (opts.scope !== undefined) parts.push('scope', opts.scope)
  if (pkgs.length) parts.push('packages', yield* packagesPart(hasher.root, pkgs, hasher))
  if (opts.strictDirs) {
    const dirs = inputDirs(all)
    const listings = yield* hasher.listDirs(dirs)
    parts.push('strict-dirs', String(dirs.length))
    dirs.forEach((d, i) => parts.push(d, hashListing(listings[i])))
    const configs = yield* dirConfigFiles(dirs, hasher)
    const names = keysPackages(fp)
    const configHashes = yield* Effect.forEach(configs, (f) =>
      names && posix.basename(f) === 'package.json' ? packageJsonHash(hasher, f) : hasher.hashFile(f),
    )
    parts.push('dir-configs', String(configs.length))
    configs.forEach((f, i) => parts.push(f, configHashes[i]!))
  }
  return sha256Hex(...parts)
})

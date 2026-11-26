import { glob, stat } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { FileHasher, hashListing, MISSING, sha256Hex, toRootRelative } from './hash.js'
import type { Fingerprint, FingerprintInput } from './types.js'

export const SCHEMA = 'vitest-cas/2'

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
  'node',
  'platform',
  'arch',
  'lockfile',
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

/** Hash over sorted, deduped (relPath, contentHash) pairs, domain-tagged. */
async function hashFileSet(tag: string, relPaths: string[], hasher: FileHasher): Promise<string> {
  const rels = sortedUnique(relPaths)
  const hashes = await Promise.all(rels.map((r) => hasher.hashFile(r)))
  const parts: string[] = [tag, String(rels.length)]
  rels.forEach((r, i) => parts.push(r, hashes[i]!))
  return sha256Hex(...parts)
}

/** The first lockfile found from `root` up through its ancestors. */
export async function findLockfile(root: string, hasher: FileHasher): Promise<{ dir: string; name: string; hash: string } | undefined> {
  let dir = resolve(root)
  for (;;) {
    for (const name of LOCKFILES) {
      const h = await hasher.hashFile(join(dir, name))
      if (h !== MISSING) return { dir, name, hash: h }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

async function hashLockfile(root: string, hasher: FileHasher): Promise<string> {
  const found = await findLockfile(root, hasher)
  // Location is deliberately not hashed (may be outside the checkout); name + content are.
  return found ? sha256Hex('vitest-cas:lockfile', found.name, found.hash) : 'none'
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
async function hashEnvFiles(envDir: string | undefined, hasher: FileHasher): Promise<string> {
  if (!envDir) return 'none'
  const entries = (await hasher.listDir(envDir)) ?? []
  const names = entries.filter(([n, t]) => n.startsWith('.env') && t !== 'd').map(([n]) => n)
  const hashes = await Promise.all(names.map((n) => hasher.hashFile(join(envDir, n))))
  const parts: string[] = ['vitest-cas:envfiles', String(names.length)]
  names.forEach((n, i) => parts.push(n, hashes[i]!))
  return sha256Hex(...parts)
}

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

async function hashInputs(root: string, patterns: string[], hasher: FileHasher): Promise<string> {
  const pats = sortedUnique(patterns)
  const files = new Set<string>()
  for (const pattern of pats) {
    for await (const entry of glob(pattern, { cwd: root, exclude: (p: string) => isInNodeModules(p) })) {
      const rel = toRootRelative(root, entry)
      if (isInNodeModules(rel)) continue
      try {
        if (!(await stat(resolve(root, rel))).isFile()) continue
      } catch {
        // dangling symlink etc.: keep it, it hashes as "missing"
      }
      files.add(rel)
    }
  }
  // Patterns are part of the key too: changing the glob list is a config change.
  const fileSetHash = await hashFileSet('vitest-cas:inputs', [...files], hasher)
  return sha256Hex('vitest-cas:inputs', String(pats.length), ...pats, fileSetHash)
}

/**
 * Toolchain fingerprint (H0). Only root-relative paths, file contents and the
 * explicit values listed in PART_ORDER enter the key: never the root directory,
 * mtimes or hostnames. Env values are hashed, not exposed in `parts`.
 */
export async function computeFingerprint(input: FingerprintInput, hasher: FileHasher): Promise<Fingerprint> {
  const root = resolve(input.root)
  const configRels = input.configFiles.map((f) => toRootRelative(root, f))
  const [lockfile, config, inputs, envFiles] = await Promise.all([
    hashLockfile(root, hasher),
    hashFileSet('vitest-cas:config', configRels, hasher),
    hashInputs(root, input.inputs, hasher),
    hashEnvFiles(input.envDir === undefined ? undefined : resolve(root, input.envDir), hasher),
  ])
  const parts: Record<(typeof PART_ORDER)[number], string> = {
    schema: SCHEMA,
    vitest: input.vitestVersion,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    lockfile,
    config,
    options: sha256Hex('vitest-cas:options', input.options ?? ''),
    envFiles,
    env: hashEnv(envNames(input.env, input.envPrefixes ?? [])),
    inputs,
    salt: input.salt ?? '',
  }
  const keyParts: string[] = ['vitest-cas:fingerprint']
  for (const name of PART_ORDER) keyParts.push(name, parts[name])
  return { key: sha256Hex(...keyParts), parts: { ...parts } }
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
export async function dirConfigFiles(dirs: string[], hasher: FileHasher): Promise<string[]> {
  const listings = await Promise.all(dirs.map((d) => hasher.listDir(d)))
  const out: string[] = []
  dirs.forEach((d, i) => {
    for (const [name, type] of listings[i] ?? []) {
      if (type !== 'd' && DIR_CONFIG_FILE.test(name)) out.push(d === '.' ? name : `${d}/${name}`)
    }
  })
  return sortedUnique(out)
}

/**
 * Key of the result blob: H0 + project + test file + sorted, deduped
 * (relPath, contentHash) of every dependency (the test file is always included).
 * Missing deps hash as "missing". With `strictDirs`, the directory listings and
 * directory config files of `inputDirs(deps)` are part of the key too.
 */
export async function contentKey(
  fp: Fingerprint,
  project: string,
  file: string,
  deps: string[],
  hasher: FileHasher,
  opts: ContentKeyOptions = {},
): Promise<string> {
  const rel = toRootRelative(hasher.root, file)
  const all = sortedUnique([rel, ...deps.map((d) => toRootRelative(hasher.root, d))])
  const hashes = await Promise.all(all.map((d) => hasher.hashFile(d)))
  const parts: string[] = ['vitest-cas:content', fp.key, project, rel, String(all.length)]
  all.forEach((d, i) => parts.push(d, hashes[i]!))
  if (opts.scope !== undefined) parts.push('scope', opts.scope)
  if (opts.strictDirs) {
    const dirs = inputDirs(all)
    const listings = await Promise.all(dirs.map((d) => hasher.listDir(d)))
    parts.push('strict-dirs', String(dirs.length))
    dirs.forEach((d, i) => parts.push(d, hashListing(listings[i])))
    const configs = await dirConfigFiles(dirs, hasher)
    const configHashes = await Promise.all(configs.map((f) => hasher.hashFile(f)))
    parts.push('dir-configs', String(configs.length))
    configs.forEach((f, i) => parts.push(f, configHashes[i]!))
  }
  return sha256Hex(...parts)
}

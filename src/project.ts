/**
 * What vitest-cas reads from (and hooks into) a Vitest instance: its projects'
 * inputs, the dependencies it records, and the settings that rule caching out.
 * Plain synchronous code over Vitest's objects; nothing here does its own I/O
 * beyond resolving module paths.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { TestProject, TestSpecification, Vitest } from 'vitest/node'
import type { Compat } from './compat.js'
import { keysPackages, PKG_PREFIX, PKG_WHOLE, TOOLCHAIN_PACKAGES } from './fingerprint.js'
import { realish, toRootRelative } from './hash.js'
import { packageOfPath, packageOfSpecifier } from './lockfile.js'
import type { CasOptions, Fingerprint } from './types.js'

function isFileSet(f: unknown): f is string {
  return typeof f === 'string' && f.length > 0
}

/** Config-like files whose contents affect every test of `project`. */
export function projectConfigFiles(vitest: Vitest, project: TestProject, exclude?: string): string[] {
  const files = new Set<string>()
  const add = (f: unknown) => {
    if (isFileSet(f) && f !== exclude) files.add(f)
  }
  const rootVite = vitest.vite?.config
  const projVite = project.vite?.config
  add(rootVite?.configFile)
  add(projVite?.configFile)
  for (const f of rootVite?.configFileDependencies ?? []) add(f)
  for (const f of projVite?.configFileDependencies ?? []) add(f)
  for (const f of project.config.setupFiles ?? []) add(f)
  const globalSetup = project.config.globalSetup as unknown
  for (const f of Array.isArray(globalSetup) ? globalSetup : [globalSetup]) add(f)
  return [...files].sort()
}

/** What Vitest itself records as a project's config dependencies (`getConfigFiles`): absolute paths. */
export function recordedConfigFiles(vitest: Vitest, project: TestProject): string[] {
  const files = new Set<string>([
    ...((vitest.vite?.config?.configFileDependencies as string[] | undefined) ?? []),
    ...((project.vite?.config?.configFileDependencies as string[] | undefined) ?? []),
  ])
  const { envDir, mode } = (project.vite?.config ?? {}) as { envDir?: unknown; mode?: string }
  if (typeof envDir === 'string') {
    for (const f of ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]) files.add(path.resolve(envDir, f))
  }
  return [...files].filter((f) => existsSync(f))
}

/** Reason to skip caching entirely, if any. */
export function bypassReason(vitest: Vitest, cas: CasOptions): string | undefined {
  const config = vitest.config as unknown as Record<string, any>
  if (!cas.read && !cas.write) return 'cache reads and writes disabled'
  if (config.coverage?.enabled) return 'coverage is enabled'
  if (config.testNamePattern) return 'a test name pattern (-t) is set'
  if (config.tagsFilter?.length) return 'a tags filter is set'
  const update = config.update ?? config.snapshotOptions?.updateSnapshot
  if (update === true || update === 'all' || config.snapshotOptions?.updateSnapshot === 'all') {
    return 'snapshot update (-u) is set'
  }
  if (config.watch) return 'watch mode'
  return undefined
}

/**
 * Captures the dependency records Vitest makes *in this process* by wrapping the
 * internal `DependenciesCache.record` / `recordGlobalSetup` (called from the
 * worker RPC `onTestModuleDependencies` and from `_initializeGlobalSetup`). Unlike
 * the shared on-disk `dependencies.json`, this can never contain records written
 * by another Vitest process in the same worktree.
 */
export class DepsCapture {
  /** project name -> absolute moduleId -> absolute deps */
  readonly files = new Map<string, Map<string, string[]>>()
  /** project name -> absolute global setup deps (captured once per process) */
  readonly globalSetup = new Map<string, string[]>()
  /** project name -> moduleId -> recorded module ids inside node_modules (Vitest drops them from `deps`) */
  readonly packages = new Map<string, Map<string, string[]>>()
  /** project name -> global setup module ids inside node_modules */
  readonly globalSetupPackages = new Map<string, string[]>()
  installed = false

  install(vitest: Vitest): boolean {
    const dc = (vitest.cache as any)?._dependencies
    if (!dc || typeof dc.record !== 'function' || typeof dc.recordGlobalSetup !== 'function') return false
    if (typeof dc.resolveFiles !== 'function' || !dc.path) return false
    const capture = this
    const record = dc.record
    const recordGlobalSetup = dc.recordGlobalSetup
    dc.record = function (this: any, project: TestProject, filepath: string, deps: string[]) {
      const ret = record.call(this, project, filepath, deps)
      try {
        const resolved: string[] | undefined =
          this.recordedFiles?.get?.(project.name)?.get?.(filepath) ?? this.resolveFiles(project, deps)
        let m = capture.files.get(project.name)
        if (!m) capture.files.set(project.name, (m = new Map()))
        m.set(filepath, [...(resolved ?? [])])
        let pm = capture.packages.get(project.name)
        if (!pm) capture.packages.set(project.name, (pm = new Map()))
        pm.set(filepath, nodeModulesIds(deps))
      } catch {}
      return ret
    }
    dc.recordGlobalSetup = function (this: any, project: TestProject, deps: string[]) {
      const ret = recordGlobalSetup.call(this, project, deps)
      try {
        capture.globalSetup.set(project.name, [...(this.resolveFiles(project, deps) as string[])])
        capture.globalSetupPackages.set(project.name, nodeModulesIds(deps))
      } catch {}
      return ret
    }
    this.installed = true
    return true
  }

  forget(specs: TestSpecification[]): void {
    for (const s of specs) {
      this.files.get(s.project.name)?.delete(s.moduleId)
      this.packages.get(s.project.name)?.delete(s.moduleId)
    }
  }
}

function nodeModulesIds(ids: unknown): string[] {
  return Array.isArray(ids) ? ids.filter((d): d is string => typeof d === 'string' && d.includes('node_modules')) : []
}

/** Environments built into Vitest and the packages they load. */
export const BUILTIN_ENVIRONMENTS: Record<string, string[]> = {
  node: [],
  jsdom: ['jsdom'],
  'happy-dom': ['happy-dom'],
  'edge-runtime': ['@edge-runtime/vm'],
}
export const BUILTIN_POOLS = new Set(['forks', 'threads', 'vmThreads', 'vmForks', 'typescript', 'browser'])

/** Package names a config value (a module specifier or a resolved path) refers to. */
export function packagesOfValue(v: unknown, out: Set<string>): void {
  if (typeof v !== 'string' || !v) return
  const fromPath = packageOfPath(v)
  if (fromPath) out.add(fromPath)
  else if (fromPath === undefined) {
    const spec = packageOfSpecifier(v)
    if (spec) out.add(spec)
  }
}

/** True for names that are always part of the toolchain fingerprint. */
function isToolchainName(name: string): boolean {
  return TOOLCHAIN_PACKAGES.some((t) => (t.endsWith('*') ? name.startsWith(t.slice(0, -1)) : name === t))
}

/**
 * Package entries (`PKG_PREFIX`) for the node_modules files a test file loaded:
 * the owning package names, without toolchain packages (already in H0). A file in
 * node_modules that belongs to no package (`.vite/deps`, ...) adds `PKG_WHOLE`.
 * Empty unless `fp` keys packages.
 */
export function packageEntries(fp: Fingerprint, ids: readonly string[], ignore: readonly string[] = []): string[] {
  if (!keysPackages(fp)) return []
  const exclude = new Set(fp.toolchainPackages ?? [])
  const skip = new Set(ignore)
  const out = new Set<string>()
  for (const raw of ids) {
    let id = raw.replace(/[?#].*$/, '')
    if (id.startsWith('file://')) {
      try {
        id = decodeURIComponent(new URL(id).pathname)
      } catch {}
    }
    if (skip.has(id) || skip.has(realish(id))) continue
    const name = packageOfPath(id)
    if (name === undefined) continue
    if (name === null) out.add(PKG_WHOLE)
    else if (!exclude.has(name) && !isToolchainName(name)) out.add(PKG_PREFIX + name)
  }
  return [...out].sort()
}

/** Version of the Vite that `vitestDir`'s Vitest resolves. */
export function viteVersionFrom(vitestDir: string | undefined): string {
  if (!vitestDir) return 'unknown'
  try {
    const pj = createRequire(path.join(vitestDir, 'package.json')).resolve('vite/package.json')
    return String(JSON.parse(readFileSync(pj, 'utf8')).version ?? 'unknown')
  } catch {
    return 'unknown'
  }
}

/**
 * Entries left out of strict directory listings: the vitest-cas store and the
 * Vite/Vitest cache and output dirs (written by every run) and the project's own test files (a new sibling test
 * file does not change what another test file loads).
 */
export function listingIgnore(vitest: Vitest, root: string, extraDirs: string[] = []): (abs: string) => boolean {
  const dirs = new Set<string>()
  const addAbs = (abs: string) => {
    dirs.add(abs)
    dirs.add(realish(abs))
  }
  for (const d of extraDirs) addAbs(path.resolve(d))
  const addDir = (p: unknown, base = root) => {
    if (typeof p !== 'string' || !p) return
    let abs = path.resolve(base, p)
    // Vitest resolves Vite's cacheDir to `<cacheDir>/vitest/<hash>`; `.vitest/attachments`.
    if (path.basename(path.dirname(abs)) === 'vitest') abs = path.dirname(path.dirname(abs))
    else if (path.basename(path.dirname(abs)) === '.vitest') abs = path.dirname(abs)
    addAbs(abs)
  }
  const config = vitest.config as unknown as Record<string, any>
  addDir(vitest.vite?.config?.cacheDir)
  addDir(config.attachmentsDir)
  addDir(config.coverage?.reportsDirectory)
  const globs: Array<{ base: string; patterns: string[] }> = []
  for (const p of vitest.projects) {
    addDir(p.vite?.config?.cacheDir)
    const pc = p.config as unknown as Record<string, any>
    const base = path.resolve(pc.dir ?? pc.root ?? root)
    const patterns = [...(pc.include ?? [])]
    if (pc.typecheck?.enabled) patterns.push(...(pc.typecheck.include ?? []))
    if (patterns.length) globs.push({ base, patterns })
  }
  const names = new Set([...dirs].map((d) => path.basename(d)))
  return (abs) => {
    if (names.has(path.basename(abs)) && (dirs.has(abs) || dirs.has(realish(abs)))) return true
    for (const { base, patterns } of globs) {
      // toRootRelative compares real paths when one side is spelled through a symlink.
      const rel = toRootRelative(base, abs)
      if (rel.startsWith('../') || rel === '..') continue
      if (patterns.some((g) => path.matchesGlob(rel, g))) return true
    }
    return false
  }
}

/** Vitest's worker count for this run (`maxWorkers`), or the machine's parallelism. */
export function maxWorkersOf(vitest: Vitest): number {
  const n = Number((vitest.config as any).maxWorkers)
  return Number.isFinite(n) && n > 0 ? n : Math.max(1, os.availableParallelism() - 1)
}

/** Built-in reporters that only print to the terminal, so a second run just prints more. */
const TERMINAL_REPORTERS = new Set(['default', 'verbose', 'dot', 'basic', 'tree', 'minimal', 'agent', 'hanging-process'])

/**
 * The first configured reporter whose output is one document per Vitest run (json,
 * junit, html, tap, blob, github-actions and custom reporters), if any. A second `runTestSpecifications` call makes such a reporter
 * replace or repeat its output, so it would only describe the last batch.
 */
export function singleRunReporter(vitest: Vitest): string | undefined {
  const config = vitest.config as unknown as Record<string, any>
  for (const r of (config.reporters ?? []) as unknown[]) {
    const name = Array.isArray(r) ? r[0] : r
    if (typeof name !== 'string') return 'a custom reporter'
    if (!TERMINAL_REPORTERS.has(name)) return `the ${name} reporter`
  }
  return undefined
}

/** True if the last run was cancelled or reached `--bail`. */
export function bailed(vitest: Vitest): boolean {
  const v = vitest as any
  if (v.isCancelling) return true
  const bail = Number(vitest.config.bail ?? 0)
  if (!bail) return false
  const failed = typeof v.state?.getCountOfFailedTests === 'function' ? v.state.getCountOfFailedTests() : 0
  return failed >= bail
}

export function computeExitCode(
  vitest: Vitest,
  result: { testModules: ReadonlyArray<{ state(): string }>; unhandledErrors: unknown[] },
): number {
  const ignoreUnhandled = !!(vitest.config as any).dangerouslyIgnoreUnhandledErrors
  if (result.unhandledErrors.length && !ignoreUnhandled) return 1
  if (result.testModules.some((m) => m.state() === 'failed')) return 1
  const code = process.exitCode
  return typeof code === 'number' && code !== 0 ? code : 0
}

/** A spec that ran only part of its tests (line / id / name filters). */
export function isPartialSpec(spec: TestSpecification): boolean {
  const s = spec as any
  return !!(s.testLines?.length || s.testIds?.length || s.testNames?.length || s.testNamePattern || s.testTagsFilter?.length)
}

/**
 * Why the injected collector's record cannot be trusted for `project`, if so.
 *  - browser mode: tests run in a browser, not in the worker the collector reads;
 *  - `experimental.viteModuleRunner: false`: modules are native imports, the
 *    worker's module cache stays empty;
 *  - `isolate: false`: modules of earlier files stay cached, so the record (and the
 *    key) would depend on file order;
 *  - `sequence.hooks: 'parallel'`: imports made in other afterAll hooks can be missed.
 */
export function collectorUnreliable(_compat: Compat, project: TestProject): string | undefined {
  const c = project.config as unknown as Record<string, any>
  if (c.browser?.enabled) return 'browser mode is not supported below Vitest 5.0.4'
  if (c.experimental?.viteModuleRunner === false) return 'experimental.viteModuleRunner: false is not supported below Vitest 5.0.4'
  const isolate = c.isolate ?? c.poolOptions?.[c.pool]?.isolate
  if (isolate === false || c.poolOptions?.[c.pool]?.isolate === false) return 'isolate: false is not supported below Vitest 5.0.4'
  if (c.sequence?.hooks === 'parallel') return "sequence.hooks: 'parallel' is not supported below Vitest 5.0.4"
  return undefined
}

/**
 * Why `project` keys on the whole lockfile in packages mode, if it must: the
 * node_modules files its tests load cannot be told (browser mode loads them in
 * the browser; without the module runner Vitest does not record node_modules).
 */
export function wholeLockfileReason(project: TestProject): string | undefined {
  const c = project.config as unknown as Record<string, any>
  if (c.browser?.enabled) return 'browser mode'
  if (c.experimental?.viteModuleRunner === false) return 'experimental.viteModuleRunner: false'
  return undefined
}

export function toList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]
}

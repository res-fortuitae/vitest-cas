import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Deterministic, path-independent serialization of resolved config values for the
 * `options` fingerprint part.
 *
 *  - object keys are sorted; `undefined` values and symbol keys are dropped;
 *  - functions serialize as their source (`toString()`), RegExps as `/source/flags`,
 *    Maps / Sets as entry lists, typed arrays as base64, bigints as `<n>n`;
 *  - cycles become `"[Circular]"`, nesting deeper than 32 becomes `"[Deep]"`;
 *  - in every string, each occurrence of one of `paths` (absolute directories, e.g.
 *    the root and its realpath) is replaced by its label (`<root>`), so the result
 *    is the same in every worktree and on every machine.
 */
export function stableStringify(value: unknown, paths: ReadonlyArray<readonly [abs: string, label: string]> = []): string {
  // Longest first, so a nested path is replaced before its parent.
  const subs = [...paths].filter(([p]) => p.length > 1).sort((a, b) => b[0].length - a[0].length)
  const str = (s: string): string => {
    for (const [p, label] of subs) if (s.includes(p)) s = s.split(p).join(label)
    return s
  }
  const stack = new Set<object>()
  const norm = (v: unknown, depth: number): unknown => {
    switch (typeof v) {
      case 'string':
        return str(v)
      case 'number':
        return Number.isFinite(v) ? v : String(v)
      case 'boolean':
        return v
      case 'bigint':
        return `${v}n`
      case 'function':
        return { $fn: str(Function.prototype.toString.call(v)) }
      case 'undefined':
      case 'symbol':
        return undefined
    }
    if (v === null) return null
    const o = v as object
    if (depth > 32) return '[Deep]'
    if (stack.has(o)) return '[Circular]'
    stack.add(o)
    try {
      if (o instanceof RegExp) return { $re: str(`/${o.source}/${o.flags}`) }
      if (o instanceof Date) return { $date: Number.isNaN(o.getTime()) ? 'invalid' : o.toISOString() }
      if (ArrayBuffer.isView(o)) return { $bytes: Buffer.from(o.buffer, o.byteOffset, o.byteLength).toString('base64') }
      if (o instanceof Map) return { $map: [...o.entries()].map(([k, x]) => [norm(k, depth + 1), norm(x, depth + 1) ?? null]) }
      if (o instanceof Set) return { $set: [...o.values()].map((x) => norm(x, depth + 1) ?? null) }
      if (Array.isArray(o)) return o.map((x) => norm(x, depth + 1) ?? null)
      const out: Record<string, unknown> = {}
      const proto = Object.getPrototypeOf(o)
      if (proto !== null && proto !== Object.prototype) {
        const name = (proto.constructor as { name?: unknown } | undefined)?.name
        if (typeof name === 'string' && name) out.$class = name
      }
      for (const k of Object.keys(o).sort()) {
        let x: unknown
        try {
          x = (o as Record<string, unknown>)[k]
        } catch {
          x = '[Throws]'
        }
        const n = norm(x, depth + 1)
        if (n !== undefined) out[str(k)] = n
      }
      return out
    } finally {
      stack.delete(o)
    }
  }
  return JSON.stringify(norm(value, 0) ?? null)
}

function pick(obj: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    const v = (obj as Record<string, unknown>)[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * Resolved project config fields that can change a test's outcome. Deliberately
 * excludes reporters, output, filters, watch, shard, cache dirs, worker counts,
 * snapshot update mode and anything machine specific (api tokens, cpu counts).
 */
const PROJECT_FIELDS = [
  'environment',
  'environmentOptions',
  'globals',
  'pool',
  'poolOptions',
  'execArgv',
  'isolate',
  'fileParallelism',
  'testTimeout',
  'hookTimeout',
  'retry',
  'repeats',
  'mode',
  'typecheck',
  'env',
  'alias',
  'deps',
  'css',
  'expect',
  'fakeTimers',
  'unstubEnvs',
  'unstubGlobals',
  'restoreMocks',
  'clearMocks',
  'mockReset',
  'defines',
  'setupFiles',
  'globalSetup',
  'runner',
  'maxConcurrency',
  'includeSource',
  'snapshotSerializers',
  'snapshotEnvironment',
  'resolveSnapshotPath',
  'chaiConfig',
  'diff',
  'tags',
  'experimental',
  'dangerouslyIgnoreUnhandledErrors',
  'injectCjsGlobals',
  // Vitest 3.2 only (removed in 4.0)
  'environmentMatchGlobs',
  'poolMatchGlobs',
  'testTransformMode',
  // Vitest 4.x+
  'viteDefine',
  'detectAsyncLeaks',
] as const

const RESOLVE_FIELDS = ['conditions', 'externalConditions', 'mainFields', 'extensions', 'alias', 'dedupe', 'preserveSymlinks'] as const

/** Minimal structural view of a Vitest TestProject (keeps this module free of vitest types). */
export interface ProjectLike {
  config: Record<string, any>
  vite?: { config?: Record<string, any> }
}

/** The result-affecting subset of a project's resolved config, as a plain object. */
export function resultAffectingOptions(project: ProjectLike): Record<string, unknown> {
  const c = project.config
  const vite = project.vite?.config ?? {}
  const sequence = c.sequence ?? {}
  const experimental = { ...(c.experimental ?? {}) }
  // Forced on by vitest-cas itself; reporting-only knobs.
  delete experimental.recordDependencies
  delete experimental.importDurations
  delete experimental.diagnostics
  return {
    project: pick(c, PROJECT_FIELDS),
    experimental,
    browser: pick(c.browser, ['enabled', 'name', 'provider', 'instances']),
    server: { deps: c.server?.deps },
    // `seed` is random per run unless shuffling, where it decides the order.
    sequence: {
      shuffle: sequence.shuffle,
      concurrent: sequence.concurrent,
      hooks: sequence.hooks,
      setupFiles: sequence.setupFiles,
      ...(sequence.shuffle ? { seed: sequence.seed } : {}),
    },
    snapshot: pick(c.snapshotOptions, ['expand', 'snapshotFormat']),
    vite: {
      mode: vite.mode,
      define: vite.define,
      envPrefix: vite.envPrefix,
      resolve: pick(vite.resolve, RESOLVE_FIELDS),
      ssrResolve: pick(vite.ssr?.resolve, ['conditions', 'externalConditions']),
    },
  }
}

/** `[abs, label]` substitutions for `root` (and its realpath) and an optional workspace dir. */
export function pathLabels(root: string, workspace?: string): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const add = (p: string | undefined, label: string) => {
    if (!p) return
    const abs = resolve(p)
    const forms = new Set([abs])
    try {
      forms.add(realpathSync(abs))
    } catch {}
    for (const f of [...forms]) {
      out.push([f, label])
      // `file://` URL form (Vitest 3.2 puts e.g. setup files there); only differs
      // from `file://` + path when the path has characters needing escapes.
      const href = pathToFileURL(f).href
      if (href !== `file://${f}`) out.push([href, label])
    }
  }
  add(root, '<root>')
  if (workspace && resolve(workspace) !== resolve(root)) add(workspace, '<workspace>')
  return out
}

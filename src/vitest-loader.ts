/**
 * Loads `vitest/node` from the USER'S project (the Vitest root), not from wherever
 * vitest-cas itself is installed: a globally / separately installed vitest-cas must
 * drive the project's own Vitest, whose version may differ from ours.
 */
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export type VitestNode = typeof import('vitest/node')

export interface LoadedVitest {
  mod: VitestNode
  /** version from the resolved vitest package.json ('unknown' if unreadable) */
  version: string
  /** real path of the resolved vitest package directory */
  dir: string
}

/** The project has no Vitest, or it cannot be loaded. */
export class VitestNotLoaded extends Data.TaggedError('VitestNotLoaded')<{ readonly message: string; readonly cause?: unknown }> {}

let warnedFallback = false

/** Walks up from a file inside the vitest package to its package.json. */
function packageDirOf(file: string): string | undefined {
  let dir = path.dirname(file)
  for (;;) {
    const pj = path.join(dir, 'package.json')
    if (existsSync(pj)) {
      try {
        if (JSON.parse(readFileSync(pj, 'utf8')).name === 'vitest') return dir
      } catch {}
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function versionOf(dir: string | undefined): string {
  if (!dir) return 'unknown'
  try {
    return String(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? 'unknown')
  } catch {
    return 'unknown'
  }
}

/**
 * Resolves `vitest/node` the way Node would for a module in `root` (walking up the
 * `node_modules` chain; symlinks, e.g. pnpm's, are followed to the real path).
 * Falls back to vitest-cas's own `vitest/node`, with a warning, when the project
 * has none.
 */
export const loadVitest = Effect.fn('vitest-cas.loadVitest')(function* (from: string) {
  const root = path.resolve(from)
  let resolved = resolveVitest(path.join(root, 'package.json'))
  if (!resolved) {
    resolved = resolveVitest(import.meta.url)
    if (!resolved) return yield* new VitestNotLoaded({ message: `vitest-cas: cannot find vitest from ${root} (install vitest in the project)` })
    if (!warnedFallback) {
      warnedFallback = true
      yield* Effect.logWarning(`vitest-cas: warning: vitest not found from ${root}; using vitest-cas's own copy`)
    }
  }
  const file = resolved
  const dir = packageDirOf(file) ?? path.dirname(file)
  const mod = yield* Effect.tryPromise({
    try: () => import(pathToFileURL(file).href) as Promise<VitestNode>,
    catch: (cause) => new VitestNotLoaded({ message: `vitest-cas: cannot load ${file}`, cause }),
  })
  return { mod, version: versionOf(dir), dir } satisfies LoadedVitest as LoadedVitest
})

function resolveVitest(from: string): string | undefined {
  try {
    return createRequire(from).resolve('vitest/node')
  } catch {
    return undefined
  }
}

/** `--root <dir>` / `--root=<dir>` / `-r <dir>` from raw vitest args, else cwd. */
export function rootFromArgs(args: string[], cwd = process.cwd()): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') break
    if ((a === '--root' || a === '-r') && args[i + 1] !== undefined) return path.resolve(cwd, args[i + 1]!)
    if (a.startsWith('--root=')) return path.resolve(cwd, a.slice('--root='.length))
  }
  return cwd
}

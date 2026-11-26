/**
 * Loads `vitest/node` from the USER'S project (the Vitest root), not from wherever
 * vitest-cas itself is installed: a globally / separately installed vitest-cas must
 * drive the project's own Vitest, whose version may differ from ours.
 */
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

const cache = new Map<string, Promise<LoadedVitest>>()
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
export function loadVitest(root: string, warn: (msg: string) => void = defaultWarn): Promise<LoadedVitest> {
  const key = path.resolve(root)
  let p = cache.get(key)
  if (!p) {
    p = doLoad(key, warn)
    cache.set(key, p)
    p.catch(() => cache.delete(key))
  }
  return p
}

async function doLoad(root: string, warn: (msg: string) => void): Promise<LoadedVitest> {
  let resolved: string | undefined
  try {
    resolved = createRequire(path.join(root, 'package.json')).resolve('vitest/node')
  } catch {}
  if (!resolved) {
    try {
      resolved = createRequire(import.meta.url).resolve('vitest/node')
    } catch {
      throw new Error(`vitest-cas: cannot find vitest from ${root} (install vitest in the project)`)
    }
    if (!warnedFallback) {
      warnedFallback = true
      warn(`vitest-cas: warning: vitest not found from ${root}; using vitest-cas's own copy`)
    }
  }
  const dir = packageDirOf(resolved) ?? path.dirname(resolved)
  const mod = (await import(pathToFileURL(resolved).href)) as VitestNode
  return { mod, version: versionOf(dir), dir }
}

function defaultWarn(msg: string): void {
  process.stderr.write(`${msg}\n`)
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

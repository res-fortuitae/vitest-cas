import { readFile } from 'node:fs/promises'
import type { RecordedDeps } from './types.js'

type ProjectDeps = RecordedDeps['projects'] extends Map<string, infer V> ? V : never

class Malformed extends Error {}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Maps an `{ deps: number[] }` entry to paths. Non-integer / out-of-range indices are ignored. */
function resolveEntry(entry: unknown, modules: string[], version: 1 | 2): string[] {
  // version 2: `{ at, deps: number[] }`; version 1 (Vitest 5.0.x): `number[]`.
  const list = version === 1 ? (Array.isArray(entry) ? entry : undefined) : isObject(entry) && Array.isArray(entry.deps) ? entry.deps : undefined
  if (!list) throw new Malformed()
  const out = new Set<string>()
  for (const i of list) {
    if (typeof i !== 'number') throw new Malformed()
    if (Number.isInteger(i) && i >= 0 && i < modules.length) out.add(modules[i]!)
  }
  return [...out]
}

function parseProject(raw: unknown, version: 1 | 2): ProjectDeps {
  if (!isObject(raw)) throw new Malformed()
  const modules = raw.modules
  if (!Array.isArray(modules) || !modules.every((m): m is string => typeof m === 'string')) throw new Malformed()
  const config = raw.config === undefined ? [] : resolveEntry(raw.config, modules, version)
  const globalSetup = raw.globalSetup === undefined ? [] : resolveEntry(raw.globalSetup, modules, version)
  if (!isObject(raw.files)) throw new Malformed()
  const files = new Map<string, string[]>()
  for (const [file, entry] of Object.entries(raw.files)) {
    const deps = resolveEntry(entry, modules, version)
    if (!deps.includes(file)) deps.unshift(file)
    files.set(file, deps)
  }
  return { config, globalSetup, files }
}

/**
 * Parses an already-decoded `dependencies.json` value: format version 2 (Vitest
 * 5.1+) or 1 (Vitest 5.0.4 – 5.0.x, no `at` timestamps and no `config` entry).
 */
export function parseRecordedDependencies(raw: unknown): RecordedDeps | undefined {
  if (!isObject(raw) || (raw.version !== 1 && raw.version !== 2) || !isObject(raw.projects)) return undefined
  try {
    const projects = new Map<string, ProjectDeps>()
    for (const [name, p] of Object.entries(raw.projects)) projects.set(name, parseProject(p, raw.version as 1 | 2))
    return { projects }
  } catch (err) {
    if (err instanceof Malformed) return undefined
    throw err
  }
}

/** `at` timestamps of the file records, keyed `project\0file`. */
export function recordTimes(raw: unknown): Map<string, number> {
  const out = new Map<string, number>()
  if (!isObject(raw) || !isObject(raw.projects)) return out
  for (const [name, project] of Object.entries(raw.projects)) {
    const files = isObject(project) ? project.files : undefined
    if (!isObject(files)) continue
    for (const [f, entry] of Object.entries(files)) {
      if (isObject(entry) && typeof entry.at === 'number') out.set(`${name}\0${f}`, entry.at)
    }
  }
  return out
}

/** Reads `dependencies.json` once and returns both the records and their `at` times. */
export async function readRecordedDependenciesWithTimes(
  path: string,
): Promise<{ deps: RecordedDeps; times: Map<string, number> } | undefined> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
  const deps = parseRecordedDependencies(raw)
  return deps ? { deps, times: recordTimes(raw) } : undefined
}

/**
 * Parses Vitest 5.1's `dependencies.json` (format version 2). Resolves
 * undefined if the file is missing, unreadable, not JSON, of another version,
 * or structurally malformed.
 */
export async function readRecordedDependencies(path: string): Promise<RecordedDeps | undefined> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
  return parseRecordedDependencies(raw)
}

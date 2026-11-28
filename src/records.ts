import { MANIFEST_MAX_ENTRIES, type ManifestRecord, type ResultRecord } from './types.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value))
}

function parse(buf: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(buf))
  } catch {
    return undefined
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Returns a clean ResultRecord only for a well-formed v1 *passed* record. */
export function decodeResult(buf: Uint8Array): ResultRecord | undefined {
  const r = parse(buf)
  if (!isObject(r)) return undefined
  if (r.v !== 1 || r.state !== 'passed') return undefined
  if (typeof r.project !== 'string' || typeof r.file !== 'string') return undefined
  if (typeof r.host !== 'string' || typeof r.vitest !== 'string') return undefined
  if (!isFiniteNumber(r.tests) || !Number.isInteger(r.tests) || r.tests < 0) return undefined
  if (!isFiniteNumber(r.duration) || !isFiniteNumber(r.createdAt)) return undefined
  return {
    v: 1,
    project: r.project,
    file: r.file,
    state: 'passed',
    tests: r.tests,
    duration: r.duration,
    createdAt: r.createdAt,
    host: r.host,
    vitest: r.vitest,
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeDeps(deps: string[]): string[] {
  return [...new Set(deps)].sort(cmp)
}

function sameEntry(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/** Validates a v1 manifest; entries are re-normalized and capped. */
export function decodeManifest(buf: Uint8Array): ManifestRecord | undefined {
  const m = parse(buf)
  if (!isObject(m) || m.v !== 1 || !Array.isArray(m.entries)) return undefined
  const entries: string[][] = []
  for (const e of m.entries) {
    if (!Array.isArray(e) || !e.every((d): d is string => typeof d === 'string')) return undefined
    const norm = normalizeDeps(e)
    if (!entries.some((x) => sameEntry(x, norm))) entries.push(norm)
  }
  return { v: 1, entries: entries.slice(0, MANIFEST_MAX_ENTRIES) }
}

/**
 * New manifest with `deps` (normalized) as the most recent entry, any identical
 * older entry removed, capped at MANIFEST_MAX_ENTRIES (oldest dropped).
 */
export function mergeManifest(prev: ManifestRecord | undefined, deps: string[]): ManifestRecord {
  const head = normalizeDeps(deps)
  const rest = (prev?.entries ?? []).map(normalizeDeps).filter((e) => !sameEntry(e, head))
  const entries: string[][] = [head]
  for (const e of rest) if (!entries.some((x) => sameEntry(x, e))) entries.push(e)
  return { v: 1, entries: entries.slice(0, MANIFEST_MAX_ENTRIES) }
}

/** Union of manifests, in order (e.g. local before remote), deduped, capped; undefined if none. */
export function unionManifests(list: Array<ManifestRecord | undefined>): ManifestRecord | undefined {
  const entries: string[][] = []
  let any = false
  for (const m of list) {
    if (!m) continue
    any = true
    for (const e of m.entries) {
      const norm = normalizeDeps(e)
      if (!entries.some((x) => sameEntry(x, norm))) entries.push(norm)
    }
  }
  return any ? { v: 1, entries: entries.slice(0, MANIFEST_MAX_ENTRIES) } : undefined
}

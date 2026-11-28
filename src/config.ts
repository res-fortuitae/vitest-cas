import os from 'node:os'
import path from 'node:path'
import type { CasOptions, LockfileMode, NodeGranularity } from './types.js'

export const DEFAULT_CAS_DIR = '~/.cache/vitest-cas'
export const DEFAULT_DEDUPE_TIMEOUT_MS = 300_000
export const DEFAULT_REMOTE_CONNECTIONS = 64
export const DEFAULT_REMOTE_LEASE_TTL_MS = 120_000

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const v = value.trim().toLowerCase() as T
  if (!allowed.includes(v)) throw new Error(`vitest-cas: invalid ${name} ${JSON.stringify(value)} (expected ${allowed.join('|')})`)
  return v
}

export const LOCKFILE_MODES = ['whole', 'packages'] as const satisfies readonly LockfileMode[]
export const NODE_GRANULARITIES = ['major', 'minor', 'exact'] as const satisfies readonly NodeGranularity[]

/** Expands a leading `~` / `~/` to the home directory and resolves to an absolute path. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return path.resolve(p)
}

/** Splits a comma separated list, trimming and dropping empty items. */
export function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** "1", "true", "yes", "on" → true; "0", "false", "no", "off", "" → false; otherwise undefined. */
export function parseBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const v = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off', ''].includes(v)) return false
  return undefined
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

function parseIntOr(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/**
 * Resolves the effective options. Precedence: flags > env > defaults.
 * A flag that is `undefined` is treated as "not given".
 *
 * Env vars:
 *  VITEST_CAS_DIR, VITEST_CAS_REMOTE_URL, VITEST_CAS_TOKEN, VITEST_CAS_TEAM,
 *  VITEST_CAS_REMOTE_READONLY, VITEST_CAS_SIGNATURE_KEY, VITEST_CAS_ENV,
 *  VITEST_CAS_INPUTS, and additionally VITEST_CAS_NO_CACHE (comma separated globs),
 *  VITEST_CAS_SALT, VITEST_CAS_READ, VITEST_CAS_WRITE, VITEST_CAS_DEDUPE (booleans),
 *  VITEST_CAS_DEDUPE_TIMEOUT_MS, VITEST_CAS_STRICT_DIRS (boolean, default on),
 *  VITEST_CAS_LOCKFILE (whole|packages), VITEST_CAS_NODE (major|minor|exact),
 *  VITEST_CAS_REMOTE_DEDUPE (boolean, default off), VITEST_CAS_REMOTE_CONNECTIONS,
 *  VITEST_CAS_REMOTE_LEASE_TTL_MS.
 */
export function resolveCasOptions(flags: Partial<CasOptions>, env: NodeJS.ProcessEnv = process.env): CasOptions {
  const pick = <T>(flag: T | undefined, fromEnv: T | undefined, def: T): T =>
    flag !== undefined ? flag : fromEnv !== undefined ? fromEnv : def

  const opts: CasOptions = {
    dir: expandHome(pick(nonEmpty(flags.dir), nonEmpty(env.VITEST_CAS_DIR), DEFAULT_CAS_DIR)),
    remoteReadOnly: pick(flags.remoteReadOnly, parseBool(env.VITEST_CAS_REMOTE_READONLY), false),
    env: pick(flags.env, splitList(env.VITEST_CAS_ENV), []),
    inputs: pick(flags.inputs, splitList(env.VITEST_CAS_INPUTS), []),
    noCache: pick(flags.noCache, splitList(env.VITEST_CAS_NO_CACHE), []),
    read: pick(flags.read, parseBool(env.VITEST_CAS_READ), true),
    write: pick(flags.write, parseBool(env.VITEST_CAS_WRITE), true),
    dedupe: pick(flags.dedupe, parseBool(env.VITEST_CAS_DEDUPE), true),
    dedupeTimeoutMs: pick(flags.dedupeTimeoutMs, parseIntOr(env.VITEST_CAS_DEDUPE_TIMEOUT_MS), DEFAULT_DEDUPE_TIMEOUT_MS),
    strictDirs: pick(flags.strictDirs, parseBool(env.VITEST_CAS_STRICT_DIRS), true),
    lockfile: pick(flags.lockfile, oneOf(env.VITEST_CAS_LOCKFILE, LOCKFILE_MODES, 'VITEST_CAS_LOCKFILE'), 'packages'),
    node: pick(flags.node, oneOf(env.VITEST_CAS_NODE, NODE_GRANULARITIES, 'VITEST_CAS_NODE'), 'minor'),
    remoteDedupe: pick(flags.remoteDedupe, parseBool(env.VITEST_CAS_REMOTE_DEDUPE), false),
    remoteConnections: Math.max(1, pick(flags.remoteConnections, parseIntOr(env.VITEST_CAS_REMOTE_CONNECTIONS), DEFAULT_REMOTE_CONNECTIONS)),
    remoteLeaseTtlMs: Math.max(1000, pick(flags.remoteLeaseTtlMs, parseIntOr(env.VITEST_CAS_REMOTE_LEASE_TTL_MS), DEFAULT_REMOTE_LEASE_TTL_MS)),
  }
  const optional = {
    remoteUrl: pick(nonEmpty(flags.remoteUrl), nonEmpty(env.VITEST_CAS_REMOTE_URL), undefined),
    token: pick(nonEmpty(flags.token), nonEmpty(env.VITEST_CAS_TOKEN), undefined),
    team: pick(nonEmpty(flags.team), nonEmpty(env.VITEST_CAS_TEAM), undefined),
    signatureKey: pick(nonEmpty(flags.signatureKey), nonEmpty(env.VITEST_CAS_SIGNATURE_KEY), undefined),
    salt: pick(nonEmpty(flags.salt), nonEmpty(env.VITEST_CAS_SALT), undefined),
  }
  for (const [k, v] of Object.entries(optional)) {
    if (v !== undefined) (opts as unknown as Record<string, unknown>)[k] = v
  }
  return opts
}

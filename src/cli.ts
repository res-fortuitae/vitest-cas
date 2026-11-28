#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { ParseArgsConfig } from 'node:util'
import { LOCKFILE_MODES, NODE_GRANULARITIES, resolveCasOptions, splitList } from './config.js'
import { isPackageEntry, PKG_PREFIX } from './fingerprint.js'
import { startCasServer } from './server.js'
import { LocalStore } from './store/local.js'
import type { CasOptions } from './types.js'

const HELP = `vitest-cas — content-addressed, shareable test result cache for Vitest

Usage:
  vitest-cas run [cas options] [vitest args/filters...] [-- vitest args...]
  vitest-cas explain <testfile> [cas options] [vitest args...]
  vitest-cas serve [--cas-dir D] [--port 3939] [--host 127.0.0.1] [--token T] [--readonly-token T] [--signature-key K] [--no-extensions]
  vitest-cas sync [--cas-dir D] [--remote-url U]   upload results queued while the remote was unavailable
  vitest-cas stats [--cas-dir D]
  vitest-cas clean [--cas-dir D] [--older-than 7d]

Cache options (run / explain):
  --cas-dir <dir>         local store, shared by all worktrees   ($VITEST_CAS_DIR, default ~/.cache/vitest-cas)
  --remote-url <url>      Turborepo-protocol remote cache        ($VITEST_CAS_REMOTE_URL)
  --remote-readonly       never upload to the remote             ($VITEST_CAS_REMOTE_READONLY=1)
  --no-read               always run, but still record results
  --no-write              do not record results
  --no-dedupe             do not wait for other local processes running the same file
  --salt <s>              extra key component; change to invalidate everything ($VITEST_CAS_SALT)
  --cas-env <A,B>         env vars that are part of the key     ($VITEST_CAS_ENV)
  --cas-inputs <g1,g2>    extra input globs that are part of the key ($VITEST_CAS_INPUTS)
  --no-cache-glob <glob>  test files never served from cache (repeatable)
  --no-cas-strict-dirs    do not key on directory listings around dependencies ($VITEST_CAS_STRICT_DIRS=0)
  --cas-lockfile <m>      packages (default): per-test lock entries; whole: any lockfile change misses ($VITEST_CAS_LOCKFILE)
  --cas-node <g>          node version in the key: major | minor (default) | exact ($VITEST_CAS_NODE)
  --cas-remote-dedupe     wait for other machines running the same files (vitest-cas serve only) ($VITEST_CAS_REMOTE_DEDUPE=1)
  --cas-verbose           list every file served from cache
Also: $VITEST_CAS_TOKEN, $VITEST_CAS_TEAM, $VITEST_CAS_SIGNATURE_KEY, $VITEST_CAS_DEDUPE_TIMEOUT_MS,
$VITEST_CAS_REMOTE_CONNECTIONS, $VITEST_CAS_REMOTE_LEASE_TTL_MS.

Every other argument is passed to Vitest (as for \`vitest run\`).
`

type OptionsConfig = NonNullable<ParseArgsConfig['options']>

class UsageError extends Error {}

const CAS_RUN_OPTIONS = {
  'cas-dir': { type: 'string' },
  'remote-url': { type: 'string' },
  'remote-readonly': { type: 'boolean' },
  'no-read': { type: 'boolean' },
  'no-write': { type: 'boolean' },
  'no-dedupe': { type: 'boolean' },
  salt: { type: 'string' },
  'cas-env': { type: 'string', multiple: true },
  'cas-inputs': { type: 'string', multiple: true },
  'no-cache-glob': { type: 'string', multiple: true },
  'no-cas-strict-dirs': { type: 'boolean' },
  'cas-lockfile': { type: 'string' },
  'cas-node': { type: 'string' },
  'cas-remote-dedupe': { type: 'boolean' },
  'cas-verbose': { type: 'boolean' },
} satisfies OptionsConfig

/**
 * Splits argv into our own flags and the rest (passed through to Vitest, in order).
 * Unknown options are not errors: they belong to Vitest.
 */
export function splitArgs(
  args: string[],
  options: OptionsConfig,
): { values: Record<string, string | boolean | string[] | undefined>; rest: string[] } {
  const { values, tokens } = parseArgs({ args, options, strict: false, allowPositionals: true, tokens: true })
  const consumed = new Set<number>()
  let terminator: number | undefined
  for (const t of tokens ?? []) {
    if (t.kind === 'option-terminator') {
      terminator = t.index
      break
    }
    if (t.kind === 'option' && Object.hasOwn(options, t.name)) {
      consumed.add(t.index)
      if (t.value !== undefined && !t.inlineValue) consumed.add(t.index + 1)
    }
  }
  const rest: string[] = []
  args.forEach((a, i) => {
    if (terminator !== undefined && i === terminator) return
    if (terminator !== undefined && i > terminator) return void rest.push(a)
    if (!consumed.has(i)) rest.push(a)
  })
  // Unknown options parsed in non-strict mode are booleans/strings in `values`; keep only ours.
  const own: Record<string, string | boolean | string[] | undefined> = {}
  for (const k of Object.keys(options)) own[k] = values[k] as string | boolean | string[] | undefined
  return { values: own, rest }
}

function listFlag(v: unknown): string[] | undefined {
  if (v === undefined) return undefined
  const arr = Array.isArray(v) ? v : [v]
  return arr.flatMap((s) => splitList(String(s)) ?? [])
}

export function casFlagsFromValues(values: Record<string, unknown>): Partial<CasOptions> {
  const flags: Partial<CasOptions> = {}
  if (typeof values['cas-dir'] === 'string') flags.dir = values['cas-dir']
  if (typeof values['remote-url'] === 'string') flags.remoteUrl = values['remote-url']
  if (values['remote-readonly'] === true) flags.remoteReadOnly = true
  if (values['no-read'] === true) flags.read = false
  if (values['no-write'] === true) flags.write = false
  if (values['no-dedupe'] === true) flags.dedupe = false
  if (values['no-cas-strict-dirs'] === true) flags.strictDirs = false
  if (values['cas-remote-dedupe'] === true) flags.remoteDedupe = true
  if (typeof values['cas-lockfile'] === 'string') {
    const v = values['cas-lockfile']
    if (!(LOCKFILE_MODES as readonly string[]).includes(v)) throw new UsageError(`invalid --cas-lockfile ${JSON.stringify(v)} (whole|packages)`)
    flags.lockfile = v as CasOptions['lockfile']
  }
  if (typeof values['cas-node'] === 'string') {
    const v = values['cas-node']
    if (!(NODE_GRANULARITIES as readonly string[]).includes(v)) throw new UsageError(`invalid --cas-node ${JSON.stringify(v)} (major|minor|exact)`)
    flags.node = v as CasOptions['node']
  }
  if (typeof values.salt === 'string') flags.salt = values.salt
  const env = listFlag(values['cas-env'])
  if (env) flags.env = env
  const inputs = listFlag(values['cas-inputs'])
  if (inputs) flags.inputs = inputs
  if (values['no-cache-glob'] !== undefined) flags.noCache = (values['no-cache-glob'] as string[]).slice()
  return flags
}

/** Parses pass-through args like `vitest run` would. */
async function parseVitestArgs(rest: string[]): Promise<{ filters: string[]; options: Record<string, unknown> }> {
  const { loadVitest, rootFromArgs } = await import('./vitest-loader.js')
  const { parseCLI } = (await loadVitest(rootFromArgs(rest))).mod
  const { filter, options } = parseCLI(['vitest', 'run', ...rest])
  const opts = options as Record<string, any>
  // Mirrors vitest's own CLI normalization.
  if (opts.exclude) {
    opts.cliExclude = Array.isArray(opts.exclude) ? opts.exclude : [opts.exclude]
    delete opts.exclude
  }
  if (filter.some((f) => f.includes(':'))) opts.includeTaskLocation ??= true
  if (typeof opts.typecheck?.only === 'boolean') opts.typecheck.enabled ??= true
  const filters = filter.map((f) => f.replace(/\\/g, '/'))
  return { filters, options: opts }
}

function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)?$/.exec(s.trim())
  if (!m) throw new Error(`invalid duration ${JSON.stringify(s)} (e.g. 30m, 12h, 7d)`)
  const mult = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[(m[2] ?? 'd') as 'd']
  return Number(m[1]) * mult
}

function formatBytes(n: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`
}

/** Force exit if something (e.g. a stray handle in a test) keeps the process alive. */
function exitSoon(): void {
  setTimeout(() => process.exit(), 10_000).unref()
}

function wantsHelp(args: string[]): boolean {
  const end = args.indexOf('--')
  return (end === -1 ? args : args.slice(0, end)).some((a) => a === '--help' || a === '-h')
}

async function cmdRun(args: string[]): Promise<void> {
  if (wantsHelp(args)) return void process.stdout.write(HELP)
  const { values, rest } = splitArgs(args, CAS_RUN_OPTIONS)
  const cas = resolveCasOptions(casFlagsFromValues(values))
  const { filters, options } = await parseVitestArgs(rest)
  const { runCached } = await import('./runner.js')
  const result = await runCached({
    filters,
    vitestOptions: options,
    cas,
    ...(typeof options.root === 'string' && { root: options.root }),
    verbose: values['cas-verbose'] === true,
  })
  process.exitCode = result.exitCode
  if (result.remoteAbandoned) {
    // Connection attempts to an unreachable remote would keep the process alive until
    // undici's connect timeout (10s) although the run is over: exit once output is out.
    await flushStdio()
    process.exit()
  }
  exitSoon()
}

function flushStdio(): Promise<void> {
  const flush = (s: NodeJS.WriteStream) => new Promise<void>((resolve) => (s.writableLength ? s.write('', () => resolve()) : resolve()))
  return Promise.all([flush(process.stdout), flush(process.stderr)]).then(() => {})
}

async function cmdExplain(args: string[]): Promise<void> {
  if (wantsHelp(args)) return void process.stdout.write(HELP)
  const { values, rest } = splitArgs(args, CAS_RUN_OPTIONS)
  const cas = resolveCasOptions(casFlagsFromValues(values))
  const { filters, options } = await parseVitestArgs(rest)
  if (!filters.length) throw new UsageError('explain: missing <testfile>')
  const { explain } = await import('./runner.js')
  const files = await explain({
    filters,
    vitestOptions: options,
    cas,
    ...(typeof options.root === 'string' && { root: options.root }),
    log: (m) => process.stderr.write(`${m}\n`),
  })
  const out: string[] = []
  if (!files.length) out.push(`no test files match ${filters.join(' ')}`)
  for (const f of files) {
    out.push(`${f.project ? `|${f.project}| ` : ''}${f.file} (pool ${f.pool})`)
    out.push(`  fingerprint: ${f.fingerprint.key}`)
    for (const [k, v] of Object.entries(f.fingerprint.parts)) out.push(`    ${k}: ${v}`)
    out.push(`  options: ${f.options}`)
    out.push(`  config files: ${f.configFiles.join(', ') || '(none)'}`)
    out.push(`  manifest key: ${f.manifestKey}`)
    out.push(`  lease key: ${f.leaseKey}`)
    if (f.noCache) out.push(`  never served from cache (${f.noCacheReason ?? 'no-cache glob or reads disabled'})`)
    if (!f.manifest) out.push(`  manifest: missing — no passing run recorded for this fingerprint`)
    else out.push(`  manifest: ${f.manifest.entries.length} dependency set(s)`)
    f.entries.forEach((e, i) => {
      out.push(`  [${i}] content key ${e.contentKey}: ${e.hit ? 'HIT' : 'miss'}`)
      if (e.record) {
        out.push(
          `      ${e.record.tests} tests, ${Math.round(e.record.duration)}ms, by ${e.record.host} at ${new Date(e.record.createdAt).toISOString()}`,
        )
      }
      for (const d of e.deps) out.push(isPackageEntry(d) ? `      (package) ${d.slice(PKG_PREFIX.length)}` : `      ${d}`)
    })
    out.push(`  => ${f.hit ? 'HIT (would be served from cache)' : 'MISS (would run)'}`)
  }
  process.stdout.write(`${out.join('\n')}\n`)
  exitSoon()
}

async function cmdServe(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      'cas-dir': { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      token: { type: 'string' },
      'readonly-token': { type: 'string' },
      'signature-key': { type: 'string' },
      'no-extensions': { type: 'boolean' },
    },
    strict: true,
  })
  const cas = resolveCasOptions(values['cas-dir'] ? { dir: values['cas-dir'] } : {})
  const port = Number(values.port ?? process.env.PORT ?? 3939)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`invalid --port ${values.port}`)
  const token = values.token ?? process.env.VITEST_CAS_SERVER_TOKEN
  const readOnlyToken = values['readonly-token'] ?? process.env.VITEST_CAS_SERVER_READONLY_TOKEN
  const signatureKey = values['signature-key'] ?? (process.env.VITEST_CAS_SIGNATURE_KEY || undefined)
  const server = await startCasServer({
    dir: cas.dir,
    port,
    ...(values.host !== undefined && { host: values.host }),
    ...(token !== undefined && { token }),
    ...(readOnlyToken !== undefined && { readOnlyToken }),
    ...(signatureKey !== undefined && { signatureKey }),
    ...(values['no-extensions'] && { extensions: false }),
  })
  process.stdout.write(`vitest-cas: serving ${cas.dir} at ${server.url}\n`)
  if (signatureKey) process.stdout.write('vitest-cas: uploads must carry a valid x-artifact-tag signature\n')
  if (!token && !readOnlyToken) process.stdout.write('vitest-cas: warning: no --token set, anyone who can reach it can read and write\n')
  const stop = () => {
    void server.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

async function cmdSync(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { 'cas-dir': { type: 'string' }, 'remote-url': { type: 'string' } }, strict: true })
  const cas = resolveCasOptions({
    ...(values['cas-dir'] && { dir: values['cas-dir'] }),
    ...(values['remote-url'] && { remoteUrl: values['remote-url'] }),
  })
  if (!cas.remoteUrl) throw new UsageError('sync: no remote (set --remote-url or VITEST_CAS_REMOTE_URL)')
  if (cas.remoteReadOnly) throw new UsageError('sync: the remote is read-only (VITEST_CAS_REMOTE_READONLY)')
  const { syncPending } = await import('./runner.js')
  const r = await syncPending(cas, (m) => process.stderr.write(`${m}\n`))
  const present = r.present ?? 0
  process.stdout.write(`vitest-cas: uploaded ${r.uploaded}, already on the remote ${present}, dropped ${r.dropped - present} (expired or gone), ${r.remaining} still queued\n`)
  if (r.remaining) process.exitCode = 1
  exitSoon()
}

async function cmdStats(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { 'cas-dir': { type: 'string' } }, strict: true })
  const cas = resolveCasOptions(values['cas-dir'] ? { dir: values['cas-dir'] } : {})
  const s = await new LocalStore(cas.dir).stats()
  process.stdout.write(`${cas.dir}\n  blobs: ${s.blobs}\n  size:  ${formatBytes(s.bytes)}\n`)
}

async function cmdClean(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { 'cas-dir': { type: 'string' }, 'older-than': { type: 'string' } },
    strict: true,
  })
  const cas = resolveCasOptions(values['cas-dir'] ? { dir: values['cas-dir'] } : {})
  const store = new LocalStore(cas.dir)
  if (values['older-than'] !== undefined) {
    const ms = parseDuration(values['older-than'])
    const n = await store.prune(ms)
    process.stdout.write(`vitest-cas: removed ${n} blobs not used in ${values['older-than']} from ${cas.dir}\n`)
  } else {
    await store.clear()
    process.stdout.write(`vitest-cas: cleared ${cas.dir}\n`)
  }
}


export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [cmd, ...args] = argv
  try {
    switch (cmd) {
      case 'run':
        return await cmdRun(args)
      case 'explain':
        return await cmdExplain(args)
      case 'serve':
        return await cmdServe(args)
      case 'sync':
        return await cmdSync(args)
      case 'stats':
        return await cmdStats(args)
      case 'clean':
        return await cmdClean(args)
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP)
        return
      default:
        throw new UsageError(`unknown command ${JSON.stringify(cmd)}`)
    }
  } catch (err) {
    if (err instanceof UsageError || (err as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      process.stderr.write(`vitest-cas: ${(err as Error).message}\n\n${HELP}`)
      process.exitCode = 2
      return
    }
    process.stderr.write(`vitest-cas: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    process.exitCode = 1
    exitSoon()
  }
}

function isEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) await main()

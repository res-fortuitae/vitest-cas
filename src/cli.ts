#!/usr/bin/env node
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Cause from 'effect/Cause'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import type * as Path from 'effect/Path'
import * as Runtime from 'effect/Runtime'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { ParseArgsConfig } from 'node:util'
import * as Cas from './CasConfig.js'
import { LOCKFILE_MODES, NODE_GRANULARITIES, resolveCasOptions, splitList } from './config.js'
import { isPackageEntry, PKG_PREFIX } from './fingerprint.js'
import type { ExplainFile } from './runner.js'
import { LocalStore } from './store/LocalStore.js'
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

/** The command line is wrong: answered with the message and the help text. */
class UsageError extends Data.TaggedError('UsageError')<{ readonly message: string }> {}

const usage = (message: string) => new UsageError({ message })

/** Runs a parser that throws: `UsageError`s and parseArgs errors are usage errors, the rest are plain failures. */
const parse = <A>(run: () => A): Effect.Effect<A, UsageError | Error> =>
  Effect.try({
    try: run,
    catch: (err) => {
      if (err instanceof UsageError) return err
      const error = err instanceof Error ? err : new Error(String(err))
      return (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS') ? usage(error.message) : error
    },
  })

const print = (text: string) => Effect.sync(() => void process.stdout.write(`${text}\n`))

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
    if (!(LOCKFILE_MODES as readonly string[]).includes(v)) throw usage(`invalid --cas-lockfile ${JSON.stringify(v)} (whole|packages)`)
    flags.lockfile = v as CasOptions['lockfile']
  }
  if (typeof values['cas-node'] === 'string') {
    const v = values['cas-node']
    if (!(NODE_GRANULARITIES as readonly string[]).includes(v)) throw usage(`invalid --cas-node ${JSON.stringify(v)} (major|minor|exact)`)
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
const parseVitestArgs = Effect.fnUntraced(function* (rest: string[]) {
  const { loadVitest, rootFromArgs } = yield* Effect.promise(() => import('./vitest-loader.js'))
  const { mod } = yield* loadVitest(rootFromArgs(rest))
  return yield* parse(() => {
    const { filter, options } = mod.parseCLI(['vitest', 'run', ...rest])
    const opts = options as Record<string, any>
    // Mirrors vitest's own CLI normalization.
    if (opts.exclude) {
      opts.cliExclude = Array.isArray(opts.exclude) ? opts.exclude : [opts.exclude]
      delete opts.exclude
    }
    if (filter.some((f) => f.includes(':'))) opts.includeTaskLocation ??= true
    if (typeof opts.typecheck?.only === 'boolean') opts.typecheck.enabled ??= true
    return { filters: filter.map((f) => f.replace(/\\/g, '/')), options: opts }
  })
})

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
const exitSoon = Effect.sync(() => void setTimeout(() => process.exit(), 10_000).unref())

const flushStdio = Effect.promise(() => {
  const flush = (s: NodeJS.WriteStream) => new Promise<void>((resolve) => (s.writableLength ? s.write('', () => resolve()) : resolve()))
  return Promise.all([flush(process.stdout), flush(process.stderr)])
})

function wantsHelp(args: string[]): boolean {
  const end = args.indexOf('--')
  return (end === -1 ? args : args.slice(0, end)).some((a) => a === '--help' || a === '-h')
}

/** Options, filters and vitest options of `run` and `explain`. */
const runArguments = Effect.fnUntraced(function* (args: string[]) {
  const { values, rest } = yield* parse(() => splitArgs(args, CAS_RUN_OPTIONS))
  const cas = yield* parse(() => resolveCasOptions(casFlagsFromValues(values)))
  const { filters, options } = yield* parseVitestArgs(rest)
  return { cas, filters, vitestOptions: options, verbose: values['cas-verbose'] === true }
})

const run = Effect.fnUntraced(function* (args: string[]) {
  if (wantsHelp(args)) return yield* print(HELP.trimEnd())
  const { cas, ...options } = yield* runArguments(args)
  const { runCached } = yield* Effect.promise(() => import('./runner.js'))
  const result = yield* runCached(options).pipe(Effect.provide(Cas.layer(cas)))
  process.exitCode = result.exitCode
  if (result.remoteAbandoned) {
    // Connection attempts to an unreachable remote can keep the process alive although
    // the run is over: exit once output is out.
    yield* flushStdio
    process.exit()
  }
  yield* exitSoon
})

function renderExplain(files: readonly ExplainFile[], filters: readonly string[]): string {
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
  return out.join('\n')
}

const explain = Effect.fnUntraced(function* (args: string[]) {
  if (wantsHelp(args)) return yield* print(HELP.trimEnd())
  const { cas, ...options } = yield* runArguments(args)
  if (!options.filters.length) return yield* usage('explain: missing <testfile>')
  const runner = yield* Effect.promise(() => import('./runner.js'))
  const files = yield* runner.explain(options).pipe(Effect.provide(Cas.layer(cas)))
  yield* print(renderExplain(files, options.filters))
  yield* exitSoon
})

const DIR_OPTION = { 'cas-dir': { type: 'string' } } as const satisfies OptionsConfig
const resolveDir = (dir: string | undefined) => parse(() => resolveCasOptions(dir ? { dir } : {}).dir)

const serve = Effect.fnUntraced(function* (args: string[]) {
  const { values } = yield* parse(() =>
    parseArgs({
      args,
      options: {
        ...DIR_OPTION,
        port: { type: 'string' },
        host: { type: 'string' },
        token: { type: 'string' },
        'readonly-token': { type: 'string' },
        'signature-key': { type: 'string' },
        'no-extensions': { type: 'boolean' },
      },
      strict: true,
    }),
  )
  const dir = yield* resolveDir(values['cas-dir'])
  const port = Number(values.port ?? process.env.PORT ?? 3939)
  if (!Number.isInteger(port) || port < 0 || port > 65535) return yield* usage(`invalid --port ${values.port ?? process.env.PORT}`)
  const [NodeServer, BlobStoreFileSystem, { Leases }, { ServerConfig }] = yield* Effect.promise(() =>
    Promise.all([
      import('./server/NodeServer.js'),
      import('./server/BlobStoreFileSystem.js'),
      import('./server/Leases.js'),
      import('./server/ServerConfig.js'),
    ]),
  )
  const config = ServerConfig.make({
    token: values.token ?? process.env.VITEST_CAS_SERVER_TOKEN,
    readOnlyToken: values['readonly-token'] ?? process.env.VITEST_CAS_SERVER_READONLY_TOKEN,
    signatureKey: values['signature-key'] ?? process.env.VITEST_CAS_SIGNATURE_KEY,
    extensions: !values['no-extensions'],
  })
  yield* Effect.gen(function* () {
    const url = yield* NodeServer.serve({ port, host: values.host })
    yield* print(`vitest-cas: serving ${dir} at ${url}`)
    if (config.signatureKey) yield* print('vitest-cas: uploads must carry a valid x-artifact-tag signature')
    if (!config.token && !config.readOnlyToken) {
      yield* print('vitest-cas: warning: no --token set, anyone who can reach it can read and write')
    }
    // Until SIGINT or SIGTERM, which is how a server is meant to end.
    return yield* Effect.never
  }).pipe(
    Effect.scoped,
    Effect.provide([BlobStoreFileSystem.layer(dir), Leases.layerMemory, Layer.succeed(ServerConfig, config)]),
  )
})

const sync = Effect.fnUntraced(function* (args: string[]) {
  const { values } = yield* parse(() => parseArgs({ args, options: { ...DIR_OPTION, 'remote-url': { type: 'string' } }, strict: true }))
  const cas = yield* parse(() =>
    resolveCasOptions({
      ...(values['cas-dir'] && { dir: values['cas-dir'] }),
      ...(values['remote-url'] && { remoteUrl: values['remote-url'] }),
    }),
  )
  if (!cas.remoteUrl) return yield* usage('sync: no remote (set --remote-url or VITEST_CAS_REMOTE_URL)')
  if (cas.remoteReadOnly) return yield* usage('sync: the remote is read-only (VITEST_CAS_REMOTE_READONLY)')
  const { syncPending } = yield* Effect.promise(() => import('./runner.js'))
  const r = yield* syncPending().pipe(Effect.provide(Cas.layer(cas)))
  yield* print(
    `vitest-cas: uploaded ${r.uploaded}, already on the remote ${r.present}, dropped ${r.dropped - r.present} (expired or gone), ${r.remaining} still queued`,
  )
  if (r.remaining) process.exitCode = 1
  yield* exitSoon
})

const stats = Effect.fnUntraced(function* (args: string[]) {
  const { values } = yield* parse(() => parseArgs({ args, options: DIR_OPTION, strict: true }))
  const dir = yield* resolveDir(values['cas-dir'])
  const s = yield* (yield* LocalStore.make(dir)).stats
  yield* print(`${dir}\n  blobs: ${s.blobs}\n  size:  ${formatBytes(s.bytes)}`)
})

const clean = Effect.fnUntraced(function* (args: string[]) {
  const { values } = yield* parse(() => parseArgs({ args, options: { ...DIR_OPTION, 'older-than': { type: 'string' } }, strict: true }))
  const dir = yield* resolveDir(values['cas-dir'])
  const store = yield* LocalStore.make(dir)
  const olderThan = values['older-than']
  if (olderThan === undefined) {
    yield* store.clear
    return yield* print(`vitest-cas: cleared ${dir}`)
  }
  const n = yield* store.prune(yield* parse(() => parseDuration(olderThan)))
  yield* print(`vitest-cas: removed ${n} blobs not used in ${olderThan} from ${dir}`)
})

const command = ([name, ...args]: string[]): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> => {
  switch (name) {
    case 'run':
      return run(args)
    case 'explain':
      return explain(args)
    case 'serve':
      return serve(args)
    case 'sync':
      return sync(args)
    case 'stats':
      return stats(args)
    case 'clean':
      return clean(args)
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return print(HELP.trimEnd())
    default:
      return Effect.fail(usage(`unknown command ${JSON.stringify(name)}`))
  }
}

/** Prints what went wrong; for errors that only wrap another (Vitest's), the original. */
const report = (error: unknown) =>
  Effect.gen(function* () {
    if (error instanceof UsageError) {
      process.stderr.write(`vitest-cas: ${error.message}\n\n${HELP}`)
      process.exitCode = 2
      return
    }
    const wrapped = (error as { _tag?: unknown })?._tag === 'VitestError' ? (error as { cause: unknown }).cause : error
    process.stderr.write(`vitest-cas: ${wrapped instanceof Error ? (wrapped.stack ?? wrapped.message) : String(wrapped)}\n`)
    process.exitCode = 1
    yield* exitSoon
  })

/** Messages as they are, on stderr: stdout belongs to Vitest's reporters. */
const loggerStderr = Logger.make(({ message }) => {
  process.stderr.write(`${Array.isArray(message) ? message.join(' ') : String(message)}\n`)
})

/** The CLI. Failures are reported and end up in `process.exitCode`; only interruption is left to the caller. */
export const main = (argv: string[]): Effect.Effect<void> =>
  command(argv).pipe(
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : report(Cause.squash(cause)))),
    Effect.provide([NodeFileSystem.layer, NodePath.layer, Logger.layer([loggerStderr])]),
  )

function isEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) {
  const argv = process.argv.slice(2)
  NodeRuntime.runMain(main(argv), {
    disableErrorReporting: true,
    // Stopping a server is not a failure.
    teardown: (exit, onExit) => (argv[0] === 'serve' ? onExit(0) : Runtime.defaultTeardown(exit, onExit)),
  })
}

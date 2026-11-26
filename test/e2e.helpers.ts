/**
 * Helpers for the black-box e2e tests: they drive the BUILT CLI (`dist/cli.js`) as a
 * child process against throwaway fixture projects. Run `pnpm build` first.
 */
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { linkFixtureNodeModules } from './vitest-env.js'

export const REPO = resolve(import.meta.dirname, '..')
/** The CLI under test. `VITEST_CAS_TEST_CLI` points the e2e tests at another build (e.g. an older one). */
export const CLI = process.env.VITEST_CAS_TEST_CLI || join(REPO, 'dist', 'cli.js')

export function assertBuilt(): void {
  if (!existsSync(CLI)) throw new Error(`${CLI} not found: run \`pnpm build\` before the e2e tests`)
}

/** Each fixture test appends its name to `<fixture>/runs.log` when its module executes. */
export function testFile(name: string, importPath: string, fn: string, expected: number, sleepMs = 0): string {
  return `import { appendFileSync } from 'node:fs'
import { test, expect } from 'vitest'
import { ${fn} } from '${importPath}'
appendFileSync(new URL('../runs.log', import.meta.url), '${name}\\n')
test('${name}', async () => {
  ${sleepMs ? `await new Promise((r) => setTimeout(r, ${sleepMs}))` : ''}
  expect(${fn}()).toBe(${expected})
})
`
}

export const FIXTURE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fixture', type: 'module', private: true }, null, 2) + '\n',
  // cacheDir inside the fixture: node_modules is a symlink shared with the repo.
  'vitest.config.ts': `import { defineConfig } from 'vitest/config'
export default defineConfig({ cacheDir: '.vite-cache', test: { include: ['test/**/*.test.ts'] } })
`,
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  '.gitignore': 'node_modules\n.vite-cache\nruns.log\n',
  'src/a.ts': 'export const a = () => 1\n',
  'src/b.ts': 'export const b = () => 2\n',
  'src/shared.ts': 'export const two = 2\n',
  'src/c.ts': "import { two } from './shared.ts'\nexport const c = () => two + 1\n",
  'test/a.test.ts': testFile('a', '../src/a.ts', 'a', 1),
  'test/b.test.ts': testFile('b', '../src/b.ts', 'b', 2),
  'test/c.test.ts': testFile('c', '../src/c.ts', 'c', 3),
}

export const ALL = ['a', 'b', 'c']

export async function writeIn(dir: string, rel: string, content: string): Promise<void> {
  const p = join(dir, rel)
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, content)
}

export async function writeFixture(dir: string): Promise<void> {
  for (const [rel, content] of Object.entries(FIXTURE_FILES)) await writeIn(dir, rel, content)
}

/** Symlinks the fixture's node_modules (the repo's, or VITEST_CAS_MATRIX_ENV's). */
export async function linkNodeModules(dir: string): Promise<void> {
  await linkFixtureNodeModules(dir)
}

/** Reads and clears `<dir>/runs.log`; sorted names of the test modules that executed. */
export async function takeRuns(dir: string): Promise<string[]> {
  const text = await readFile(join(dir, 'runs.log'), 'utf8').catch(() => '')
  await rm(join(dir, 'runs.log'), { force: true })
  return text.split('\n').filter(Boolean).sort()
}

/** The parent is itself a Vitest worker: strip everything Vitest / vitest-cas related. */
export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(VITEST|TEST$|NODE_ENV$|NODE_OPTIONS$|TINYPOOL|VITE_)/.test(k)) continue
    env[k] = v
  }
  env.NO_COLOR = '1'
  env.FORCE_COLOR = '0'
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
  /** sorted test modules that executed (from runs.log) */
  ran: string[]
}

/** Runs `node dist/cli.js <args>` in `cwd` and collects runs.log afterwards. */
export function cli(cwd: string, args: string[], env: Record<string, string | undefined> = {}): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: cleanEnv(env), timeout: 90_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        void takeRuns(cwd).then((ran) => resolvePromise({ code, stdout, stderr, ran }))
      },
    )
  })
}

/** `vitest-cas run --reporter dot ...` */
export function casRun(cwd: string, env: Record<string, string | undefined>, args: string[] = []): Promise<CliResult> {
  return cli(cwd, ['run', '--reporter', 'dot', ...args], env)
}

/** The "N/M test files served from cache (local L, remote R)" summary line. */
export function summary(r: CliResult): { hits: number; total: number; local: number; remote: number } | undefined {
  const m = /vitest-cas: (\d+)\/(\d+) test files served from cache \(local (\d+), remote (\d+)\)/.exec(r.stderr)
  if (!m) return undefined
  return { hits: Number(m[1]), total: Number(m[2]), local: Number(m[3]), remote: Number(m[4]) }
}

export interface ServeHandle {
  url: string
  stop(): Promise<void>
}

/** Starts `vitest-cas serve --port 0` and waits for it to print its URL. */
export function serve(casDir: string, args: string[] = []): Promise<ServeHandle> {
  return new Promise((resolvePromise, reject) => {
    const child: ChildProcess = spawn(process.execPath, [CLI, 'serve', '--cas-dir', casDir, '--port', '0', ...args], {
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr!.on('data', (d) => (stderr += String(d)))
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`serve did not start: ${stderr}`))
    }, 20_000)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`serve exited early (${code}): ${stderr}`))
    })
    const rl = createInterface({ input: child.stdout! })
    rl.on('line', (line) => {
      const m = / at (http:\/\/\S+)$/.exec(line)
      if (!m) return
      clearTimeout(timer)
      resolvePromise({
        url: m[1]!,
        async stop() {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
          await exited
        },
      })
    })
  })
}

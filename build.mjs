// Compiles the library with tsc, then bundles the CLI: loading Effect as ~180 separate
// modules would add ~100 ms to every run. The library entry points stay unbundled so
// that they share the importing project's copy of Effect.
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { build } from 'esbuild'

rmSync('dist', { recursive: true, force: true })
for (const project of ['tsconfig.json', 'tsconfig.cloudflare.json']) {
  execFileSync('tsc', ['-p', project], { stdio: 'inherit', shell: process.platform === 'win32' })
}
await build({
  entryPoints: ['src/cli.ts'],
  outdir: 'dist',
  chunkNames: 'cli/[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22.18',
  external: ['vitest', 'vite'],
  // `ws`, bundled with the server, is CommonJS and requires node builtins.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  allowOverwrite: true,
  logLevel: 'warning',
})

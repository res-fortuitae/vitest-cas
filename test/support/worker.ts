/** The deployable Worker (deploy/cloudflare), bundled and run in workerd. */
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { fileURLToPath } from 'node:url'

const path = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url))

let bundled: Promise<string> | undefined
const bundle = () =>
  (bundled ??= build({
    entryPoints: [path('deploy/cloudflare/src/worker.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    alias: { 'vitest-cas/cloudflare': path('src/cloudflare/index.ts') },
  }).then((r) => r.outputFiles[0]!.text))

export async function startWorker(opts: { r2: boolean; vars?: Record<string, string> }) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: await bundle(),
    compatibilityDate: '2026-12-01',
    durableObjects: { CACHE: { className: 'CacheObject', useSQLite: true } },
    ...(opts.r2 && { r2Buckets: ['BUCKET'] }),
    bindings: opts.vars ?? {},
  }))
  const url = (await mf.ready).origin
  return { url, mf, close: () => mf.dispose() }
}

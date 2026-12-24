// Repro for the pool-queue timeout bug (bench/results/real-machines-2026-11-27.md, bug 1):
// per-key GETs time out while queued behind the 8 pooled sockets on a high-RTT link.
//   npm run build && node bench/real/repro-pool-timeout.mjs dist [delayMs=250] [keys=500]
// Current build: remote disabled, few hits. With fix-pool-timeout.patch: all hits.
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as Effect from 'effect/Effect'
import * as Logger from 'effect/Logger'
import * as Redacted from 'effect/Redacted'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
const [dist, delay = '250', n = '500'] = process.argv.slice(2)
const TurboRemoteCache = await import(pathToFileURL(path.resolve(dist, 'store/TurboRemoteCache.js')).href)
const dir = mkdtempSync(path.join(os.tmpdir(), 'repro-'))
const srv = spawn(process.execPath, [path.resolve(dist, 'cli.js'), 'serve', '--port', '0', '--token', 't', '--cas-dir', dir])
const up = new URL(await new Promise((r) => srv.stdout.on('data', (d) => /http:\S+/.test(d) && r(/http:\S+/.exec(d)[0]))))
// delaying proxy: every response is held for `delay` ms (~ one WAN round trip)
const proxy = http.createServer((req, res) => {
  const u = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
    setTimeout(() => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res) }, Number(delay))
  })
  req.pipe(u)
}).listen(0)
await new Promise((r) => proxy.on('listening', r))
const url = `http://127.0.0.1:${proxy.address().port}`
const keys = Array.from({ length: Number(n) }, (_, i) => createHash('sha256').update(String(i)).digest('hex'))
const token = Redacted.make('t')
const logs = []
const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))])
const use = (options, f) => Effect.runPromise(Effect.scoped(Effect.flatMap(TurboRemoteCache.make({ token, ...options }), f)).pipe(Effect.provide([NodeHttpClient.layerNodeHttp, logger])))
const each = (f) => Effect.forEach(keys, f, { concurrency: 'unbounded' })
await use({ url: up.origin }, (writer) => each((k) => writer.put(k, new TextEncoder().encode(k))))
logs.length = 0
const t = performance.now()
const [got, disabled] = await use({ url, batch: false }, (reader) => Effect.map(each((k) => reader.fetch(k)), (r) => [r, reader.status().disabled]))
console.log(JSON.stringify({ delayMs: +delay, keys: keys.length, hits: got.filter((r) => r.kind === 'hit').length, ms: Math.round(performance.now() - t), disabled, logs: logs.slice(0, 2).map((l) => l.slice(0, 140)) }))
srv.kill(); process.exit(0)

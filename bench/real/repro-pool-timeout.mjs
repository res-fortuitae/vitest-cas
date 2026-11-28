// Repro for the pool-queue timeout bug (bench/results/real-machines-2026-11-27.md, bug 1):
// per-key GETs time out while queued behind the 8 pooled sockets on a high-RTT link.
//   npm run build && node bench/real/repro-pool-timeout.mjs dist [delayMs=250] [keys=500]
// Current build: remote disabled, few hits. With fix-pool-timeout.patch: all hits.
import http from 'node:http'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import { createHash } from 'node:crypto'
const [dist, delay = '250', n = '500'] = process.argv.slice(2)
const { startCasServer } = await import(path.resolve(dist, 'server.js'))
const { TurboRemoteStore } = await import(path.resolve(dist, 'store/remote.js'))
const dir = mkdtempSync(path.join(os.tmpdir(), 'repro-'))
const srv = await startCasServer({ dir, port: 0, token: 't' })
const up = new URL(srv.url)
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
const writer = new TurboRemoteStore({ url: srv.url, token: 't' })
await Promise.all(keys.map((k) => writer.put(k, new TextEncoder().encode(k))))
const logs = []
const reader = new TurboRemoteStore({ url, token: 't', batch: false, log: (m) => logs.push(m) })
const t = performance.now()
const got = await Promise.all(keys.map((k) => reader.get(k)))
console.log(JSON.stringify({ delayMs: +delay, keys: keys.length, hits: got.filter(Boolean).length, ms: Math.round(performance.now() - t), disabled: reader.isDisabled, logs: logs.slice(0, 2).map((l) => l.slice(0, 140)) }))
writer.close(); reader.close(); proxy.close(); await srv.close?.(); process.exit(0)

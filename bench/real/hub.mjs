#!/usr/bin/env node
// Mac-side hub for the real-hardware benchmark (bench/real/README in the header of
// run-job.mjs). Runs one `vitest-cas serve` process per scenario namespace (each with
// its own storage dir, so blob counts of concurrent scenarios do not mix) behind a
// small reverse proxy that a cloudflared quick tunnel exposes:
//
//   BENCH_TOKEN=... BENCH_SIGKEY=... node bench/real/hub.mjs --cli <vitest-cas dist/cli.js> \
//     --data <dir> --port 39400 [--ns r1,r1x,r3d,r3n,r5,r6,r6b,r4]
//
// Routes (all need `Authorization: Bearer $BENCH_TOKEN`; the vitest-cas servers check it too):
//   /s/<ns>/v8/...            -> that namespace's `vitest-cas serve`
//   /s/<ns>/nobatch/v8/...    -> same server, but POST /v8/cas/batch-get answers 404, so the
//                                client falls back to per-key GETs (the real fallback path)
//   GET /_bench/ping          -> 204 (RTT probes)
//   GET /_bench/stats         -> {ns: {blobs, bytes, requests: {...}}} from the storage dirs
//   GET /_bench/barrier?id=&n= -> long-poll (<= 50 s, repeat) until n callers arrived
// Every request is appended to <data>/requests.jsonl (no headers, no bodies).

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

const { values: args } = parseArgs({
  options: {
    cli: { type: 'string' },
    data: { type: 'string' },
    port: { type: 'string', default: '39400' },
    ns: { type: 'string', default: 'r1,r1x,r2,r3d,r3n,r4,r5,r6,r6b' },
    fresh: { type: 'boolean', default: true },
  },
})
const TOKEN = process.env.BENCH_TOKEN
const SIGKEY = process.env.BENCH_SIGKEY
if (!TOKEN || !SIGKEY || !args.cli || !args.data) throw new Error('need BENCH_TOKEN, BENCH_SIGKEY, --cli, --data')
const DATA = path.resolve(args.data)
if (args.fresh) rmSync(DATA, { recursive: true, force: true })
mkdirSync(DATA, { recursive: true })
const REQLOG = path.join(DATA, 'requests.jsonl')
// The signature canary (one tiny artifact per server, written by the first signing writer)
// is reported separately, so `blobs` counts results + manifests only.
const { SIGNATURE_CANARY_KEY } = await import(pathToFileURL(path.join(path.dirname(path.resolve(args.cli)), 'store', 'remote.js')).href)
const log = (m) => process.stderr.write(`[hub ${new Date().toISOString()}] ${m}\n`)

/** ns -> { port, dir, proc, counters } */
const spaces = new Map()

function startServe(ns) {
  const dir = path.join(DATA, 'stores', ns)
  mkdirSync(dir, { recursive: true })
  const proc = spawn(process.execPath, [args.cli, 'serve', '--cas-dir', dir, '--host', '127.0.0.1', '--port', '0'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, VITEST_CAS_SERVER_TOKEN: TOKEN, VITEST_CAS_SIGNATURE_KEY: SIGKEY },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proc.stderr.on('data', (d) => log(`${ns} serve: ${String(d).trim()}`))
  return new Promise((resolve, reject) => {
    let out = ''
    proc.stdout.on('data', (d) => {
      out += d
      const m = /serving .* at http:\/\/127\.0\.0\.1:(\d+)/.exec(out)
      if (m && !spaces.has(ns)) {
        spaces.set(ns, { port: Number(m[1]), dir, proc, counters: {} })
        log(`${ns}: vitest-cas serve pid ${proc.pid} on 127.0.0.1:${m[1]}, storage ${dir}`)
        resolve()
      }
    })
    proc.on('exit', (code) => {
      if (!spaces.has(ns)) reject(new Error(`${ns}: serve exited ${code}`))
      else log(`${ns}: serve exited ${code}`)
    })
  })
}

function countBlobs(dir) {
  let blobs = 0
  let bytes = 0
  let canary = false
  const root = path.join(dir, 'v1', 'blobs')
  let shards = []
  try {
    shards = readdirSync(root)
  } catch {
    return { blobs, bytes, canary }
  }
  for (const s of shards) {
    for (const f of readdirSync(path.join(root, s))) {
      if (f.endsWith('.tag') || f.includes('.tmp')) continue
      if (f === SIGNATURE_CANARY_KEY) {
        canary = true
        continue
      }
      blobs++
      bytes += statSync(path.join(root, s, f)).size
    }
  }
  return { blobs, bytes, canary }
}

const stats = () => Object.fromEntries([...spaces].map(([ns, s]) => [ns, { ...countBlobs(s.dir), requests: { ...s.counters } }]))

const barriers = new Map() // id -> { n, arrived: Set, waiters: [] , releasedAt }
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 })
const authed = (req) => req.headers.authorization === `Bearer ${TOKEN}`

const server = http.createServer((req, res) => {
  const t0 = performance.now()
  const url = new URL(req.url ?? '/', 'http://hub')
  let ns
  let kind = 'other'
  res.on('finish', () => {
    try {
      appendFileSync(REQLOG, JSON.stringify({ t: Date.now(), ns, kind, m: req.method, p: url.pathname.replace(/[0-9a-f]{64}/g, '<key>'), s: res.statusCode, ms: +(performance.now() - t0).toFixed(1), ip: req.headers['cf-connecting-ip'] ? 'cf' : 'local' }) + '\n')
    } catch {}
  })
  if (!authed(req)) {
    req.resume()
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}')
    return
  }
  if (url.pathname === '/_bench/ping') {
    kind = 'ping'
    req.resume()
    res.writeHead(204).end()
    return
  }
  if (url.pathname === '/_bench/stats') {
    kind = 'stats'
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(stats()))
    return
  }
  if (url.pathname === '/_bench/barrier') {
    kind = 'barrier'
    req.resume()
    const id = url.searchParams.get('id') ?? ''
    const n = Number(url.searchParams.get('n') ?? '2')
    const who = url.searchParams.get('who') ?? '?'
    let b = barriers.get(id)
    if (!b) barriers.set(id, (b = { n, arrived: new Set(), waiters: [], releasedAt: undefined }))
    b.arrived.add(who)
    const answer = (r) => r.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ released: true, releasedAt: b.releasedAt, arrived: [...b.arrived] }))
    if (b.releasedAt || b.arrived.size >= b.n) {
      if (!b.releasedAt) {
        b.releasedAt = Date.now()
        log(`barrier ${id}: released (${[...b.arrived].join(', ')})`)
        for (const w of b.waiters.splice(0)) {
          clearTimeout(w.timer)
          answer(w.res)
        }
      }
      answer(res)
      return
    }
    const w = { res, timer: setTimeout(() => {
      b.waiters.splice(b.waiters.indexOf(w), 1)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ released: false, arrived: [...b.arrived] }))
    }, 50_000) }
    b.waiters.push(w)
    res.on('close', () => {
      if (!res.writableEnded) {
        clearTimeout(w.timer)
        const i = b.waiters.indexOf(w)
        if (i >= 0) b.waiters.splice(i, 1)
      }
    })
    return
  }
  const m = /^\/s\/([a-z0-9]+)(\/nobatch)?(\/v8\/.*)$/.exec(url.pathname)
  const space = m && spaces.get(m[1])
  if (!space) {
    req.resume()
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no such namespace"}')
    return
  }
  ns = m[1]
  const rest = m[3]
  const nobatch = !!m[2]
  kind = rest === '/v8/cas/batch-get' ? 'batch' : rest.startsWith('/v8/cas/leases/') ? `lease-${rest.split('/').pop()}` : rest === '/v8/artifacts/status' ? 'status' : rest.startsWith('/v8/artifacts/') ? req.method.toLowerCase() : 'other'
  const ckey = `${nobatch ? 'nobatch:' : ''}${kind}`
  space.counters[ckey] = (space.counters[ckey] ?? 0) + 1
  if (nobatch && kind === 'batch') {
    req.resume()
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"not_found","message":"batch disabled by the bench hub"}}')
    return
  }
  const headers = { ...req.headers }
  delete headers.host
  const up = http.request({ host: '127.0.0.1', port: space.port, method: req.method, path: rest + url.search, headers, agent }, (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.headers)
    ur.pipe(res)
  })
  up.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(err) }))
    else res.destroy()
  })
  req.pipe(up)
})
server.keepAliveTimeout = 120_000
server.headersTimeout = 125_000

const names = args.ns.split(',')
for (const ns of names) await startServe(ns)
server.listen(Number(args.port), '127.0.0.1', () => {
  writeFileSync(path.join(DATA, 'hub.json'), JSON.stringify({ port: Number(args.port), pid: process.pid, spaces: Object.fromEntries([...spaces].map(([k, v]) => [k, { port: v.port, dir: v.dir }])) }, null, 2))
  log(`hub listening on 127.0.0.1:${args.port} (${names.join(', ')})`)
})
const stop = () => {
  log('stopping')
  for (const s of spaces.values()) s.proc.kill('SIGTERM')
  server.close()
  setTimeout(() => process.exit(0), 500)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

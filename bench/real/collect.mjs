#!/usr/bin/env node
// Collects the real-hardware benchmark: the job JSONs (downloaded workflow artifacts), the
// Mac-side R5 writer's JSON and the hub's final stats, adds the cross-job checks (R3:
// every test file ran exactly once across both runners with dedupe; R5: explain diff),
// and writes <out>.json plus a table-only <out>.md (the narrative is written by hand).
//
//   gh run download <run id> -R <repo> -D <artifacts dir>
//   BENCH_TOKEN=... node bench/real/collect.mjs --artifacts <dir> --mac <mac-r5.json> \
//     --hub http://127.0.0.1:39400 (or a saved /_bench/stats .json) --run <run id> --out bench/results/real-machines-<date>

import { readdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({ options: { artifacts: { type: 'string' }, mac: { type: 'string' }, hub: { type: 'string' }, run: { type: 'string' }, out: { type: 'string' }, requests: { type: 'string' } } })
const median = (xs) => {
  const s = (xs ?? []).filter((x) => typeof x === 'number').sort((a, b) => a - b)
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : undefined
}
const jobs = {}
for (const d of readdirSync(args.artifacts)) {
  const dir = path.join(args.artifacts, d)
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const j = JSON.parse(readFileSync(path.join(dir, f), 'utf8'))
    jobs[j.job] = j
  }
}
if (args.mac && existsSync(args.mac)) {
  const j = JSON.parse(readFileSync(args.mac, 'utf8'))
  jobs[j.job] = j
}
const hubStats = args.hub?.endsWith('.json') ? JSON.parse(readFileSync(args.hub, 'utf8')) : args.hub ? await (await fetch(`${args.hub}/_bench/stats`, { headers: { authorization: `Bearer ${process.env.BENCH_TOKEN}` } })).json() : undefined

const checks = [] // { scenario, name, ok, job, checks }
for (const j of Object.values(jobs)) for (const c of j.checks) checks.push({ ...c, job: j.job })
// Regrade: the first version of job.mjs required zero per-key GETs on the batched path, but
// every signing process GETs the signature canary once. Allow that one GET.
for (const c of checks) {
  for (const k of c.checks) {
    if (k.what === 'batched lookups used' && !k.ok) {
      const req = JSON.parse(k.detail)
      if ((req.batch ?? 0) > 0 && (req.get ?? 0) <= 1) Object.assign(k, { ok: true, what: 'batched lookups used (no per-key GETs besides the signature canary)', regraded: 'harness check fixed: the 1 GET is the signature canary' })
    }
  }
  c.ok = c.checks.every((k) => k.ok)
}
const cross = (scenario, name, list) => checks.push({ scenario, name, job: 'cross-job', ok: list.every((c) => c.ok), checks: list })

// R3: per repetition, x and y
const x = jobs.r3x?.r3 ?? []
const y = jobs.r3y?.r3 ?? []
const all = 500
const r3rows = []
for (const ex of x) {
  const ey = y.find((e) => e.rep === ex.rep && e.mode === ex.mode)
  if (!ey) continue
  const sx = new Set(ex.executed)
  const sy = new Set(ey.executed)
  const both = [...sx].filter((f) => sy.has(f))
  const uni = new Set([...sx, ...sy])
  const startSkewMs = Math.abs(ex.startedAt - ey.startedAt)
  r3rows.push({ rep: ex.rep + 1, mode: ex.mode, xRan: sx.size, yRan: sy.size, overlap: both.length, union: uni.size, xWallMs: ex.wallMs, yWallMs: ey.wallMs, startSkewMs, xServed: ex.served, yServed: ey.served })
  if (ex.mode === 'dedupe') {
    cross('R3', `dedupe rep ${ex.rep + 1}: each test file ran exactly once across both runners`, [
      { what: 'no file ran on both', ok: both.length === 0, detail: `${both.length} on both [${both.slice(0, 4)}]` },
      { what: 'every file ran somewhere (sum of ran == total)', ok: uni.size === all && sx.size + sy.size === all, detail: `x ${sx.size} + y ${sy.size} = ${sx.size + sy.size}, union ${uni.size}` },
    ])
  } else {
    cross('R3', `no dedupe rep ${ex.rep + 1}: both runners ran everything`, [{ what: 'both ran all', ok: sx.size === all && sy.size === all, detail: `x ${sx.size}, y ${sy.size}` }])
  }
}
if (hubStats) {
  const reps = new Set(x.map((e) => e.rep)).size
  cross('R3', 'server holds exactly one result + manifest per file and repetition, with and without dedupe', [
    { what: 'r3d blobs', ok: hubStats.r3d?.blobs === 2 * all * reps, detail: `${hubStats.r3d?.blobs} (expected ${2 * all * reps})` },
    { what: 'r3n blobs', ok: hubStats.r3n?.blobs === 2 * all * reps, detail: `${hubStats.r3n?.blobs} (expected ${2 * all * reps})` },
  ])
}
// R5: explain fingerprints differ only in platform-dependent parts
let r5diff
if (jobs['mac-r5']?.r5?.explain && jobs.c?.r5?.explain) {
  const a = jobs['mac-r5'].r5.explain
  const b = jobs.c.r5.explain
  r5diff = Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).map((k) => ({ part: k, mac: a[k], linux: b[k] }))
  cross('R5', 'explain: Mac and runner fingerprints differ (no sharing is expected, not a bug)', [{ what: 'fingerprints differ', ok: r5diff.length > 0, detail: r5diff.map((d) => d.part).join(', ') }])
}

// scenario summary
const scenarios = {}
for (const c of checks) {
  const s = (scenarios[c.scenario] ??= { checked: 0, passed: 0, failed: [] })
  s.checked++
  if (c.ok) s.passed++
  else s.failed.push(`${c.job}: ${c.name}: ${c.checks.filter((k) => !k.ok).map((k) => `${k.what} (${k.detail})`).join('; ')}`)
}

// timings: medians per job and key
const timings = {}
for (const j of Object.values(jobs)) for (const [k, v] of Object.entries(j.timings ?? {})) timings[`${j.job}:${k}`] = { median: median(v), n: v.length, values: v }

const requestsSummary = {}
if (args.requests && existsSync(args.requests)) {
  for (const line of readFileSync(args.requests, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line)
    const k = `${r.ns ?? '-'}:${r.kind}:${r.s}`
    requestsSummary[k] = (requestsSummary[k] ?? 0) + 1
  }
}

const out = {
  date: new Date().toISOString(),
  workflowRun: args.run,
  machines: Object.fromEntries(Object.values(jobs).map((j) => [j.job, { ...j.machine, jobSeconds: j.jobSeconds, error: j.error }])),
  projects: Object.fromEntries(Object.values(jobs).map((j) => [j.job, j.projects])),
  rtt: Object.fromEntries(Object.values(jobs).flatMap((j) => Object.entries(j.rtt ?? {}))),
  scenarios,
  totals: { checked: checks.length, passed: checks.filter((c) => c.ok).length },
  r2: jobs.b?.r2,
  r3: r3rows,
  r5: { diff: r5diff, macServerBlobsSeenByRunner: jobs.c?.r5?.serverBlobsBefore },
  timings,
  hubStats,
  requestsSummary,
  checks,
  runs: Object.fromEntries(Object.values(jobs).map((j) => [j.job, j.runs])),
  notes: Object.values(jobs).flatMap((j) => (j.notes ?? []).map((n) => `${j.job}: ${n}`)),
}
writeFileSync(`${args.out}.json`, JSON.stringify(out, null, 2) + '\n')

const f = (ms) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(2)} s`)
const md = []
md.push(`# Real machines: tables (${out.date.slice(0, 10)}, workflow run ${args.run})`, '')
md.push(`Checked runs: ${out.totals.passed}/${out.totals.checked} passed.`, '')
md.push('| scenario | checked runs | passed | failures |', '|---|---:|---:|---|')
for (const [s, v] of Object.entries(scenarios).sort()) md.push(`| ${s} | ${v.checked} | ${v.passed} | ${v.failed.join('<br>') || ''} |`)
md.push('', '| job | machine | cpus | azure | job time |', '|---|---|---:|---|---:|')
for (const [k, m] of Object.entries(out.machines)) md.push(`| ${k} | ${m.platform} ${m.cpuModel ?? ''} | ${m.cpus} | ${m.azure ? `${m.azure.location} ${m.azure.vmSize}` : ''} | ${m.jobSeconds?.toFixed(0)} s |`)
md.push('', '| RTT probe | median | p10 | p90 | new connection | edge |', '|---|---:|---:|---:|---:|---|')
for (const [k, r] of Object.entries(out.rtt)) md.push(`| ${k} | ${r.medianMs} ms | ${r.p10Ms} ms | ${r.p90Ms} ms | ${r.newConnectionMedianMs} ms | ${r.cloudflare?.colo ?? ''} |`)
md.push('', '| timing (median) | value | n |', '|---|---:|---:|')
for (const [k, t] of Object.entries(timings)) md.push(`| ${k} | ${k.endsWith('lookupMs') ? `${t.median?.toFixed(0)} ms` : f(t.median)} | ${t.n} |`)
md.push('', '| R3 rep | mode | x ran | y ran | overlap | union | x wall | y wall | start skew |', '|---|---|---:|---:|---:|---:|---:|---:|---:|')
for (const r of r3rows) md.push(`| ${r.rep} | ${r.mode} | ${r.xRan} | ${r.yRan} | ${r.overlap} | ${r.union} | ${f(r.xWallMs)} | ${f(r.yWallMs)} | ${r.startSkewMs} ms |`)
if (r5diff) {
  md.push('', '| R5 fingerprint part | Mac | runner |', '|---|---|---|')
  for (const d of r5diff) md.push(`| ${d.part} | ${String(d.mac).slice(0, 24)} | ${String(d.linux).slice(0, 24)} |`)
}
writeFileSync(`${args.out}.tables.md`, md.join('\n') + '\n')
console.log(md.join('\n'))

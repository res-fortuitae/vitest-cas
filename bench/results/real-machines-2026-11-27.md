# Real machines over a real WAN (2026-11-27)

Earlier cross-machine results ([machines-2026-11-27.md](machines-2026-11-27.md)) used Docker
containers on one Mac. This run uses **separate GitHub-hosted VMs** as the machines and a
server on the author's Mac **on another continent**, reached over the public internet.

- Raw data: [`real-machines-2026-11-27.json`](real-machines-2026-11-27.json). It holds every
  check, every run with its served line, phase timings and server request counts, and the
  RTT probes.
- Harness: [`bench/real/`](../real/). `hub.mjs` is the Mac side, `job.mjs` is one job of the
  chain, `collect.mjs` adds the cross-job checks, and `bench-real.yml` is the workflow.
- Workflow run `45935352402`, on a throwaway `bench-real` branch of the private repo. The
  branch was deleted afterwards.

## Setup

| | where | what |
|---|---|---|
| server | the Mac (Apple M4 Pro, macOS, node 24.16.0), home connection in Australia | `vitest-cas serve` from this tree's build, one process per scenario namespace (each with its own storage dir), behind `bench/real/hub.mjs` (a reverse proxy, plus `/_bench/stats`, `/_bench/ping` and a barrier), exposed by a **cloudflared quick tunnel** (`https://….trycloudflare.com`). Write token, plus a signature key derived from it, both on the server and the clients (signature verification on). |
| machines | 7 GitHub-hosted `ubuntu-24.04` x64 runners, one VM per job | **2 vCPUs each** (the standard runner of a private repo). Three CPU types were drawn: AMD EPYC 9V45, Intel Xeon 6975P-C, AMD EPYC 7763. Azure regions eastus2, centralus and westus, where IMDS answered. Node pinned to **24.16.0**, the Mac's version. |
| projects | generated on every runner with `bench/gen.mjs --seed 1 --runs-log` (synth-500, synth-100) | `npm ci` from lockfiles committed in `bench/real/locks/` (generated once). The same `npm pack` tarball is unpacked into `node_modules/vitest-cas`. Each project is committed with fixed git dates, at a different absolute path on each job. |
| network | runner → Cloudflare edge (IAD, MSP or SJC) → Cloudflare SYD → cloudflared → hub | RTT through the tunnel, measured as sequential `GET /_bench/ping` on a keep-alive connection: **median 243–255 ms** from the IAD/MSP runners and 193 ms from SJC. p90 was 210–400 ms, and a new connection took 223–317 ms. |

Job chain: `a → b → c → {r3x, r3y} → r6 → r6read`. The R5 writer ran on the Mac before the
workflow started. Total runner time was 57 job-minutes (about 62 billed, rounded up per job).

Checks per run are those of `bench/machines/run.mjs`:

- the exact set of executed test files, from the `bench-setup.ts` side channel, compared
  with the set expected from the generator's dependency graph;
- no file executed twice;
- the exit code;
- the JSON report lists exactly the executed files;
- passed-test counts match a plain base run on the same VM;
- the `N/M served from cache (local L, remote R), running K` line, with L, R, K and the
  recorded count checked;
- the server's blob count per namespace (results + manifests, signature canary excluded),
  before and after each step.

R3 also has cross-job checks (see the R3 section).

## Result: 92/97 checked runs passed. One real bug (R4), one design limit (R6)

| | scenario | checked runs | verdict |
|---|---|---:|---|
| base | plain `vitest run` on each VM (18 runs) | 18/18 | PASS |
| R1 | A cold run uploads exactly 1000 / 200 blobs. B, another VM with an empty store, gets 100% remote hits, with and without `--cas-remote-dedupe`, and hits upload nothing | 24/24 | **PASS** (12 runs regraded, see below) |
| R2 | B edits a leaf, then a widely imported module: only the dependents run, and the server grows by exactly that many results. C applies the same commits and gets 100% hits | 9/9 | **PASS** |
| R3 | two VMs start the same cold code at the same moment, 3 repetitions each: with remote dedupe every file ran exactly once across both; without it, both ran all 500 | 19/19 | **PASS** (correct; wall-time benefit inconsistent, see findings) |
| R4 | real-WAN latency: batched lookups vs per-key path; local hits with a remote configured | 15/18 | **FAIL**: per-key path on synth-500 (bug 1) |
| R5 | the Mac (darwin-arm64) uploads synth-100; a linux runner reads it: 0 hits, and both toolchains stay side by side on the server | 3/3 | **PASS** |
| R6 | offline queue: remote refused, then blackholed. Results are queued, uploaded by the next run or by `vitest-cas sync`, and a following job gets hits | 4/6 | **PASS for `sync`, PARTIAL for "next run uploads"** (finding 3) |

**Regrade.** The first version of `job.mjs` required zero per-key GETs on the batched path.
Every signing process GETs the signature canary once, so all 12 batched R1 runs failed only
that sub-check, with `{"get":1,"batch":22..33}`. `collect.mjs` re-evaluates it, and
`job.mjs` is fixed. The other checks of those runs were unaffected.

## Timings (medians of 3 unless noted; each "plain" is on the same VM)

| run | synth-500 | synth-100 |
|---|---:|---:|
| A: plain `vitest run` | 59.53 s | 11.61 s |
| A: cold, no remote | 60.63 s | 12.11 s |
| **A: cold + upload over the WAN** | **107.69 s** (record phase 47.6 s) | **21.96 s** (record 9.6 s) |
| B: plain `vitest run` | 61.44 s | 12.23 s |
| **B: all remote hits, empty local store (batch-get)** | **2.57 s (24×)**, lookup 2.28 s | **1.44 s (8.5×)**, lookup 1.16 s |
| B: same, with `--cas-remote-dedupe` | 2.32 s | 1.18 s |
| B: all remote hits, per-key GETs (batch-get 404) | **70.62 s**: remote disabled after 3 timeouts at 10.4 s, everything ran (bug 1) | 7.22 s, lookup 6.94 s |
| B: all local hits, remote configured | 5.49 s: 5 s spent draining a leftover upload queue (finding 3) | 0.34 s |
| B: all local hits, no remote | 0.48 s | 0.33 s |
| B: leaf edit (2 dependents run), 1 run | 7.40 s | |
| B: core edit `c43` (202 dependents run), 1 run | 48.20 s | |
| C: plain (EPYC 7763, slower VM), 1 run | 90.05 s | 18.47 s |
| C: B's leaf commit, empty store, 100% remote hits | 3.48 s | |
| C: B's core commit, warm store (local 298, remote 202), 1 run | 1.91 s | |
| C: B's core commit, empty store, 100% remote hits | 2.66 s | |

**Lookup throughput** at about 250 ms RTT, with all remote hits:

| path | synth-500 | synth-100 |
|---|---:|---:|
| batched | 219 files/s, 30–33 `batch-get` requests | 86 files/s, 4–8 requests |
| per-key | — (failed, bug 1) | 14 files/s, 201 GETs |

On the container LAN, the batched path did 1650 files/s. The cold lookup phase cost
0.7–1.4 s on A, against 0.06 s without a remote.

## R2 details

- The leaf was `src/features/f12/m8.ts`, with 2 dependents. B ran exactly those 2, with local
  498 and remote 0, and the server grew by exactly 2.
- The core module was `src/core/c43.ts`, with 202 dependents. B ran exactly those 202, and
  the server grew by exactly 202. Manifests are updated in place.
- C applied the same two commits. Every C run executed 0 files.
- The final `r1` namespace held 1404 blobs: A's 1000 + 200, plus 2 + 202 from B.

## R3 details (2 runners, cold, same code, start skew 7–48 ms through the hub's barrier)

| rep | mode | x ran | y ran | on both | union | x wall | y wall |
|---|---|---:|---:|---:|---:|---:|---:|
| 1 | dedupe | 480 | 20 | 0 | 500 | 107.8 s | 131.6 s |
| 2 | dedupe | 0 | 500 | 0 | 500 | 154.7 s | 123.9 s |
| 3 | dedupe | 256 | 244 | 0 | 500 | 70.8 s | 69.0 s |
| 1–3 | no dedupe | 500 | 500 | 500 | 500 | 109.5–110.8 s | 123.2–123.7 s |

Plain runs on the same VMs took 66.5 s (x) and 87.9 s (y). The server ended with exactly
3000 blobs in each namespace: one result and one manifest per file and repetition, both
with and without dedupe. Without dedupe, 6002 PUTs carried identical content.

## R5 details

The Mac's run uploaded 200 blobs. The runner, with the same salt, ran all 100 files with
"local 0, remote 0" and then uploaded its own 200, so the server ended at 400. `explain`
fingerprints differ **only** in `platform` (darwin vs linux) and `arch` (arm64 vs x64):
node is pinned to the same version, and the lockfile and config parts are identical.

## R6 details

| step | result |
|---|---|
| remote refused (`127.0.0.1:9`) | 12.98 s (plain 14.12 s), exit 0, 200 entries queued |
| next run with the real URL | 100 local hits, 5.37 s. Only **140 of 200** queued blobs were uploaded within the 5 s end-of-run budget; 60 stayed queued, and no "uploaded N" line was printed. A following job then got 40 remote hits and ran 60. |
| remote blackholed (`192.0.2.1`) | 15.77 s (about 3 s over plain), exit 0, 200 queued |
| `vitest-cas sync` | exit 0 in 7.79 s, all 200 uploaded, queue empty. A following job got 100/100 remote hits. |

## Findings

### Bug 1: per-request timeouts count time spent queued in the connection pool

On a high-RTT link, a run without batch-get disables the remote and reruns everything.

- **Where.** `TurboRemoteStore.signal()` (`src/store/remote.ts`) creates
  `AbortSignal.timeout(ms)` when the request is created. `HttpPool`
  (`src/store/http.ts`) then queues the request behind `maxConnections` (8) keep-alive
  sockets. With up to 256 lookups in flight and about 250 ms per round trip, the requests
  at the back of the queue hit their 10 s timeout (3 s before first contact) before they
  are ever sent.
- **What happened.** Three such aborts disabled the remote ("3 consecutive failures").
  B's synth-500 per-key run then executed all 500 files: 70.6 s, against 61.4 s plain and
  2.6 s batched. The client takes the per-key path against every third-party
  Turborepo-protocol server (ducktors etc.), so any such remote across a continent is
  affected.
- **Repro.** [`bench/real/repro-pool-timeout.mjs`](../real/repro-pool-timeout.mjs) runs
  `vitest-cas serve` behind a proxy that delays every response by 250 ms, then makes 500
  per-key `get()`s with `batch: false`:
  - current build: 88 of 500 hits, remote disabled after 3.0 s (even 100 keys fail);
  - patched build: 500/500 hits in 16.1 s (≈ 500 / 8 connections × 250 ms), no errors.
- **Fix.** [`bench/real/fix-pool-timeout.patch`](../real/fix-pool-timeout.patch) starts the
  timer when the request gets its socket (`req.once('socket')`) instead of when it is
  created. `remote.ts` passes `{ ms, abort }` to the pool, and the disable/abort signal is
  unchanged. With the patch, `test/store.remote.test.ts`, `test/remote.features.test.ts` and
  `test/server.test.ts` pass (38 tests). A blackholed remote still fails after 3 s: the
  first sockets get theirs right away, and their timeout disables the store. This fix was
  verified only locally, with simulated latency, not re-run on the runners (minutes budget).

### Finding 2: uploads sit on the run's critical path

At WAN RTT, a cold run that uploads takes 1.8× as long. A cold run that writes to the
remote took 107.7 s, against 60.6 s without a remote. Recording runs between Vitest batches
(`await recordResults(...)` in `runner.ts`). Each file costs a manifest read-merge (one
`batch-get`, barely coalesced: 467 requests for 500 files), a result PUT and a manifest PUT,
over 8 connections: about 3 × RTT × N / 8 ≈ 47 s, which matches the measured record phase
(47.6 s).

Suggestions:

- upload in the background while the next batch runs, and flush at the end with the
  existing pending queue as the fallback;
- coalesce the manifest merge reads across the batch (one `batch-get` per batch);
- possibly add a batch-put endpoint to `vitest-cas serve`.

Remote dedupe makes this worse, because a lease is released only after its upload. This is
a performance issue, not a correctness one.

### Finding 3: the end-of-run queue flush is too small for a WAN, and re-uploads known blobs

The next run uploads queued results in the background and waits at most 5 s at the end, as
documented. At about 250 ms RTT, that moved 140 of 200 blobs, and a following job saw only
40% hits. Without an explicit `vitest-cas sync`, a queue of 1000 needs about 7 runs.

The queue also re-uploads blobs the server already has. In R4, the failed per-key run
queued 1000 uploads of results A had uploaded long before. The next three "local hits"
runs each spent the full 5 s at close and sent 136–150 redundant PUTs: 5.49 s for a run
that is otherwise 0.48 s.

Suggestions:

- check existence first, through `batch-get`, or a HEAD/exists batch on `serve`;
- skip a blob whose key the run just read as a remote hit;
- scale the budget with progress;
- recommend `vitest-cas sync` as a CI step after an offline run.

### Finding 4: cross-machine dedupe is correct, but rarely makes the pair faster

In all 3 repetitions, no file ran on both machines. But the first claimer takes every lease
of its first 256-key claim request at once, so the split depends on how the two claim
requests interleave: 480/20, 0/500 and 256/244.

- With a lopsided split, the idle machine just waits: rep 2's waiter finished 31 s after
  the machine that did all the work.
- Only the even split (rep 3) roughly halved the wall time: 70 s, against 110–124 s
  without dedupe.

Total CPU is always halved. Claiming in small chunks as workers free up (work stealing),
instead of up front, would turn this into a wall-time win.

### Other observations

- Batched lookups cost 30–33 `batch-get` requests for 500 files, against the ideal
  2·⌈500/256⌉ = 4. The 2 ms coalescing window splits waves. At 250 ms RTT, the lookup phase
  is still 2.3 s, about 9 round trips.
- Remote hits beat plain runs by 24× on synth-500 and 8.5× on synth-100, even at 250 ms
  RTT on 2-vCPU VMs. On these small VMs a plain run is about 12× slower than in the
  12-core container runs (5.25 s), which makes the cache worth more.
- Runners differ: the same plain synth-500 run took 59.5 s (EPYC 9V45), 61–66 s (Xeon
  6975P-C) and 88–90 s (EPYC 7763). Compare each cached run with the plain run on its own
  VM, as above.

## Caveats

- **Tunnel overhead.** The path includes the Cloudflare quick tunnel: two Cloudflare edges
  (US to SYD) plus cloudflared over QUIC to the Mac. TryCloudflare caps in-flight requests
  at 200; the client never had more than about 10 connections open. The measured RTT
  includes this path, and a direct server in the same region as CI would be far closer
  (the container LAN numbers apply then).
- **The Mac's home uplink** carried every upload: about 0.56 MB per 1000 blobs, so bandwidth
  was not the limit; latency was.
- Runner CPUs vary between jobs (see above), and 2-vCPU runners make Vitest itself slow.
- Most cold runs and edit steps ran once or three times, to stay within about 60 runner
  minutes. The bug 1 fix was not re-measured on the runners.
- The hub proxy adds under 1 ms per request; its request log is kept in the scratch
  directory, and only counters are in the JSON.

## Ready-to-paste BENCHMARKS.md section

```markdown
## Across real machines over a WAN (GitHub runners, server on another continent)

[`bench/real/`](bench/real/) runs the cross-machine scenarios on **separate GitHub-hosted
VMs** (`ubuntu-24.04` x64, 2 vCPUs, node 24.16.0 pinned), against `vitest-cas serve` on the
author's Mac in Australia behind a cloudflared quick tunnel. That is a real WAN: **~250 ms
RTT** from the US runners (193 ms from the west coast). Raw data and the full write-up:
[`bench/results/real-machines-2026-11-27.json`](bench/results/real-machines-2026-11-27.json),
[`.md`](bench/results/real-machines-2026-11-27.md).
Each checked run is checked as in the container harness: the exact executed set from the
generator's dependency graph, the served line's local/remote counts, the exit code, the JSON
report, and the server's blob counts. That gave **92/97 checked runs passed**:

| | scenario | result |
|---|---|---|
| R1 | A cold run uploads 1000 blobs; B (another VM, empty store) | 100% remote hits, nothing uploaded. PASS |
| R2 | B edits a leaf / a module with 202 dependents; C applies the commits | exactly the dependents ran; C 100% hits. PASS |
| R3 | two VMs, same cold code, same moment | with `--cas-remote-dedupe` each file ran exactly once across both (3/3 reps). PASS |
| R4 | batched vs per-key lookups at 250 ms RTT | batched PASS; **per-key FAIL (bug: timeouts counted while queued in the pool)** |
| R5 | Mac (darwin-arm64) writes, linux runner reads | 0 hits; fingerprints differ only in platform/arch. PASS |
| R6 | offline queue: refused / blackholed, then next run / `vitest-cas sync` | `sync` PASS; the next run uploads only what fits in its 5 s budget |

| synth-500 (2-vCPU runner) | time |
|---|---:|
| plain `vitest run` | 61.4 s |
| all remote hits at ~250 ms RTT (batch-get) | **2.57 s (24×)** |
| all remote hits, per-key GETs | 70.6 s (remote disabled by the bug, then ran everything) |
| cold run + upload | 107.7 s (cold without remote: 60.6 s; uploads are on the critical path) |

synth-100: plain 12.2 s, remote hits 1.44 s (8.5×), per-key 7.2 s. Lookup throughput:
219 files/s batched (synth-500) vs 14 files/s per key (synth-100).

Findings:

- **Bug.** `TurboRemoteStore` starts each request's timeout before the request waits for one
  of the 8 pooled sockets. At WAN RTT, queued per-key lookups time out unsent, and the
  remote disables itself. Fix: start the timer on `socket`
  (`bench/real/fix-pool-timeout.patch`, repro `bench/real/repro-pool-timeout.mjs`).
- **Uploads block the run.** Per file, a manifest merge read, a result PUT and a manifest
  PUT happen between Vitest batches: +47 s on synth-500 at 250 ms.
- **The queue flush budget (5 s) is too small for a WAN** (140 of 200 blobs), and the queue
  re-uploads blobs the server already has.
- **Remote dedupe is correct but splits work unevenly.** The first 256-key claim wins
  everything, so the second machine mostly waits (splits 480/20, 0/500, 256/244). Only
  the even split halved the wall time.

Caveat: the RTT includes the Cloudflare tunnel (two edges plus QUIC to a home connection);
a server in the CI region is much closer to the container-LAN numbers above.
```

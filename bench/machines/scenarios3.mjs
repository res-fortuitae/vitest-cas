// Scenarios M10..M13 for bench/machines/run.mjs: per-package lockfile keys, Node version
// granularity, server-side signature verification, cross-machine in-flight dedupe.
// (The offline upload queue is checked in X2, the batch/per-key network sweep in M8.)

import { createHmac } from 'node:crypto'
import path from 'node:path'

export async function more3(x, save) {
  const { A, B, P, N, none, exec, fresh, warmBase, server, run, check, fact, bench, want, REPS, MAIN } = x
  const { minus, inter, union, sorted } = x
  const AB = [A, B]
  const count = (re, s) => (s.match(re) ?? []).length
  const diff = (a, b) => Object.keys(a.parts).filter((k) => a.parts[k] !== b.parts[k])

  // ============ M10: per-package lockfile keys ============
  if (want('M10')) {
    const PD = x.DEPS_PROJECT
    const Pd = x.projects[PD]
    const n = Pd.allTests.size
    const msTests = new Set([...Pd.allTests].filter((t) => t.startsWith('test/f0/')))
    const dirOf = (m) => m.projects[PD].dir
    const tgzInstall = 'npm ci --prefer-offline --no-audit --no-fund --loglevel=error && mkdir -p node_modules/vitest-cas && tar xzf /opt/seed/vitest-cas.tgz -C node_modules/vitest-cas --strip-components=1'
    /** Bumps one package on m: the variant's package.json + package-lock.json, `npm ci`, commit. */
    const bump = (m, v) => {
      x.dsh(m.container, `cp /opt/seed/variants/${PD}-${v}/package.json /opt/seed/variants/${PD}-${v}/package-lock.json . && ${tgzInstall}`, { w: dirOf(m) })
      x.commit(m, `M10 bump ${v}`, PD)
    }
    const reinstall = (m) => x.dsh(m.container, tgzInstall, { w: dirOf(m) })
    const base = (m) => {
      x.resetProject(m, PD)
      reinstall(m)
    }
    const T = sorted(msTests)[0]
    const U = sorted(minus(Pd.allTests, msTests))[0]

    await warmBase(PD)
    const eA = x.explain(A, U, { project: PD })
    const eAms = x.explain(A, T, { project: PD })
    fact('M10', `explain: ${T} lists the ms package, ${U} lists no package`, /\(package\) ms/.test(eAms.raw) && !/\(package\)/.test(eA.raw), /\(package\).*/.exec(eAms.raw)?.[0] ?? 'none')

    // a) a package no test loads
    x.clearLocal(B)
    bump(B, 'left-pad')
    let oracle = await run(B, { mode: 'plain', project: PD, label: 'oracle' })
    const b1 = await run(B, { project: PD, label: 'M10-left-pad' })
    check('M10', 'B bumps left-pad 1.2.0 -> 1.3.0 (imported by no test): 100% remote hits', b1, exec(none, { total: n, local: 0, remote: n }), { oracle })
    const eB = x.explain(B, U, { project: PD })
    fact('M10', 'explain: same fingerprint as A (left-pad is not a toolchain package)', eB.fp === eA.fp, `differs in ${diff(eA, eB).join(',') || 'nothing'}`)

    // b) a package a subset of the tests imports
    base(B)
    bump(B, 'ms')
    oracle = await run(B, { mode: 'plain', project: PD, label: 'oracle' })
    const b2 = await run(B, { project: PD, label: 'M10-ms' })
    check('M10', `B bumps ms 2.1.2 -> 2.1.3: exactly the ${msTests.size} test files importing it rerun`, b2, exec(msTests, { total: n, local: n - msTests.size, remote: 0, recorded: msTests.size }), { oracle })
    x.transfer(B, A, 1, PD)
    reinstall(A)
    oracle = await run(A, { mode: 'plain', project: PD, label: 'oracle' })
    const a2 = await run(A, { project: PD, label: 'M10-ms' })
    check('M10', 'A applies the bump (git am + npm ci): 100% hits, the ms tests from B', a2, exec(none, { total: n, local: n - msTests.size, remote: msTests.size }), { oracle })
    base(A)

    // c) vitest itself
    base(B)
    bump(B, 'vitest')
    oracle = await run(B, { mode: 'plain', project: PD, label: 'oracle' })
    const b3 = await run(B, { project: PD, label: 'M10-vitest' })
    check('M10', 'B bumps vitest 5.1.2 -> 5.1.1: everything reruns', b3, exec(Pd.allTests, { total: n, local: 0, remote: 0, recorded: n }), { oracle })
    const eV = x.explain(B, U, { project: PD })
    fact('M10', 'explain: the vitest and lockfile parts differ', diff(eA, eV).sort().join(',') === 'lockfile,vitest', diff(eA, eV).join(','))

    // d) control: --cas-lockfile=whole, the unused package again
    base(B)
    x.clearLocal(A)
    const WHOLE = { VITEST_CAS_LOCKFILE: 'whole' }
    const a4 = await run(A, { project: PD, env: WHOLE, label: 'M10-whole-prime' })
    check('M10', 'A, --cas-lockfile=whole: a separate key space (cold)', a4, exec(Pd.allTests, { total: n, local: 0, remote: 0, recorded: n }))
    bump(B, 'left-pad')
    x.clearLocal(B)
    const b4 = await run(B, { project: PD, env: WHOLE, label: 'M10-whole-left-pad' })
    check('M10', 'B, --cas-lockfile=whole, left-pad bumped: everything reruns', b4, exec(Pd.allTests, { total: n, local: 0, remote: 0, recorded: n }))
    base(B)
    x.clearLocal(B)
    const b5 = await run(B, { project: PD, env: WHOLE, label: 'M10-whole-base' })
    check('M10', "B, --cas-lockfile=whole, base lockfile: 100% remote hits (A's)", b5, exec(none, { total: n, local: 0, remote: n }))
    base(A)
    save()
  }

  // ============ M11: Node version granularity ============
  if (want('M11')) {
    const { D, E } = x.MACHINES
    const PR = 'synth-100'
    const Pp = x.projects[PR]
    const n = Pp.allTests.size
    const T = sorted(Pp.allTests)[0]
    await warmBase(PR)
    const eA = x.explain(A, T, { project: PR })
    const eD = x.explain(D, T, { project: PR })
    fact('M11', `explain: D (node ${D.info.node}) has the same fingerprint as A (node ${A.info.node}) under the default minor`, eD.fp === eA.fp && eA.parts.node === eD.parts.node, `node part ${eA.parts.node} / ${eD.parts.node}`)
    x.clearLocal(D) // explain backfilled the file it looked up
    let oracle = await run(D, { mode: 'plain', project: PR, label: 'oracle' })
    const d1 = await run(D, { project: PR, label: 'M11-patch' })
    check('M11', `D, node ${D.info.node} vs ${A.info.node} (patch differs), default VITEST_CAS_NODE=minor: 100% remote hits`, d1, exec(none, { total: n, local: 0, remote: n }), { oracle })
    x.clearLocal(D)
    const EXACT = { VITEST_CAS_NODE: 'exact' }
    const d2 = await run(D, { project: PR, env: EXACT, label: 'M11-exact' })
    check('M11', 'D with VITEST_CAS_NODE=exact: no hits', d2, exec(Pp.allTests, { total: n, local: 0, remote: 0, recorded: n }))
    const eDx = x.explain(D, T, { project: PR, env: EXACT })
    fact('M11', 'explain: exact puts the patch in the node part', eDx.parts.node === D.info.node, eDx.parts.node)
    x.clearLocal(E)
    const eE = x.explain(E, T, { project: PR })
    fact('M11', `explain: E (node ${E.info.node}) differs from A only in the node part`, diff(eA, eE).join(',') === 'node', `differs in ${diff(eA, eE).join(',')}: ${eE.parts.node} vs ${eA.parts.node}`)
    oracle = await run(E, { mode: 'plain', project: PR, label: 'oracle' })
    const e1 = await run(E, { project: PR, label: 'M11-minor' })
    check('M11', `E, node ${E.info.node} (minor differs), default: no hits`, e1, exec(Pp.allTests, { total: n, local: 0, remote: 0, recorded: n }), { oracle })
    // major: A records under v24, E shares
    const MAJOR = { VITEST_CAS_NODE: 'major' }
    x.clearLocal(A)
    const a3 = await run(A, { project: PR, env: MAJOR, label: 'M11-major-prime' })
    check('M11', 'A with VITEST_CAS_NODE=major: a separate key space (cold)', a3, exec(Pp.allTests, { total: n, local: 0, remote: 0, recorded: n }))
    x.clearLocal(E)
    const e2 = await run(E, { project: PR, env: MAJOR, label: 'M11-major' })
    check('M11', `E with VITEST_CAS_NODE=major (node ${E.info.node} vs ${A.info.node}): 100% remote hits`, e2, exec(none, { total: n, local: 0, remote: n }))
    save()
  }

  // ============ M12: server-side signature verification ============
  if (want('M12')) {
    const SIG = ['--signature-key', x.SIGKEY]
    const WRONG = { VITEST_CAS_SIGNATURE_KEY: 'another-key' }
    await fresh()
    await server.wipe(SIG)
    // a) a wrong-keyed writer on an empty verifying server (its self-check has nothing to
    //    compare with): the server refuses every upload.
    const w1 = await run(B, { env: WRONG, label: 'M12-wrong-writer' })
    check('M12', 'B, wrong signature key, cold on an empty server with --signature-key', w1, exec(P.allTests, { local: 0, remote: 0, recorded: N }), {
      extraChecks: [{ what: 'one invalid_signature error', ok: count(/rejected the x-artifact-tag signature/g, w1.stderr) === 1, detail: `${count(/rejected the x-artifact-tag signature/g, w1.stderr)} lines` }],
    })
    fact('M12', 'server stored nothing (not even the canary)', server.count() === 0 && !server.hasCanary(), `count ${server.count()}, canary ${server.hasCanary()}`)
    // b) the right key uploads
    const a1 = await run(A, { label: 'M12-right-writer' })
    check('M12', 'A, right key, cold: uploads accepted', a1, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    fact('M12', `server holds 2N = ${2 * N} blobs and the canary`, server.count() === 2 * N && server.hasCanary(), `count ${server.count()}`)
    // c) poisoning attempt: PUT over an existing result with a wrong tag, and without a tag
    const T = sorted(P.allTests)[3]
    const key = x.explain(A, T).contentKeys.find((c) => c.hit)?.key
    if (!key) throw new Error('M12: explain did not return a key')
    const d0 = server.digest()
    const evil = Buffer.from(JSON.stringify({ v: 1, state: 'passed', forged: true }))
    const badTag = createHmac('sha256', 'another-key').update(key).update(evil).digest('base64')
    const put = (tag) => {
      const js = `const r = await fetch(${JSON.stringify(`${x.REMOTE}/v8/artifacts/${key}`)}, { method: 'PUT', headers: { Authorization: 'Bearer ${x.WRITE_TOKEN}', 'Content-Type': 'application/octet-stream'${tag ? `, 'x-artifact-tag': ${JSON.stringify(tag)}` : ''} }, body: Buffer.from(${JSON.stringify(evil.toString('base64'))}, 'base64') }); const b = await r.json().catch(() => ({})); console.log(r.status, b.error?.code ?? '')`
      return x.dsh(B.container, `node --input-type=module -e ${x.q(js)}`)
    }
    const r1 = put(badTag)
    const r2 = put(undefined)
    fact('M12', 'PUT with a wrong tag over an existing result: 403 invalid_signature', r1 === '403 invalid_signature', r1)
    fact('M12', 'PUT without a tag: 403 invalid_signature', r2 === '403 invalid_signature', r2)
    fact('M12', 'server content unchanged (digest)', server.digest() === d0, d0)
    x.clearLocal(B)
    const b2 = await run(B, { label: 'M12-reader' })
    check('M12', 'B, right key, empty local store: 100% remote hits (nothing was poisoned)', b2, exec(none, { local: 0, remote: N }))
    // d) wrong key writer with an edit, server now populated: refused by the self-check first
    x.appendEdit(B, P.meta.leaf.file, 'M12d')
    x.clearLocal(B)
    const c0 = server.count()
    const w2 = await run(B, { env: WRONG, label: 'M12-wrong-writer-edit' })
    check('M12', 'B, wrong key, edit: everything runs (every artifact rejected), nothing uploaded', w2, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    fact('M12', 'server unchanged after the wrong-key writer', server.count() === c0 && server.digest() === d0, `count ${server.count()} (before ${c0})`)
    await server.wipe([])
    x.resetAll(AB)
    save()
  }

  // ============ M13: cross-machine in-flight dedupe (--cas-remote-dedupe) ============
  if (want('M13')) {
    const DD = { VITEST_CAS_REMOTE_DEDUPE: '1' }
    const dot = { reporter: 'dot' } // a report-writing reporter would disable waiting
    const reps = Math.min(REPS, 3)
    const pkill = (m) => x.dsh(m.container, `pkill -KILL -f '[n]ode_modules/vitest' || true`)
    const linesOf = (m, runsLog) => Number(x.dsh(m.container, `test -f ${runsLog} && wc -l < ${runsLog} || echo 0`))
    const waitLines = async (m, runsLog, k, ms = 60_000) => {
      const t0 = x.now()
      while (x.now() - t0 < ms) {
        if (linesOf(m, runsLog) >= k) return true
        await x.sleep(25)
      }
      return false
    }

    // a) same cold code, same moment
    const splits = []
    for (const [label, env] of [['with --cas-remote-dedupe', DD], ['without dedupe', {}]]) {
      const walls = []
      for (let i = 0; i < reps; i++) {
        await fresh()
        const t0 = x.now()
        const [rA, rB] = await Promise.all([run(A, { env, ...dot, label: `M13a-A-${i}` }), run(B, { env, ...dot, label: `M13a-B-${i}` })])
        const wall = x.now() - t0
        walls.push(wall)
        const sum = rA.executed.size + rB.executed.size
        const both = inter(rA.executed, rB.executed)
        const all = union(rA.executed, rB.executed)
        if (env === DD) {
          check('M13', `A, cold, at the same moment as B, ${label} (rep ${i})`, rA, exec(minus(P.allTests, rB.executed), { total: N, local: 0 }), { note: `split ${rA.executed.size}/${rB.executed.size}, both done in ${(wall / 1000).toFixed(2)}s` })
          check('M13', `B, cold, at the same moment as A, ${label} (rep ${i})`, rB, exec(minus(P.allTests, rA.executed), { total: N, local: 0 }))
          fact('M13', `each file ran exactly once across A and B (rep ${i}, split ${rA.executed.size}/${rB.executed.size})`, sum === N && both.size === 0 && all.size === N, `sum ${sum}, on both ${both.size}, union ${all.size}`)
          splits.push(Math.min(rA.executed.size, rB.executed.size) / N)
          fact('M13', `server holds exactly 2N blobs (rep ${i})`, server.count() === 2 * N, `count ${server.count()}`)
        } else {
          check('M13', `A, cold, at the same moment as B, ${label} (rep ${i})`, rA, exec(P.allTests, { total: N, local: 0 }), { note: `both done in ${(wall / 1000).toFixed(2)}s` })
          check('M13', `B, cold, at the same moment as A, ${label} (rep ${i})`, rB, exec(P.allTests, { total: N, local: 0 }))
        }
      }
      if (env === DD) fact('M13', 'work shared between A and B (smaller share >= 30% in every rep)', splits.every((f) => f >= 0.3), splits.map((f) => `${Math.round(f * 100)}%`).join(', '))
      const med = x.median(walls)
      x.benches.push({ scenario: 'M13', name: `A and B cold at the same moment, ${label} (wall for both)`, machine: 'A+B', project: MAIN, reps, medianMs: med, minMs: Math.min(...walls), maxMs: Math.max(...walls), samples: walls, checked: true, ok: true })
      x.log(`TIME M13 ${label}: median ${(med / 1000).toFixed(2)}s`)
      save()
    }

    // b) the holder dies mid-run: its leases expire, the waiter runs everything
    {
      await fresh()
      const TTL = { VITEST_CAS_REMOTE_LEASE_TTL_MS: '3000' }
      let killedAt
      const rA = await run(A, {
        env: { ...DD, ...TTL },
        ...dot,
        label: 'M13b-A-killed',
        onSpawn: async ({ runsLog }) => {
          if (!(await waitLines(A, runsLog, 5))) return { error: 'A never started' }
          const pB = run(B, { env: { ...DD, ...TTL }, ...dot, label: 'M13b-B' })
          await x.sleep(2000)
          const lines = linesOf(A, runsLog)
          pkill(A)
          killedAt = lines
          return { rB: await pB, linesAtKill: lines }
        },
      })
      const rB = rA.duringResult?.rB
      if (!rB) throw new Error(`M13b: ${JSON.stringify(rA.duringResult)}`)
      fact('M13', 'A was killed mid-run', rA.exit !== 0 && killedAt > 0 && killedAt < N, `exit ${rA.exit} ${rA.signal ?? ''}, ${killedAt} files had started`)
      // A claims leases chunk by chunk and uploads each finished chunk, so B finds A's
      // finished chunks as hits, waits on the chunks A held when it died (their leases
      // expire) and runs everything else.
      const s = rB.served
      check('M13', "B: A's finished chunks are hits; A's held leases expire after its death; B runs the rest", rB, exec(rB.executed, { total: N, local: 0 }), {
        extraChecks: [
          { what: 'B waited on leases A held when it died', ok: s?.remoteWaiting > 0, detail: `waiting ${s?.remoteWaiting}` },
          { what: 'every file is a hit on B or ran on B', ok: s && s.hits + rB.executed.size === N, detail: `hits ${s?.hits}, ran ${rB.executed.size}` },
          { what: 'B ran every file it waited on (A never finished them)', ok: s && rB.executed.size >= s.remoteWaiting, detail: `ran ${rB.executed.size}` },
        ],
        note: `B wall ${(rB.wallMs / 1000).toFixed(2)}s, waited on ${s?.remoteWaiting}, ${s?.hits} hits from A`,
      })
      fact('M13', 'server holds exactly 2N blobs (each file uploaded by A or B)', server.count() === 2 * N, `count ${server.count()}`)
      x.benches.push({ scenario: 'M13', name: 'B, waiting on a holder killed mid-run (lease TTL 3 s)', machine: 'B', project: MAIN, reps: 1, medianMs: rB.wallMs, minMs: rB.wallMs, maxMs: rB.wallMs, samples: [rB.wallMs], checked: true, ok: true })
      save()
    }

    // c) a failing file held by A: B waits, finds no result, runs it itself and it fails there too
    {
      await warmBase()
      await (async () => {
        x.clearLocal(B)
        const r = await run(B, { label: 'M13c-pull' })
        check('M13', 'B pulls the base results', r, exec(none, { local: 0, remote: N }))
      })()
      const brk = P.closest(P.feats, 15, [P.meta.leaf.file])
      const dBrk = P.dependents(brk)
      x.gitIn(A, MAIN, `printf "\\nawait new Promise((r) => setTimeout(r, 3000))\\nthrow new Error('bench: broken (M13c)')\\n" >> ${x.q(brk)}`)
      x.commit(A, 'M13c slow failing module')
      x.transfer(A, B)
      const c0 = server.count()
      const rA = await run(A, {
        env: DD,
        label: 'M13c-A',
        onSpawn: async ({ runsLog }) => {
          if (!(await waitLines(A, runsLog, 1))) return { error: 'A never started' }
          return { rB: await run(B, { env: DD, ...dot, label: 'M13c-B' }) }
        },
      })
      const rB = rA.duringResult?.rB
      if (!rB) throw new Error(`M13c: ${JSON.stringify(rA.duringResult)}`)
      check('M13', `A runs the ${dBrk.size} dependents of ${brk} (slow, failing) holding their leases`, rA, { executed: dBrk, failed: dBrk, exit: 1, local: N - dBrk.size, remote: 0, recorded: 0 })
      const oracle = await run(B, { mode: 'plain', label: 'oracle' })
      check('M13', 'B waited on A, found no result, ran them itself: they fail on B too', rB, { executed: dBrk, failed: dBrk, exit: 1, local: N - dBrk.size, remote: 0, recorded: 0 }, {
        oracle,
        extraChecks: [{ what: `B was waiting on A for the ${dBrk.size} files`, ok: rB.served?.remoteWaiting === dBrk.size, detail: `waiting ${rB.served?.remoteWaiting}` }],
      })
      fact('M13', 'nothing uploaded for the failing files', server.count() === c0, `count ${server.count()} (before ${c0})`)
      x.resetAll(AB)
      save()
    }
  }
}

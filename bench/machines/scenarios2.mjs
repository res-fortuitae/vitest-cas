// Scenarios M2..M9 and X1..X3 for bench/machines/run.mjs (M1 and the setup are in
// scenarios.mjs). Expected sets come from the generator's dependency graph.

import path from 'node:path'

export async function more(x, save) {
  const { A, B, C, P, N, none, exec, fresh, warmBase, server, run, check, fact, bench, want, REPS, MAIN } = x
  const { union, minus, inter, sorted } = x
  const AB = [A, B]
  const leaf = P.meta.leaf.file
  const coreMid = P.meta.coreMid.file
  const dLeaf = P.dependents(leaf)
  const dCore = P.dependents(coreMid)
  const RO = { VITEST_CAS_TOKEN: x.READ_TOKEN, VITEST_CAS_REMOTE_READONLY: '1' }
  const patchOf = (m, n = 1) => x.gitIn(m, MAIN, `git format-patch -${n} --stdout HEAD`) + '\n'
  const apply = (m, patch) => x.dsh(m.container, 'git -c commit.gpgsign=false am -q', { w: m.projects[MAIN].dir, input: patch })
  const count = (re, s) => (s.match(re) ?? []).length
  const pendingCount = (m) => Number(x.dsh(m.container, `mkdir -p ${m.store}/v1/pending && find ${m.store}/v1/pending -type f | wc -l`))
  /** `vitest-cas sync` on machine m; { exit, out }. */
  const syncOn = (m) => {
    const env = { VITEST_CAS_DIR: m.store, VITEST_CAS_REMOTE_URL: x.REMOTE, VITEST_CAS_TOKEN: x.WRITE_TOKEN, VITEST_CAS_SIGNATURE_KEY: x.SIGKEY }
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`])
    try {
      const out = x.sh('docker', ['exec', '-w', m.projects[MAIN].dir, ...envArgs, m.container, 'sh', '-c', 'node node_modules/vitest-cas/dist/cli.js sync 2>&1'])
      return { exit: 0, out }
    } catch (e) {
      return { exit: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
    }
  }
  const pull = async (m, sc) => {
    // m (empty local store) pulls the base results: every file a remote hit.
    x.clearLocal(m)
    const r = await run(m, { label: `${sc}-pull` })
    check(sc, `${m.name} pulls the base results`, r, exec(none, { local: 0, remote: N }))
  }
  /** Import line + use, appended to a test file: adds `mod` to its dependencies. */
  const addImport = (m, testFile, mod) => {
    const fn = mod.replace(/^src\//, '').replace(/\.ts$/, '').replace(/[^a-zA-Z0-9]/g, '_')
    let rel = path.posix.relative(path.posix.dirname(testFile), mod.replace(/\.ts$/, ''))
    if (!rel.startsWith('.')) rel = `./${rel}`
    x.gitIn(m, MAIN, `printf '\\nimport { %s as bench_extra } from %s\\nvoid bench_extra(1)\\n' ${x.q(fn)} ${x.q(`'${rel}'`)} >> ${x.q(testFile)}`)
  }

  // ============ M2: an edit on B reaches A through B's uploads ============
  if (want('M2')) {
    await warmBase()
    // a) leaf edit
    x.appendEdit(B, leaf, 'M2a')
    x.commit(B, 'M2a leaf edit')
    const b1 = await run(B, { label: 'M2a' })
    check('M2', `B edits leaf ${leaf} (${dLeaf.size} dependents), empty local store`, b1, exec(dLeaf, { local: 0, remote: N - dLeaf.size, recorded: dLeaf.size }))
    fact('M2', `server gained exactly ${dLeaf.size} result blobs (manifests updated in place)`, server.count() === 2 * N + dLeaf.size, `count ${server.count()}`)
    x.transfer(B, A)
    let oracle = await run(A, { mode: 'plain', label: 'oracle' })
    let a1 = await run(A, { label: 'M2a' })
    check('M2', 'A applies the commit (git am): 100% hits, the rerun files from B', a1, exec(none, { local: N - dLeaf.size, remote: dLeaf.size }), { oracle })

    // b) widely imported module
    x.appendEdit(B, coreMid, 'M2b')
    x.commit(B, 'M2b core edit')
    const b2 = await run(B, { label: 'M2b' })
    check('M2', `B edits core ${coreMid} (${dCore.size} dependents)`, b2, exec(dCore, { local: N - dCore.size, remote: 0, recorded: dCore.size }))
    x.transfer(B, A)
    oracle = await run(A, { mode: 'plain', label: 'oracle' })
    const a2 = await run(A, { label: 'M2b' })
    check('M2', 'A applies it: 100% hits', a2, exec(none, { local: N - dCore.size, remote: dCore.size }), { oracle })

    // c) new test file
    const newTest = `${path.posix.dirname(sorted(P.allTests)[0])}/t_new.test.ts`
    let imp = path.posix.relative(path.posix.dirname(newTest), leaf.replace(/\.ts$/, ''))
    if (!imp.startsWith('.')) imp = `./${imp}`
    const fn = leaf.replace(/^src\//, '').replace(/\.ts$/, '').replace(/[^a-zA-Z0-9]/g, '_')
    x.dsh(B.container, `cat > ${x.q(newTest)}`, { w: B.projects[MAIN].dir, input: `import { expect, it } from 'vitest'\nimport { ${fn} } from '${imp}'\n\nit('new test', () => {\n  expect(${fn}(1)).toBeGreaterThanOrEqual(0)\n})\n` })
    x.commit(B, 'M2c new test file')
    const b3 = await run(B, { label: 'M2c' })
    check('M2', `B adds ${newTest}`, b3, exec(new Set([newTest]), { total: N + 1, local: N, remote: 0, recorded: 1 }))
    x.transfer(B, A)
    const a3 = await run(A, { label: 'M2c' })
    check('M2', 'A applies it: the new file is a remote hit', a3, exec(none, { total: N + 1, local: N, remote: 1 }))

    // d) delete a test file
    const delTest = sorted(P.allTests)[7]
    x.gitIn(B, MAIN, `git rm -q ${x.q(delTest)}`)
    x.commit(B, 'M2d delete a test file')
    const b4 = await run(B, { label: 'M2d' })
    check('M2', `B deletes test file ${delTest}`, b4, exec(none, { total: N, local: N, remote: 0 }))
    x.transfer(B, A)
    const a4 = await run(A, { label: 'M2d' })
    check('M2', 'A applies it', a4, exec(none, { total: N, local: N, remote: 0 }))

    // e) delete an imported source module: its dependents fail; the rest of its directory's
    //    dependents rerun (strict dirs) and pass; only the passing ones are uploaded.
    const del = P.closest(P.feats, 10, [leaf, coreMid])
    const dir = path.posix.dirname(del)
    const dDel = minus(P.dependents(del), new Set([delTest]))
    const dDir = minus(P.dirDependents(dir), new Set([delTest]))
    const before = server.count()
    x.gitIn(B, MAIN, `git rm -q ${x.q(del)}`)
    x.commit(B, 'M2e delete a module')
    const b5 = await run(B, { label: 'M2e' })
    check('M2', `B deletes module ${del} (${dDel.size} dependents fail, ${dDir.size} depend on ${dir}/)`, b5, { executed: dDir, failed: dDel, exit: 1, total: N, local: N - dDir.size, remote: 0, recorded: dDir.size - dDel.size })
    fact('M2', 'server gained only the passing files', server.count() === before + dDir.size - dDel.size, `count ${server.count()}, expected ${before + dDir.size - dDel.size}`)
    x.transfer(B, A)
    oracle = await run(A, { mode: 'plain', label: 'oracle' })
    const a5 = await run(A, { label: 'M2e' })
    check('M2', 'A applies it: only the failing files run; the passing reruns are remote hits', a5, { executed: dDel, failed: dDel, exit: 1, total: N, local: N - dDir.size, remote: dDir.size - dDel.size }, { oracle })
    x.resetAll(AB)
    save()
  }

  // ============ M3: different edits on A and B at the same moment, then each pulls the other's ============
  if (want('M3')) {
    await warmBase()
    await pull(B, 'M3')
    // Two core modules with overlapping (but different) dependent sets.
    const cands = P.cores.map((m) => [m, P.dependents(m)]).filter(([, d]) => d.size >= 0.05 * N && d.size <= 0.25 * N)
    let pair
    for (let i = 0; i < cands.length && !pair; i++)
      for (let j = i + 1; j < cands.length && !pair; j++) {
        const o = inter(cands[i][1], cands[j][1]).size
        if (o > 0 && o < Math.min(cands[i][1].size, cands[j][1].size)) pair = [cands[i], cands[j]]
      }
    if (!pair) throw new Error('M3: no overlapping pair of core modules')
    const [[X, dX], [Y, dY]] = pair
    const both = inter(dX, dY)
    x.appendEdit(A, X, 'M3-A')
    x.commit(A, 'M3 A edits X')
    x.appendEdit(B, Y, 'M3-B')
    x.commit(B, 'M3 B edits Y')
    const pA = patchOf(A)
    const pB = patchOf(B)
    const t0 = x.now()
    const [rA, rB] = await Promise.all([run(A, { label: 'M3-X' }), run(B, { label: 'M3-Y' })])
    const wall = x.now() - t0
    check('M3', `A edits ${X} (${dX.size} dependents), concurrently with B`, rA, exec(dX, { local: N - dX.size, remote: 0, recorded: dX.size }), { note: `both done in ${(wall / 1000).toFixed(2)}s` })
    check('M3', `B edits ${Y} (${dY.size} dependents, ${both.size} shared), concurrently with A`, rB, exec(dY, { local: N - dY.size, remote: 0, recorded: dY.size }))
    apply(A, pB)
    let oracle = await run(A, { mode: 'plain', label: 'oracle' })
    const a2 = await run(A, { label: 'M3-XY' })
    check('M3', `A pulls B's edit: only the ${both.size} files depending on both run`, a2, exec(both, { local: N - dY.size, remote: dY.size - both.size, recorded: both.size }), { oracle })
    apply(B, pA)
    oracle = await run(B, { mode: 'plain', label: 'oracle' })
    const b2 = await run(B, { label: 'M3-YX' })
    check('M3', "B pulls A's edit: 100% hits (A's uploads)", b2, exec(none, { local: N - dX.size, remote: dX.size }), { oracle })
    x.resetAll(AB)
    save()
  }

  // ============ M4: read-only developer ============
  if (want('M4')) {
    await warmBase()
    const d0 = server.digest()
    x.clearLocal(B)
    const b1 = await run(B, { env: RO, label: 'M4-ro' })
    check('M4', 'B (read-only token, VITEST_CAS_REMOTE_READONLY=1): all remote hits', b1, exec(none, { local: 0, remote: N }))
    fact('M4', 'server unchanged (content digest)', server.digest() === d0, d0)
    x.appendEdit(B, leaf, 'M4')
    x.commit(B, 'M4 leaf edit')
    const b2 = await run(B, { env: RO, label: 'M4-edit' })
    check('M4', `B edits ${leaf}: its dependents run, recorded locally only`, b2, exec(dLeaf, { local: N - dLeaf.size, remote: 0, recorded: dLeaf.size }))
    fact('M4', 'server still unchanged', server.digest() === d0)
    const b3 = await run(B, { env: RO, label: 'M4-again' })
    check('M4', 'B again: all local hits', b3, exec(none, { local: N, remote: 0 }))
    x.transfer(B, A)
    const a1 = await run(A, { label: 'M4-A' })
    check('M4', "A applies the same edit: B's results are not visible, the dependents run", a1, exec(dLeaf, { local: N - dLeaf.size, remote: 0, recorded: dLeaf.size }))
    // Read-only token but no READONLY flag: one 403, then no more upload attempts.
    x.resetAll(AB)
    const other = P.closest(P.feats, 5, [leaf])
    x.appendEdit(B, other, 'M4b')
    const d1 = server.digest()
    const b4 = await run(B, { env: { VITEST_CAS_TOKEN: x.READ_TOKEN }, label: 'M4-ro-token-only' })
    const dOther = P.dependents(other)
    check('M4', `B with the read-only token but without the READONLY flag edits ${other}`, b4, exec(dOther, { recorded: dOther.size }), {
      extraChecks: [{ what: 'exactly one 403 message', ok: count(/HTTP 403/g, b4.stderr) === 1, detail: `${count(/HTTP 403/g, b4.stderr)} lines` }],
    })
    fact('M4', 'server unchanged (403 on PUT)', server.digest() === d1)
    x.resetAll(AB)
    save()
  }

  // ============ M5: integrity ============
  if (want('M5')) {
    // a) wrong token
    await warmBase()
    const d0 = server.digest()
    const bad = await run(B, { env: { VITEST_CAS_TOKEN: 'not-the-token' }, label: 'M5-token' })
    check('M5', 'B with a wrong token: no remote hits, everything runs and passes', bad, exec(P.allTests, { local: 0, remote: 0, recorded: N }), {
      extraChecks: [{ what: 'one 401 message (not one per request)', ok: count(/HTTP 401/g, bad.stderr) === 1, detail: `${count(/HTTP 401/g, bad.stderr)} lines` }],
    })
    fact('M5', 'server unchanged after the wrong-token run', server.digest() === d0)

    // b) wrong signature key, reader only
    x.clearLocal(B)
    const sig = await run(B, { env: { VITEST_CAS_SIGNATURE_KEY: 'another-key', ...RO }, label: 'M5-sig' })
    check('M5', 'B with another signature key (read-only): every artifact rejected, everything runs', sig, exec(P.allTests, { local: 0, remote: 0, recorded: N }), {
      extraChecks: [{ what: 'one signature warning', ok: count(/invalid x-artifact-tag signature/g, sig.stderr) === 1, detail: `${count(/invalid x-artifact-tag signature/g, sig.stderr)} lines` }],
    })
    // b') ... and as a writer, on a server that does not verify signatures: the writer
    //     self-check (every artifact it read failed verification, none passed) stops its
    //     uploads, so A's correctly signed results are not replaced.
    x.clearLocal(B)
    const dW = server.digest()
    const sigW = await run(B, { env: { VITEST_CAS_SIGNATURE_KEY: 'another-key' }, label: 'M5-sig-writer' })
    check('M5', 'B with another signature key, writing: the self-check disables its uploads', sigW, exec(P.allTests, { local: 0, remote: 0, recorded: N }), {
      extraChecks: [{ what: 'one self-check warning', ok: count(/signature self-check/g, sigW.stderr) === 1, detail: `${count(/signature self-check/g, sigW.stderr)} lines` }],
    })
    fact('M5', 'server unchanged by the wrong-key writer (content digest)', server.digest() === dW, dW)
    x.clearLocal(A)
    const aAfter = await run(A, { label: 'M5-after-wrong-writer' })
    check('M5', "A (right key, empty local store) after B: still 100% remote hits (no cache wipe)", aAfter, exec(none, { local: 0, remote: N }))

    // c) tampered blobs on the server, signed setup
    await warmBase()
    const [T, U] = sorted(P.allTests).slice(3, 5)
    const eT = x.explain(A, T)
    const eU = x.explain(A, U)
    const tKey = eT.contentKeys.find((c) => c.hit)?.key
    if (!tKey || !eU.manifestKey) throw new Error('M5: explain did not return keys')
    // Result of T: still valid JSON, different content. Manifest of U: one byte appended.
    x.dsh(server.container, `sed -i 's/"tests":[0-9]*/"tests":999/' ${server.blobPath(tKey)} && printf ' ' >> ${server.blobPath(eU.manifestKey)}`)
    x.clearLocal(B)
    let oracle = await run(B, { mode: 'plain', label: 'oracle' })
    const t1 = await run(B, { label: 'M5-tampered' })
    check('M5', `B: tampered result of ${T} and manifest of ${U} are misses; they run`, t1, exec(new Set([T, U]), { local: 0, remote: N - 2, recorded: 2 }), { oracle })
    x.clearLocal(A)
    const t2 = await run(A, { label: 'M5-healed' })
    check('M5', "A (empty local store) after B's run: 100% remote hits (B re-uploaded both)", t2, exec(none, { local: 0, remote: N }))

    // d) unsigned setup: garbage result blob, and a valid record of another file in U's slot
    await fresh()
    const unsigned = { VITEST_CAS_SIGNATURE_KEY: null }
    const a0 = await run(A, { env: unsigned, label: 'M5-unsigned-prime' })
    check('M5', 'A, unsigned, cold upload', a0, exec(P.allTests, { recorded: N }), { extraChecks: [{ what: 'unsigned warning', ok: /not signed/.test(a0.stderr) }] })
    const kT = x.explain(A, T, { env: unsigned }).contentKeys.find((c) => c.hit)?.key
    const kU = x.explain(A, U, { env: unsigned }).contentKeys.find((c) => c.hit)?.key
    const V = sorted(P.allTests)[5]
    const kV = x.explain(A, V, { env: unsigned }).contentKeys.find((c) => c.hit)?.key
    x.dsh(server.container, `printf 'not json at all' > ${server.blobPath(kT)} && cp ${server.blobPath(kV)} ${server.blobPath(kU)}`)
    x.clearLocal(B)
    oracle = await run(B, { mode: 'plain', label: 'oracle' })
    const u1 = await run(B, { env: unsigned, label: 'M5-unsigned-tampered' })
    check('M5', `B, unsigned: garbage record of ${T} and ${V}'s record in ${U}'s slot are misses`, u1, exec(new Set([T, U]), { local: 0, remote: N - 2, recorded: 2 }), { oracle })

    // e) a failing test on A never becomes a hit on B
    await warmBase()
    const brk = P.closest(P.feats, 15, [leaf])
    const dBrk = P.dependents(brk)
    x.breakFile(A, brk, 'M5e')
    x.commit(A, 'M5e break a module')
    const c0 = server.count()
    const f1 = await run(A, { label: 'M5-broken' })
    check('M5', `A breaks ${brk}: ${dBrk.size} dependents fail`, f1, { executed: dBrk, failed: dBrk, exit: 1, local: N - dBrk.size, remote: 0, recorded: 0 })
    fact('M5', 'nothing uploaded for failing files', server.count() === c0, `count ${server.count()}`)
    x.transfer(A, B)
    oracle = await run(B, { mode: 'plain', label: 'oracle' })
    const f2 = await run(B, { label: 'M5-broken' })
    check('M5', 'B applies the broken commit: the failing files run and fail', f2, { executed: dBrk, failed: dBrk, exit: 1, local: 0, remote: N - dBrk.size }, { oracle })
    x.resetAll(AB)
    save()
  }

  // ============ M6: server unavailable (fail open) ============
  if (want('M6')) {
    const plainMs = x.plainB[MAIN] ?? (await x.plainOn(B, MAIN, REPS, 'M6'))
    const coldReps = Math.min(REPS, 3)
    const noRemoteCold = await bench('M6', 'B cold, no remote configured (reference)', B, coldReps, { prep: () => x.clearLocal(B), opts: { remote: false }, expect: exec(P.allTests, { recorded: N }) })
    const noRemoteWarm = await bench('M6', 'B all local hits, no remote configured (reference)', B, REPS, { opts: { remote: false }, expect: exec(none, { local: N }) })

    // a) server process stopped: connection refused
    await warmBase()
    server.kill()
    x.clearLocal(B)
    const r1 = await run(B, { label: 'M6a-refused' })
    check('M6', 'server process stopped (ECONNREFUSED): B runs everything, exit 0', r1, exec(P.allTests, { local: 0, remote: 0, recorded: N }), { extraChecks: [{ what: 'remote disabled message', ok: /remote cache disabled for this process/.test(r1.stderr) }] })
    await bench('M6', 'B cold, server refusing connections', B, coldReps, { prep: () => x.clearLocal(B), expect: exec(P.allTests, { recorded: N }), extra: { plainMs, refMs: noRemoteCold.medianMs } })
    await bench('M6', 'B all local hits, server refusing connections', B, REPS, { expect: exec(none, { local: N }), extra: { plainMs, refMs: noRemoteWarm.medianMs } })

    // a') server container stopped: its name no longer resolves
    server.stopContainer()
    x.clearLocal(B)
    const r2 = await run(B, { label: 'M6a-dns' })
    check('M6', 'server container stopped (name does not resolve): B runs everything, exit 0', r2, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    await bench('M6', 'B cold, server name not resolving', B, coldReps, { prep: () => x.clearLocal(B), expect: exec(P.allTests, { recorded: N }), extra: { plainMs, refMs: noRemoteCold.medianMs } })
    await bench('M6', 'B all local hits, server name not resolving', B, REPS, { expect: exec(none, { local: N }), extra: { plainMs, refMs: noRemoteWarm.medianMs } })
    await server.startContainer()

    // b) server killed in the middle of B's run (after the lookups, while tests execute)
    await warmBase()
    x.appendEdit(B, coreMid, 'M6b')
    x.commit(B, 'M6b core edit')
    x.clearLocal(B)
    const c0 = server.count()
    const during = async ({ runsLog }) => {
      const t0 = x.now()
      while (x.now() - t0 < 60_000) {
        const n = Number(x.dsh(B.container, `test -f ${runsLog} && wc -l < ${runsLog} || echo 0`))
        if (n >= 5) {
          server.kill()
          return { killedAtMs: x.now() - t0, linesAtKill: n }
        }
        await x.sleep(50)
      }
      return { killedAtMs: undefined }
    }
    const r3 = await run(B, { label: 'M6b-killed', onSpawn: during })
    check('M6', `server killed while B runs the ${dCore.size} dependents of ${coreMid}`, r3, exec(dCore, { local: 0, remote: N - dCore.size, recorded: dCore.size }), {
      extraChecks: [
        { what: 'kill landed during the test run', ok: r3.duringResult?.linesAtKill > 0 && r3.duringResult.linesAtKill < dCore.size, detail: JSON.stringify(r3.duringResult) },
        { what: 'uploads failed open (remote disabled)', ok: /remote cache disabled for this process/.test(r3.stderr) },
      ],
    })
    const r4 = await run(B, { label: 'M6b-offline' })
    check('M6', 'B again, server still down: all local hits', r4, exec(none, { local: N, remote: 0 }))
    await server.start()
    fact('M6', 'server restarted with its storage; none of the killed run was uploaded', server.count() === c0, `count ${server.count()} (before ${c0})`)
    x.transfer(B, A)
    const r5 = await run(A, { label: 'M6b-A' })
    check('M6', "A applies B's edit: the dependents run on A (B's results never reached the server)", r5, exec(dCore, { local: N - dCore.size, remote: 0, recorded: dCore.size }))
    x.resetAll(AB)

    // c) packets to the server dropped (iptables DROP): connections hang
    await warmBase()
    await pull(B, 'M6')
    x.blackhole(B, true)
    await bench('M6', 'B all local hits, server blackholed', B, REPS, { expect: exec(none, { local: N }), extra: { plainMs, refMs: noRemoteWarm.medianMs } })
    await bench('M6', 'B cold, server blackholed', B, coldReps, { prep: () => x.clearLocal(B), expect: exec(P.allTests, { recorded: N }), extra: { plainMs, refMs: noRemoteCold.medianMs } })
    x.resetProject(B)
    x.clearLocal(B)
    x.blackhole(B, false)
    await pull(B, 'M6')
    x.appendEdit(B, leaf, 'M6c')
    x.blackhole(B, true)
    const r6 = await run(B, { label: 'M6c-edit' })
    check('M6', `server blackholed, B edited ${leaf}: dependents run, rest local hits`, r6, exec(dLeaf, { local: N - dLeaf.size, recorded: dLeaf.size }), { note: `${(r6.wallMs / 1000).toFixed(2)}s` })
    x.blackhole(B, false)
    x.resetAll(AB)
    save()
  }

  // ============ M7: different setups do not share, by design ============
  if (want('M7')) {
    await warmBase()
    const T = sorted(P.allTests)[0]
    const c1 = await run(C, { label: 'M7-node22' })
    check('M7', `C (node ${C.info.node}) with the server holding node ${A.info.node} results: 0 hits`, c1, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    fact('M7', 'server now holds both toolchains (2 x 2N blobs)', server.count() === 4 * N, `count ${server.count()}`)
    const eA = x.explain(A, T)
    const eB = x.explain(B, T)
    const eC = x.explain(C, T)
    const diff = (a, b) => Object.keys(a.parts).filter((k) => a.parts[k] !== b.parts[k])
    fact('M7', `explain: A and B have the same fingerprint (different roots)`, eA.fp && eA.fp === eB.fp, `${eA.fp?.slice(0, 16)}`)
    fact('M7', `explain: C differs from A only in the node part`, eC.fp !== eA.fp && diff(eA, eC).join(',') === 'node', `differs in ${diff(eA, eC).join(',')}: ${eA.parts.node} vs ${eC.parts.node}`)
    x.clearLocal(A)
    const a1 = await run(A, { label: 'M7-A' })
    check('M7', "A (empty local store) after C: still 100% hits, C's results did not interfere", a1, exec(none, { local: 0, remote: N }))

    // The Mac host (darwin) against the same server.
    const H = x.setupHost()
    x.baseCounts.set(`H:${MAIN}`, x.baseCounts.get(`A:${MAIN}`))
    const eH = x.explain(H, T)
    fact('M7', 'explain on the Mac host: platform differs (and node patch version)', eH.fp !== eA.fp && diff(eA, eH).includes('platform'), `differs in ${diff(eA, eH).join(',')}: ${eH.parts.platform}/${eH.parts.node} vs ${eA.parts.platform}/${eA.parts.node}`)
    await server.wipe()
    const h1 = await run(H, { label: 'M7-host' })
    check('M7', `Mac host (${H.info.platform}, node ${H.info.node}) cold, uploads`, h1, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    x.clearLocal(B)
    const b1 = await run(B, { label: 'M7-after-host' })
    check('M7', "B (linux) after the Mac host's uploads: 0 hits", b1, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    x.rmSync(H.store, { recursive: true, force: true })

    // A lockfile change outside every lock entry (one added newline): shared under the
    // default per-package keys, not with --cas-lockfile=whole (M10 bumps real packages).
    await warmBase()
    x.gitIn(B, MAIN, `printf '\\n' >> package-lock.json`)
    const l1 = await run(B, { label: 'M7-lockfile' })
    check('M7', 'B with a newline added to package-lock.json: 100% remote hits (no lock entry changed)', l1, exec(none, { local: 0, remote: N }))
    const eL = x.explain(B, T)
    fact('M7', 'explain: same fingerprint as A', eL.fp === eA.fp, diff(eA, eL).join(',') || 'no part differs')
    x.clearLocal(A)
    x.clearLocal(B)
    const WHOLE = { VITEST_CAS_LOCKFILE: 'whole' }
    const lA = await run(A, { env: WHOLE, label: 'M7-whole-prime' })
    check('M7', 'A, --cas-lockfile=whole (separate key space: cold)', lA, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    const l2 = await run(B, { env: WHOLE, label: 'M7-lockfile-whole' })
    check('M7', 'B, --cas-lockfile=whole, the same newline: 0 hits', l2, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    const eW = x.explain(B, T, { env: WHOLE })
    const eAW = x.explain(A, T, { env: WHOLE })
    fact('M7', 'explain (whole): only the lockfile part differs', diff(eAW, eW).join(',') === 'lockfile', diff(eAW, eW).join(','))
    x.resetAll(AB)
    save()
  }

  // ============ M8: network cost (latency between B and the server) ============
  if (want('M8')) {
    const lat = x.args.latencies.split(',').map(Number)
    const losses = x.args.losses.split(',').filter(Boolean).map(Number)
    const lossCases = losses.map((l) => ({ label: `20ms RTT, ${l}% loss`, rtt: 20, loss: l, spec: `delay 20ms loss ${l}%` }))
    const cases = [...lat.map((d) => ({ label: `${d}ms RTT`, rtt: d, spec: d ? `delay ${d}ms` : undefined })), ...lossCases]
    // Second pass: the server without its vitest-cas extensions (no batch-get), i.e. what
    // a third-party Turborepo remote gives: one GET per key over the pooled connections.
    const perKeyLat = x.args['perkey-latencies'].split(',').map(Number)
    const perKeyCases = [...perKeyLat.map((d) => ({ label: `${d}ms RTT`, rtt: d, spec: d ? `delay ${d}ms` : undefined })), ...lossCases]
    for (const project of x.PROJECTS) {
      const Pp = x.projects[project]
      const n = Pp.allTests.size
      const plainMs = x.plainB[project] ?? (await x.plainOn(B, project, REPS, 'M8'))
      await warmBase(project)
      for (const [path_, list, flags] of [['batch', cases, []], ['per-key', perKeyCases, ['--no-extensions']]]) {
        await server.restart(flags)
        const tag = path_ === 'batch' ? '' : ', per-key GETs (no batch endpoint)'
        for (const c of list) {
          x.netem(B, c.spec)
          await bench('M8', `B all remote hits, ${c.label}${tag} (${project})`, B, REPS, { prep: () => x.clearLocal(B), opts: { project }, expect: exec(none, { local: 0, remote: n }), extra: { plainMs, rtt: c.rtt, loss: c.loss ?? 0, kind: 'remote', path: path_, files: n } })
          if (path_ === 'batch') await bench('M8', `B all local hits, remote configured, ${c.label} (${project})`, B, Math.min(REPS, 3), { opts: { project }, expect: exec(none, { local: n, remote: 0 }), extra: { plainMs, rtt: c.rtt, loss: c.loss ?? 0, kind: 'local', path: path_, files: n } })
        }
        if (path_ === 'per-key') {
          // the same with more pooled connections (VITEST_CAS_REMOTE_CONNECTIONS=64)
          for (const c of list.filter((k) => k.rtt >= 100 || k.loss === 2)) {
            x.netem(B, c.spec)
            await bench('M8', `B all remote hits, ${c.label}${tag}, 64 connections (${project})`, B, REPS, { prep: () => x.clearLocal(B), opts: { project, env: { VITEST_CAS_REMOTE_CONNECTIONS: '64' } }, expect: exec(none, { local: 0, remote: n }), extra: { plainMs, rtt: c.rtt, loss: c.loss ?? 0, kind: 'remote', path: 'per-key-64', files: n } })
          }
        }
        x.netem(B, undefined)
      }
      await server.restart([])
      x.resetAll(AB, project)
      save()
    }
  }

  // ============ M9: same code, same moment, cold server ============
  if (want('M9')) {
    await fresh()
    const t0 = x.now()
    const [rA, rB] = await Promise.all([run(A, { label: 'M9-A' }), run(B, { label: 'M9-B' })])
    const wall = x.now() - t0
    check('M9', 'A cold, at the same moment as B (no cross-machine dedupe: runs everything)', rA, exec(P.allTests, { local: 0, recorded: N }), { note: `both done in ${(wall / 1000).toFixed(2)}s` })
    check('M9', 'B cold, at the same moment as A', rB, exec(P.allTests, { local: 0, recorded: N }))
    fact('M9', `server holds exactly 2N = ${2 * N} blobs (identical keys, no duplicates)`, server.count() === 2 * N, `count ${server.count()}`)
    const T = sorted(P.allTests)[0]
    x.clearLocal(B)
    const e = x.explain(B, T)
    fact('M9', 'manifest on the server has a single dependency set', /manifest: 1 dependency set/.test(e.raw), /manifest: .*/.exec(e.raw)?.[0])
    for (const m of AB) {
      x.clearLocal(m)
      const r = await run(m, { label: 'M9-third' })
      check('M9', `${m.name} third run, empty local store: 100% remote hits`, r, exec(none, { local: 0, remote: N }))
    }
    const t1 = x.now()
    await Promise.all([run(A, { mode: 'plain', label: 'M9-plain' }), run(B, { mode: 'plain', label: 'M9-plain' })])
    const plainWall = x.now() - t1
    x.benches.push({ scenario: 'M9', name: 'A and B cold at the same moment (wall for both)', machine: 'A+B', project: MAIN, reps: 1, medianMs: wall, minMs: wall, maxMs: wall, samples: [wall], plainMs: plainWall, checked: true, ok: true })
    x.benches.push({ scenario: 'M9', name: 'two plain vitest runs at the same moment (wall for both)', machine: 'A+B', project: MAIN, mode: 'plain', reps: 1, medianMs: plainWall, minMs: plainWall, maxMs: plainWall, samples: [plainWall] })
    x.log(`TIME M9 both cold ${(wall / 1000).toFixed(2)}s, both plain ${(plainWall / 1000).toFixed(2)}s`)
    save()
  }

  // ============ X1: local store populated, remote behind (wiped) ============
  if (want('X1')) {
    await warmBase()
    await pull(B, 'X1')
    await server.wipe()
    const r1 = await run(B, { label: 'X1' })
    check('X1', 'B with a warm local store, empty server: all local hits', r1, exec(none, { local: N, remote: 0 }))
    fact('X1', 'local hits do not refill the remote (server still empty)', server.count() === 0, `count ${server.count()}`)
    x.clearLocal(A)
    const r2 = await run(A, { label: 'X1-A' })
    check('X1', 'A with an empty local store: everything runs (the remote lost it)', r2, exec(P.allTests, { local: 0, remote: 0, recorded: N }))
    x.resetAll(AB)
    save()
  }

  // ============ X2: backfill from the remote, then work offline ============
  if (want('X2')) {
    await warmBase()
    await pull(B, 'X2')
    server.kill()
    const r1 = await run(B, { label: 'X2-offline' })
    check('X2', 'server down: B serves everything from its backfilled local store', r1, exec(none, { local: N, remote: 0 }))
    x.appendEdit(B, leaf, 'X2')
    x.commit(B, 'X2 offline edit')
    const r2 = await run(B, { label: 'X2-offline-edit' })
    check('X2', 'B edits offline: dependents run, recorded locally', r2, exec(dLeaf, { local: N - dLeaf.size, remote: 0, recorded: dLeaf.size }))
    const queued = pendingCount(B)
    fact('X2', `the offline run queued its uploads (${2 * dLeaf.size} keys: a result and a manifest per file)`, queued === 2 * dLeaf.size, `pending ${queued}`)
    const c0 = server.count()
    await server.start()
    const r3 = await run(B, { label: 'X2-back-online' })
    // The results are new to the server; the manifests (same dependency sets, only
    // contents changed) are already there and are skipped.
    check('X2', 'server back: B all local hits, and uploads the queue (results; the manifests are already on the server)', r3, exec(none, { local: N, remote: 0 }), {
      extraChecks: [{ what: '"uploaded N results queued" message', ok: new RegExp(`uploaded ${dLeaf.size} results? queued`).test(r3.stderr), detail: /uploaded \d+ results? queued.*/.exec(r3.stderr)?.[0] ?? 'none' }],
    })
    fact('X2', `server gained the ${dLeaf.size} offline results; queue empty`, server.count() === c0 + dLeaf.size && pendingCount(B) === 0, `count ${server.count()} (before ${c0}), pending ${pendingCount(B)}`)
    x.transfer(B, A)
    const oracle = await run(A, { mode: 'plain', label: 'oracle' })
    const r4 = await run(A, { label: 'X2-A' })
    check('X2', "A applies B's offline edit: 100% hits, B's offline results as remote hits", r4, exec(none, { local: N - dLeaf.size, remote: dLeaf.size }), { oracle })

    // ... and with `vitest-cas sync` instead of a run
    const other = P.closest(P.feats, 5, [leaf])
    const dOther = P.dependents(other)
    server.kill()
    x.appendEdit(B, other, 'X2-sync')
    x.commit(B, 'X2 second offline edit')
    const r5 = await run(B, { label: 'X2-offline-edit-2' })
    check('X2', `B edits ${other} offline`, r5, exec(dOther, { local: N - dOther.size, remote: 0, recorded: dOther.size }))
    const failSync = syncOn(B)
    fact('X2', '`vitest-cas sync` with the server down: exit 1, everything stays queued', failSync.exit === 1 && pendingCount(B) === 2 * dOther.size, `exit ${failSync.exit}, pending ${pendingCount(B)}: ${failSync.out.trim().split('\n').pop()}`)
    await server.start()
    const c1 = server.count()
    const okSync = syncOn(B)
    fact('X2', '`vitest-cas sync` with the server back: exit 0, uploads everything', okSync.exit === 0 && pendingCount(B) === 0 && server.count() === c1 + dOther.size && new RegExp(`uploaded ${dOther.size}, already on the remote ${dOther.size},`).test(okSync.out), `exit ${okSync.exit}, pending ${pendingCount(B)}, count ${server.count()} (before ${c1}): ${okSync.out.trim().split('\n').pop()}`)
    x.transfer(B, A)
    const r6 = await run(A, { label: 'X2-A-sync' })
    check('X2', "A applies it: B's synced results are remote hits", r6, exec(none, { local: N - dOther.size, remote: dOther.size }))
    x.resetAll(AB)
    save()
  }

  // ============ X3: stale local manifest (a test's dependency set changed elsewhere) ============
  if (want('X3')) {
    await warmBase()
    await pull(B, 'X3')
    const T = sorted(P.allTests)[11]
    const Mx = P.closest(P.cores, 0.1 * N, [...P.testDeps.get(T)].filter((m) => m.startsWith('src/core/')))
    if (P.testDeps.get(T).has(Mx)) throw new Error('X3: module already a dependency')
    addImport(A, T, Mx)
    x.commit(A, 'X3 test imports another module')
    const r1 = await run(A, { label: 'X3-A' })
    check('X3', `A: ${T} now also imports ${Mx}`, r1, exec(new Set([T]), { local: N - 1, recorded: 1 }))
    x.transfer(A, B)
    const r2 = await run(B, { label: 'X3-B' })
    check('X3', "B (local manifest of T has only the old dependency set) pulls it: T is a remote hit via the remote's manifest", r2, exec(none, { local: N - 1, remote: 1 }))
    x.appendEdit(B, Mx, 'X3')
    const dM = union(P.dependents(Mx), new Set([T]))
    const oracle = await run(B, { mode: 'plain', label: 'oracle' })
    const r3 = await run(B, { label: 'X3-B-edit' })
    check('X3', `B edits ${Mx}: its dependents run, including ${T} (new dependency set honored)`, r3, exec(dM, { recorded: dM.size }), { oracle })
    x.resetAll(AB)
    save()
  }
}

// Scenario bodies for bench/machines/run.mjs (which holds the plumbing: containers,
// runs, checks). Every scenario starts from a known state: projects at the base commit,
// local stores as stated, server storage as stated.

export async function runScenarios(x, save) {
  const { MACHINES, server, run, check, fact, bench, want, REPS, MAIN } = x
  const A = MACHINES.A
  const B = MACHINES.B
  const C = MACHINES.C
  const P = x.projects[MAIN]
  const N = P.allTests.size
  const none = new Set()
  const exec = (set, more = {}) => ({ executed: set, exit: 0, ...more })
  const AB = [A, B]

  /** Server empty, A and B at base, local stores empty. */
  const fresh = async (ms = AB, project = MAIN) => {
    await server.wipe()
    for (const m of ms) {
      x.resetProject(m, project)
      x.clearLocal(m)
      x.netem(m, undefined)
      x.blackhole(m, false)
    }
  }
  /** Server holds the base results of `project` (A ran cold and uploaded). A's local store warm, B's empty. */
  const warmBase = async (project = MAIN) => {
    await fresh(AB, project)
    const r = await run(A, { project, label: 'prime' })
    if (r.exit !== 0 || r.executed.size !== x.projects[project].allTests.size) throw new Error(`priming run failed (${r.id})`)
  }

  // ---- warm-up + reference counts: one plain run per machine and project (discarded
  // as a timing, kept as the per-file passed-test counts of the base commit).
  for (const m of Object.values(MACHINES)) {
    if (!m.projects) continue
    for (const project of Object.keys(m.projects)) {
      const r = await run(m, { mode: 'plain', project, label: 'warmup' })
      const counts = new Map([...r.report].map(([f, s]) => [f, s.passed]))
      x.baseCounts.set(`${m.name}:${project}`, counts)
      check('setup', `plain base run (${project}) on ${m.name}`, r, exec(x.projects[project].allTests))
    }
  }
  fact('setup', 'A and B: same base commit, different roots', A.info.head === B.info.head && A.projects[MAIN].dir !== B.projects[MAIN].dir, `${A.info.head.slice(0, 8)} at ${A.projects[MAIN].dir} vs ${B.projects[MAIN].dir}`)
  fact('setup', 'A and B: same node, platform, lockfile', A.info.node === B.info.node && A.info.platform === B.info.platform && A.info.lockfileSha === B.info.lockfileSha, `${A.info.node} ${A.info.platform}`)
  save()

  let plainB = {} // project -> median plain wall on B
  const plainOn = async (m, project = MAIN, reps = REPS, sc = 'M1') => {
    const b = await bench(sc, `plain vitest run (${project})`, m, reps, { opts: { mode: 'plain', project }, expect: exec(x.projects[project].allTests) })
    return b.medianMs
  }

  // ============ M1: A cold + upload; B (empty local store) gets 100% remote hits ============
  if (want('M1')) {
    for (const project of x.PROJECTS) {
      const Pp = x.projects[project]
      const n = Pp.allTests.size
      await fresh(AB, project)
      const cold = await run(A, { project, label: 'cold' })
      check('M1', `A cold run, uploads (${project})`, cold, exec(Pp.allTests, { local: 0, remote: 0, recorded: n, total: n }))
      fact('M1', `server holds ${2 * n} blobs (result + manifest per file) after A (${project})`, server.count() === 2 * n, `count ${server.count()}`)
      const oracleB = await run(B, { mode: 'plain', project, label: 'oracle' })
      const b1 = await run(B, { project, label: 'remote-hits' })
      check('M1', `B, empty local store, same commit (${project})`, b1, exec(new Set(), { local: 0, remote: n, total: n, recorded: 0 }), { oracle: oracleB })
      fact('M1', `B backfilled its local store from the remote (${project})`, x.localCount(B) === 2 * n, `B local blobs ${x.localCount(B)}`)
      const b2 = await run(B, { project, label: 'local-hits' })
      check('M1', `B again: all local hits (${project})`, b2, exec(new Set(), { local: n, remote: 0 }))
      fact('M1', `server unchanged by hit-only runs (${project})`, server.count() === 2 * n, `count ${server.count()}`)

      // ---- timings
      plainB[project] = await plainOn(B, project)
      await bench('M1', `B all remote hits (local store emptied each time) (${project})`, B, REPS, { prep: () => x.clearLocal(B), opts: { project }, expect: exec(none, { local: 0, remote: n }), extra: { plainMs: plainB[project] } })
      await bench('M1', `B all local hits, remote configured (${project})`, B, REPS, { opts: { project }, expect: exec(none, { local: n, remote: 0 }), extra: { plainMs: plainB[project] } })
      await bench('M1', `B all local hits, no remote (${project})`, B, REPS, { opts: { project, remote: false }, expect: exec(none, { local: n, remote: 0 }), extra: { plainMs: plainB[project] } })
      const coldReps = Math.min(REPS, 3)
      await bench('M1', `A cold run + upload (server and local emptied each time) (${project})`, A, coldReps, {
        prep: async () => {
          await server.wipe()
          x.clearLocal(A)
        },
        opts: { project },
        expect: exec(Pp.allTests, { local: 0, remote: 0, recorded: n }),
      })
      await bench('M1', `A cold run, no remote (${project})`, A, coldReps, { prep: () => x.clearLocal(A), opts: { project, remote: false }, expect: exec(Pp.allTests, { recorded: n }) })
      await plainOn(A, project, coldReps)
      save()
    }
  }

  save()
  const scen = await import('./scenarios2.mjs').catch((e) => (e.code === 'ERR_MODULE_NOT_FOUND' ? undefined : Promise.reject(e)))
  const sx = { ...x, A, B, C, P, N, none, exec, fresh, warmBase, plainB, plainOn }
  if (scen) await scen.more(sx, save)
  const { more3 } = await import('./scenarios3.mjs')
  await more3(sx, save)
}

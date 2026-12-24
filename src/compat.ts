/**
 * Vitest version differences vitest-cas has to bridge. Supported: Vitest 3.2 – 5.x
 * (on whatever Vite each supports: 3.2 → Vite 5/6/7, 4.0 → 6/7, 4.1 → 6/7/8,
 * 5.x → 6.4/7/8). Older Vitest runs uncached (see `runCached`).
 *
 * Verified against 3.2.7, 4.0.18, 4.1.12, 5.0.5 and 5.1.2.
 */
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type { TestSpecification, Vitest } from 'vitest/node'

/** Vitest itself failed (bad config, a crash); `cause` is what it threw. */
export class VitestError extends Data.TaggedError('VitestError')<{ readonly operation: string; readonly cause: unknown }> {
  override get message(): string {
    return `vitest ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
  }
}

/** Calls into Vitest. */
export const callVitest = <A>(operation: string, run: () => PromiseLike<A>): Effect.Effect<A, VitestError> =>
  Effect.tryPromise({ try: run, catch: (cause) => new VitestError({ operation, cause }) })

export interface Compat {
  version: string
  /** vitest-cas can cache with this Vitest (>= 3.2). */
  supported: boolean
  /**
   * Vitest records per-test-file dependencies itself (`experimental.recordDependencies`,
   * 5.0.4+). Otherwise vitest-cas injects its own collector setup file.
   */
  nativeDeps: boolean
  /** `dependencies.json` format version written by this Vitest (1 on 5.0.x, 2 on 5.1+). */
  depsJsonVersion: 1 | 2
  /** The pool re-shards inside `runTestSpecifications` (< 5.1): `config.shard` must be unset after pre-sharding. */
  poolReshards: boolean
}

export function parseVersion(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]
}

export function versionAtLeast(v: string, major: number, minor = 0, patch = 0): boolean {
  const [a, b, c] = parseVersion(v)
  if (a !== major) return a > major
  if (b !== minor) return b > minor
  return c >= patch
}

export function compatFor(version: string): Compat {
  // An unparseable version (e.g. a local build) is treated as current.
  const v = /^\d+\.\d+\.\d+/.test(version) ? version : '999.0.0'
  return {
    version,
    supported: versionAtLeast(v, 3, 2),
    nativeDeps: versionAtLeast(v, 5, 0, 4),
    depsJsonVersion: versionAtLeast(v, 5, 1) ? 2 : 1,
    poolReshards: !versionAtLeast(v, 5, 1),
  }
}

/**
 * `createVitest(mode, options, viteOverrides, vitestOptions)`: the only form every
 * supported version accepts (the options-first overload is 5.0+). `cliFilters` is
 * read by 5.1+ and ignored before.
 */
export function createVitest(
  mod: { createVitest: (...args: any[]) => Promise<Vitest> },
  options: Record<string, unknown>,
  filters: string[],
): Effect.Effect<Vitest, VitestError> {
  return callVitest('create', () => mod.createVitest('test', options, {}, { cliFilters: filters }))
}

/** Initializes reporters (`onInit`) etc.: `standalone()` on 4.1+, `init()` before. */
export const initVitest = (vitest: Vitest): Effect.Effect<void, VitestError> =>
  callVitest('init', async () => {
    const v = vitest as any
    if (typeof v.standalone === 'function') await v.standalone()
    else if (typeof v.init === 'function') await v.init()
  })

/**
 * The test files Vitest itself would run: honours `--changed`, `--related`, filters
 * (`getRelevantTestSpecifications`, 3.2+) and `--shard`. Below 5.1 the pool would
 * shard each `runTestSpecifications` batch again, so `config.shard` is cleared
 * after sharding here.
 */
export const selectSpecifications = (
  vitest: Vitest,
  filters: string[],
  compat: Compat,
): Effect.Effect<TestSpecification[], VitestError> => callVitest('select test files', () => select(vitest, filters, compat))

async function select(vitest: Vitest, filters: string[], compat: Compat): Promise<TestSpecification[]> {
  const v = vitest as any
  const relevant = v.specifications?.getRelevantTestSpecifications
  let specs: TestSpecification[] =
    typeof relevant === 'function' ? await relevant.call(v.specifications, filters) : await vitest.globTestSpecifications(filters)
  const shard = vitest.config.shard as { index: number; count: number } | undefined
  if (shard) {
    if (typeof v._shardSpecifications === 'function') specs = await v._shardSpecifications(specs)
    else {
      if (!(vitest.config as any).passWithNoTests && shard.count > specs.length) {
        throw new Error(
          `--shard <count> must be a smaller than count of test files. Resolved ${specs.length} test files for --shard=${shard.index}/${shard.count}.`,
        )
      }
      const Sequencer = (vitest.config as any).sequence?.sequencer
      specs = await new Sequencer(vitest).shard([...specs])
    }
    if (compat.poolReshards) (vitest.config as any).shard = undefined
  }
  return specs
}

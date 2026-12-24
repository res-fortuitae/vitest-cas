/** `runCached` as a promise, with the layers its options select. */
import * as Effect from 'effect/Effect'
import * as Cas from '../../src/CasConfig.js'
import * as Runner from '../../src/runner.js'
import type { CasOptions } from '../../src/types.js'
import { run } from './run.js'
import type { Log } from './run.js'

export const runCached = ({ cas, log, ...options }: Runner.RunCachedOptions & { cas: CasOptions; log?: Log }) =>
  run(Runner.runCached(options).pipe(Effect.provide(Cas.layer(cas))), log)

/** Runs effects for tests written with promises. */
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import type * as Path from 'effect/Path'

export type Platform = FileSystem.FileSystem | Path.Path
export type Log = (msg: string) => void

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
const loggerTo = (log: Log | undefined) =>
  Logger.layer([Logger.make(({ message }) => log?.(Array.isArray(message) ? message.join(' ') : String(message)))])

/** Rejects with the error itself (not wrapped). */
export async function run<A, E>(effect: Effect.Effect<A, E, Platform>, log?: Log): Promise<A> {
  const exit = await Effect.runPromiseExit(Effect.provide(effect, [platform, loggerTo(log)]))
  if (Exit.isSuccess(exit)) return exit.value
  throw Cause.squash(exit.cause)
}

export const runSync = <A, E>(effect: Effect.Effect<A, E, Platform>): A => Effect.runSync(Effect.provide(effect, platform))

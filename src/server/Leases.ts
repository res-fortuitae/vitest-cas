/**
 * Cross-machine in-flight dedupe: the first client to claim a key runs that test
 * file; others wait for its result. A lease lives `ttlMs` (renewed by its holder's
 * heartbeat), so a dead holder's leases expire.
 *
 * Leases need one place that decides. `layerMemory` is that place for a single
 * server process; hosts with many instances need a shared one (on Cloudflare, a
 * Durable Object). `layerNone` turns the feature off.
 *
 * Platform neutral: nothing here may import `node:*`.
 */
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

export interface LeaseHolder {
  readonly id: string
  readonly host: string
  readonly pid: number
}

export interface HeldLease {
  readonly host: string
  readonly pid: number
  readonly expiresInMs: number
}

export interface ClaimResult {
  readonly granted: ReadonlyArray<string>
  /** key -> who holds it, for the keys that were not granted */
  readonly held: Readonly<Record<string, HeldLease>>
}

export interface RenewResult {
  readonly renewed: ReadonlyArray<string>
  readonly lost: ReadonlyArray<string>
}

export class LeaseError extends Schema.TaggedError<LeaseError>()('LeaseError', {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `leases: ${this.operation} failed: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
  }
}

export interface LeasesShape {
  /** False: the server answers 404 on the lease endpoints and clients go without. */
  readonly enabled: boolean
  readonly claim: (keys: ReadonlyArray<string>, holder: LeaseHolder, ttlMs: number) => Effect.Effect<ClaimResult, LeaseError>
  readonly renew: (keys: ReadonlyArray<string>, holderId: string, ttlMs: number) => Effect.Effect<RenewResult, LeaseError>
  readonly release: (keys: ReadonlyArray<string>, holderId: string) => Effect.Effect<number, LeaseError>
}

export interface Lease extends LeaseHolder {
  /** epoch ms */
  readonly expires: number
}

/** The storage a lease table needs; a `Map`, or rows of a Durable Object's database. */
export interface LeaseRows {
  readonly get: (key: string) => Lease | undefined
  readonly set: (key: string, lease: Lease) => void
  readonly delete: (key: string) => void
}

/**
 * The lease rules over synchronous storage. Each operation runs without yielding,
 * so it is atomic wherever a single thread owns `rows`.
 */
export const makeLeaseTable = (rows: LeaseRows) => {
  const live = (key: string, now: number): Lease | undefined => {
    const lease = rows.get(key)
    return lease && lease.expires > now ? lease : undefined
  }
  return {
    claim(keys: ReadonlyArray<string>, holder: LeaseHolder, ttlMs: number, now: number): ClaimResult {
      const granted: Array<string> = []
      const held: Record<string, HeldLease> = {}
      for (const key of keys) {
        const lease = live(key, now)
        if (!lease || lease.id === holder.id) {
          rows.set(key, { id: holder.id, host: holder.host, pid: holder.pid, expires: now + ttlMs })
          granted.push(key)
        } else held[key] = { host: lease.host, pid: lease.pid, expiresInMs: lease.expires - now }
      }
      return { granted, held }
    },
    renew(keys: ReadonlyArray<string>, holderId: string, ttlMs: number, now: number): RenewResult {
      const renewed: Array<string> = []
      const lost: Array<string> = []
      for (const key of keys) {
        const lease = live(key, now)
        if (lease && lease.id === holderId) {
          rows.set(key, { ...lease, expires: now + ttlMs })
          renewed.push(key)
        } else lost.push(key)
      }
      return { renewed, lost }
    },
    release(keys: ReadonlyArray<string>, holderId: string, now: number): number {
      let released = 0
      for (const key of keys) {
        const lease = live(key, now)
        if (lease && lease.id === holderId) {
          rows.delete(key)
          released++
        }
      }
      return released
    },
  }
}

/** Beyond this many rows, a claim also drops the expired ones. */
const SWEEP_AT = 100_000

export class Leases extends Context.Service<Leases, LeasesShape>()('vitest-cas/Leases') {
  /** In this process's memory: right for one server process, wrong for several. */
  static readonly layerMemory: Layer.Layer<Leases> = Layer.sync(Leases, () => {
    const rows = new Map<string, Lease>()
    const table = makeLeaseTable({
      get: (key) => rows.get(key),
      set: (key, lease) => void rows.set(key, lease),
      delete: (key) => void rows.delete(key),
    })
    return {
      enabled: true,
      claim: (keys, holder, ttlMs) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (rows.size > SWEEP_AT) for (const [key, lease] of rows) if (lease.expires <= now) rows.delete(key)
          return table.claim(keys, holder, ttlMs, now)
        }),
      renew: (keys, id, ttlMs) => Effect.map(Clock.currentTimeMillis, (now) => table.renew(keys, id, ttlMs, now)),
      release: (keys, id) => Effect.map(Clock.currentTimeMillis, (now) => table.release(keys, id, now)),
    }
  })

  /** No leases: concurrent machines may run the same new file twice. */
  static readonly layerNone: Layer.Layer<Leases> = Layer.succeed(Leases, {
    enabled: false,
    claim: () => Effect.succeed({ granted: [], held: {} }),
    renew: (keys) => Effect.succeed({ renewed: [], lost: keys }),
    release: () => Effect.succeed(0),
  })
}

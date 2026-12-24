/** The Effect stores behind promise-returning classes, for tests written with promises. */
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Scope from 'effect/Scope'
import { createHmac } from 'node:crypto'
import * as Cache from '../../src/store/CacheStore.js'
import * as Leases from '../../src/store/LocalLeases.js'
import * as Local from '../../src/store/LocalStore.js'
import * as Pending from '../../src/store/PendingQueue.js'
import * as Remote from '../../src/store/RemoteCache.js'
import * as Turbo from '../../src/store/TurboRemoteCache.js'
import type { LeaseHolder } from '../../src/server/Leases.js'
import { run, runSync } from './run.js'
import type { Log } from './run.js'

export { SIGNATURE_CANARY_KEY } from '../../src/store/TurboRemoteCache.js'

export interface CacheStore {
  readonly name: string
  get(key: string): Promise<Uint8Array | undefined>
  put(key: string, data: Uint8Array): Promise<void>
}

export const artifactTag = (signatureKey: string, key: string, body: Uint8Array): string =>
  createHmac('sha256', signatureKey).update(key).update(body).digest('base64')

export class LeaseManager {
  readonly inner: Leases.LocalLeasesShape
  constructor(dir: string) {
    this.inner = runSync(Leases.LocalLeases.make(dir))
  }
  async tryAcquire(key: string): Promise<(() => Promise<void>) | undefined> {
    const release = Option.getOrUndefined(await run(this.inner.tryAcquire(key)))
    return release && (() => run(release))
  }
  waitForRelease = (key: string, timeoutMs: number) => run(this.inner.waitForRelease(key, timeoutMs))
}

export class LocalStore implements CacheStore {
  readonly inner: Local.LocalStoreShape
  readonly leases: LeaseManager
  constructor(dir: string) {
    this.inner = runSync(Local.LocalStore.make(dir))
    this.leases = new LeaseManager(dir)
  }
  get name() {
    return this.inner.name
  }
  pathFor = (key: string) => this.inner.pathFor(key)
  get = async (key: string) => Option.getOrUndefined(await run(this.inner.get(key)))
  put = (key: string, data: Uint8Array) => run(this.inner.put(key, data))
  stats = () => run(this.inner.stats)
  prune = (ms: number) => run(this.inner.prune(ms))
  clear = () => run(this.inner.clear)
}

export type TurboRemoteStoreOptions = Omit<Turbo.RemoteCacheOptions, 'token' | 'signatureKey'> & { token?: string; signatureKey?: string; log?: Log }

export class TurboRemoteStore implements CacheStore {
  readonly inner: Remote.RemoteCacheShape
  readonly log: Log | undefined
  /** Sockets opened so far. */
  connections = 0
  private readonly scope = Scope.makeUnsafe()
  constructor({ log, token, signatureKey, ...options }: TurboRemoteStoreOptions) {
    this.log = log
    const redact = (v: string | undefined) => (v === undefined ? undefined : Redacted.make(v))
    const max = options.maxConnections ?? 64
    this.inner = runSync(
      Effect.gen({ self: this }, function* () {
        const agent = yield* NodeHttpClient.makeAgent({ keepAlive: true, maxSockets: max, maxFreeSockets: max, scheduling: 'lifo' })
        const http = agent.http as unknown as { createConnection: (...args: unknown[]) => unknown }
        const create = http.createConnection
        http.createConnection = (...args) => {
          this.connections++
          return create.apply(agent.http, args)
        }
        const client = yield* Effect.provideService(NodeHttpClient.makeNodeHttp, NodeHttpClient.HttpAgent, agent)
        return yield* Turbo.make({ ...options, token: redact(token), signatureKey: redact(signatureKey) }).pipe(
          Effect.provideContext(Context.make(HttpClient.HttpClient, client).pipe(Context.add(Scope.Scope, this.scope))),
        )
      }).pipe(Scope.provide(this.scope)),
    )
  }
  get name() {
    return this.inner.name
  }
  get isDisabled() {
    return this.inner.status().disabled
  }
  get writable() {
    return this.inner.status().writable
  }
  get leasesAvailable() {
    return this.inner.status().leasesAvailable
  }
  get abandonedRequests() {
    return this.inner.status().abandonedRequests
  }
  get verifiedReads() {
    return this.inner.status().verifiedReads
  }
  get badSignatureReads() {
    return this.inner.status().badSignatureReads
  }
  fetch = (key: string) => run(this.inner.fetch(key), this.log)
  get = async (key: string) => Option.getOrUndefined(await run(Remote.get(this.inner, key), this.log))
  tryPut = (key: string, data: Uint8Array) => run(this.inner.put(key, data), this.log)
  put = async (key: string, data: Uint8Array) => void (await this.tryPut(key, data))
  startSelfCheck = () => void run(this.inner.startSelfCheck, this.log)
  claimLeases = async (keys: string[], holder: LeaseHolder, ttlMs: number) =>
    Option.getOrUndefined(await run(this.inner.claimLeases(keys, holder, ttlMs), this.log))
  renewLeases = (keys: string[], holder: LeaseHolder, ttlMs: number) => run(this.inner.renewLeases(keys, holder, ttlMs), this.log)
  releaseLeases = (keys: string[], holder: LeaseHolder) => run(this.inner.releaseLeases(keys, holder), this.log)
  close = () => void Effect.runPromise(Scope.close(this.scope, Exit.void))
}

const toEffect = (store: CacheStore): Cache.CacheStore => ({
  name: store.name,
  get: (key) => Effect.map(Effect.tryPromise({ try: () => store.get(key), catch: (e) => e }), Option.fromNullishOr),
  put: (key, data) => Effect.tryPromise({ try: () => store.put(key, data), catch: (e) => e }),
})

export class TieredStore implements CacheStore {
  readonly inner: Cache.TieredStore
  constructor(
    local: CacheStore,
    remote?: CacheStore,
    private readonly log?: Log,
  ) {
    this.inner = Cache.makeTiered(toEffect(local), remote && toEffect(remote))
  }
  get name() {
    return this.inner.name
  }
  get counters() {
    return this.inner.counters
  }
  get = async (key: string) => Option.getOrUndefined(await run(this.inner.get(key), this.log))
  put = (key: string, data: Uint8Array) => run(this.inner.put(key, data), this.log)
}

export class PendingQueue {
  readonly inner: Pending.PendingQueueShape
  private readonly log: Log | undefined
  constructor(storeDir: string, { log, ...options }: Pending.PendingQueueOptions & { log?: Log } = {}) {
    this.inner = runSync(Pending.PendingQueue.make(storeDir, options))
    this.log = log
  }
  get dir() {
    return this.inner.dir
  }
  add = (key: string, kind: Pending.PendingKind) => run(this.inner.add(key, kind), this.log)
  list = () => run(this.inner.list)
  claim = async (entry: Pending.PendingEntry) => Option.getOrUndefined(await run(this.inner.claim(entry)))
  abandon = (entry: Pending.PendingEntry, claim: string) => run(this.inner.abandon(entry, claim))
}

export const flushPending = (queue: PendingQueue, local: LocalStore, remote: TurboRemoteStore, options?: { concurrency?: number }) =>
  run(Pending.flushPending(queue.inner, local.inner, remote.inner, options), remote.log)

import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { DEFAULT_DEDUPE_TIMEOUT_MS, expandHome, resolveCasOptions } from '../src/config.js'

describe('resolveCasOptions', () => {
  test('defaults', () => {
    const o = resolveCasOptions({}, {})
    expect(o).toEqual({
      dir: path.join(os.homedir(), '.cache/vitest-cas'),
      remoteReadOnly: false,
      env: [],
      inputs: [],
      noCache: [],
      read: true,
      write: true,
      dedupe: true,
      dedupeTimeoutMs: DEFAULT_DEDUPE_TIMEOUT_MS,
      strictDirs: true,
      lockfile: 'packages',
      node: 'minor',
      remoteDedupe: false,
      remoteConnections: 64,
      remoteLeaseTtlMs: 120_000,
    })
    expect(o.dedupeTimeoutMs).toBe(300_000)
    expect('remoteUrl' in o).toBe(false)
  })

  test('env vars', () => {
    const o = resolveCasOptions(
      {},
      {
        VITEST_CAS_DIR: '/tmp/cas',
        VITEST_CAS_REMOTE_URL: 'https://cache.example',
        VITEST_CAS_TOKEN: 'tok',
        VITEST_CAS_TEAM: 'team_x',
        VITEST_CAS_REMOTE_READONLY: '1',
        VITEST_CAS_SIGNATURE_KEY: 'sig',
        VITEST_CAS_ENV: 'A, B,,C',
        VITEST_CAS_INPUTS: 'fixtures/**,data/*.json',
        VITEST_CAS_NO_CACHE: 'test/flaky.test.ts',
        VITEST_CAS_SALT: 's1',
        VITEST_CAS_READ: '0',
        VITEST_CAS_WRITE: 'false',
        VITEST_CAS_DEDUPE: 'no',
        VITEST_CAS_DEDUPE_TIMEOUT_MS: '1234',
        VITEST_CAS_LOCKFILE: 'whole',
        VITEST_CAS_NODE: 'Exact',
        VITEST_CAS_REMOTE_DEDUPE: '1',
        VITEST_CAS_REMOTE_CONNECTIONS: '3',
        VITEST_CAS_REMOTE_LEASE_TTL_MS: '5000',
      },
    )
    expect(o).toEqual({
      dir: '/tmp/cas',
      remoteUrl: 'https://cache.example',
      token: 'tok',
      team: 'team_x',
      remoteReadOnly: true,
      signatureKey: 'sig',
      env: ['A', 'B', 'C'],
      inputs: ['fixtures/**', 'data/*.json'],
      noCache: ['test/flaky.test.ts'],
      salt: 's1',
      read: false,
      write: false,
      dedupe: false,
      dedupeTimeoutMs: 1234,
      strictDirs: true,
      lockfile: 'whole',
      node: 'exact',
      remoteDedupe: true,
      remoteConnections: 3,
      remoteLeaseTtlMs: 5000,
    })
  })

  test('flags override env, env overrides defaults', () => {
    const env = {
      VITEST_CAS_DIR: '/env/dir',
      VITEST_CAS_REMOTE_URL: 'https://env',
      VITEST_CAS_REMOTE_READONLY: 'true',
      VITEST_CAS_ENV: 'E1',
      VITEST_CAS_SALT: 'env-salt',
      VITEST_CAS_READ: '0',
    }
    const o = resolveCasOptions(
      { dir: '/flag/dir', remoteReadOnly: false, env: [], salt: 'flag-salt', write: false },
      env,
    )
    expect(o.dir).toBe('/flag/dir')
    expect(o.remoteUrl).toBe('https://env')
    expect(o.remoteReadOnly).toBe(false)
    expect(o.env).toEqual([])
    expect(o.salt).toBe('flag-salt')
    expect(o.read).toBe(false) // from env
    expect(o.write).toBe(false) // from flag
    expect(o.dedupe).toBe(true) // default
  })

  test('undefined flags and empty env values are ignored', () => {
    const o = resolveCasOptions({ dir: undefined, remoteUrl: undefined }, { VITEST_CAS_DIR: '', VITEST_CAS_REMOTE_URL: '' })
    expect(o.dir).toBe(path.join(os.homedir(), '.cache/vitest-cas'))
    expect(o.remoteUrl).toBeUndefined()
  })

  test('unparseable booleans fall back to default', () => {
    expect(resolveCasOptions({}, { VITEST_CAS_REMOTE_READONLY: 'maybe' }).remoteReadOnly).toBe(false)
    expect(resolveCasOptions({}, { VITEST_CAS_DEDUPE_TIMEOUT_MS: 'soon' }).dedupeTimeoutMs).toBe(300_000)
  })

  test('~ expands to the home directory; relative paths are resolved', () => {
    expect(resolveCasOptions({ dir: '~/x/y' }, {}).dir).toBe(path.join(os.homedir(), 'x/y'))
    expect(resolveCasOptions({}, { VITEST_CAS_DIR: '~' }).dir).toBe(os.homedir())
    expect(expandHome('rel/dir')).toBe(path.resolve('rel/dir'))
  })

  test('invalid VITEST_CAS_LOCKFILE / VITEST_CAS_NODE values are errors, not silent defaults', () => {
    expect(() => resolveCasOptions({}, { VITEST_CAS_LOCKFILE: 'some' })).toThrow(/VITEST_CAS_LOCKFILE/)
    expect(() => resolveCasOptions({}, { VITEST_CAS_NODE: 'patch' })).toThrow(/VITEST_CAS_NODE/)
    expect(resolveCasOptions({ lockfile: 'whole' }, { VITEST_CAS_LOCKFILE: 'packages' }).lockfile).toBe('whole')
  })
})

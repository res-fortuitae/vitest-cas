import { describe, expect, it } from 'vitest'
import { decodeManifest, decodeResult, encodeJson, mergeManifest } from '../src/records.js'
import { MANIFEST_MAX_ENTRIES, type ResultRecord } from '../src/types.js'

const enc = (s: string) => new TextEncoder().encode(s)

const RESULT: ResultRecord = {
  v: 1,
  project: '',
  file: 'test/a.test.ts',
  state: 'passed',
  tests: 3,
  duration: 12.5,
  createdAt: 1795694695851,
  host: 'h',
  vitest: '5.1.2',
}

describe('encodeJson', () => {
  it('encodes utf-8 JSON', () => {
    expect(new TextDecoder().decode(encodeJson({ a: 'é' }))).toBe('{"a":"é"}')
  })
})

describe('decodeResult', () => {
  it('round-trips a valid record', () => {
    expect(decodeResult(encodeJson(RESULT))).toEqual(RESULT)
  })
  it('strips unknown fields', () => {
    expect(decodeResult(encodeJson({ ...RESULT, extra: 1 }))).toEqual(RESULT)
  })
  it.each([
    ['failed state', { ...RESULT, state: 'failed' }],
    ['v2', { ...RESULT, v: 2 }],
    ['missing file', { ...RESULT, file: undefined }],
    ['project number', { ...RESULT, project: 1 }],
    ['tests string', { ...RESULT, tests: '3' }],
    ['tests negative', { ...RESULT, tests: -1 }],
    ['tests fractional', { ...RESULT, tests: 1.5 }],
    ['duration missing', { ...RESULT, duration: undefined }],
    ['createdAt string', { ...RESULT, createdAt: 'now' }],
    ['host missing', { ...RESULT, host: undefined }],
    ['vitest missing', { ...RESULT, vitest: undefined }],
    ['array', [RESULT]],
    ['null', null],
  ])('rejects %s', (_, value) => {
    expect(decodeResult(encodeJson(value))).toBeUndefined()
  })
  it('rejects garbage and invalid utf-8', () => {
    expect(decodeResult(enc('nope'))).toBeUndefined()
    expect(decodeResult(new Uint8Array())).toBeUndefined()
    expect(decodeResult(new Uint8Array([0xff, 0xfe]))).toBeUndefined()
  })
})

describe('decodeManifest', () => {
  it('round-trips', () => {
    const m = { v: 1 as const, entries: [['a', 'b'], ['c']] }
    expect(decodeManifest(encodeJson(m))).toEqual(m)
  })
  it('normalizes entries and caps', () => {
    const entries = [['b', 'a', 'a'], ['a', 'b'], ['1'], ['2'], ['3'], ['4']]
    expect(decodeManifest(encodeJson({ v: 1, entries }))!.entries).toEqual([['a', 'b'], ['1'], ['2'], ['3']])
  })
  it.each([
    ['v2', { v: 2, entries: [] }],
    ['entries missing', { v: 1 }],
    ['entry not array', { v: 1, entries: ['a'] }],
    ['dep not string', { v: 1, entries: [[1]] }],
  ])('rejects %s', (_, value) => {
    expect(decodeManifest(encodeJson(value))).toBeUndefined()
  })
  it('rejects garbage', () => {
    expect(decodeManifest(enc('{'))).toBeUndefined()
  })
})

describe('mergeManifest', () => {
  it('creates a manifest from nothing, normalized', () => {
    expect(mergeManifest(undefined, ['b', 'a', 'b'])).toEqual({ v: 1, entries: [['a', 'b']] })
  })
  it('puts the newest entry first', () => {
    const m = mergeManifest({ v: 1, entries: [['x']] }, ['y'])
    expect(m.entries).toEqual([['y'], ['x']])
  })
  it('moves an identical older entry to the front instead of duplicating', () => {
    const m = mergeManifest({ v: 1, entries: [['x'], ['a', 'b'], ['z']] }, ['b', 'a'])
    expect(m.entries).toEqual([['a', 'b'], ['x'], ['z']])
  })
  it('caps at MANIFEST_MAX_ENTRIES dropping the oldest', () => {
    let m = mergeManifest(undefined, ['0'])
    for (let i = 1; i < 10; i++) m = mergeManifest(m, [String(i)])
    expect(m.entries).toHaveLength(MANIFEST_MAX_ENTRIES)
    expect(m.entries).toEqual(['9', '8', '7', '6'].slice(0, MANIFEST_MAX_ENTRIES).map((d) => [d]))
  })
  it('does not mutate prev', () => {
    const prev = { v: 1 as const, entries: [['x']] }
    mergeManifest(prev, ['y'])
    expect(prev.entries).toEqual([['x']])
  })
  it('handles empty dep set', () => {
    expect(mergeManifest(undefined, []).entries).toEqual([[]])
  })
})

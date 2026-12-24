import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Deps from '../src/deps.js'
import { run } from './support/run.js'

const readRecordedDependencies = async (path: string) => (await run(Deps.readRecordedDependencies(path)))?.deps

let dir: string
let n = 0
async function write(content: unknown): Promise<string> {
  const p = join(dir, `deps-${n++}.json`)
  await writeFile(p, typeof content === 'string' ? content : JSON.stringify(content))
  return p
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vcas-deps-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const SAMPLE = {
  version: 2,
  projects: {
    '': {
      modules: ['vitest.config.ts', 'test/a.test.ts', 'src/a.ts'],
      config: { at: 1795694695851, deps: [0] },
      files: { 'test/a.test.ts': { at: 1795694695851, deps: [1, 2] } },
    },
  },
}

describe('readRecordedDependencies', () => {
  it('parses the PLAN.md sample', async () => {
    const r = await readRecordedDependencies(await write(SAMPLE))
    expect(r).toBeDefined()
    expect([...r!.projects.keys()]).toEqual([''])
    const p = r!.projects.get('')!
    expect(p.config).toEqual(['vitest.config.ts'])
    expect(p.globalSetup).toEqual([])
    expect([...p.files.entries()]).toEqual([['test/a.test.ts', ['test/a.test.ts', 'src/a.ts']]])
  })

  it('parses multiple projects with globalSetup', async () => {
    const r = await readRecordedDependencies(
      await write({
        version: 2,
        projects: {
          '': {
            modules: ['vitest.config.ts', 'test/a.test.ts', 'src/a.ts', 'test/b.test.ts', 'src/b.ts'],
            config: { at: 1, deps: [0] },
            files: {
              'test/a.test.ts': { at: 1, deps: [1, 2] },
              'test/b.test.ts': { at: 1, deps: [3, 4, 2] },
            },
          },
          browser: {
            modules: ['vitest.config.ts', 'setup/global.ts', 'src/util.ts', 'test/c.test.ts'],
            config: { at: 2, deps: [0] },
            globalSetup: { at: 2, deps: [1, 2] },
            files: { 'test/c.test.ts': { at: 2, deps: [3, 2] } },
          },
        },
      }),
    )
    expect([...r!.projects.keys()]).toEqual(['', 'browser'])
    expect(r!.projects.get('')!.files.get('test/b.test.ts')).toEqual(['test/b.test.ts', 'src/b.ts', 'src/a.ts'])
    const b = r!.projects.get('browser')!
    expect(b.globalSetup).toEqual(['setup/global.ts', 'src/util.ts'])
    expect(b.config).toEqual(['vitest.config.ts'])
    expect(b.files.get('test/c.test.ts')).toEqual(['test/c.test.ts', 'src/util.ts'])
  })

  it('treats config as optional', async () => {
    const r = await readRecordedDependencies(
      await write({ version: 2, projects: { '': { modules: ['t.test.ts'], files: { 't.test.ts': { deps: [0] } } } } }),
    )
    expect(r!.projects.get('')!.config).toEqual([])
  })

  it('ignores out-of-range / negative / fractional indices and dedupes', async () => {
    const r = await readRecordedDependencies(
      await write({
        version: 2,
        projects: { '': { modules: ['t.test.ts', 'a.ts'], files: { 't.test.ts': { deps: [0, 1, 1, 7, -1, 0.5] } } } },
      }),
    )
    expect(r!.projects.get('')!.files.get('t.test.ts')).toEqual(['t.test.ts', 'a.ts'])
  })

  it('always includes the test file in its deps', async () => {
    const r = await readRecordedDependencies(
      await write({ version: 2, projects: { '': { modules: ['a.ts'], files: { 't.test.ts': { deps: [0] } } } } }),
    )
    expect(r!.projects.get('')!.files.get('t.test.ts')).toEqual(['t.test.ts', 'a.ts'])
  })

  it('parses version 1 (Vitest 5.0.x: index arrays, no config/at)', async () => {
    const r = await readRecordedDependencies(
      await write({
        version: 1,
        projects: { '': { modules: ['t.test.ts', 'a.ts', 'gs.ts'], globalSetup: [2], files: { 't.test.ts': [0, 1] } } },
      }),
    )
    expect(r!.projects.get('')!.files.get('t.test.ts')).toEqual(['t.test.ts', 'a.ts'])
    expect(r!.projects.get('')!.globalSetup).toEqual(['gs.ts'])
    expect(r!.projects.get('')!.config).toEqual([])
  })

  it('returns undefined for an unknown / missing version', async () => {
    expect(await readRecordedDependencies(await write({ ...SAMPLE, version: 3 }))).toBeUndefined()
    expect(await readRecordedDependencies(await write({ projects: SAMPLE.projects }))).toBeUndefined()
    expect(await readRecordedDependencies(await write({ ...SAMPLE, version: '2' }))).toBeUndefined()
  })

  it('returns undefined for a missing file', async () => {
    expect(await readRecordedDependencies(join(dir, 'nope.json'))).toBeUndefined()
  })

  it.each([
    ['garbage', 'not json {{{'],
    ['empty', ''],
    ['null', 'null'],
    ['array', '[]'],
    ['truncated', JSON.stringify(SAMPLE).slice(0, 40)],
  ])('returns undefined for %s', async (_, content) => {
    expect(await readRecordedDependencies(await write(content))).toBeUndefined()
  })

  it.each([
    ['projects not object', { version: 2, projects: [] }],
    ['project not object', { version: 2, projects: { '': 3 } }],
    ['modules missing', { version: 2, projects: { '': { files: {} } } }],
    ['modules non-string', { version: 2, projects: { '': { modules: [1], files: {} } } }],
    ['files missing', { version: 2, projects: { '': { modules: [] } } }],
    ['deps not array', { version: 2, projects: { '': { modules: ['a'], files: { a: { deps: 0 } } } } }],
    ['deps non-number', { version: 2, projects: { '': { modules: ['a'], files: { a: { deps: ['0'] } } } } }],
    ['file entry not object', { version: 2, projects: { '': { modules: ['a'], files: { a: [0] } } } }],
    ['config malformed', { version: 2, projects: { '': { modules: ['a'], config: 1, files: {} } } }],
    ['globalSetup malformed', { version: 2, projects: { '': { modules: ['a'], globalSetup: { deps: 'x' }, files: {} } } }],
  ])('returns undefined when %s', async (_, content) => {
    expect(await readRecordedDependencies(await write(content))).toBeUndefined()
  })
})

// Added by vitest-cas's bench/mutation.mjs on top of the pinned commit (see
// bench/mutation/projects.mjs). It gives the mutation harness inputs that the real
// projects do not have: a JSON fixture, a raw text asset, a CSS side-effect import
// (Vitest does not process CSS by default, so CSS edits never change the result), an
// `import.meta.glob` directory and a `.d.ts`.
import { expect, test } from 'vitest'
import fixture from './fixture.json'
import txt from './asset.txt?raw'
import './style.css'
import { overlayValue } from './helper'
import type { OverlayShape } from './types'

const mods = import.meta.glob('./glob/*.ts', { eager: true }) as Record<string, { value: number }>

test('json fixture', () => {
  expect(fixture.answer).toBe(42)
  expect(fixture.name).toBe('overlay')
})

test('raw text asset', () => {
  expect(txt.trim()).toBe('hello overlay')
})

test('glob import', () => {
  expect(Object.keys(mods).sort()).toEqual(['./glob/a.ts', './glob/b.ts'])
  expect(Object.values(mods).reduce((s, m) => s + m.value, 0)).toBe(3)
})

test('helper module', () => {
  const s: OverlayShape = { n: overlayValue() }
  expect(s.n).toBe(7)
})

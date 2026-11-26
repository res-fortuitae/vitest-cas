// Vitest x Vite combos for the compatibility matrix (exact latest patches as of 2026-11-27).
const VITEST = { '3.2': '3.2.7', '4.0': '4.0.18', '4.1': '4.1.12', '5.0': '5.0.5', '5.1': '5.1.2' }
const VITE = { 5: '5.4.21', 6: '6.4.6', 7: '7.3.8', 8: '8.4.0' }

const pairs = [
  ['3.2', 5], ['3.2', 6], ['3.2', 7],
  ['4.0', 6], ['4.0', 7],
  ['4.1', 7], ['4.1', 8],
  ['5.0', 7], ['5.0', 8],
  ['5.1', 7], ['5.1', 8],
]

export const COMBOS = pairs.map(([vt, vi]) => ({ name: `v${vt}-vite${vi}`, vitest: VITEST[vt], vite: VITE[vi] }))

export const ENVS_DIR = new URL('./envs/', import.meta.url).pathname

/** `--only a,b` / `--only a --only b` filter. */
export function selectCombos(argv) {
  const only = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only' && argv[i + 1]) only.push(...argv[++i].split(','))
    else if (argv[i].startsWith('--only=')) only.push(...argv[i].slice(7).split(','))
  }
  if (!only.length) return COMBOS
  const unknown = only.filter((n) => !COMBOS.some((c) => c.name === n))
  if (unknown.length) throw new Error(`unknown env(s): ${unknown.join(', ')} (known: ${COMBOS.map((c) => c.name).join(', ')})`)
  return COMBOS.filter((c) => only.includes(c.name))
}

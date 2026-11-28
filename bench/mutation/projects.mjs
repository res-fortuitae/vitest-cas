// Real projects the mutation harness runs on. Each is cloned into bench/.work/<name>
// (gitignored) at a pinned commit; with the overlay on (default), a local commit adds
// bench/mutation/overlay/ under `overlayDir` (see that directory's test file).
//
//   repo        clone directory name under bench/.work (remeda is shared with bench/run.mjs)
//   cwd         Vitest root, relative to the repo root (where `vitest run` is started)
//   vitestArgs  extra args for both `vitest run` and `vitest-cas run`
//   srcRoots    directories (relative to cwd) whose non-test files are mutation targets
//   setupFiles  setup files (relative to cwd), mutated by the `setup` kind
//   install     installs dependencies in a checkout (repo root or a git worktree of it)

export const PROJECTS = {
  remeda: {
    url: 'https://github.com/remeda/remeda',
    commit: 'b7d47c0acee6a7ae55f1e2312d275e50a0612e73', // 2026-11-24, same as bench/run.mjs
    repo: 'remeda',
    cwd: 'packages/remeda',
    // `types` is typecheck-only (always runs), `size` needs a build: as in bench/run.mjs.
    // Vitest 5.0.5, native recordDependencies, `isolate: false` in the config.
    vitestArgs: ['--project', 'runtime', '--project', 'prop'],
    srcRoots: ['src'],
    setupFiles: [],
    overlayDir: 'src/__cas_overlay__',
    install: ['npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '-w', 'packages/remeda', '--include-workspace-root']],
  },
  valibot: {
    url: 'https://github.com/open-circle/valibot',
    commit: '40fae9405d79ca477fdaade624600a567940dcbf', // 2026-11-20
    repo: 'valibot',
    cwd: 'library',
    // Vitest 4.1.8 (injected collector). The config sets `isolate: false`, which the
    // collector refuses to record below Vitest 5.0.4: run with `--isolate` instead.
    vitestArgs: ['--isolate'],
    srcRoots: ['src'],
    setupFiles: [],
    overlayDir: 'src/__cas_overlay__',
    install: ['pnpm', ['install', '--frozen-lockfile', '--filter', 'valibot...', '--config.confirmModulesPurge=false', '--prefer-offline']],
  },
  jotai: {
    url: 'https://github.com/pmndrs/jotai',
    commit: '49d91d544a228d8210c92c99b741f293645b6356', // 2026-11-26
    repo: 'jotai',
    cwd: '.',
    // Vitest 5.1.x (native recordDependencies), jsdom, React plugin, `jotai/*` aliases.
    vitestArgs: [],
    srcRoots: ['src', 'tests'],
    setupFiles: ['tests/setup.ts'],
    overlayDir: 'tests/__cas_overlay__',
    install: ['pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--config.confirmModulesPurge=false', '--prefer-offline']],
  },
}

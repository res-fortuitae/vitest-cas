/** FileHasher and the key functions behind promises. */
import * as Effect from 'effect/Effect'
import * as Fingerprint from '../../src/fingerprint.js'
import * as Hash from '../../src/hash.js'
import type { FingerprintInput } from '../../src/types.js'
import { run, runSync } from './run.js'

export class FileHasher {
  readonly inner: Hash.FileHasher
  constructor(root: string, options?: Hash.FileHasherOptions) {
    this.inner = runSync(Hash.FileHasher.make(root, options))
  }
  get root() {
    return this.inner.root
  }
  hashFile = (path: string) => run(this.inner.hashFile(path))
  hashFiles = (paths: string[]) => run(this.inner.hashFiles(paths))
  read = (path: string) => run(this.inner.read(path))
}

export const computeFingerprint = (input: FingerprintInput, hasher: FileHasher) => run(Fingerprint.computeFingerprint(input, hasher.inner))
export const contentKey = (
  fp: Parameters<typeof Fingerprint.contentKey>[0],
  project: string,
  file: string,
  deps: string[],
  hasher: FileHasher,
  options?: Fingerprint.ContentKeyOptions,
) => run(Effect.suspend(() => Fingerprint.contentKey(fp, project, file, deps, hasher.inner, options)))

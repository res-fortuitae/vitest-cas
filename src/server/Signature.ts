/**
 * `x-artifact-tag`: base64(HMAC-SHA256(key, artifactKey + body)), as Turborepo signs
 * artifacts. Uses Web Crypto, which Node, Bun, Deno and Workers all have.
 */
import * as Effect from 'effect/Effect'
import * as Base64 from 'effect/encoding/Base64'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'

const importKey = (secret: Redacted.Redacted, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(Redacted.value(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, [usage])

const message = (key: string, body: Uint8Array): Uint8Array<ArrayBuffer> => {
  const k = new TextEncoder().encode(key)
  const out = new Uint8Array(k.byteLength + body.byteLength)
  out.set(k)
  out.set(body, k.byteLength)
  return out
}

/** The tag of `body` under `key`. */
export const sign = (secret: Redacted.Redacted, key: string, body: Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => Base64.encode(new Uint8Array(await crypto.subtle.sign('HMAC', await importKey(secret, 'sign'), message(key, body)))))

/** Whether `tag` is the tag of `body` under `key` (constant time). */
export const verify = (secret: Redacted.Redacted, key: string, body: Uint8Array, tag: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const given = Base64.decode(tag)
    if (Result.isFailure(given)) return false
    return crypto.subtle.verify('HMAC', await importKey(secret, 'verify'), new Uint8Array(given.success), message(key, body))
  })

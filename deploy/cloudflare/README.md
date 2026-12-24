# Cloudflare Worker

The remote cache as a Worker. Artifacts and leases are kept in SQLite Durable Objects.

From the repo root:

```sh
pnpm install && pnpm build
npx wrangler secret put VITEST_CAS_SERVER_TOKEN -c deploy/cloudflare/wrangler.jsonc
npx wrangler deploy -c deploy/cloudflare/wrangler.jsonc
```

Then point clients at it: `VITEST_CAS_REMOTE_URL=https://vitest-cas.<account>.workers.dev`.

| Setting | |
| --- | --- |
| `VITEST_CAS_SERVER_TOKEN` | Read and write. Without any token the Worker refuses to serve. |
| `VITEST_CAS_SERVER_READONLY_TOKEN` | Read only. |
| `VITEST_CAS_SIGNATURE_KEY` | Reject uploads not signed with this key. |
| `VITEST_CAS_RETENTION_DAYS` | Days an unused artifact stays in the Durable Object (default 30). |
| `VITEST_CAS_ALLOW_ANONYMOUS=1` | Serve without a token. |

Set the first three with `wrangler secret put`, the others under `vars`.

**R2.** To keep artifacts in a bucket, run `npx wrangler r2 bucket create vitest-cas` and
add the `BUCKET` binding shown in `wrangler.jsonc`. Leases stay in the Durable Object.
Delete old artifacts with an R2 lifecycle rule; `VITEST_CAS_RETENTION_DAYS` does not apply.

**Limits.** The Durable Object holds artifacts of up to 8 MB, 10 GB in total. R2 takes
artifacts up to the server's 50 MiB limit, with no limit on the total.

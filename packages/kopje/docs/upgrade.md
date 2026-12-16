# Upgrading and rolling back

An instance's version is the `kopje` npm package version pinned in `deploy/package.json`. Merging a Dependabot pull
request (or bumping `kopje` manually and running `npm run deploy`) deploys the new Worker bundle.

## How schema migrations run

`CoreStore` keeps a small, TTL-pruned SQLite database (local accounts, posts, social graph, and interacted remote
items) and applies any new `migrations/NNNN_*.sql` files synchronously inside `ctx.blockConcurrencyWhile` using
`ctx.storage.transactionSync` when the Durable Object wakes after deployment.

## Upgrading from 0.10.x to 0.11.0

0.11.0 replaces the 0.10.x `Store` Durable Object with `CoreStore` and does not migrate it in place. Follow
[migration-guide.md](migration-guide.md): dump the 0.10.x instance, convert the dump, and import it into a freshly
set up 0.11.0 instance.

## Before upgrading across a minor version (`0.x.0`)

Before `1.0.0`, minor versions may include breaking changes to `wrangler.jsonc` bindings or storage formats. Always read
the release notes in [CHANGELOG.md](../CHANGELOG.md) before merging a minor version update:

- **Patch releases (`0.11.x`)**: drop-in Worker updates requiring no `wrangler.jsonc` edits. If no SQLite migration was
  added, rolling back to the previous patch version is a code-only rollback (`wrangler rollback` or reverting the
  `package.json` bump).
- **Releases with SQLite migrations or Durable Object class changes**: take a logical export backup first
  ([backup.md](backup.md)). Because Cloudflare Worker code rollbacks do not revert Durable Object SQLite mutations,
  rolling back across a schema migration uses Durable Objects point-in-time recovery (`getBookmarkForTime`) or a
  logical backup import.

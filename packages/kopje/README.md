# Kopje

A Mastodon-compatible ActivityPub server for one person or a small group (up to about ten local accounts), running on
your own Cloudflare account as one Cloudflare Worker, two Durable Object classes (`CoreStore` for SQLite persistence
and `UserStream` for WebSocket Hibernation streaming), one Queue, and one R2 bucket. It is a spiritual successor of
`cloudflare/wildebeest` and is not affiliated with or endorsed by Cloudflare, Inc.

## Running an instance

Start from the instance template, which has the Deploy to Cloudflare button, `wrangler.jsonc`, and automated Dependabot
updates: see [deploy/README.md](https://github.com/shuymn/kopje/tree/main/deploy).

- [docs/setup.md](docs/setup.md): prerequisites, `/setup` wizard, and `kopje-admin`
- [docs/upgrade.md](docs/upgrade.md): updates and rollback
- [docs/migration-guide.md](docs/migration-guide.md): migrating an existing 0.10.x instance to 0.11.0
- [docs/backup.md](docs/backup.md): logical export and import, `USER_KEK`, and the `MEDIA` bucket
- [docs/observability.md](docs/observability.md): Workers Logs and Traces
- [CHANGELOG.md](CHANGELOG.md): release notes

## What the package contains

| Path or export                | What                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kopje` (`dist/worker.js`)    | Bundled Worker entry (`fetch`, `queue`, `scheduled`) and exported `CoreStore` & `UserStream` Durable Object classes, with zero external runtime dependencies |
| `dist/*.sql`                  | `CoreStore` SQLite schema migrations bundled as text modules                                                                                                 |
| `kopje/public/*`              | Static assets served through the `ASSETS` binding                                                                                                            |
| `kopje/migrations/*`          | SQLite migration files for reference                                                                                                                         |
| `kopje-admin`                 | Operations CLI (Node.js 22+). See [docs/setup.md](docs/setup.md)                                                                                             |
| `dist/THIRD_PARTY_NOTICES.md` | Licenses of third-party packages bundled into `dist/worker.js`                                                                                               |

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

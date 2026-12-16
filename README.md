# Kopje

![A klipspringer on a granite kopje at sunset](.github/assets/kopje-hero.jpg)

Kopje is a Mastodon-compatible [ActivityPub](https://www.w3.org/TR/activitypub/) server for one person or a small group
(up to about ten local accounts). It runs on your own Cloudflare account as one Worker, two lightweight Durable Object
classes (`CoreStore` for SQLite state and `UserStream` for WebSocket Hibernation streaming), one Queue, and one R2
bucket, and works with standard Mastodon clients.

Kopje is a spiritual successor of [cloudflare/wildebeest](https://github.com/cloudflare/wildebeest). It is not
affiliated with or endorsed by Cloudflare, Inc.; Cloudflare and Cloudflare Workers are trademarks of Cloudflare, Inc.

## Status

Kopje is pre-1.0: a minor version may make breaking changes. See the [CHANGELOG](packages/kopje/CHANGELOG.md).

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shuymn/kopje/tree/main/deploy)

Read [Before you deploy](deploy/README.md#before-you-deploy) in the instance template first.

## Docs

- [Setup](packages/kopje/docs/setup.md): prerequisites, `/setup` wizard, and `kopje-admin`
- [Upgrade](packages/kopje/docs/upgrade.md): updates, migrations, and rollback
- [Migration from 0.10.x](packages/kopje/docs/migration-guide.md): converting a 0.10.x dump and cutting over to 0.11.0
- [Backup](packages/kopje/docs/backup.md): logical export and import, `USER_KEK`, and the `MEDIA` bucket
- [Observability](packages/kopje/docs/observability.md): structured Workers Logs and Traces
- [Public web pages](packages/kopje/docs/web-pages.md): server-rendered UI rules

## Development

The architecture, directory layout, guardrails, and commands are in [AGENTS.md](AGENTS.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

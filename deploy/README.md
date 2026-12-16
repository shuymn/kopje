# Kopje instance

A [Kopje](https://github.com/shuymn/kopje/tree/main/packages/kopje) instance: a Mastodon-compatible ActivityPub
server for one person or a small group, running on your own Cloudflare account as one Cloudflare Worker with
`CoreStore` (SQLite) and `UserStream` (WebSocket Hibernation) Durable Objects, one Queue, and one R2 bucket.

This directory holds only the instance configuration. The server is the
[`kopje`](https://www.npmjs.com/package/kopje) npm package pinned in `package.json`; `src/index.ts` re-exports
`{ CoreStore, default, UserStream } from "kopje"`. `wrangler.jsonc` is identical across installs: your domain,
Cloudflare Access applications, and admin account live in `CoreStore` and are configured in the browser via `/setup`.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shuymn/kopje/tree/main/deploy)

## Before you deploy

Read [setup.md](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/setup.md). You need the Workers Paid
plan, a Cloudflare zone for the instance domain, and a Cloudflare Zero Trust organization. Kopje does not run on a
`workers.dev` subdomain.

## Deploy with the button

The button copies this template into a repository on your GitHub or GitLab account, connects Workers Builds, and
deploys it:

- **Resources**: Creates the Worker, `CoreStore` and `UserStream` Durable Object namespaces, the Queue
  (`my-kopje-queue` + dead-letter queue `my-kopje-queue-dlq`), and the R2 bucket (`my-kopje-media`).
- **Secrets** (`.dev.vars.example`):
  - `SETUP_TOKEN`: at least 32 random characters (e.g. `openssl rand -base64 33`) to open `/setup`. Delete it after
    setup finishes.
  - `USER_KEK`: a long random secret (e.g. `openssl rand -base64 33`) used to wrap local account signing keys. Keep an
    offline copy safe.
- **Build and deploy commands**: Leave the build command empty and the deploy command `npm run deploy`
  (`wrangler deploy`, which runs `scripts/assets.mjs` automatically via `wrangler.jsonc`).

Attach your custom domain to the Worker (Settings -> Domains & Routes), open `https://<your-domain>/setup`, and follow
[setup.md](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/setup.md).

## Optional secrets and variables

Configure these in the Cloudflare dashboard (Settings -> Variables and Secrets) or via `npx wrangler secret put <NAME>`
(`keep_vars: true` preserves dashboard variables across deploys):

| Name                                                             | Kind     | Purpose                                                                                                                         |
| ---------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `SETUP_TOKEN`                                                    | secret   | Remove once `/setup` completes                                                                                                  |
| `USER_KEK`                                                       | secret   | Wraps local ActivityPub private keys                                                                                            |
| `VAPID_JWK`                                                      | secret   | Optional EC P-256 private JWK enabling Web Push notifications                                                                   |
| `BACKUP_AGE_RECIPIENT`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET` | variable | Optional daily encrypted backup settings ([backup.md](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/backup.md)) |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`         | secret   | Credentials for the S3-compatible backup bucket                                                                                 |

Generate a `VAPID_JWK` with Node.js:

```sh
node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(k=>crypto.subtle.exportKey('jwk',k.privateKey)).then(j=>console.log(JSON.stringify(j)))"
```

## Media uploads (images, video, and audio)

Image uploads are normalized through the Cloudflare Images binding (`IMAGES`) and stored in R2 (`MEDIA`). Standard
browser-compatible video (`video/mp4`, `video/webm`) and audio (`audio/mpeg`, `audio/mp4`, `audio/ogg`) uploads are
stored directly in R2 after MIME/header validation — no external container or Docker daemon is required.

## The admin CLI

After `npm ci`, run `npm run admin -- <command>` to invoke the `kopje-admin` CLI bundled with the installed `kopje`
package (for example `npm run admin -- --help`). See
[setup.md](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/setup.md) for authentication via Cloudflare
Access service tokens.

## Updates

Dependabot ([`.github/dependabot.yml`](.github/dependabot.yml)) opens pull requests for new versions of `kopje`,
`wrangler`, and GitHub Actions. Read
[upgrade.md](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/upgrade.md) before upgrading across minor
versions.

## Manual deployment without the button

```sh
npm install
npx wrangler login
npx wrangler queues create my-kopje-queue
npx wrangler queues create my-kopje-queue-dlq
npx wrangler r2 bucket create my-kopje-media
npx wrangler deploy
npx wrangler secret put SETUP_TOKEN
npx wrangler secret put USER_KEK
```

## License

Apache-2.0. See [LICENSE](https://github.com/shuymn/kopje/blob/main/LICENSE) and
[NOTICE](https://github.com/shuymn/kopje/blob/main/NOTICE).

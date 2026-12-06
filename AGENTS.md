# Repository Guidelines

Kopje is a Mastodon-compatible ActivityPub server for one person or a small group. It runs as one Cloudflare Worker and
one SQLite-backed Durable Object on the operator's own Cloudflare account. It is a spiritual successor of
cloudflare/wildebeest and is not affiliated with Cloudflare.

The code is in `packages/kopje`, and `deploy/` is the instance template operators deploy.

## Layout of `packages/kopje`

- `src/worker.ts` is the Worker entry (`fetch`, `queue`, `scheduled`), and `src/store.ts` is the Store Durable Object.
- `src/mastodon/` serves the Mastodon API, `src/federation/` ActivityPub, `src/web/` the public pages, and `src/app/`
  the admin, setup and OAuth pages. `src/domain/` holds the domain logic and its SQL, `src/jobs/` the queue and cron
  work, and `src/platform/` and `src/security/` the shared infrastructure.
- `migrations/` holds the Store's migrations, registered in `src/db/migrations.ts`. A released migration is never
  changed (`pnpm --filter kopje check:migrations` compares the files of every `kopje-v*` tag); add a new one,
  numbered next after the last on `main` with no gap, since the Store compares applied migrations by position
  (`test-node/migration-sequence.test.ts`). A migration never recreates a parent table, because that cascades deletes
  into its child tables.
- `cli/` is the `kopje-admin` operations CLI.
- `test/` runs in workerd (`vitest.config.ts`, plus `vitest.streaming.config.ts` for `test/streaming/`), and
  `test-node/` runs in Node (`vitest.node.config.ts`), including the checks that read the source tree and the docs,
  except `test-node/collection-consent-spec/` and `test-node/media-upload-spec/`, the TLA+ specifications' checks,
  which run alone (`vitest.spec.config.ts`).
- `docs/` is the design and operator documentation.

## Commands

- `mise install` installs the pinned tools the hooks use, and `pnpm install` installs the workspace.
- `pnpm --filter kopje test` runs every suite. For one file, run
  `pnpm --filter kopje exec vitest run test/<name>.test.ts`, adding `-c vitest.node.config.ts` for a file in
  `test-node/` (`-c vitest.spec.config.ts` for a file in `test-node/collection-consent-spec/` or
  `test-node/media-upload-spec/`) or
  `-c vitest.streaming.config.ts` for a file in `test/streaming/`.
- `pnpm --filter kopje typecheck` checks types. `pnpm run lint` lints the repository with oxlint (`.oxlintrc.json`),
  `pnpm run pretty` checks formatting with oxfmt, and `pnpm exec oxfmt` fixes it.
- `pnpm --filter kopje build` builds the assets and the package.
- A shallow clone, such as a cloud session's, lacks the history and the `kopje-v*` tags that
  `pnpm --filter kopje build` and `check:migrations` read; run `git fetch --unshallow --tags origin` first.
- `pnpm --filter kopje bench:migration` measures migration cost locally (see `packages/kopje/RELEASING.md`).

lefthook runs oxlint on the staged files, the formatter (which restages the files it fixes), a secret scan and, for
workflows, actionlint and ghalint on commit, and oxlint on the whole tree on push. The tests run in CI, which runs only
the suites a change can affect (`scripts/test-affected.sh`; a change that is all Markdown runs only the suites that
read it); `bash scripts/test-affected.sh` runs the same suites locally. The repository's own source rules (layering,
Fedify usage, page strings, log events, signing keys) are oxlint JS plugins in `packages/kopje/lint/`.

## Rules

Paths in this section are under `packages/kopje/`.

- **Mastodon compatibility.** Kopje follows the Mastodon API as the release named in `docs/mastodon-deviations.md`
  serves it, and that page lists every accepted departure.
- **Visibility.** Who may see what, and who is addressed, is decided in `src/domain/audience.ts`
  (`docs/visibility.md`).
- **Security.** Changes keep the invariants in `docs/threat-model.md`.
- **Engineering.** Code and tests follow `docs/engineering.md`: fences, rounds, bounds, stored values, queries,
  concurrency tests, and what goes in a comment or a document.
- **Public pages.** `docs/web-pages.md`.
- **Changelog and releases.** `RELEASING.md`.
- **Style.** oxfmt (`.oxfmtrc.json`: its defaults with 120 columns, and sorted imports) and oxlint (`.oxlintrc.json`).

## Commits and pull requests

- Commit subjects use Conventional Commits. The scope names the area changed, such as `federation`, `mastodon`, `web`,
  `store`, `cli`, `docs`, `deploy` or `deps`, for example `fix(federation): ...`.
- A pull request explains what changed, why, and how it was verified, and names what was not run. It lists the
  `packages/kopje/docs/threat-model.md` invariant IDs it touches. UI-visible changes include screenshots.

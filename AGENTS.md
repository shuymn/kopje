# Repository Guidelines

Kopje is a Mastodon-compatible ActivityPub server for one person or a small group (1–10 local accounts). It runs on the operator's Cloudflare account as one stateless Worker, two isolated Durable Object classes (`CoreStore` and `UserStream`), one Queue, and one R2 bucket. It is a spiritual successor of `cloudflare/wildebeest` and is not affiliated with Cloudflare.

The server package is in `packages/kopje`, and `deploy/` is the instance template operators deploy.

## Architecture & Layout of `packages/kopje`

- **`src/worker.ts` (Stateless Worker Entry)**: Exports `{ CoreStore, UserStream }` and `default satisfies ExportedHandler<Env>` (`fetch`, `queue`, `scheduled`). Performs HTTP routing, Fedify HTTP/LD signature verification, HTML sanitization, R2/Cloudflare Images media I/O, Worker-JS keyword filtering, Mastodon JSON/SSR presentation, and Queue/Cron dispatch.
- **`src/db/` (`CoreStore` Durable Object)**: Relational SQLite persistence and fast `ctx.storage.transactionSync(...)` atomic state mutations only. Initialized synchronously via `ctx.blockConcurrencyWhile(...)` on cold start (`PRAGMA foreign_keys = ON` + `migrations/*.sql`). **Forbidden in `src/db/`**: WebSockets, outbound `fetch`, Mastodon JSON/HTML hydration, or custom job-polling loops.
- **`src/stream/` (`UserStream` Durable Object)**: Per-local-account stateless WebSocket Hibernation Durable Object (`ctx.acceptWebSocket` / `ctx.getWebSockets`). **Forbidden in `src/stream/`**: SQLite storage (`.sql`, `.transactionSync`) or database imports.
- **`src/core/` (Pure Domain & State Reducers)**: Pure TypeScript functions with zero I/O or runtime dependencies.
  - `src/core/visibility.ts` is the single source of truth for post visibility and addressing.
  - `src/core/reducers/` models ActivityPub state transitions as pure functions `(currentState, event) => TransitionResult<State, SideEffect>` across a 4-stage pipeline: Edge Gate (Worker) -> Pure Reducer (`src/core/reducers/`) -> Atomic Commit (`CoreStore` `transactionSync` + `activity_dedup` + monotonic timestamps / Tombstone absorbing state) -> Async Side-Effect Execution (`env.QUEUE` / `UserStream.broadcast` / Web Push).
- **`src/federation/`**: Fedify integration, actor/inbox/outbox handlers, WebFinger, and outbound Queue delivery.
- **`src/mastodon/`**: Mastodon client REST API routes, OAuth token/app endpoints, and JSON presenters (hydrated in Worker from normalized `CoreStore` rows).
- **`src/app/`**: Worker HTTP controllers for browser/CLI flows (`/setup` wizard, Cloudflare Access `/login` & `/logout`, `/settings`, `/oauth/authorize` consent, `/about` & legal pages, `/admin/*` service-token endpoints, and `/media/*` R2 file serving).
- **`src/web/` & `src/client/`**: Pure stateless server-rendered Hono JSX view components (`docs/web-pages.md`) and the minimal progressive-enhancement L1 client script (`public/assets/`). **Forbidden in `src/web/`**: Hono route registration, Durable Object access, or outbound `fetch`.
- **`src/platform/` & `src/security/`**: Shared primitives and single choke-points:
  - `src/platform/safe-fetch.ts`: the ONLY allowed outbound `fetch` caller (enforces HTTPS, SSRF IP/host refusal, manual redirect validation with `response.body?.cancel()`, timeouts, and streaming byte caps).
  - `src/platform/log.ts`: the ONLY allowed server-side `console.*` caller (emits structured JSON logs).
  - `src/security/`: Cloudflare Access JWT verification, PBKDF2 + AES-256-GCM key wrapping (`USER_KEK`), HTML sanitization (`SafeHtml`), OAuth scopes/PKCE/timing-safe token comparison, and RFC 8291 VAPID Web Push.
- **`migrations/`**: `STRICT` SQLite schema files (`0001_init.sql` during `0.11.0` pre-release; append-only `0002_*.sql` after `kopje-v0.11.0` ships).

## Negative Space & Preserved Extension Seams

Do **not** implement features in the negative space unless explicitly requested:

- Public sign-ups, `/api/v1/admin/*` or `/api/v2/admin/*` moderation/metrics APIs, remote `Flag` report handling, trends/announcements/directory/suggestions/Wrapstodon, proactive remote reply-tree crawlers, remote media R2 mirroring, FFmpeg containers (`MediaProcessor`), Featured Collections (FEP-7aa9), or legacy Wildebeest SQL cutover converters.

Preserve the 4 future extension seams:

1. **Small TTL-pruned SQLite DB**: Remote cached statuses/actors not referenced by local interactions are TTL-pruned by daily Cron so `CoreStore` stays tens of MB and future `0002_*.sql` migrations run synchronously in milliseconds.
2. **Thread seam**: `statuses` keeps `in_reply_to_uri` (even when parent is unfetched) and `replies_uri`.
3. **Media seam**: Media URLs route through `/media/*` (or `/media_proxy/*`); media schema keeps `storage_key` (nullable), `remote_url` (nullable), `preview_key`, and `state` (`'ready' | 'processing' | 'failed'`), and implements `POST /api/v2/media`.
4. **AP & capability seam**: Reserve `/ap/users/:username/*` subpaths cleanly and advertise only implemented `api_versions.mastodon` capabilities in `/api/v2/instance`.

## Cloudflare Best Practices & Anti-Bloat Guardrails

- **Cloudflare standards**: Generate `Env` with `pnpm --filter kopje types` (never hand-write `Env`); extend `DurableObject<Env>` from `"cloudflare:workers"`; use `new_sqlite_classes` for DO migrations; stream R2/HTTP bodies (`ReadableStream`) instead of buffering unbounded payloads; never store request state at module scope; never use `passThroughOnException()` or destructure `ctx.waitUntil`; sanitize WebSocket close codes per RFC 6455 (`1000` or `3000–4999`, `<= 123`-byte reason).
- **Mechanical guardrails** (CI fails on any violation, and inline suppression of guardrail rules is banned by `kopje/chokepoints`):
  - `oxlint` (`.oxlintrc.json` + `packages/kopje/lint/`): `max-lines` (400), `complexity` (18), `max-depth` (4), `max-dependencies` (15), `kopje/layering`, `kopje/chokepoints`, `kopje/web-strings`.
  - `knip` (`knip.jsonc`): zero unused files, dependencies, exports, or types.
  - `test-node/architecture-budget.test.ts`: structural checks only, with no numeric caps on backend LOC, file count, SQLite tables, or `CoreStore` RPC methods: zero Hono route registration in `src/web/`, a single `0001_init.sql` of `STRICT` tables, zero `CREATE TRIGGER`, zero `INDEXED BY`, zero `*_jobs`/`*_leases`/`*_attempts` polling tables, and a `test-node/` file count plus `2x` test-to-src volume sanity check.
  - **No Code-Golf Principle**: Never code-golf, shorten variable names, or cram lines together to fit a line or complexity limit. Decompose large modules along real domain boundaries.

## Commands

- `pnpm install` installs workspace dependencies (`mise install` installs pinned CLI tools).
- `pnpm --filter kopje types` regenerates `packages/kopje/worker-configuration.d.ts` from `wrangler.jsonc`.
- `pnpm --filter kopje assets` builds deterministic `public/assets/kopje.<hash>.{css,js}` and `src/web/asset-versions.ts`.
- `pnpm exec oxfmt` formats files; `pnpm run pretty` checks formatting.
- `pnpm run lint` runs type-aware `oxlint` + custom `kopje/*` architecture/chokepoint plugins.
- `pnpm run knip` checks for dead files, exports, types, and dependencies.
- `pnpm --filter kopje typecheck` type-checks Worker, client, CLI, Node tests, browser fixtures, and scripts.
- `pnpm --filter kopje test` runs both `workerd` (`vitest.config.ts`) and Node (`vitest.node.config.ts`) test suites (`bash scripts/test-affected.sh` runs affected suites).
- `pnpm run test:scripts` runs Node tests for release and CI scripts.
- `pnpm run check:kopje-package` builds, packs, dry-runs `deploy/`, and smoke-tests `CoreStore`, `fetch`, static assets, `scheduled`, `queue`, and `kopje-admin` in `workerd`.

## Commits and Pull Requests

- Commit subjects use Conventional Commits with an area scope (`federation`, `mastodon`, `core`, `store`, `stream`, `web`, `cli`, `docs`, `deploy`, `deps`), e.g. `feat(core): ...`.
- Pull requests state what changed, why, and which verification commands ran. UI-visible changes include screenshots.

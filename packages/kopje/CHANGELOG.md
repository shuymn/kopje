# Changelog

All notable changes to the `kopje` package. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [semver](https://semver.org). Before 1.0, a minor version may make breaking changes.

Each version says whether it changes the Store's schema (adds migrations) and whether an instance must change its
`wrangler.jsonc` (a binding, a compatibility date or flag). See [docs/upgrade.md](docs/upgrade.md).

## [Unreleased]

## [0.11.1] - 2026-12-25

A patch release, published under the npm dist-tag `latest`.

### Instance changes

- `CoreStore` SQLite schema: no migration (`0001_init`). Rolling back to `0.11.0` is a code-only rollback
  ([docs/upgrade.md](docs/upgrade.md)). No `wrangler.jsonc` change.

### Fixed

- Serve and generate `publicKeyPem` wrapped to 64-character lines with a trailing newline, as RFC 7468 asks, also when
  the stored PEM is the single unwrapped line `0.10.x` and `0.11.0` wrote, so strict RFC 7468 parsers accept the key
  and Mastodon's background refreshes see the same string `0.10.x` served.
- Keep an account's existing `follow` or `follow_request` notification, and send no second stream event or Web Push,
  when another server sends `Follow` again under a new activity URI for a relation already in that state.

## [0.11.0] - 2026-12-24

A minor release, published under the npm dist-tag `latest`. For an instance upgrading from `0.10.3`, `CoreStore`
(synchronous `STRICT` SQLite persistence) and `UserStream` (per-account WebSocket Hibernation streaming) replace
`Store` and the `MediaProcessor` container. The release adds logical NDJSON backup and restore with
`kopje-admin export` and `kopje-admin import`, lossless image metadata stripping in the Worker, and daily Cron TTL
garbage collection, and removes the multi-tenant administration surface. The `0.11.0-rc.1` through `0.11.0-rc.3`
sections of `CHANGELOG.md` itemize the additions, changes and removals.

### Instance changes

- **From `0.11.0-rc.3`** (and `0.11.0-rc.1` or `0.11.0-rc.2`): no `CoreStore` SQLite schema migration or
  `wrangler.jsonc` change. Rolling back to `0.11.0-rc.3` is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)).
- **From `0.10.x` (breaking architecture & storage reset)**: `Store` and `MediaProcessor` are replaced by `CoreStore`
  (initialized from `migrations/0001_init.sql`) and `UserStream`, and `wrangler.jsonc` removes the `MEDIA_PROCESSOR`
  binding and adds `USER_STREAM` alongside `STORE` (fresh installs use `deploy/wrangler.jsonc` as shipped). No
  migration runs in place on the `0.10.x` SQLite schema: export the instance with `kopje-admin dump`, convert it to
  `kopje-ndjson` version 1, and import it into a freshly set up `0.11.0` instance with `kopje-admin import` by
  following [docs/migration-guide.md](docs/migration-guide.md).

### Fixed

Fixes since `0.11.0-rc.3`:

- Answer every rule in `GET /api/v1/instance` and `GET /api/v2/instance` with `translations: {}`, whether or not the
  stored rule carries one, so an instance restored from a backup or converted from `0.10.x` answers the `InstanceRule`
  clients decode.
- Keep an account a `direct` status addressed reading it after an edit takes its mention out of the text: the status
  stays readable to it, stays the `last_status` of its conversation, and its `Update` and `Delete` still reach the
  account's server. `Status.mentions` and the `Note`'s `to`, `cc` and `Mention` tags name only the accounts the
  current text mentions, and an account mentioned again is not notified twice.
- Write a status's `contentMap` on its `Note` or `Question`, so other servers read the language the status names.
- Apply another server's first edit of a status when its `updated` is the second the status was published in, as
  Mastodon tells an edit made within that second. An `Update` that names no later edit still brings a poll's tallies
  and a quote's approval, and adds no version to the status's history.
- Send a `QuoteRequest` a few seconds after the `Create` of the quoting status, so a server that reads the two at once
  does not drop the request before it knows the quote.
- Keep a quote of the author's own followers-only status followers-only, whatever visibility the request asks for.
- Refuse a favourite, a boost, a poll vote and a quote between two accounts when one blocks the other or blocks the
  other's domain, with `403` for the account's own request, and count no `Like`, `Announce` or vote another server
  sends from an account the status's author blocks. A boost that is refused answers `403` instead of `422`. Taking a
  favourite or a boost back, bookmarks and unblocking stay open.
- Leave an account the author blocks, or whose domain the author blocks, out of the mentions of a status the author
  writes or edits: its handle stays text, and the status is neither addressed nor delivered to it.

## [0.11.0-rc.3] - 2026-12-19

A third release candidate of 0.11.0, published under the npm dist-tag `next`.

### Instance changes

- No `CoreStore` SQLite schema migration or `wrangler.jsonc` change from `0.11.0-rc.2` (for `0.10.x` instances, the
  `0.11.0-rc.1` migration notes below still apply).

### Fixed

- Answer `GET /.well-known/webfinger` without a `resource` with `400` instead of `404`, as RFC 7033 section 4.2 asks.
- Store another server's HTML in the form the sanitizer reads back unchanged, so the Mastodon API and the web pages
  serve the same markup for content whose dropped elements stood between two elements that close one another, and
  read a `<kopje-heading>` element in remote HTML as an unknown element instead of a heading.
- Read no `language` from the undetermined tag (`und`) Pleroma and Akkoma give every string, and take the language
  a `contentMap` names instead.
- Tell a poll's choices apart title by title, so an edit or another server's retally that only moves a line break
  between two titles starts the count again instead of keeping the old choices.
- Decrement `quotes_count` and mark surviving quotes as `deleted` when a cached remote actor is deleted, and prune stale
  app-only (`client_credentials`) OAuth tokens and unredeemed OAuth applications during daily garbage collection.

## [0.11.0-rc.2] - 2026-12-19

A second release candidate of 0.11.0, published under the npm dist-tag `next`.

### Instance changes

- No `CoreStore` SQLite schema migration or `wrangler.jsonc` change from `0.11.0-rc.1` (for `0.10.x` instances, the
  `0.11.0-rc.1` migration notes below still apply).

### Fixed

- Serve `POST /inbox` alongside `POST /ap/inbox` so remote servers that cached a local actor's `0.10.x` `sharedInbox`
  URL continue delivering activities without a `404`.
- Send `User-Agent: Kopje/<version>` by default from `safeFetch` on all outbound requests (including ActivityPub actor
  fetches and inbox deliveries) instead of `Cloudflare-Workers`, allow up to 30 seconds for asynchronous Queue inbox
  deliveries, and include the error message on `kopje.deliver.failed` warnings.
- Reject `kopje-ndjson` backups where a non-boost status has `url: null` or a boost has a non-null `url`, and clarify
  `status.url` construction, the `kopje_state` `name` column, and 30-day remote cache pruning in
  [docs/migration-guide.md](docs/migration-guide.md).

## [0.11.0-rc.1] - 2026-12-18

A first release candidate of 0.11.0, published under the npm dist-tag `next`.

### Instance changes

- **Breaking (`0.11.0` architecture & storage reset)**: `Store` and the `MediaProcessor` container are replaced by two
  focused Durable Object classes — `CoreStore` (synchronous SQLite `STRICT` persistence initialized from
  `migrations/0001_init.sql`) and `UserStream` (stateless per-account WebSocket Hibernation streaming) — with one Queue
  and one R2 bucket.
- **`wrangler.jsonc`**: removes the `MEDIA_PROCESSOR` container binding and adds the `USER_STREAM` (`UserStream`)
  Durable Object binding alongside `STORE` (`CoreStore`). Fresh installs use `deploy/wrangler.jsonc` as shipped.
- **Migrating from `0.10.x`**: no migration runs in place on the `0.10.x` SQLite schema. Export the `0.10.x` instance
  with `kopje-admin dump`, convert it to `kopje-ndjson` version 1, and import it into a freshly set up `0.11.0` instance
  with `kopje-admin import` in a maintenance window by following
  [docs/migration-guide.md](docs/migration-guide.md). `USER_KEK`, wrapped local
  signing keys, existing R2 `files/<token>/{full,small}` media objects, local actor URIs, `https://<domain>/ap/o/<uuid>`
  status URIs, and hex quote authorization stamps carry over without re-keying or moving R2 objects.

### Added

- Logical NDJSON backup and restore (`GET /admin/export`, `POST /admin/import`, `kopje-admin export [--out <path>]`, and
  `kopje-admin import <path>`), validated line by line with Valibot and pre-checked against `USER_KEK` and the instance
  domain before committing ([docs/backup.md](docs/backup.md)).
- Per-account `UserStream` WebSocket Hibernation streaming (`/api/v1/streaming` for `user`, `user:notification`,
  `public`, `public:local`, `public:remote`, `hashtag`, `hashtag:local`, `list`, and `direct`).
- Lossless uploaded image metadata stripping in the Worker (`src/platform/image-strip.ts`, removing EXIF/GPS, XMP, and
  comments across JPEG, PNG, WebP, and GIF while preserving ICC profiles and JPEG display orientation), Cloudflare Images
  preview and blurhash generation, and direct R2 streaming for browser-playable video (`video/mp4`, `video/webm`) and
  audio (`audio/mpeg`, `audio/mp4`, `audio/ogg`).
- Daily Cron TTL garbage collection pruning expired sessions, OAuth codes, idempotency keys, tombstones, old activity
  dedup entries, abandoned uploads (with their orphaned R2 objects), and unreferenced remote statuses and accounts older
  than 30 days.
- Step-by-step `0.10.x` to `0.11.0` migration guide ([docs/migration-guide.md](docs/migration-guide.md)).
- CORS for browser-hosted Mastodon clients such as Elk and Phanpy: `/api/*`, `/oauth/token` and `/oauth/revoke` answer
  any origin and expose `Link`; `/.well-known/*`, `/nodeinfo/*` and actor documents answer cross-origin reads. The
  sign-in, consent, settings, setup and admin pages stay same-origin.

### Changed

- Rebuilt the Worker, `@fedify/fedify` ActivityPub surface, and `CoreStore` around pure domain reducers and normalized
  rows hydrated in the Worker, advertising `api_versions.mastodon: 7`: statuses, edit history, thread `context`, polls,
  scheduled statuses, local and remote custom emojis, media v1/v2 (including `DELETE /api/v1/media/:id`), timelines,
  lists (including `exclusive`), followed and featured hashtags, Worker-JS Filters v1/v2 (`warn`, `hide` and `blur`),
  grouped notifications (`/api/v2/notifications`) and unread counts, markers and preferences, bookmarks/pins/thread
  mutes, DM conversations, blocks/timed mutes/domain blocks, account `Move`, VAPID Web Push (`aes128gcm` and
  `aesgcm`), Queue-driven `rel="me"` profile link verification and OpenGraph/Twitter/oEmbed preview cards, Mastodon
  4.5 + FEP-044f and Misskey quote posts, and the preserved server-rendered public web pages (`/setup`, `/login`,
  `/settings`, `/oauth/authorize`, profiles, posts, quotes, embeds, tags, handoff, `/about`, and legal pages).

### Removed

- Multi-tenant administration and analytics surface (`/api/v1/admin/*` and `/api/v2/admin/*`, remote `Flag` reports,
  account warnings and suspensions, announcements, trends, directory, follow suggestions, annual reports).
- Featured Collections (FEP-7aa9), proactive remote reply-tree crawlers, remote media and card-image R2 mirroring, the
  `MediaProcessor` FFmpeg container, legacy Wildebeest cutover CLI commands, and Worker-scheduled S3 backups (manual
  `kopje-admin export` + R2 sync is the backup flow; see [docs/backup.md](docs/backup.md)).

## [0.10.3] - 2026-12-05

A patch release, published under the npm dist-tag `latest`. A status's or a quote's stamp `Delete` that a Mastodon
4.6.12, 4.7.6 or later forwards with its author's LD signature is applied; 0.10.2 refused the context it is compacted
under and dropped it. Upgrading is recommended.

### Instance changes

- Store schema: no migration. A rollback to 0.10.2 is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)). No
  `wrangler.jsonc` change.

### Fixed

- A status's or a quote's stamp `Delete` that a Mastodon 4.6.12, 4.7.6 or later forwards is applied. Those releases add
  `featuredCollections` to the context they compact a forwarded activity under (mastodon#41728), and Kopje refused the
  term, so such a `Delete` was dropped; Mastodon 5.0's forward of an LD-signed `Delete` it received from another
  server, which it no longer patches back (`to` as `as:Public`), is applied too (#1966).

## [0.10.2] - 2026-12-04

A patch release, published under the npm dist-tag `latest`. The length of a Delete's author proof, its LD signature's
`signatureValue` or its FEP-8b32 proof's `proofValue`, is checked before the proof is verified; this fixes
GHSA-h4g7-qj62-h5mw.
Upgrading is recommended.

### Instance changes

- Store schema: no migration. A rollback to 0.10.1 is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)). No
  `wrangler.jsonc` change.

### Changed

- A Delete's author proof is refused, as one that does not verify, when its `signatureValue` is longer than the padded
  Base64 of an RSA-16384 signature (2,732 characters) or its `proofValue` longer than the multibase Base58btc of an
  Ed25519 signature (89 characters): in the encodings Mastodon and the eddsa-jcs-2022 cryptosuite write, no key Kopje
  can verify with makes a longer one ([docs/threat-model.md](docs/threat-model.md), RES-2).
- The bundled `jose` is 6.2.19.

## [0.10.1] - 2026-12-04

A patch release, published under the npm dist-tag `latest`. A remote actor or key document is read by the literal
spelling of its members, as Mastodon reads it, without loading or applying the JSON-LD contexts it names; this fixes
GHSA-479w-qhwj-77v5. Upgrading is recommended.

### Instance changes

- Store schema: no migration. A rollback to 0.10.0 is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)). No
  `wrangler.jsonc` change.

### Changed

- A remote actor or key document is read by the literal spelling of its members, as Mastodon reads it, with fixed
  JSON-LD definitions: the contexts it names are never loaded or applied
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), [docs/threat-model.md](docs/threat-model.md), RES-2).
  - A fetched actor must name ActivityStreams in its root `@context`; an embedded actor may take it from the
    activity that carries it. An actor is now read when another context it names cannot be loaded.
  - An embedded key is read only when its `owner` (a legacy key) or `controller` (a Multikey) is written as the
    actor's id; at most the first ten entries of each key property are read, as in Mastodon. A standalone legacy PEM
    key is read without a `type` when it names ActivityStreams or `security/v1` and has a usable `id` and `owner`. Key
    material past 8,192 characters (PEM) or 2,048 (multibase) is not read. A key already stored may still verify
    while it is fresh.
  - A fetched actor whose non-blank inbox gives no absolute http(s) URL with a valid host can still be stored,
    without a personal inbox; a blank inbox, or an inbox URL past the length limit, still makes the document
    unusable.
  - A move to a remote account checks only the absolute http(s) aliases among the first 256 entries of its
    `alsoKnownAs`; Mastodon reads the same 256.
- The bundled `temporal-polyfill` is 1.0.9.

## [0.10.0] - 2026-12-03

A minor release, published under the npm dist-tag `latest`. The Store now runs each migration file and each table's
foreign-key check of an upgrade in its own invocation, which changes what requests get during an upgrade, how a held
upgrade is resumed, and when dumps and the daily backup run: read the first entry under Changed before upgrading. The
profile directory leaves out accounts whose move is stored. Text searches of another account's statuses (`account_id`)
use Mastodon's eligibility rules. On arrival, a remote post's collection tag or a report's object reference written with
`https:` and no `//` no longer identifies a local collection. It adds one Store migration. Upgrading is recommended.

### Instance changes

- Store schema: adds one migration (0126), scheduled by the first request after the deploy. Until it is applied the
  Store refuses every request, and it stays readonly until it is verified
  ([docs/upgrade.md](docs/upgrade.md), "What the Store serves in each state"). A rollback to an earlier version needs
  the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). Migration `0126_directory_unmoved`
  rebuilds the profile directory's four partial indexes of `accounts` under their names and columns, over the
  discoverable accounts that have not moved: one pass over `accounts` for each, and, as it drops indexes, the upgrade
  checks every reference of the Store. It rewrites no row and changes no trigger. On the representative store defined
  in `test/bench/migration-cost.ts` it took 14,430–14,857 ms (median 14,454 ms) in three runs of the migration bench
  workflow on a GitHub-hosted runner, in workerd's local Durable Object SQLite, including the Store-wide foreign-key
  check. The release screen on Cloudflare was not run for this version.
- `wrangler.jsonc`: no change.

### Added

- The log event `kopje.delivery.oversized_activity` (warn) records an activity sent past the delivery size limit
  ([docs/observability.md](docs/observability.md)).
- The admin measure `active_users` (`POST /api/v1/admin/measures`) is served: the distinct local accounts with a login
  on each UTC day of the dates as written, `previous_total` for the window before it, and one point a day, where it
  answered 422 `measure active_users is not served`. It needs both dates, counts only the days the instance activity
  keeps (today less 184 days to tomorrow, by the Store's clock), and answers 422 past 366 days or past 20,000 candidate
  login rows. The cron's prune of the instance activity now judges the kept days by the Store's clock instead of the
  Worker's.

### Changed

- The Store applies an upgrade in steps. Each migration file and each required table-level foreign-key check runs in its
  own Store invocation. `limits.cpu_ms` applies to each invocation. A request can wait for the step already running;
  between steps it is answered at once. The Mastodon API and the web answer 503 for reads, sign-ins and writes while
  migrations are pending; reads and sign-ins resume while foreign keys are checked, and writes stay refused. A failed
  step can hold the Store at once, and three interrupted attempts at the same migration or check also hold it; the log
  names the step. To resume, deploy again or run `kopje-admin upgrade retry`; if a step hit the CPU limit, raise
  `limits.cpu_ms` and deploy. `kopje-admin upgrade retry` schedules the unfinished work in the background: the admin
  endpoint answers HTTP `202` with `done: false` while work remains, and the CLI prints that body, without `bookmark` or
  `applied`, so check `kopje-admin health` for completion. After a point-in-time restore, run `kopje-admin upgrade
  retry`. While upgrade steps run, a dump is refused and the daily backup pauses until they end. A diverged schema fails
  the daily backup with `store-not-ready`, and so does a held Store while migrations are pending or an upgrade marker
  remains; earlier backups are kept, and `kopje-admin dump` can still export such a Store. New log events
  `kopje.store.upgrade.step` and `kopje.store.upgrade.rearm` ([docs/upgrade.md](docs/upgrade.md),
  [docs/observability.md](docs/observability.md)).
- A restored account whose stored domain or actor id is not valid UTF-8, which only a hand-crafted dump holds, is
  judged by an instance domain block by its bytes: by the nearest block equal to one of its key's suffixes cut at dot
  bytes, its actor id's host cut at its delimiters' bytes. Earlier, stray continuation bytes shifted the walk and the
  host's cut, so such an account's coverage, media rejection or unsuspension may now differ, in either direction.
- `POST` and `PUT /api/v1/statuses` no longer read a scalar `media_ids` (`media_ids=<id>` or `"media_ids": "<id>"`) as a
  list of one. As in Mastodon, the scalar is read as not sent: a new status is posted without media, and an edit removes
  its media if the status it leaves is valid: an edit that would leave no text, no media and no quote answers 422
  `Validation failed: Text can't be blank` and keeps the status as it was.
- `POST /api/v1/statuses` and `PUT` and `PATCH /api/v1/statuses/:id` no longer read a scalar `poll[options]`
  (`poll[options]=a`, repeated or not, or `"options": "a"`) as one choice (the last, when repeated). As in Mastodon,
  the scalar is read as not sent: when another poll field is sent, the request answers 422 `Validation failed: Choices
  can't be blank, …`, where a non-blank scalar was read as one choice and answered 422 without `Choices can't be
  blank`. A poll with no field Mastodon permits (`options[]`, `expires_in`, `multiple`, `hide_totals`), such as a
  scalar `poll[options]` alone or `"poll": {"other": "a"}`, is no poll, where it answered 422: a new status is posted
  without one, and an otherwise valid edit removes the status's (an edit that would leave no text, no media and no
  quote answers 422 `Validation failed: Text can't be blank` and keeps the poll).
- `GET /api/v1/statuses` no longer reads a plain `id` (`id=<id>`, repeated or not) as one id (the last, when
  repeated). As in Mastodon, it is read as not sent and the answer is `[]`; `id[]=<id>` lists the statuses as before.
- A status text search with `account_id` (`GET /api/v2/search?type=statuses&account_id=`) of another account now returns
  only its statuses the viewer boosted, favourited, bookmarked, voted in or is mentioned in, and its public statuses
  when the account is indexable, as Mastodon's search does. The viewer's own interactions with that account are found
  among the viewer's newest 2,500 of each kind even when they are older than the account's newest 2,500 posts. For an
  account that is not indexable, the same request returns fewer statuses than before: no public, unlisted or private
  status outside the viewer's interactions, and none the viewer is only addressed in. For an indexable account, it
  returns no unlisted or private status outside them. When 2,500 newer matching posts of an indexable account that the
  viewer may see but never interacted with fill the account's window, a request can return only an older status the
  viewer interacted with, and paging by its id passes a public status between them that a client reached before by
  paging through those newer posts. A status the request finds can also lie past the offset of 10,000 a client may
  request. A search of the viewer's own account and URL resolution are unchanged
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile credentials).
- In a status text search without `account_id` (`GET /api/v2/search?type=statuses`), a vote in a poll's current
  generation now makes a status eligible, and a silent mention (the viewer is only addressed) alone no longer does, as
  in Mastodon's `searchable_by`. The polls of the viewer's newest 2,500 vote rows are added to the candidates
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile credentials).
- An account's `created_at` is midnight UTC of its creation day, and a local account's actor publishes that midnight as
  `published`, as Mastodon does. The admin API's own `created_at` stays exact.
- NodeInfo's `usage.users.activeMonth` and `activeHalfyear` count the local accounts that signed in (an authenticated
  API request or the settings page) on one of the last 29 and 169 UTC days, Mastodon's windows, instead of those that
  posted in the last 30 and 180 days. `activeMonth` counts as `/api/v2/instance`'s `active_month` does, so two fresh
  responses on the same UTC day, with no account change between them, give the same number. An account whose sign-ins
  an earlier release did not record counts from its next one.
- The link card round fetches the most recently due links first. While no more links are due than a round fetches, a
  new status gets its card within a round. While more are due, older links wait behind newer ones. A link still
  unfetched a day after it was queued is dropped as before, but now the oldest are the ones dropped. A link already
  near its day when newer ones arrive can be dropped where it was fetched late before. A link dropped this way gets
  another status's card of the same URL when one fetched within 14 days qualifies.
- The card image round fetches the images that cards needed most recently first: an image ranks by when it was queued or
  last named by a new card, and a retry keeps its rank. When the 64 newest pending images hold none it can claim, the
  round fetches from at most 64 more in due-time order, as before. A fetch given back for a reason that is not the
  image's (a policy read, a budget, a deadline, Images' quota, a storage put) now waits past its 5-minute hold one more
  hold, doubled at each further claim of the image up to 256 holds, but never past two holds before the image's day
  ends (or the refund, when later); a claim the round did not start is
  due again at once, as before. A pending image is now dropped a day after the last new card that named it, not a day
  after it was first queued. Newer images given back at every claim can delay an older one by a bounded number of rounds
  where fetching oldest first would have fetched it sooner. A pending image row whose stored values are past their
  bounds (written outside the Store's own writers) is dropped instead of stopping every image round, once no claim of it
  is held.
- A follow accepted through `POST /api/v1/follow_requests/:id/authorize`, by unlocking the account, or by a remote
  account's `Accept` now counts from its acceptance, as Mastodon's does: the `for_not_followers` notification policy
  applies its choice (filter or drop) to a follower accepted less than three days ago even when the request is older,
  the admin measures `instance_follows` and `instance_followers` and an annual report's followers date it by the
  acceptance, and a suspension's Updates reach, within their inbox bound, a followed account whose acceptance is recent
  when the job runs. Follows accepted before this version keep their request's time.
- For contributors: the Migration bench workflow no longer fails on wall time. It prints each step's time, each
  step's growth from a tenth of the benchmark's size to the full size, and the head/base ratio, and warns on an
  upgrade's median at scale 1 past 40 seconds, a step's median at scale 1 over 30 seconds, or a step whose growth
  class is inconclusive or a clear exceedance. A release that adds migrations
  is screened on Cloudflare instead: each step of its upgrade, on a benchmark Store at a tenth of the size, must stay
  within a CPU threshold before the release is tagged ([RELEASING.md](RELEASING.md)).

### Fixed

- An `Accept` or `Reject` of a local account's `Follow` that names the Follow by its id but not its follower reads at
  most two rows per local account and one more, however many follows the Store holds. With statistics taken while the
  Store was small, it could read every follow stored (20,010 rows where 7 suffice, in a Store grown by 20,000 follows).
- An `Accept` of a local account's `Follow` adds one to the account's `following_count` when it moves the follow from
  requested to following, reading one row, instead of recounting the account's follows and followers, which read every
  follower of the account. A redelivered `Accept` no longer rewrites the counts, and an imported account whose stored
  counts disagree with its follows is no longer corrected by an `Accept`; its follow limit reads the stored
  `followers_count` ([docs/threat-model.md](docs/threat-model.md), "Accepted risks").
- The sweep of expired retractions, run by every received activity and every inbound job round, reads at most 200
  rows (`2 · SWEEP_BATCH`), whatever the Store's statistics and however many retractions share an expiry: two for each
  of the at most 100 rows it deletes and, when fewer than 100 are expired, at most one for the final check that finds
  none left (at most 2n + 1 rows for n expired). With statistics taken while the table was small, it read every
  retraction, live ones included, of each actor whose row it deleted: over 20,000 rows for each received activity once
  one actor held 20,000 (#1793). It deletes the same rows as before. No migration.
- `kopje-admin media-rebuild` no longer leaves an image's recorded preview size or blurhash out of step with its served
  preview after two calls overlap (a call whose lease ended while a write was still pending). The preview it writes
  now carries its size and, when one was computed, its blurhash. Once every write has landed, the next run that
  reaches the row and finds them disagreeing with the row records the preview's size, and its blurhash where it carries
  one, without re-encoding or charging; where it carries none, the row keeps the blurhash it had. Previews written
  before this version, by an upload, or by an earlier version during the deploy are skipped as before.
- The media sweep claims each upload it selects before deleting its files, and nothing lifts the claim. A selected
  upload can no longer be attached to a post, an edit, a scheduled post or a profile image, linked as another upload's
  thumbnail, or completed, even if the Store's clock reads earlier during the deletion or a cancelled scheduled post
  held the upload. A failed sweep keeps its claim, and a later one finishes it. Writes already under way when the
  sweep selects are not stopped ([docs/threat-model.md](docs/threat-model.md), MEDIA-2).
- An emoji upload's decision to start writing its files counts from the Worker's own clock reading before the
  reservation, as a media upload's does, so a Store clock off the Worker's no longer moves it. The Store's completion
  deadline is unchanged.
- The Store tells an emoji's upload reservation from an ordinary image upload's: emoji completion and cleanup act only
  on an emoji reservation, and the media upload operations refuse one. During the deploy, adding an emoji may answer
  409 whether or not it completed; list the emoji with `kopje-admin emoji` before adding it again. A new attempt
  charges the Images budget again.
- A new local account, the setup's admin or an invited identity's, counts as active from the UTC day it is made in
  `/api/v2/instance`'s `usage.users.active_month` and NodeInfo's `activeMonth` and `activeHalfyear`, as Mastodon counts
  the sign-up's login. Earlier it counted only from its first authenticated request. An account made before this
  version without such a request still counts from its next recorded activity (a request answered 400 or above, or
  one made while a dump holds the Store, is not recorded).
- A public or unlisted post that an inbox refuses as too large (413), such as Misskey's for activities over 64 KiB, is
  sent again in the same attempt with the post given by its id, which the server fetches. Followers-only and direct
  posts are still refused. Deliveries given up with 413 before the upgrade can be sent again with
  `kopje-admin deliveries retry` ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Delivery bodies).
- Posts, schedules and content edits that would exceed the delivery size limit now return 422 with the text-length
  error. Oversized scheduled publications and quote-policy changes still proceed
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Posting).
- An `Accept` of a local quote whose stamp is longer than 4,096 bytes is ignored, and the quote stays pending
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Quote approvals).
- An inbound `Follow` or `Block` whose id is longer than 4,096 JSON-escaped bytes is ignored: no follow, request,
  block, answer or retraction is recorded for it, where Kopje stored an id of any length and named it in its answers
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Inbound Follow and Block ids).
- A `Follow` or `Block` under a new id compares the edge's stored id with it, counts it against the retraction cap and
  records it as retracted in the Store's SQL, so an imported id that is not valid UTF-8 is recorded as its stored bytes
  rather than as its decoded spelling, and a stored id longer than 4,096 bytes is read into the Worker only to classify
  it. A `Block` that ends a follow whose imported id would make its `Reject` larger than the 1 MiB inbox body is
  ignored, with nothing written, where its `Reject` was written or the activity failed.
- An instance domain block's rule reads at most seven suffixes of a host or an account's key, however many labels it
  has: the walk starts at the key's last eight labels, the most a block can name, where it stepped through every label
  of a long key, up to 1,012 rows per key. A remote server could choose such a name for itself and make every read
  that judges its accounts' availability (timelines, notifications, suggestions, trends, deliveries), its media, its
  inbox or its fetches read rows in proportion to its length. Verdicts do not change for any key a writer stores.
- The profile directory (`GET /api/v1/directory`) and account search (`GET /api/v1/accounts/search`, and
  `GET /api/v2/search` for accounts) leave out accounts that have moved, as Mastodon does. The directory leaves out any
  account whose move is stored, and moved accounts no longer take a place on its pages, so a page that moved accounts
  filled now lists the accounts behind them. A signed-in viewer whose own blocks, mutes and domain blocks fill a page's
  window can now get a short or empty page where moved accounts used to pad it; a larger `limit` reaches the accounts
  behind ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile directory). Account search still lists a
  moved account by its exact address (`user@domain`, `@user@domain` or `acct:user@domain`), at its rank on whichever
  page that falls, and `resolve=true` and a lookup by URL still answer it. The link timeline
  (`GET /api/v1/timelines/link`) reads a move as the account shows it: posts by an account whose stored move names no
  account Kopje shows as `moved` (only an import stores one) are now listed.
- The admin measure `instance_media_attachments` (`POST /api/v1/admin/measures`) counts the bytes Kopje's cache holds
  for the domain's accounts' attachment files and thumbnails, with its English `human_value` and a sum for each day,
  where it always answered `0`. A domain past 20,000 accounts and cached files, or past 10,000 visited domains with
  `include_subdomains`, answers 422 instead of `0`, and a cached file whose stored ledger Kopje could not have written
  answers 422 `stored values not readable`. A dated request whose UTC instants give no day now answers the total of
  `instance_accounts`, `instance_follows`, `instance_followers` and `instance_reports` with `data` `[]` even when a
  stored time is unreadable, instead of 422.
- The hashtags of a profile's Featured tab (`/@user/featured`) link to the account's posts with the hashtag
  (`/@user/tagged/:name`), as the featured hashtags on Mastodon's account timeline do. The link names the hashtag by its
  stored name, as the API's featured tag `url` does, where Mastodon's web app uses the display name.
- `/@user/tagged/:name` serves a name that is not a hashtag name, as Mastodon does, where it answered 404: the
  account's posts with the hashtag the name normalizes to, or an empty list when there are none (`a-b` lists the posts
  with `#ab`). So the featured tag `url` of a stored name that is not a hashtag name, such as `__`, the name stored for
  `_` U+0301 `_`, now opens, and the Featured tab links every featured hashtag. A name of more than 1,000 UTF-16 code
  units still answers 404, and one Rails reads as blank lists no posts
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Public pages"). A name that normalizes to nothing
  (`-`) reads no posts and answers an empty list with no next page, as Mastodon does: on that page, where it answered
  404, and as `tagged` of `GET /api/v1/accounts/:id/statuses`, where it walked the account's posts and returned one a
  restored hashtag of no name tagged.
- A featured hashtag whose stored name is `.` or `..`, which only an import holds, is left out of
  `GET /api/v1/featured_tags`, `GET /api/v1/accounts/:id/featured_tags`, the actor's `featuredTags` and the Featured
  tab: its `url` would name another page, since a URL reads that name as a dot segment. It takes none of the ten
  hashtags an account may feature or the Featured tab shows.
- `/tags/:name` serves a spelling whose normalized name is a hashtag name, as Mastodon finds a tag by its normalized
  name, where it answered 404 for one that is not a hashtag name itself: `/tags/a-b` opens `#ab`, `/tags/%23ab` too. A
  name that is not a hashtag name once normalized, such as `__` (stored for `_` U+0301 `_`), has a page while a public
  post carries it, and `/tags/_́_` names that page, which now opens; with no such post both answer 404.
  `/tags/cats.html` opens the page of `#cats`, as on Mastodon; any other name with a `.`, such as `cats.rss`, and a
  name of more than 1,000 UTF-16 code units, not counting a trailing `.html`, answer 404.
- Deleting or unfeaturing an imported featured hashtag whose stored name or spelling is too large for its activity no
  longer fails and leaves it featured. Its `Remove` names it by `name` alone when its stored name is `.`, `..` or past
  the bound of a hashtag name, which made an `href` naming another page or overflowing the Store; none is sent when its
  spelling is malformed or longer than any spelling an `Add` named, or when another featured hashtag of the account is
  stored under the same normalized name, so a follower keeps it.
- Authorizing a follow request through the API (`POST /api/v1/follow_requests/:id/authorize`) writes a `follow`
  notification from the new follower, pushed and streamed as any other, as Mastodon does. Unlocking the account still
  writes none.
- The cron no longer removes an app that no user has authorized a day after it registers, so a client that keeps its
  registration can sign in with it later, as on Mastodon. Such an app is removed only when a registration finds 500 of
  them stored, and then only as many as the new one needs: the oldest unused ones older than a day first, then the
  oldest older than an hour. A Store restored with more than 500 such apps (upgraded from a dump taken before migration
  0086, which leaves pending the apps that then held no user's code or token, or exported since) loses at most 500 of
  them a registration, and registration answers 429 until fewer than 500 remain. In such a Store a registration looks
  for unused apps only among the oldest 1,000 older than a day, so it can remove older apps holding app tokens before
  unused ones behind them.
- A local status's Note gives each attachment's `focalPoint` when a focus was set (`0,0` included), with the
  `focalPoint` term in its context, so other servers crop thumbnails around the focus. It also gives each attachment's
  `width`, `height` and `duration`, whatever its type, as Mastodon does. A dimension is given only as a whole number of
  pixels up to 100,000.
- A remote account's collections are read as soon as Kopje stores an account that asks for them, where an idle
  instance waited for the next cron round (up to five minutes): an account found by a resolving search or
  `/authorize_interaction`, a status's author or a Move's target fetched by the inbox, an account a post, a scheduled
  post or an edit mentions by its address (also when the post is then refused), the old holder of a handle another
  account took, and an author the quote verifications or the reply walks store. So is an owner's collection when its
  Remove of an item, or the cron's cleanup of a retired item, lists a local member. Likewise, a collection item's
  authorization is checked as soon as the check is queued (by a member's `Accept`, an owner's `Add` or `Update`, a
  feature request's collection, or a collection found by search or `/authorize_interaction`), and an item of a local
  collection whose check matches has its `Add` sent at once instead of at the next delivery cron.
- A remote attachment's declared `duration` is kept and shown in `meta.original`, and its declared width and height
  are kept each on its own and shown as a pair up to 100,000 pixels for video and audio (they were dropped past
  65,535), so posts from Kopje and Mastodon servers show their media's length and size
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Media).
- A remote post's collection tag or a report's object written with `https:` but no `//`
  (`https:kopje.example/collections/500000000000000001`) no longer names a local collection when it arrives, as Mastodon
  reads such an id. References stored before the upgrade remain until the post is edited or refetched with a newer
  version, and filed reports keep theirs. Search and post text already read such text as text.

## [0.9.0] - 2026-11-28

A minor release, published under the npm dist-tag `latest`. A remote account that has moved is shown as moved once a
background sync has resolved a new account Kopje did not know, and it can no longer be followed or suggested, nor take a
`Move`'s followers; while its move is being resolved, following it answers 503
([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts). A post can mention an account the instance has
not stored, and a domain block with `reject_media` withholds that domain's media from what the instance serves. It adds
two Store migrations. Upgrading is recommended.

### Instance changes

- Store schema: adds two migrations (0124, 0125), applied on the first request after the deploy. Until they are
  applied the Store refuses every request, and it stays readonly until they are verified
  ([docs/upgrade.md](docs/upgrade.md), "What the Store serves in each state"). A rollback to an earlier version needs
  the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative store defined in
  `test/bench/migration-cost.ts` the two took 15–16 ms together (median 15 ms) in three runs of the migration bench
  workflow on a GitHub-hosted runner, in workerd's local Durable Object SQLite. Migration `0124_reject_media_blocks`
  adds a partial index on `instance_domain_blocks` (the blocks with `reject_media`), built by one pass over that table;
  it rewrites no row and changes no trigger. Migration `0125_account_move_pending` adds `accounts.move_pending`, a
  column with a constant default, and two triggers; it reads and rewrites no row, and the column is in a dump.
- `wrangler.jsonc`: no change.

### Added

- A post, a scheduled post or an edit that names `@user@host` for an account the instance has not stored resolves the
  address and mentions the account, as Mastodon does: the account is linked, notified or delivered to, and
  `allowed_mentions` and the direct quote check count it (an omitted one now answers 422 `unexpected_accounts`). At most
  4 unknown addresses a request are resolved, only the address's own account is mentioned, and a scheduled post
  resolves its addresses when it is scheduled ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Posting). A
  failed resolution leaves the address as text and never fails the post.

### Changed

- A remote profile's `movedTo` is read literally: an absolute http(s) URI, or an array or object naming one. Relative,
  empty, `@id` and nested spellings no longer resolve, a context no longer renames the member, and a fragment is
  ignored for a stored account, so some stored moves change when the profile is next stored, and with them whether a
  `Move` to that profile moves its followers. The fetch of an account `movedTo` names that Kopje does not know yet
  is under Fixed.
- While a remote account's move is being resolved, following it answers 503 `Remote data could not be fetched`,
  `/authorize_interaction` says the account is still being checked, a held follow request to it waits, suggestions leave
  it out, and a `Move` to it keeps the followers; once the move is confirmed, following answers 403
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts).
- A video upload whose processing estimate does not fit the time left at its duration's rendition is encoded at the
  first lower rendition that fits (720p at 30 fps, then 480p at 30 fps) instead of being refused, and is refused only
  when none fits. A 1080p60 video of about 112 to 120 s is now taken at 720p, and 2160p HDR video up to about 91 s
  (30 fps) or 47 s (60 fps) instead of 69 s and 35 s on `/api/v1/media`
  ([docs/media-processor.md](docs/media-processor.md), "Estimated admission limits"). The time limits, the job budget
  and the cost bound are unchanged.
- Local image uploads, avatars, headers and video thumbnails take up to 33,177,600 pixels (7680×4320), Mastodon's
  limit since v4.2, and `/api/v1/instance` and `/api/v2/instance` advertise it as `image_matrix_limit`;
  `kopje-admin images-export` takes images up to the same limit. Remote media and link preview images keep 16,777,216.
  A `kopje-admin media-rebuild` call starts no new row after two minutes once it has handled one, and the command
  continues with the next call; it stops with exit 3 when three calls in a row make no progress.

### Fixed

- When a remote profile's `movedTo` names an account Kopje does not know yet, the background collection sync fetches
  that account, signed as the instance actor, unless it was stored meanwhile, and shows the move once the account's
  document and handle are confirmed and it has not moved too; a destination that is gone or cannot be confirmed shows
  no move.
- Following an account that has moved answers 403, as Mastodon does, also to change the options of an existing follow;
  a held follow request to it is not sent, and a `Move` keeps the followers of an account whose target has itself
  moved. Follow suggestions leave out accounts that have moved.
- A local avatar is cropped to 400×400 around its centre, a smaller one enlarged, and a header is scaled down to
  Mastodon's 750,000-pixel box in its aspect ratio, whether set through the API, the settings page or rebuilt by
  `kopje-admin media-rebuild`. An animation that Cloudflare Images returns in another type or shape is set as a still.
  A rebuilt animated avatar or header now shows its still as `avatar_static` or `header_static`. An avatar or header
  already stored keeps its files until the account sets a new one, which sends the new image to other servers, or
  `kopje-admin media-rebuild` rebuilds it.
- A profile, avatar or header saved on the settings page starts a delivery round once saved, as `update_credentials`
  does, so other servers no longer wait for the next scheduled run, up to five minutes later.
- `avatar` and `header` in `update_credentials` and `/api/v1/profile` take a base64 data URI (`data:<type>;base64,…`)
  in a JSON, form or multipart text value within the request's 1 MiB of text, decoded as Mastodon decodes it; any
  other non-empty text still answers 400.
- While a domain block with `reject_media` rules a remote account's domain, the API, the streaming API, push
  notifications, the public pages and the embed no longer show that account's media from its remote URLs, as Mastodon
  shows media it never downloaded: the default avatar and header, no custom emoji, and each attachment as `unknown`
  with `url` and `preview_url` on the instance's `/media_proxy/` paths, which answer 404, and `remote_url` kept, which
  the pages link to. It holds from the block's commit, cached copies included, and ends when the flag is turned off or
  the block deleted ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Media).
- A profile link to a page with inline SVG icons or a `<noscript>` before its `rel="me"` links, such as a GitHub
  profile, is verified, as Mastodon verifies it. Collection of rel=me links now resumes after an `<svg>` of plain
  shapes (with an optional `<title>` or `<desc>`) and after a `<noscript>` of plain images, iframes, links and text;
  any other `<svg>` or `<noscript>`, a `<select>` and a `<math>` still stop it, and a rel=me link inside a
  `<template>` is not collected (the field verification entries of
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md)). When a rel=me link comes after a `<table>`, the first
  rel=me link is no longer followed for a redirect to the profile, since Mastodon may follow another; such a page
  verifies by a direct link back only. A check left unverified because links were skipped logs
  `kopje.field_links.rel_me_skipped` with the page's host ([docs/observability.md](docs/observability.md)).

## [0.8.0] - 2026-11-27

A minor release, published under the npm dist-tag `latest`. An instance can now take video and audio uploads and show
stills of remote videos, through the media processor, an optional container the operator adds to the instance
([docs/media-processor.md](docs/media-processor.md)); without it nothing changes, and both budgets default to 0. A remote
video that comes without a preview is playable in clients such as Elk. It adds three Store migrations. Upgrading is
recommended.

### Instance changes

- Store schema: adds three migrations (0121, 0122, 0123), applied on the first request after the deploy. Until they are
  applied the Store refuses every request, and it stays readonly until it is verified
  ([docs/upgrade.md](docs/upgrade.md), "What the Store serves in each state"). A rollback to an earlier version needs
  the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative store defined in
  `test/bench/migration-cost.ts` the three took 8,073–8,360 ms together (median 8,354 ms) in three runs of the migration
  bench workflow on a GitHub-hosted runner, in workerd's local Durable Object SQLite, including the Store-wide
  foreign-key check that 0121 and 0123 require. Migration `0121_media_processing` creates
  two empty tables with their indexes (`media_processing`, the state of a video or audio upload while the media
  processor works on it, and `media_av_slots`, the processor's capacity) and reads no existing row; it creates a table
  that references `media_attachments`, so the upgrade checks every reference of the Store. Neither table is in a dump.
  Migration `0122_remote_media_stills` creates the empty table `remote_media_stills` (the stills of cached remote
  videos) with its index, adds two nullable columns to `remote_media` (`still_key`, `still_blurhash`) and recreates that
  table's two bound triggers over them; it rewrites no row, and the new table is not in a dump. Migration
  `0123_media_thumbnails` adds a nullable column `thumbnail_of` to `media_attachments` (the video or audio upload whose
  custom thumbnail an image upload is), two partial indexes (each built by one pass over the table) and three
  triggers; it rewrites no existing row, and the column is in a dump. It adds a unique key to an existing table, so the
  upgrade checks every reference of the Store.
- `wrangler.jsonc`: no change. The compatibility date (`2026-10-11`), the compatibility flags and the bindings are
  unchanged; the template gains a commented, optional block for the media processor (below).

### Added

- The media processor: the package ships the media processor's container (`container/`, a
  pinned ffmpeg build and a small server with fixed operations), the `MediaProcessor` Durable Object that runs it, and
  `kopje-admin media-processor probe`, which runs the activation probe of `normalize@standard-4` or of
  `still@standard-1` (a still of the packaged clip, its PNG and Images) and records its verdict for the deployed
  version. The instance template gains a
  commented, optional block that adds it (`deploy/README.md`, "Video and audio"); without the block nothing changes.
  An instance that adds it must also export `MediaProcessor` from `src/index.ts`
  (`export { default, MediaProcessor, Store } from "kopje"`), or `wrangler deploy` fails; the
  template's file does. Its `v2-media-processor` migration is permanent: to turn the processor off, remove only the
  `"containers"` entry.
- The media processor's side of video and audio uploads
  ([docs/media-processor.md](docs/media-processor.md)): with the binding and `MEDIA_UPLOAD_MONTHLY_JOBS` above 0, the
  cron runs the activation probe of `normalize@standard-4` for the deployed version, redispatches uploads whose start
  was lost, and once an hour removes inputs under `incoming/` more than a day old that no upload holds. An upload's
  work runs in its own Durable Object with a cleanup alarm armed before it starts; its output is written only after
  Kopje's verifier passes it and the container's stop is confirmed, and a video's still costs
  `TRANSFORMS_PER_POSTER` (2) Images transformations. The detailed health report (`/admin/health`) gains a
  `mediaProcessor` check (`disabled`, `provisioned`, `ready` or `degraded`), read from the Store without starting a
  container. `kopje-admin media-processor probe` is refused in maintenance and while the Store is read-only.
- Video and audio uploads take a custom `thumbnail` image, on upload and on `PUT /api/v1/media/:id`; it is the
  attachment's preview, is sent to followers as the `Document`'s `icon`, and is backed up and rebuilt with the upload;
  a replaced one's original is kept 31 days so a restore brings it back.
- Local media URLs serve the processor's video (`full.mp4`) and audio (`full.mp3`) as cached remote media is served:
  HEAD, one byte range with 206, an unsatisfiable one with 416, several with the whole file, and 304 to a matching
  `If-None-Match`, so players can seek. Image URLs answer as before.
- The backup copies an original larger than 16 MiB by streaming it through age into a multipart upload, so originals
  up to 64 MiB (video and audio files) are backed up without being held in memory; each invocation now also aborts
  stray multipart uploads under `media/`. The bucket's lifecycle rule that aborts incomplete multipart uploads
  ([docs/backup.md](docs/backup.md), "Storage") now covers these copies too.
- `kopje-admin media-rebuild` rebuilds video and audio rows after a restore: their file is copied from the original
  after the output check, and a video's still is made by the media processor when its block is added, or its preview
  is cleared to the plain poster (counted as `fallback`). The new `--stills` option gives stills to videos without one
  later. A still costs one job of the new `MEDIA_UPLOAD_MONTHLY_JOBS` budget (default 0: none) and three Images
  transformations ([docs/backup.md](docs/backup.md), "Restore").
- Remote videos and gifvs without a preview of their own can show a still frame made by the media processor, turned
  on by `MEDIA_STILL_MONTHLY_JOBS` (default 0) with the processor's block
  ([docs/media-processor.md](docs/media-processor.md), "Remote stills"): the cron probes `still@standard-1` and claims
  at most one still a tick, each spending one job of that budget and up to two Images transformations (and one metadata
  call) that `IMAGES_MONTHLY_TRANSFORMS` does not count (keep the Images ceilings plus twice the budget within the
  account's allowance, [docs/setup.md](docs/setup.md)). Only videos cached after it is turned on get one; until then,
  and when none can be made, the plain poster stays. The health report's `mediaProcessor` check covers the profiles both
  budgets need: the worst state of them, each profile's under `profiles`, and `stills` with the month's spent jobs and
  budget, so a positive stills budget with no verdict for the version is `provisioned` even while
  `MEDIA_UPLOAD_MONTHLY_JOBS` is 0 (`lastProbe: "never"` before the first probe, `"unavailable"` once one reached no
  verdict); a positive budget without the binding is `disabled` with `reason: "binding"`. An invalid
  `MEDIA_STILL_MONTHLY_JOBS` (not a whole number of 0 or more) is a configuration error, as for the other budgets, even
  without the processor's block. `kopje-admin media-processor probe` records the verdict of `still@standard-1` as for
  `normalize@standard-4`, whatever the budgets, and a profile probed within its cooldown prints `cooldown` and exits 1.
- Video and audio uploads on `/api/v1/media` and `/api/v2/media`, once the media processor is added, its probe of
  `normalize@standard-4` passed and `MEDIA_UPLOAD_MONTHLY_JOBS` is above 0
  ([docs/media-processor.md](docs/media-processor.md), "Uploads"). The file, at most 90 MiB, is streamed into R2 while
  the request is read and re-encoded to an MP4 or an MP3; each queued upload spends one job of the budget.
  `/api/v2/media` answers 202 at once; `/api/v1/media` waits up to `V1_TIME_MS` (8 minutes) and then answers
  with a 503. Two uploads processing at once make a third answer 503. A request whose first file is video or audio
  refuses a second file with 422 ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). Without the processor
  nothing changes.

### Changed

- Answers that present statuses stop at 7,815,168 bytes of JSON (`STATUS_ANSWER_BYTES`), 560 KiB short of 8 MiB instead
  of 536 KiB, to keep the Store's heap model within its spare once a cached remote video's still, or a local video's
  custom thumbnail, is read with its attachment; a page that reaches it ends one whole item earlier at most, and its
  `Link` (or offset, or `more`) continues after it.
- While video and audio uploads are active, `/api/v1/instance` and `/api/v2/instance` advertise their types and
  `video_size_limit` (94,371,840), `video_frame_rate_limit` (120) and `video_matrix_limit` (8,294,400) in
  `configuration.media_attachments`; otherwise they advertise images only, as before.
- An image upload's deadline is judged when the Store commits the upload, by the Store's clock, so time the request
  spends in transit counts: an upload completed just before its deadline by the Worker's clock may be refused with 422
  "Validation failed: The upload expired".
- An owned upload marked processed but without a URL, a shape migration 0048 could leave, is no longer shown, edited
  or attached: `GET`, `PUT` and `DELETE /api/v1/media/:id` answer 404 for it, and a post that attaches it is refused
  with 422.
- A video or audio attachment's `meta.original` shows its frame rate (Mastodon's string, such as `"30/1"`), duration
  and bitrate where they are stored, as Mastodon's does, and a local video or audio `Document` that other servers
  receive carries its width, height and ISO 8601 duration. Images show and federate as before.
- A post, an edit or a scheduled post whose media are a new set refuses a video or audio file beside other media, and
  a video or audio upload still processing or failed with `not_ready`, as Mastodon does. An edit that keeps its
  status's media, and a scheduled status already held, are published as before, so a status the cutover converted
  with a video among images stays editable ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)).
- `GET`, `PUT` and `DELETE /api/v1/media/:id` answer a video or audio upload in each processing state as Mastodon
  does: 206 with its URLs and `meta` null while it is processing, 422 `Error processing thumbnail for uploaded media`
  once it failed, and DELETE dooms it in either. An upload's own answers and a scheduled status show a video without a
  still with `/assets/video-poster.png`, as statuses do.

### Fixed

- After a point-in-time restore, a result of the remote media cache's validation that reached the Store late (after a
  later batch had confirmed the same files and the walk had ended) could still count failed checks against a cached
  file confirmed present and, at the third, delete it to be fetched again. Such a result now changes nothing.
- A post sent while the sweep was deleting an expired upload could still attach it and keep a broken attachment, when
  the posting Worker's clock was behind the sweep's. The Store now decides on its own clock both whether an upload can
  be attached and whether the sweep can take it.
- Cached remote media answers 304 to a matching `If-None-Match` whatever its `Range`, as RFC 9110 orders them; an
  unsatisfiable range answered 416.
- A video or gifv from another server that comes without a preview image is playable in clients such as Elk: its
  `preview_url` was the video file itself, which a client fetched whole as an image poster and could not show. It is
  now `/assets/video-poster.png`, a plain dark image (Kopje cannot take a frame from a video), and an audio file without
  artwork shows `null`, as in Mastodon; edit history applies the same to versions recorded before
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Media").

## [0.7.0] - 2026-11-20

A minor release, published under the npm dist-tag `latest`. Uploading an image that carries EXIF or XMP, such as a
macOS screenshot, works again: `POST /api/v1/media` answered 500 "Error processing uploaded media" because Cloudflare
Images kept the metadata in its PNG output. A post can also tag collections, and Mastodon shows the tag. It adds one
Store migration. Upgrading is recommended.

### Instance changes

- Store schema: adds one migration (0120), applied on the first request after the deploy. Until it is applied the
  Store refuses every request, and it stays readonly until it is verified ([docs/upgrade.md](docs/upgrade.md), "What
  the Store serves in each state"). A rollback to an earlier version needs the point-in-time restore described in
  [docs/upgrade.md](docs/upgrade.md). On the representative store defined in `test/bench/migration-cost.ts` it took
  8,258–8,381 ms (median 8,345 ms) in three runs of the migration bench workflow on a GitHub-hosted runner, in
  workerd's local Durable Object SQLite, including the Store-wide foreign-key check that its new table requires.
- `wrangler.jsonc`: no change. The compatibility date (`2026-10-11`), the compatibility flags and the bindings are
  unchanged.

### Added

- A post that links a collection presents it in `tagged_collections` to those who may see it, and its ActivityPub
  `Note` names the collection in `tag`, so Mastodon shows it too; a link to a remote collection's web page tags it when
  Kopje stores that collection under that address; a remote post's collection tag is shown when Kopje already stores
  that collection as it stores the post, or a newer version of the post that still tags it. At most 4 collections are
  tagged per post, and the first 100 posts to tag a collection keep the tag
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Collections"). Migration `0120_tagged_collections`: a
  new table with its index and four triggers, and an index of `collections` built over its rows, reading no other row;
  as it creates a table, the upgrade checks every reference of the Store (the migration bench's upgrade from 0093 takes
  18,333 ms with this file and 18,469 ms without it, medians of three runs: the difference is within run-to-run
  noise).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.

### Changed

- Answers that present statuses (the timelines and status lists, a context, quotes, statuses by id, search with
  statuses, trending statuses, notifications, grouped notifications, notification requests, conversations, admin
  reports and annual reports) stop at 7,839,744 bytes of JSON, 536 KiB short of 8 MiB, so that the Store's heap holds a
  page of posts each tagging four collections at their bounds; a page that reaches it ends at a whole item and its
  `Link` (or offset, or `more`) continues after it, and realistic content does not reach it. No Store migration and no
  `wrangler.jsonc` change.

### Fixed

- A PNG image that carries EXIF or XMP, such as a macOS screenshot, can be uploaded again. Cloudflare Images documents
  that PNG output has no metadata, but it keeps a PNG's EXIF block when the block holds more than the orientation (a
  macOS screenshot's does) and its XMP `iTXt` chunk, with or without a resize, so the check that served images carry
  none refused the upload and `POST /api/v1/media` answered 500 "Error processing uploaded media". Kopje now strips
  the metadata from Images' PNG and WebP output, for uploads, profile images, custom emoji and link card images, and
  checks it after; Images still reads the whole upload, so its EXIF orientation applies.
- An image that its EXIF turns (Orientation 5 to 8, as a phone photo taken upright) and whose long edge is past 3,840
  pixels is served at full size, turned. Kopje asked Images for a box from the unturned size, and Images turns the
  image before it resizes, so a 4,000 × 1,000 image came out at 240 × 960. The box is now a square that bounds the
  long edge whichever way the image turns, for uploads and for link card images.
- An animated WebP whose frame holds a chunk beside its image data (EXIF, XMP or an unknown chunk, which the format
  allows there) is stored without it: the strip of Images' output and of cached remote images drops it and rewrites the
  frame's size, where an upload answered 500 and a remote image was not cached.
- PNG colour signalling is no longer counted as metadata: an image's `cICP`, `mDCV` and `cLLI` chunks (a colour space
  such as Display P3, and HDR levels), at their specified lengths of 4, 24 and 8 bytes, are kept in cached remote
  images, and one of another length is dropped. Uploads are unchanged: Cloudflare Images converts a PNG to sRGB and
  writes neither `iCCP` nor `cICP`, so an upload is served in sRGB.

## [0.6.0] - 2026-11-19

A minor release, published under the npm dist-tag `latest`. `kopje-admin` works again: since Cloudflare Access began
leaving the `sub` claim out of a service token's JWT in November 2026, `/admin` refused the admin CLI's token and every
call answered 403. Kopje now follows the client API of Mastodon 4.7.5, where it followed 4.5.11, and adds collections,
annual reports and Mastodon 4.6's and 4.7's profile, notification and federation changes; the breaking ones are marked
under Changed. It adds 27 Store migrations, and an instance must add a CPU limit to its `wrangler.jsonc` before it
upgrades. Upgrading is recommended.

### Instance changes

- `wrangler.jsonc`: add `"limits": { "cpu_ms": 60000 }` at the top level of the instance's `wrangler.jsonc`, as the
  template now has it, on the pull request that updates `kopje` and before you merge it. Without it this release's
  upgrade can need more than the platform's default 30 seconds of CPU and stop part way, and until an attempt finishes
  the Store refuses every request. If the upgrade was deployed without the line, add it and deploy again: the upgrade
  resumes ([docs/upgrade.md](docs/upgrade.md)). The limit needs Workers Paid, which Kopje already requires. The
  compatibility date (`2026-10-11`), the compatibility flags and the bindings are unchanged.
- Store schema: adds 27 migrations (0093 through 0119), applied on the first request after the deploy. Until they are
  applied the Store refuses every request, reads and sign-ins included, and the inbox spools; it stays readonly until
  they are verified ([docs/upgrade.md](docs/upgrade.md), "What the Store serves in each state"). A rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative
  store defined in `test/bench/migration-cost.ts` they took 17,693–18,319 ms (median 17,829 ms) together in three runs
  of the migration bench workflow on a GitHub-hosted runner, in workerd's local Durable Object SQLite, including the
  Store-wide foreign-key check that the tables they create require.
- `kopje-admin`: with 0.5.2 or an earlier version every call answers 403 "this service token is not the admin CLI
  token", so the `kopje-admin health` check before merging ([docs/upgrade.md](docs/upgrade.md)) cannot run. Run it
  after the deploy and write down `lastBookmark`, the bookmark a rollback across this upgrade restores. The service
  token and the CLI's environment variables stay as they are.
- Cloudflare Access: the `/admin` application must admit only the admin's email and the admin CLI's service token, as
  the policies setup creates do. Remove any client certificate (mTLS) rule from it: the Worker tells the CLI's token
  from a certificate only by the claims Access sends (AUTH-5 in [docs/threat-model.md](docs/threat-model.md)).
- Reload any settings page left open across the upgrade, or across a rollback past it: one loaded before saves its
  ticked boxes as unticked ([docs/upgrade.md](docs/upgrade.md), Rolling back).
- Unavailable delivery hosts are counted from the upgrade on: stop a host already gone with
  `kopje-admin hosts stop <host>`.
- The annual reports campaign runs from December 10 to 31 (UTC) unless it is turned off with
  `kopje-admin instance wrapstodon=false`.

### Added

- A stamp's revocation, the approval of a local account's quote and
  `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke` notify the quoting post's mentions, boosters and quoters
  as an edit does, as Mastodon does. No Store migration and no `wrangler.jsonc` change.
- Search with `resolve=true` and the interaction page follow a URL whose page is HTML to the ActivityPub document its
  `Link` header names, or else the page's `<link rel="alternate">`, as Mastodon does
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Search). No Store migration and no `wrangler.jsonc`
  change.
- A local post's ActivityPub Note lists its link card as a `Link` attachment once the card is fetched, as Mastodon 4.7
  does. No Store migration and no `wrangler.jsonc` change.
- Annual reports (Wrapstodon), following Mastodon 4.7.5's. From December 10 to 31 (UTC), a user can generate the
  year's report with `POST /api/v1/annual_reports/:id/generate`, which makes it within the request and answers `{}`;
  `state`, the list, a year's report and `read` answer as Mastodon's, and `/api/v2/instance` has the campaign's year in
  `wrapstodon`. An account whose year holds more than 200,000 statuses, 200,000 hashtag uses or 8 MiB of hashtag names,
  or that has more than 200,000 followers, gets no report (`state` answers `ineligible`). The operator switches the
  campaign off with `kopje-admin instance wrapstodon=false`. Reports have no share page
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), MD-9 and "Annual reports"). Migration
  `0093_annual_reports`: an empty table, its index and two triggers on `instance_settings`, and it deletes a
  `wrapstodon` setting row other than `true` or `false`; as it creates a table, the upgrade checks every reference of
  the Store (7,003 ms for this file in one local run of the migration bench, at a load average of 3 to 10).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- Link cards carry `missing_attribution` for a signed-in viewer, as Mastodon 4.6 does: `true` when the linked page names
  the viewer's account as `fediverse:creator` and none of its attribution domains covers the page, in statuses (their
  streams included) and trend links. A creator naming the instance by another spelling or an alias names no account
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Link previews"). Migration `0098_card_attribution`: a
  column of `status_cards` and its two triggers, reading no row; as the triggers name `main.statuses`, the upgrade
  checks every reference of the Store (the migration bench's upgrade from `0093_annual_reports` takes 15,089 ms with
  this file and 14,870 ms without it, medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store
  migration, so the release is at least a minor version, and rolling back past it needs a point-in-time restore.
- `GET /api/v1/donation_campaigns` answers 204 to a signed-in user, as Mastodon does with no donation campaign
  source, and 422 to a request without a user. `POST /api/v1/accounts/:account_id/email_subscriptions` answers 404, as
  Mastodon does with e-mail subscriptions off. Both had no route.
- Kopje reads an actor's FEP-521a `assertionMethod` keys (Ed25519 and RSA) and verifies RFC 9421 signatures by Ed25519
  keys, as Mastodon 4.7 does, a key replaced under the same id included. No Store migration and no `wrangler.jsonc`
  change.
- The notification policy has Mastodon 4.6's bot condition: `for_bots` in `/api/v2/notifications/policy` and
  `filter_bots` in `/api/v1/notifications/policy`, accept by default. It matches a sender whose actor type is
  `Application` or `Service` that the user does not follow. Migration `0095_notification_policy_bots` adds the column
  with its default, which decides every stored policy as before; the upgrade checks no reference (34 ms for this file
  in one local run of the migration bench, at a load average of 14 to 24). `wrangler.jsonc`: unchanged. This adds a
  Store migration, so the release is at least a minor version, and rolling back past it needs a point-in-time restore.
- Notification reads take `supported_types[]` (`GET /api/v1/notifications`, `/api/v1/notifications/:id`,
  `/api/v2/notifications`, `/api/v2/notifications/:group_key`), as in Mastodon 4.6: an `admin.report` or
  `moderation_warning` whose type the client does not list carries `fallback`, a title and a summary linking to the
  instance's front page ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). No Store migration and no
  `wrangler.jsonc` change.
- Web Push subscriptions keep the `added_to_collection` and `collection_update` alerts of Mastodon 4.6. No Store
  migration and no `wrangler.jsonc` change.
- An account whose handle another account has taken shows `invalid_handle: true`, its id as `username` and
  `<id>@handle.invalid` as `acct`, in accounts and mentions, as Mastodon 4.7 does; lookup finds it by that address.
- A `Create`, `Update`, `Delete` or `Undo` naming a known status by an http(s) `atomUri` under another id is matched to
  it, as Mastodon does: an `Update` edits it, replies waiting on the other id are linked to it, and a boost, pin or
  quote request of it acts on that status; one naming another author's status is refused. Local actors declare their
  handle in `webfinger` (FEP-2c59), as Mastodon 4.6 does, in their actor documents and profile `Update`s. No Store
  migration and no `wrangler.jsonc` change.
- `GET /api/v1/accounts/:id/statuses` takes `exclude_direct`, leaving out direct posts, as Mastodon 4.7.5 does. Its
  `Link` keeps the parameter, where Mastodon's drops it
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). No Store migration and no `wrangler.jsonc` change.
- `/api/v2/instance` lists the account limits Kopje enforces (display name, note, featured hashtags, pinned posts,
  profile fields and their name and value lengths) and a description of the default thumbnail, and
  `GET /api/v1/custom_emojis` shows `featured: false` beside each `category`, as Mastodon 4.7.5 does. No Store
  migration and no `wrangler.jsonc` change.
- WebFinger answers, the instance actor's included, carry FEP-3b86's `Object` intent,
  `https://<domain>/authorize_interaction?uri={object}`, after the subscribe template, as Mastodon 4.6 and later do, so
  a server whose web client looks for it sends a person here to open a post or an account. Mastodon's `Create` intent
  is not advertised: Kopje has no web compose page ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  WebFinger). No Store migration and no `wrangler.jsonc` change.
- A remote post's FEP-8967 `Link` attachment is the link its card is fetched from, as Mastodon 4.7 reads it; the
  content's links are used only without one. An attachment with an empty `href` is now read as media. No Store
  migration and no `wrangler.jsonc` change.
- Accounts show `avatar_description`, `header_description`, `show_featured`, `show_media` and `show_media_replies`,
  and grouped notifications' partial accounts `avatar_description`, as Mastodon 4.6. `update_credentials` and the
  settings page set the descriptions, up to 150 characters, which `/api/v2/instance` advertises. Migration
  `0097_profile_descriptions` adds the five columns with their defaults and two triggers that bound them; the upgrade
  checks no reference (17 ms for this file in one local run of the migration bench, at a load average of 4 to 7).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling back
  past it needs a point-in-time restore.
- A signed-in read of a remote public or unlisted status's context fetches its replies collection in the background, as
  Mastodon 4.7.5 does, and answers with `Mastodon-Async-Refresh` while that runs, a header the API exposes to browser
  clients; `GET /api/v1_alpha/async_refreshes/:id` reports the refresh. A refresh reads at most 200 statuses and 100
  collection documents (Mastodon: 1,000 and 500), from 5 minutes after the status was published and at most every 15
  minutes, and at most 16 run at once ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Replies
  collections"). The replies it fetches notify as other fetched statuses do, only when published within the last 6
  hours. A refresh applies the edits of the statuses it fetches that Kopje already holds, the refreshed one included,
  and removes a public or unlisted reply whose address answers 404 (not the refreshed status itself), as Mastodon does.
  It also fetches the stored public replies of remote authors that a status's collection does not list, examining 200
  a status a refresh and going on there at the next; what a refresh had no room for (stored replies, the rest of a
  collection) is fetched first at the thread's next refreshes, oldest first, and a refresh reaches replies at most 199
  levels below the status whose context it reads. Migration `0099_reply_walks`: two empty tables and their indexes,
  kept out of dumps; as it creates a table, the upgrade checks every reference of the Store (the migration bench's
  upgrade from `0093_annual_reports` takes 10,877 ms with this file and 10,633 ms without it, medians of three runs).
  Migration `0106_reply_walk_debts`: two more empty tables and their indexes, kept out of dumps, and columns of the
  walk tables with their defaults; as it creates a table, the upgrade checks every reference of the Store (the
  migration bench's upgrade from `0093_annual_reports` takes 12,048 ms with this file and 12,260 ms without it, medians
  of three runs). `wrangler.jsonc`: unchanged. This adds Store migrations, so the release is at least a minor version,
  and rolling back past them needs a point-in-time restore.
- The local actor publishes its image descriptions as the icon's and image's `summary`, and its display settings as
  `showFeatured`, `showMedia` and `showRepliesInMedia` with their context terms, a suspended actor's settings too, as
  Mastodon 4.6 does; a description changed while its image exists sends an `Update` of the actor. No Store migration
  and no `wrangler.jsonc` change.
- `GET`, `PATCH` and `PUT /api/v1/profile` serve Mastodon 4.6's profile API, which also sets the display settings
  (`show_featured`, `show_media`, `show_media_replies`). An update takes what `update_credentials` takes but `source`,
  avatar and header files included, and answers the Profile. No Store migration and no `wrangler.jsonc` change.
- Remote accounts' image descriptions (up to 150 characters) and display settings are read from their actors, as
  Mastodon 4.7 reads them ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile credentials); an
  account stored earlier shows them once its actor is stored again. No Store migration and no `wrangler.jsonc` change.
- A public or unlisted remote status Kopje stores from a delivery or a user's request has the replies on its own server
  that its replies collection's first page lists fetched too, those Kopje already holds included (their edits applied
  and a 404 removing them, as a refresh does), as Mastodon 4.7.5 does on `Create`: at most 5 a status and 20 a thread,
  reading at most 10 collection documents. Statuses Kopje stores while fetching replies, quotes or pinned statuses start
  no such fetch ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Replies collections"). No Store migration
  and no `wrangler.jsonc` change.
- Changing a post's quote policy, through `PUT /api/v1/statuses/:id` or `/interaction_policy`, sends `status.update`
  to the streaming clients that show it, as Mastodon does: through `/interaction_policy`, not to an account that only
  a mention of it shows it to. No Store migration and no `wrangler.jsonc` change.
- A change of a quote's state (verified, rejected, approved or revoked) sends `status.update` for the quoting post to
  the streaming clients that show it ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Streaming); for a
  quote accepted by its `QuoteRequest`, as Mastodon, not to an account that only a mention of it shows it to.
  Migration `0102_quote_state_stream`: one trigger, made without reading or writing a row (the migration bench's
  upgrade from `0093_annual_reports` takes 18,491 ms with this file and 18,702 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- Collections: an account can feature up to 25 accounts in up to 10 collections (`/api/v1/collections`,
  `/api/v1/accounts/:id/collections`, `/api/v1/accounts/:id/in_collections`, also under `/api/v1_alpha` with a
  `Deprecation` header), with the `read:collections` and `write:collections` scopes, as Mastodon 4.6 serves them
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Collections").
  Reports take `collection_ids[]` (forwarded in the `Flag` after the statuses, and read from an inbound one), roles
  present `collection_limit`, search with `resolve=true` finds a local collection by its URL, and each local collection
  has a public page at its `url`. Migration `0103_collections`: two new tables and a column of `reports`, reading no
  row; as it creates tables, the upgrade checks every reference of the Store (the migration bench's upgrade from
  `0093_annual_reports` takes 16,319 ms with this file and 16,404 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- Accounts present `feature_approval` (who may feature them in a collection, and the answer to the viewer), and members
  are notified `added_to_collection` and `collection_update`, each with its collection, its fallback and its Web Push
  title ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Collections" and "Notification fallbacks").
  Migration `0107_collection_notifications`: two columns of `notifications` with their partial indexes and triggers,
  reading no row, and its natural key rebuilt over every notification (the migration bench's upgrade from
  `0093_annual_reports` takes 15,501 ms with this file and 11,720 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling back
  past it needs a point-in-time restore.
- Collections federate as FEP-7aa9 `FeaturedCollection`s: the actor's `featuredCollections` and `canFeature`, each
  local collection's documents (also served at its `url` to an ActivityPub client), and `Add`, `Remove` and `Update`
  to followers and members ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Collections"); the `Remove`s
  a block records reach the owner's followers through a job after the block, as Mastodon's do. Migration
  `0108_collection_jobs`: three new tables, reading no row; as it creates tables, the upgrade checks every reference
  of the Store (the migration bench's upgrade from `0093_annual_reports` takes 15,542 ms with this file and 15,304 ms
  without it, medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at
  least a minor version, and rolling back past it needs a point-in-time restore.
- Deliveries to a host that failed on 7 different days are given up until it comes back, as Mastodon marks an
  unavailable domain; `kopje-admin hosts` lists, stops and restarts hosts (#1728). Only a failure the host caused
  counts (no address or only non-public ones, a retryable answer, a network error, a timeout of the whole POST), each
  UTC day once; a delivery that succeeds, an activity received from an actor whose inbox is on the host, or
  `kopje-admin hosts restart` makes it available again. While a host is unavailable, its deliveries but `Follow`s are
  given up `host unavailable` (listed by `kopje-admin deliveries`, retried with `kopje-admin deliveries retry`), its
  queued ones 100 each delivery round; at most 10,000 hosts are kept, and a failing one is forgotten after 30 idle days
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Unavailable delivery hosts"). Migration
  `0112_delivery_hosts`: an empty table with two indexes and a trigger, and an index of `deliveries` built over its
  rows; as it creates a table, the upgrade checks every reference of the Store (the migration bench's upgrade from
  `0093_annual_reports` takes 16,114 ms with this file and 16,184 ms without it). Hosts are counted from the upgrade
  on: stop one already gone with `kopje-admin hosts stop <host>`. `wrangler.jsonc`: unchanged. This adds a Store
  migration, so the release is at least a minor version, and rolling back past it needs a point-in-time restore.
- Remote accounts' collections are read and shown, with members whose authorization is verified: a remote account's
  sync reads its FEP-7aa9 `featuredCollections` (at most 2 pages, 10 embedded collections of 25 embedded members), and
  background rounds check each member's `FeatureAuthorization` on its own server, at most 250 checks a UTC day for one
  owner's collections; the owner's `Add`, `Remove` and `Update` (with or without an `id`, as Mastodon sends them) keep
  them current, and a member's `Delete` of its authorization, sent by the member or relayed by the owner with the
  member's signature, revokes its membership; search with `resolve=true` finds one by its URL, and an inbound report
  attaches the remote collections it names ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Collections"). Migration `0113_featured_collection_syncs`: a column of `collection_syncs`, reading only the pending
  syncs, and a new table; as it creates a table, the upgrade checks every reference of the Store (the migration bench's
  upgrade from `0093_annual_reports` takes 22,046 ms with this file and 22,003 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling back
  past it needs a point-in-time restore.
- A remote status shows the favourites and boosts counts its server gives as `likes` and `shares` `totalItems`, as
  Mastodon does, in the API, streaming and the public pages, read on its `Create` and every `Update` (a refetch and a
  poll's refresh included), clamped to 0 to 100,000,000 and moved with each favourite and boost; without one, the
  favourites and boosts Kopje stores of it, as before. Trends still rank by those (#1749). A status stored before the
  upgrade shows its own counts until its server's next `Update` of it or a refetch. An import refuses an untrusted count
  outside the bound. Migration `0114_untrusted_counts`: two columns and four triggers on `statuses`, no row read or
  rewritten; the upgrade checks no reference (the migration bench's upgrade from `0093_annual_reports` takes 17,153 ms
  with this file and 17,086 ms without it, medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store
  migration, so the release is at least a minor version, and rolling back past it needs a point-in-time restore.
- Remote accounts can be featured: Kopje reads their `canFeature`, asks with a `FeatureRequest` and shows them once
  they accept; their `Accept`, their `Reject` and their `Delete` of the authorization keep the membership current
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Collections"). Migration `0115_feature_policies`: a
  column of `accounts` and its two triggers, reading no row; the upgrade checks no reference. `wrangler.jsonc`:
  unchanged. This adds a Store migration, so the release is at least a minor version, and rolling back past it needs a
  point-in-time restore.
- Remote servers can feature local accounts, which accept or refuse by their discoverability and follow settings; an
  accepted membership lasts until the account revokes it or blocks the owner, or the collection or either account is
  removed, and others see it while the owner lists it ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Collections"). Kopje now keeps up to 50 of a remote account's collections, where it kept 10: a read no longer
  deletes one that holds a local member, and a feature request may name a new one. Migration
  `0118_feature_grant_guard`: two triggers, on `collection_items` and `collections`, that refuse a delete of a local
  member's accepted membership without the evidence that ends it, reading and rewriting no row. Migration
  `0119_answer_retractions`: an index of the outbound activities that are unsuperseded retractions, so that the
  lookup of a membership's latest answer reads one row, rewriting no row (building it reads every outbound activity
  once). The upgrades check no reference. `wrangler.jsonc`: unchanged. This adds Store migrations, so the release is at
  least a minor version, and rolling back past them needs a point-in-time restore.

### Changed

- Breaking: the query and a urlencoded or multipart body are each read in Rack order, as Mastodon reads them
  (#1734), also by `/oauth/authorize` and `/authorize_interaction`: a name sent as two kinds (`limit=1&limit[]=2`)
  answers 400, a later plain name replaces what an earlier one sent under it (`limit[]=2&limit=1` reads 1), a name
  without `=` is nil, an array's objects keep the boundaries Rails gives them, a POST body without a `Content-Type` is
  read as a urlencoded form, the query and a urlencoded body are refused past Rack's limits (4,096 fields, 4 MiB) and
  a multipart body at its 4,096th part or 128th file, and each, like a JSON body, past 10,000 parameter paths
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Request parameters"). No Store migration and no
  `wrangler.jsonc` change.
- `wrangler.jsonc`: add `"limits": { "cpu_ms": 60000 }` to the instance's config, as the template now has it
  ([docs/upgrade.md](docs/upgrade.md)). A request, a Queue batch and a Store invocation may then use up to 60 seconds
  of CPU instead of the platform's default 30. The Store applies and verifies a release's migrations in one
  invocation, and on the migration bench's store this release's together take more than two thirds of 30 seconds, the
  margin the bench keeps. Without the line, an upgrade that needs more than 30 seconds stops part way, and until an
  attempt finishes the Store refuses every request, reads and sign-ins included, while migrations remain unapplied,
  and stays readonly once they are applied but not yet verified, each attempt checking every reference of the Store
  again. The migration bench's budget is now 40 seconds, two thirds of the new limit (RELEASING.md). Setting the limit
  costs nothing by itself. No Store migration.
- A remote account's profile URL is chosen from its actor's `url` as Mastodon 4.7.5 chooses it, before its host is
  checked: one candidate (a string, an array's first string, or the first `Link` whose `mimeType` is blank or
  `text/html`), kept only when it is on the actor id's host, whatever its scheme and port, and no later one once it is
  refused; an actor whose `url` Fedify could not parse is no longer refused (#1734). A remote account without a
  profile URL now shows its actor id as its `url`, in accounts, mentions, announcements and notification fallbacks,
  where Kopje showed `/@username` on the actor's origin, as Mastodon does; a stored URL is replaced at the actor's
  next update. A remote post's link card skips a link to the profile of any account the post mentions, however many
  mentions a converted or imported post keeps, as Mastodon does
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Link previews"). Migration `0111_account_urls`: a
  partial index of remote accounts by their stored url, rewriting no row (the migration bench's upgrade from
  `0093_annual_reports` takes 16,681 ms with this file and 16,582 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- The streaming API closes a connection with 1013 before an event or an error reply would take it past its output
  allowance over the connection's life (`socketBytes`, 5 MiB, each frame counted with the runtime's overhead), or take
  all connections together past the instance's (`instanceBytes`, 16 MiB); while the instance's is full, new connections
  are refused (503), so it holds 212 fresh connections, fewer as output is held, and the limit of 256 connections is
  reached only if the allowance allows. Mastodon's clients reconnect; the web client waits longer after each close while
  the page stays open and shows edits and deletions made while it was away only after a reload
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Streaming output). After this upgrade, while a
  connection of the previous release remains, nothing is streamed and new connections are refused (503); those
  connections are closed (1011). No Store migration and no `wrangler.jsonc` change.
- The streaming API skips an event whose encoded payload passes 254 KiB (was 512 KiB), so that its largest frame and
  the frame's terminating byte fit a 256 KiB block. Now skipped beside text, a poll and profiles at their limits: a
  post and its quote with eight descriptions of 10,000 emoji, a post with four of U+0001, and the boost of a post with
  four of emoji; also a moderation warning whose account's fields and texts are at their limits, and an announcement
  near its largest. A skipped event is logged with its kind and shows on the next REST read (timelines,
  notifications, conversations, announcements) ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  Streaming). No Store migration and no `wrangler.jsonc` change.
- A remote actor's members are read only by their literal spelling, as Mastodon reads them: a name or bio given only
  as a language map (`nameMap`, `summaryMap`) is no longer read, so such an account shows an empty display name and
  bio, and a `movedTo` or `alsoKnownAs` spelled as a compact or full IRI no longer names a move. No Store migration and
  no `wrangler.jsonc` change.
- Breaking: a remote account's handle is taken only once WebFinger confirms it, as Mastodon 4.7 does: the handle an
  actor claims is its `webfinger` (FEP-2c59), else its `preferredUsername` at its host, and WebFinger at that address
  must name the actor, following one other subject at most. A new actor whose handle cannot be confirmed is not stored
  (an inbox activity from it answers 503 while the confirmation may still pass); a stored account whose new handle
  cannot be confirmed keeps its old one, and the rest of its document is stored. One remote account holds an address:
  when another confirms it, the old holder shows an invalid handle until it is refreshed, which Kopje asks for at most
  once a day per account ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts). A new actor costs one
  or two WebFinger requests. Migration `0096_remote_handles`: accounts that shared an address keep their rows, all but
  the oldest of each address show an invalid handle until refreshed, and a refresh is asked for each of them (the
  cutover's conversion does the same, and `verify-conversion` checks the requests); the address index becomes UNIQUE,
  and as it recreates an index, the upgrade checks every reference of the Store (for this file in local runs of the
  migration bench, each started at a load average below 5: 8,891 ms as seeded, and 11,846 to 12,436 ms in three runs
  with one remote account in ten sharing the address of another). `wrangler.jsonc`: unchanged. This adds a Store
  migration, so the release is at least a minor version, and rolling back past it needs a point-in-time restore.
- A sync of a remote account's pinned posts fetches every listed post Kopje already holds too, as Mastodon does,
  applying the account's own edits and removing a public or unlisted post whose address answers 404 (it leaves its
  parent's reply count at once, and no retraction is kept, so the post is stored again if it arrives later)
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Retractions and edits of remote statuses"). A sync still
  fetches at most 20 posts and makes at most 552 requests. Migration `0101_pin_refresh` adds a column of
  `collection_pins_pending` with its default, reading every row for its CHECK; the upgrade checks no reference (the
  migration bench's upgrade from `0093_annual_reports` takes 11,333 ms with this file and 11,149 ms without it, medians
  of three runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version,
  and rolling back past it needs a point-in-time restore.
- Kopje follows the client API of Mastodon v4.7.5, its reference release, where it followed v4.5.11
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). The differences from v4.7.5 are listed there or tracked
  by issues. What `/api/v1/instance` and `/api/v2/instance` advertise follows the features Kopje serves, since clients
  switch features on by it (below). No Store migration and no `wrangler.jsonc` change.
- `/api/v2/instance` advertises `api_versions.mastodon` 11, where it advertised 7, and both instance endpoints
  `version` 4.6.1, the first release to advertise 11, where they said 4.5.0. From 8 and 9 the official Android app
  reads `/api/v1/profile` and its display settings, the iOS app writes those settings, and Phanpy edits the avatar and
  header descriptions there. From 10 clients show collections: the official Android and iOS apps, Ice Cubes and Phanpy
  list an account's collections, a remote account's included, the Android app and Phanpy open them and let a member
  revoke its item, Ice Cubes and Phanpy take the two collection notification types, and Phanpy finds a collection by
  its URL. From 11 Tuba edits the profile's display settings through `/api/v1/profile`. Statuses carry no
  `tagged_collections` ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "What Kopje follows" and
  "Collections"). No Store migration and no `wrangler.jsonc` change.
- `GET /api/v1/annual_reports/:id` takes a token with `read:accounts`, as Mastodon 4.7.5 does; it asked for
  `write:accounts`.
- A mention that a remote server tags but leaves out of the status's audience (Mastodon 4.6 and later do so for
  accounts they limit) notifies its local account, under the notification policy's limited accounts condition:
  filtered by default unless the account follows the author. Such a mention was never notified. A mention an edit adds
  is notified as an ordinary one, whether or not the edit addresses the account. No Store migration and no
  `wrangler.jsonc` change.
- A remote status Kopje fetches (a search result, a boost's original, a pinned or a quoted status) notifies its
  mentioned local accounts and the author's subscribers when it was published within six hours of arriving, as
  Mastodon's real-time window does; such a status notified no one. A status that arrives again later notifies no one
  again. No Store migration and no `wrangler.jsonc` change.
- An edit notifies every mentioned local account, and the local author of a status it quotes with approval, that has
  no notification of the mention or quote, as Mastodon does: one whose notification the policy dropped, or that was
  dismissed or cleared, is notified again. A remote edit notifies only when it changes the text, content warning,
  media or poll (a new mention included), or, without a new version, when it changes its quote's approval stamp; a
  local edit whenever it is accepted, a change of the quote policy alone through `PUT /api/v1/statuses/:id` included,
  which now also notifies the status's boosters and quoters (the `/interaction_policy` endpoint notifies no one). No
  Store migration and no `wrangler.jsonc` change.
- Inbound RFC 9421 signatures must cover the method, the target URI and, with a body, the content digest, as Mastodon
  4.7 requires (`@method`, `@target-uri` and `content-digest` in `Signature-Input`, each without parameters). A
  request whose signature covers less is refused with 401, as one whose signature does not verify; draft-cavage
  signatures are unchanged. No Store migration and no `wrangler.jsonc` change.
- A delivery or a signed fetch answered 400 or 401 is sent once more at once with an RFC 9421 signature by the same
  key, following Mastodon 4.7's retry with an RFC 9421 signature, and the second answer decides it; a delivery answered
  400 was given up at once before. Web Push is not retried. No Store migration and no `wrangler.jsonc` change.
- The admin API refuses every caller other than the OAuth admin with 403 `{"error":"Forbidden"}` first, as Mastodon
  4.7.5 does: no token, an unknown or app token, or another account's token, whatever its scopes or expiry, before any
  token check (401), lookup (404) or parameter error (400, 422), where such a caller was answered those or 403 "This
  action is not allowed"; a suspended user's token is still answered 403 "Your login is currently disabled" first.
  `GET /api/v1/admin/trends/{links,statuses,tags}` no longer answer such callers the public trends. To the OAuth
  admin, measures without `keys` answers 400, and `POST /api/v1/admin/retention` answers 400 without `start_at` or
  `end_at`, as Mastodon 4.7.5 does, and 422 for a date that is not ISO 8601, as measures does
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)); both answered `[]` before. No Store migration and no
  `wrangler.jsonc` change.
- Day ranges follow Mastodon 4.5.21. `GET /api/v1/instance/activity` counts 7 days a week, so the day before a week's
  start, which no week counted, is in the week before. `usage.users.active_month` of `/api/v2/instance` counts today
  and the 28 UTC days before it (29 days, where it counted 28). The admin measures' `previous_total` counts the period
  of the same number of days right before the requested one, by the dates written. The time of day no longer moves it,
  and it no longer overlaps the requested period's first day. No Store migration and no `wrangler.jsonc` change.
- A relayed `Delete` whose author proof is in no accepted form, does not verify, or names an author whose document is
  gone is answered 202 and changes nothing, as Mastodon drops it, instead of 401, which senders retried. It is logged
  as `kopje.inbox.refused` with status 202. No Store migration and no `wrangler.jsonc` change.
- Any other activity another server relays (a forwarded reply or edit, or an account's `Delete`), which Kopje does not
  apply, is answered 202 once the relaying server's signature is established, as Mastodon answers it, instead of 401,
  which senders retried for days. It is logged as `kopje.inbox.refused` with status 202. A relay whose signer does not
  own its key is still answered 401.
- At most ten entries each of an actor's `publicKey` and `assertionMethod` are read, as Mastodon reads them, and an
  entry that wraps others (a nested array, a `@list` or a `@set`) is skipped, as Mastodon reads no key from it. No Store
  migration and no `wrangler.jsonc` change.
- An attribution domain (`attribution_domains[]`) longer than 1,020 UTF-8 bytes is refused as not a valid domain
  name. CredentialAccount's `source.attribution_domains` and the actor show at most 100 domains of at most 1,020 bytes,
  and none for a list past 102,302 bytes: domains or lists past these bounds, those saved before this release
  included, stay stored and are hidden ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). No Store
  migration and no `wrangler.jsonc` change.
- A remote account whose deletion has started answers 404 to `GET /api/v1/accounts/:id`, to every
  `/api/v1/accounts/:id/...` route and to lookup, and is left out of `GET /api/v1/accounts` and of relationships, with
  or without `with_suspended`, as Mastodon 4.7 does; it was shown redacted. This breaks clients that read deleting
  accounts. An actor whose own URI answers 410, without a redirect, is deleted as by its `Delete`; a 404 deletes
  nothing. A search by a URL that is a stored actor's id fetches it as that actor, without a probe. No Store migration
  and no `wrangler.jsonc` change.
- A display name may have 40 characters, as in Mastodon 4.6; it had 30. The settings page's fields accept astral
  characters up to the server's limits. No Store migration and no `wrangler.jsonc` change.
- A media description may have 10,000 characters on upload, media update and status edit, and
  `configuration.media_attachments.description_limit` is 10000, as in Mastodon 4.6 (`mastodon#39306`); the limit was
  1,500. A post and its quote with long descriptions of emoji or of control characters such as U+0001 pass the
  streaming API's 254 KiB event limit, and other long descriptions do beside formatted text that expands as it is
  sent (links, profile fields, poll choices); such an event is not streamed and shows on the next refresh
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). No Store migration and no `wrangler.jsonc` change.
- Featured-hashtag suggestions (`GET /api/v1/featured_tags/suggestions`) count the posts of the last year only,
  leave deleted posts and boosts out and suggest a hashtag used more than once, as Mastodon 4.7.5 does. No Store
  migration and no `wrangler.jsonc` change.
- A post may carry a poll and media together, on posting, editing and scheduling, as Mastodon 4.6 allows
  (`mastodon#39203`); Kopje answered 422 `Cannot attach more than 4 files`. Its `Question` carries the attachments. No
  Store migration and no `wrangler.jsonc` change.
- A post with a blank text and a content warning, quoting nothing, takes the warning as its text, with no warning and
  marked sensitive, as Mastodon does; Kopje answered 422 `Text can't be blank` without media and kept the warning over
  a blank text with media. A scheduled one is converted when it is scheduled. An edit with a blank text, of a status
  that quotes nothing, takes the warning sent as its text and keeps the status's warning, as Mastodon does; an earlier
  post with a blank text and a warning is converted so on its next such edit. A post's length counts the warning and
  the text as one string, as Mastodon does (a combining mark that starts the text no longer counts apart), a blank
  text's length is counted after the conversion, and blank means what Mastodon's `blank?` means (U+0085 is blank,
  U+FEFF is not). No Store migration and no `wrangler.jsonc` change.
- A hashtag in a post starts at the beginning of the text or after whitespace (a no-break space included) and may be
  written `＃`, as Mastodon 4.7.5 reads it: `(#tag)` and `text.#tag` are no longer hashtags. Posts already stored keep
  their hashtags until edited.
- `GET /api/v1/admin/reports` reads `resolved` and `unresolved` as booleans, as Mastodon 4.7.5 does: both true lists
  every report, `resolved` alone the resolved ones, otherwise the unresolved ones. `resolved=false` now lists the
  unresolved reports; it listed the resolved ones. No Store migration and no `wrangler.jsonc` change.
- An `Accept` or `Reject` of a quote request is matched by the request's id only, as Mastodon 4.7 does; one that
  embeds a request under another id changes nothing.
- A suspended user's token is refused with 403 "Your login is currently disabled" before its expiry is judged, as
  Mastodon does, on every API route but `GET /api/v1/instance`, `/api/v2/instance`, `/api/v1/instance/rules`,
  `/api/v1/instance/peers` and `/api/v1/instance/extended_description`, which read no token, as Mastodon reads no user
  there: also when it has expired, where 401 was answered, and on the other routes that need no token, where it was
  ignored (app registration, custom emoji, oEmbed, the public account routes, peer search and the instance's activity,
  languages, translation languages, privacy policy and terms of service), until the suspension's cleanup deletes the
  token. Any other token on those routes is still ignored; streaming still answers with 401. No Store migration and no
  `wrangler.jsonc` change.
- Remote posts, bios and profile fields keep the `lang` attributes of their HTML, a heading's on the bold paragraph it
  becomes, as Mastodon 4.6 does (`mastodon#39114`). Posts and bios stored earlier show them after their next update; a
  post whose HTML has them counts that update as an edit once. A line break with attributes ends a line for filters,
  as one without does. No Store migration and no `wrangler.jsonc` change.
- A remote quote's verification notifies the quoting post's mentions, boosters and quoters as Mastodon does: when a
  same-version `Update`'s or a retried verification changes the quote's state, and no longer when an `Update` brings a
  pending quote's stamp, before it is verified. Every `Update` that names the same quote verifies a pending or accepted
  quote again ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Quote verification). Migration
  `0104_quote_broadcast` adds a column of `quotes` with its default, reading every row for its CHECK; the upgrade
  checks no reference (the migration bench's upgrade from `0093_annual_reports` takes 12,349 ms with this file and
  11,736 ms without it, medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the
  release is at least a minor version, and rolling back past it needs a point-in-time restore.
- A media description holds at most 40,000 bytes as well as 10,000 characters; an import refuses a longer one, and the
  upgrade cuts a stored one (only an imported row of malformed UTF-8 or a BLOB holds one). The API, ActivityPub and
  filters show at most a description's first 10,000 code points once decoded. Migration
  `0105_media_description_bytes` rewrites such descriptions and makes the media bound triggers again; the upgrade
  checks no reference (the migration bench's upgrade from `0093_annual_reports` takes 12,204 ms with this file and
  12,545 ms without it, medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the
  release is at least a minor version, and rolling back past it needs a point-in-time restore.
- The hashtag page and the followers and following pages always carry `noindex`, as Mastodon's do, and so do the
  handoff pages and every page, 404 and 410 at a URL where Mastodon serves its web app: a post's Boosts, Favourites and
  Quotes tabs, the `/@username@domain` spelling and the pages under a stored username with a dot
  ([docs/web-pages.md](docs/web-pages.md), "Robots"). No Store migration and no `wrangler.jsonc` change.
- The Store isolate's memory at rest drops by about 6 MB: the Worker bundle holds no character above U+00FF, so V8
  keeps its source one byte a character instead of two. No Store migration and no `wrangler.jsonc` change.
- An inbound activity that carries a Linked Data signature is ignored (answered 202) unless its JSON-LD contexts keep
  the meanings Mastodon reads it by (no redefined ActivityStreams or Mastodon property, no alias of one or of a keyword,
  no `@base`, `@vocab` or other keyword, only preloaded contexts that keep them) and its properties are plain names (no
  `@id`, `@type`, `@value`, nested `@context`, or IRI as a key)
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Reading inbound activities), and logged once as
  `kopje.inbox.refused` with reason `ld-context`. It is ignored too where it holds anything Mastodon (3.5 to 4.7.5) and
  Fedify 2.4.5 do not write: a key with a control character or a line break, a key that starts with `@` but is no
  JSON-LD keyword, a context URL named twice, an inline context definition neither writes for that name (Misskey's
  LD-signed relay deliveries among them), a type other than a plain term (ASCII letters, digits, `_` and `-`) or an
  absolute IRI (`as:Follow` among them), or a proof other than an object, or an array of at most four, of a context and
  names given strings; such a `Reject`, `Undo`, `Block` or `Delete` leaves what Mastodon's ends, as the deviations page
  lists. Mastodon's and Fedify's bodies, Kopje's own and older Mastodon's `Update(Person)` with its olm extension among
  them, pass. The type of one that passes, and its embedded object's, given as an absolute IRI are read as the name
  Mastodon's compaction gives them only in a body of a closed shape whose compaction Kopje can show succeeds, and as
  given in any other (Mastodon reads a body its JSON-LD limits or processing refuse as received; one it compacts outside
  that shape applies less, as the deviations page lists): such a `Reject`, `Undo`, `Block` or `Delete` now ends the
  follow or the status Mastodon's ends, and such a `Like` favourites, where Kopje refused them or read them as naming
  nothing. A name, as a member or as a type, is read only where Mastodon's compaction writes it so (where the body's
  contexts give it the meaning `full_context` does, or neither defines it, a typed node's members as its type's own
  context makes them mean), and of its values only those the compaction writes under it: a `QuoteRequest`, a hashtag, an
  emoji, a profile field, `sensitive`, a quote and the other extension names a body's context leaves undefined or
  defines otherwise are no longer read, as Mastodon reads none of them, so such a `QuoteRequest` no longer approves a
  quote; a `quote` given as `true` no longer makes a Note's other quote a non-legacy one, nor does a poll's `closed`
  given as an object close it; a `sensitive` the context defines otherwise (another type, or a list) marks the status
  wherever Mastodon may, given an empty array or a `0` too. A body Mastodon reads as received (past its JSON-LD limits,
  or with a data-integrity proof that keeps something once JSON-LD expands it, which Kopje tells by expanding the proof
  with jsonld.js and the preloaded contexts, within Mastodon's 1,000 values and 32 contexts, types and keys whose
  definition carries a context, counted in every node and for each value, and only where each key of the proof that
  starts with `@` is one a node holds and none has a line shaped like a keyword) is read as received, so a proof that
  expands to nothing (a null value, or a `@language` beside a null member or beside a keyword of contexts such as
  `@version`) no longer has such a `QuoteRequest` read as received. An
  LD-signed activity with a node whose `type` and `@type` together give two types or more one of which is not a string
  or is shaped like a keyword on a line, or a type beside `@set`, on which Mastodon's job raises and applies nothing, is
  ignored. No Store migration and no `wrangler.jsonc` change.
- Apply LD-signed Reject, Undo, Block and Delete activities whose actor is a one-element array, whose object follows a
  member the compaction shortens, or whose object is given as {"@id": ...}, as Mastodon does (#1717). Each is applied
  only where Kopje shows Mastodon's compaction of it succeeds, and none is applied when another server relays it, nor a
  Delete typed by its plain name whose object is an array, which Mastodon's inbox refuses, nor one whose id, type,
  actor or object, or its embedded activity's, Kopje does not read as Mastodon reads it where the compaction's patch
  stops ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Reading inbound activities"). No Store migration
  and no `wrangler.jsonc` change.
- Apply LD-signed retractions typed with IRIs in more of the bodies Mastodon compacts (#1717). Each further form is one
  Mastodon's JSON-LD library and jsonld.js compact alike ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Reading inbound activities"). No Store migration and no `wrangler.jsonc` change.
- Every domain check reads a host without any of its trailing dots, in the Worker as in SQL: an instance domain block
  of `example.com` covers a fetch, an inbox, an actor and a delivery on `example.com..`, and an actor whose id is there
  claims its handle at `example.com`, where Mastodon drops a single trailing dot
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Remote suspension and instance domain blocks") (#1734).
  The cutover converts such an actor's domain the same way, and `verify-conversion` expects it. Actor ids, inboxes and
  stored handles keep their spelling: a Store converted before keeps the domains it holds until a refresh confirms
  each account ([docs/cutover.md](docs/cutover.md), Verification). No Store migration and no `wrangler.jsonc` change.
- A scheduled status holds at most four media, imports included: an import refuses a fifth, and the upgrade detaches
  any past the first four (attachable again for a day; only a restored row holds more). Migration
  `0109_scheduled_media_cap`: the detach and two triggers on `media_attachments`; the upgrade checks no reference (the
  migration bench's upgrade from `0093_annual_reports` takes 16,422 ms with this file and 15,572 ms without it,
  medians of three runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor
  version, and rolling back past it needs a point-in-time restore.
- An import refuses scheduled-status parameters that hold a NUL or are not text. Migration `0110_scheduled_params`:
  two triggers on `scheduled_statuses`, no row read or rewritten; the upgrade checks no reference (the migration
  bench's upgrade from `0093_annual_reports` takes 16,590 ms with this file and 16,878 ms without it, medians of three
  runs). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and
  rolling back past it needs a point-in-time restore.
- A follower's or poll voter's inbox is read for a delivery, a retraction staged in steps included, only when it is
  text of 1 to 4,096 UTF-8 bytes without NUL, judged in the Store before the Worker reads it, as a block's collection
  `Remove`s read followers; the recipients behind each shared inbox are recorded as before (#1733). An inbox outside
  it, which only an import or a restored dump holds, gets no new activity for followers or voters
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Delivery recipients"). No Store migration and no
  `wrangler.jsonc` change.

- [docs/mastodon-deviations.md](docs/mastodon-deviations.md) lists the remaining differences from Mastodon 4.7.5 in
  cursors and other request parameter edge cases, Web Push subscriptions and titles, the `next` link of v1
  notifications and the timelines, a remote status's `url` and a media `focus` (#1734, #1759, #1766). No Store
  migration and no `wrangler.jsonc` change.

### Fixed

- `/admin` accepts the admin CLI's service token again. Since November 2026 Cloudflare Access leaves the `sub` claim
  out of a service token's JWT, where Cloudflare documents an empty `sub`, and every `kopje-admin` call answered 403
  "this service token is not the admin CLI token". A token without email is the admin CLI's when its `common_name` is
  the configured client ID and its `sub` is empty or absent; one with a non-empty `sub` (a person, an mTLS client
  certificate) stays refused (AUTH-5 in [docs/threat-model.md](docs/threat-model.md)). No Store migration and no
  `wrangler.jsonc` change.
- A remote post's quote policy is read as Mastodon reads it. When it names the public collection under more than one
  spelling (`as:Public`, `Public`, the full IRI), only the first spelling found counts as public and any other is an
  unsupported entry, so `quote_approval` lists `unsupported_policy` too, where Kopje read every spelling as public
  (#1772); and every entry is read, where Kopje read the first 32 of each list and missed a public spelling or a
  collection listed after them (#1774). A post stored earlier keeps its policy until its next `Update`. No Store
  migration and no `wrangler.jsonc` change.
- A remote attachment's `focalPoint` is read where Mastodon reads one, each coordinate as an upload's `focus` is, by
  `parseFloat` and clamped to −1 to 1 (a string such as `"0.5,-0.25"`, a list of numeric strings or `null`, a list of
  one, a coordinate past −1 to 1), where Kopje read only a list of two numbers from −1 to 1 and anything else as no
  focus, and a post stored earlier keeps its focus until its next `Update` or a refetch of a newer version (#1777;
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Media"). No Store migration and no `wrangler.jsonc`
  change.
- An account note or a marker's `last_read_id` that starts with a NUL answers 422, refused before it is written; it
  failed the Store's length check with a 500 (#1767; [docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Request parameters"). No Store migration and no `wrangler.jsonc` change.
- An `Add` or `Remove` without an `id`, as Mastodon sends those of featured hashtags and pinned posts, is applied as
  one with an `id` is, under the same rules (its target, and the caps on a remote account's pins and featured hashtags:
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Remote collections"); it was refused. No Store
  migration and no `wrangler.jsonc` change.
- An `Undo` of a `Follow`, a `Block` or a `Like` ends what that activity's `object` names, as Mastodon's does: the
  sender's follow or block of the local account it names, whatever the undone activity's id, so the unfollow or
  unblock of a relationship stored without one (as the cutover carries some over) now applies, and its queued Accept
  is withdrawn; and nothing, with no retraction recorded, when that `object` is not a single IRI (an array, null, a
  missing one) or, for a `Follow` or `Block`, names no local account, where Kopje ended what the undone id named
  (#1773). An `Undo` of a `Like` that names another status than the liked one keeps the favourite, and records the
  undone id only when that status is a local post, as Mastodon's does. An `Undo` whose undone activity's type is no
  single name (an array, as #1717 found in LD-signed ones) or one Kopje does not undo changes nothing; one without a
  type still ends what its id names. No Store migration and no `wrangler.jsonc` change.
- An `Undo` of an `Accept` of a local account's `Follow` turns that follow back into a request, as Mastodon's does but
  also at the follower's follow limit, where Mastodon's fails: the follow of the sender whose id the `Accept` names goes
  pending, leaves the follower's lists and endorsements, and is accepted again by a later `Accept`, where Kopje kept it
  accepted (#1775). Kopje does not send that `Follow` again. No Store migration and no `wrangler.jsonc` change.
- A remote actor's `manuallyApprovesFollowers`, `discoverable` and `indexable` are read by their literal spelling
  through Rails' boolean cast, as Mastodon does (#1747): an actor that writes `"false"`, `"0"` or `"off"` is no longer
  discoverable, where it was listed in the directory, suggestions, trends and the link timeline; `"true"`, `1` or `[]`
  lock or index the account, where only `true` did; an absent or null `discoverable` is false, where it was unknown
  (`null` in the API); and the three are read when the document's context does not define them. An empty string leaves
  the stored `locked` and `indexable` as they are and stores no `discoverable`, while the rest of the document is
  stored, where Mastodon's `NOT NULL` columns refuse the account; a float zero (`0.0`) is false
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Profile credentials"). A cutover converts a remote
  actor's three the same way, `indexable` included, and its check compares them. Accepted risk: an account stored
  earlier keeps the values it was read with until its actor document is stored again (a fetch, an Update, or a status
  fetched once the document is 24 hours old). No Store migration and no `wrangler.jsonc` change.
- Mastodon API parameters that Mastodon judges with Rails' `blank?` or `presence` are judged as Rails judges them: a
  value of Unicode white space alone, U+0085 included, is blank, and one holding U+FEFF is not, where JavaScript's white
  space (U+FEFF, not U+0085) decided. This covers a filter's title, keywords (a nested keyword's id and an all-blank
  entry included), `status_id` and contexts, each context stripped as Ruby strips it first; a list's title; a
  collection's name (a remote collection's too) and an item's `account_id`; a marker's `last_read_id`; a report's
  category and comment (a remote `Flag`'s too); the private note; `/api/v2/search`'s `q` (400) and `type`, and the
  account search's `q`; the admin accounts' filters and an account action's `type`, `report_id` and `warning_preset_id`;
  the domain of a user's and an admin's domain block; the peer search's `q`; an app's `client_name`; a post's
  `in_reply_to_id`, `quoted_status_id` and `quote_approval_policy`; the notifications' `account_id`; an account's
  statuses' `tagged`; a media `focus`; the `scope` of an authorization and of client credentials; a featured hashtag's
  `name`; and each `attribution_domains[]` entry. A search query, the admin search's `username`, `by_domain`,
  `display_name` and `email`, a featured hashtag's name and the account lookup's `acct` are stripped as Ruby strips them
  (NUL and ASCII white space only), an app's name is stored as sent rather than trimmed, and an admin search attribute
  that stripping leaves empty (`by_domain=%00`) stays a condition (#1734). No Store migration and no `wrangler.jsonc`
  change.
- A `limit` sent without a value (`?limit`, or a JSON null) takes the list's default, as Rails reads it as nil, and
  the page's `Link` carries no `limit`, as Mastodon's drops a nil one, so the next page takes the default too; an empty
  one (`?limit=`) keeps its answer (#1759). No Store migration and no `wrangler.jsonc` change.
- `GET /api/v1/accounts/search` without `q` answers `[]`, as Mastodon's nil query does, where it answered 400; a `q`
  sent as an array or a hash still answers 400, and `/api/v2/search` keeps its 400 (#1766). No Store migration and no
  `wrangler.jsonc` change.
- A Web Push subscription whose `endpoint`, `keys[p256dh]` or `keys[auth]` is blank to Rails (U+0085) answers 422
  `Validation failed: … can't be blank` (for the endpoint, `Endpoint can't be blank, Endpoint is invalid`), as
  Mastodon's validations do, where it answered `… is invalid`; an empty or absent one keeps its 400 (#1766). No Store
  migration and no `wrangler.jsonc` change.
- `GET`, `PUT` and `PATCH /api/v1/push/subscription` for a token with no subscription answer 404 `Not Found`, as
  Mastodon's do, where they answered `Record not found` (#1575). No Store migration and no `wrangler.jsonc` change.
- A remote status's `sensitive` is read as Mastodon casts it to its boolean column, so any value but `false`, `0`, null
  and Rails' false strings (`"0"`, `"f"`, `"F"`, `"false"`, `"FALSE"`, `"off"`, `"OFF"`) marks it, where only `true`
  did (`"true"`, `1` and `[true]` now mark it), and an empty string refuses it where Mastodon's `NOT NULL` column
  does: a `Create` stores nothing and an `Update` with a newer `updated` changes nothing, while one that names no newer
  version still updates the status's poll and quote (#1730). An unsigned `0.0` is read as `0`
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Reading inbound activities"). Statuses already stored
  keep their mark until their next update. A filter keyword's `whole_word`, a nested keyword's `_destroy` and v1's
  `irreversible` are read by the same cast, each false spelling in its own case only, so `"False"` and `"Off"` are true
  (a keyword sent `_destroy: "False"` is deleted), where any case of them was false. No Store migration and no
  `wrangler.jsonc` change.
- Remote JSON holding an unpaired surrogate escape in any string token, a key or a value, one a later duplicate key
  replaces included (an inbound activity, a fetched document, a WebFinger answer, a JSON-LD context, an oEmbed
  document or a page's JSON-LD script), is refused as JSON that does not parse. Mastodon refuses a lone high one on
  every path and a lone low one at the inbox (400, or 500 in a key), but reads a lone low one in a fetched document,
  WebFinger answer, oEmbed document or JSON-LD script, and applies an activity whose lone low one a later duplicate
  key replaces. An inbound activity (spool replay and the cutover rollback's drain included) and a JSON-LD context
  whose bytes are not UTF-8 are refused the same way, as Mastodon refuses them (except a context served as UTF-8 that
  holds them outside `@context`, which Mastodon reads), where they were read with U+FFFD in their place; a fetched
  document or WebFinger answer still reads them so (#1718; [docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Reading inbound activities", which also lists the inbox's 202 for a body that does not parse, where Mastodon
  answers 400). No Store migration and no `wrangler.jsonc` change.
- The cutover stores a remote account's domain without the port or trailing dots of its actor id's host, as Kopje
  stores one, and `verify-conversion` compares the domain. A Store converted before keeps such domains until a refresh
  confirms each account; the query in [docs/cutover.md](docs/cutover.md) (Verification) lists them (#1725). A remote
  actor id that is not an http or https URL, which the Worker never stores, now stops the conversion
  (`remote-actor-uri-not-http`). No Store migration and no `wrangler.jsonc` change.
- A remote actor whose member Kopje does not read from Fedify (an `icon`, `image` or collection spelled as a compact or
  full IRI, an unreadable `updated`, an odd `tag`, an invalid language map) is stored instead of refused, as Mastodon
  stores it, and so is one with an unreadable `published`, which Mastodon fails (#1709, #1710;
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md) lists the members that still refuse one). Its `published`
  is read as Mastodon's Rails casts it: a date alone is read, a day past the month's end rolls over, and a value it
  cannot read creates the account now. No Store migration and no `wrangler.jsonc` change.
- Request parameters are read as Rails' `params[name]` holds them: of repeated values the last, where the first was
  read before (`visibility=public&visibility=direct` posts a direct status, and an app registered with a repeated
  scalar `redirect_uris` gets only the last, where it got each), and the query's before the body's, so a query's blank
  `language=` beside a JSON body's `null` is a blank value, not none. Integer parameters are read so, as
  Ruby's `String#to_i` reads them (underscores, a `0d` prefix, ASCII whitespace only), a JSON number by Ruby's `to_i`
  of the number (`1e21` is 10^21 and `1e-7` is 0, where the string `"1e21"` is 1), a blank oEmbed `maxheight` or filter
  `expires_in` as Rails' `blank?` reads it (U+0085 is a space, U+FEFF is not), and a negative `limit` as its absolute
  value (#1729). A vote's choices are read by Ruby's `Integer()`, as Mastodon reads them: `0x1`, `0b1`, `0d1` and `0_1`
  are 1, a leading 0 is octal (`010` is 8), and a JSON number is truncated (`1.9` is 1), where only decimal digits were
  read before. A top-level key the query sends replaces the body's whole value under it, as Rails merges them: a query
  `poll[expires_in]` leaves none of a body's `poll`, its choices included, and a query `expires_in[]` drops a body's
  `expires_in`; a body's file parameter still wins over the query's. A `limit` of 0, or one that is not a number,
  answers no statuses and no `Link` on the home, list, public and hashtag timelines and no notifications on
  `/api/v1/notifications` and `/api/v2/notifications`, as Mastodon's do; the other lists paged by `max_id` read it as 1
  (Mastodon answers 500), where one that is not a number read as the default before
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Request parameters"). The settings page's checkboxes
  now send their hidden `false` first, so a settings page loaded before the upgrade, or before a rollback across it,
  saves its ticked boxes as unticked: reload an open settings page after either
  ([docs/upgrade.md](docs/upgrade.md), Rolling back). No Store migration and no `wrangler.jsonc` change.
- Search with `resolve=true` finds a local post by its page URL, a local account by its profile URL (one of its tabs
  included) and a stored remote account by its `/@user@domain` URL on this instance, as Mastodon's search does, when
  the viewer may see them. Search reads `limit` and `offset` as Mastodon's does: a negative `limit` or `offset` is
  refused with 400, `limit=0` answers nothing, and `offset` counts only with a `type`. A URL looked up with
  `resolve=true` is no longer also searched as text, and an address is resolved only when accounts are searched
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Search). No Store migration and no `wrangler.jsonc`
  change.
- A remote actor whose `endpoints` has an unexpected type or value is no longer refused, and its shared inbox is read
  as Mastodon reads it, and kept only when Kopje would send to the same URL as Mastodon
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts). A delivery queued to a shared inbox that
  answers 404, 405 or 410 moves to the recipient's personal inbox even when the actor no longer names that shared
  inbox, when the delivery recorded its recipients; one queued before they were recorded moves as before, and gives up
  when its recipient names another shared inbox since, as before. A queued forward without recorded recipients does
  not move, as before. A delivery's recorded recipients are read only within the bound Kopje writes them in (an
  imported value past it is read as none, as for a delivery queued before they were recorded). No Store migration and
  no `wrangler.jsonc` change.
- A fetched ActivityPub document, WebFinger answer or JSON-LD context is taken only from a 200 answer, as Mastodon takes
  them; another 2xx answer is a failed fetch. No Store migration and no `wrangler.jsonc` change.
- Boolean parameters of the Mastodon API are read as Rails casts them in every endpoint: only `0`, `f`, `F`, `false`,
  `FALSE`, `off`, `OFF` and a blank value are false, so `False` or `Off` is now true, as in Mastodon (it was read as
  false). No Store migration and no `wrangler.jsonc` change.
- Searching the URL of a remote post Kopje already holds, or looking it up on the interaction page, applies the
  version its server serves now as an edit, as Mastodon does: a newer version replaces the post and adds to its
  history, and a poll's counts are refreshed. As in Mastodon, a document served at another URL than its `id`, or
  reached through a redirect, is taken only as its `id` serves it, and a post whose URL answers 410 is not shown (it
  stays stored). No Store migration and no `wrangler.jsonc` change.
- Search with `resolve=true` answers a stored post for a URL whose fetch fails only after a 401, 403 or 404, and finds
  one by its `/@user/id` address too; it answers a stored account only after a server error or no answer, as Mastodon
  4.7.5. The interaction page shows no stored post for a URL whose fetch fails. No Store migration and no
  `wrangler.jsonc` change.
- Reading a remote poll (`GET /api/v1/polls/:id`) while signed in refreshes it from its server when it may be stale,
  as Mastodon 4.7.5 does, at most once a minute per poll ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  "Polls"). Migration `0100_poll_refresh` adds three columns and a trigger to `polls` (the migration bench's upgrade
  from `0093_annual_reports` takes 18,538 ms with this file and 18,493 ms without it, medians of three runs).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- An `Update` of a remote post that names no edit time no longer resets the poll counts, quote policy or quote
  approval of a post that was edited, as Mastodon ignores it. No Store migration and no `wrangler.jsonc` change.
- A scheduled status whose stored parameters cannot be read (only a restored row) no longer breaks the list; it is left
  out, and dropped when due.
- The public pages show a remote post or bio whose sanitized HTML is longer than 50,000 UTF-16 code units whole,
  and describe it by its text. They sanitized it again cut at that length, which shortened it or, with the cut inside
  an attribute, left it and the page's description empty. No Store migration and no `wrangler.jsonc` change.
- WebFinger answers the instance actor for its handle, `acct:<domain>@<domain>`, as Mastodon answers its own: the
  subject, the `self` link to `/actor` and the alias `/actor`. Mastodon 4.7 confirms a new actor's handle by WebFinger
  before it stores it, so a server in secure mode that had not seen the instance actor refused the fetches it signs.
  The instance actor is still no account to lookup, search, mentions or the public pages, and never takes the handle
  of a local account whose username is the domain. No Store migration and no `wrangler.jsonc` change.
- A local account whose username is the instance domain, in any case, is refused: the cutover's conversion stops on
  it (`accounts:local-username-is-domain`) and verification fails on it, a Store import fails its verification, and
  the configuration refuses such a domain. It would hold the instance actor's WebFinger handle.
- `source.follow_requests_count` (`verify_credentials`, `update_credentials`) counts only requests from available
  accounts, at most 40, as Mastodon 4.5.21 does. It counted every pending request, those of suspended accounts
  included, without a limit, and read all of them. It counts among the newest 120 requests, as the first page of
  `GET /api/v1/follow_requests` lists them ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)).
- Dismissing several notification requests at once (`POST /api/v1/notifications/requests/dismiss`) also deletes the
  senders' filtered notifications, as dismissing one request does and as Mastodon 4.5.21 does. Before, they stayed,
  shown with `include_filtered`.
- On the public pages, an author's name and address sit centred beside the avatar, where they ran below it: the two
  lines are set without a gap, and the avatar beside them (a post's, a quote's, a list's) is 46px.
- A profile's Follow, and the look-up result's for an account, stands as far from the card's edge as from the banner,
  where it stood further from the edge.
- A status or stamp `Delete` signed by a Mastodon 4.7 author (its signature carries `expires`), and a status `Delete`
  forwarded by a Mastodon 4.6 or 4.7 server that holds a boost or quote of the status, are applied as the author's and
  forwarded through local boosts and quotes again; an `expires` already past when the request arrived does not prove.
- An actor whose document lists a key Kopje cannot read (an ML-DSA-44 key, as Mastodon 4.7 reads them, or an EC key)
  can reach Kopje wherever its document is read: that key is left out, where requests that needed the document (first
  contact, a key older than a day, a profile update, an author's proof) were refused.
- A request signed with draft-cavage by a key that is not RSA (an Ed25519 key, which only RFC 9421 signatures use) is
  answered 401, as one whose signature does not verify. It failed with an error (500), a queued one was retried until
  dropped, and the cutover rollback's drain stopped at it.
- A quoted author's revocation of a quote (the stamp's `Delete`) that a Mastodon 4.5.10 or later forwards with the
  author's signature, as a server holding a boost of the quoting status does, revokes the quote as the author's own
  `Delete` does; it was dropped and the quote stayed accepted. No Store migration and no `wrangler.jsonc` change.
- An account whose imported display name or bio holds malformed UTF-8 is shown within the usual bounds (the display
  name cut at 2,048 characters, the bio empty past 64 KiB of JSON) instead of growing an answer past its budget, and a
  local account's actor is published within the same bounds at its endpoint and in its `Update`s. No Store migration
  and no `wrangler.jsonc` change.
- A status restored from a dump with malformed UTF-8 in its content, source text or content warning is presented
  within those fields' bounds (content and source text empty past 128 KiB of JSON, the warning cut to 2,730
  characters past 16 KiB) in the API, streaming, public pages and its ActivityPub Note; a warning was presented at up
  to about three times its stored size, with no limit on that size. No Store migration and no `wrangler.jsonc`
  change.
- A display name and a bio set through `update_credentials` or the settings page are stripped of leading and trailing
  spaces, tabs, line breaks and NULs before they are counted and stored, as Mastodon strips them, and a bio keeps
  every other character, as Mastodon formats it. One at its limit with such a character at an end was refused, a
  display name was stored with its spaces, tabs and line breaks, and a bio lost the whitespace at the ends of its
  paragraphs, Unicode spaces included. A bio of whitespace only is stored empty
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md)). No Store migration and no `wrangler.jsonc` change.
- `GET /api/v1/scheduled_statuses` answers within 8 MiB, a page cut there continuing in its `Link`, and shows at most 4
  media of a scheduled status. No Store migration and no `wrangler.jsonc` change.
- The streaming API's turns count each event in UTF-8 bytes, as its 254 KiB limit does; an event of characters past
  U+007F was counted at a half to a third of its size, so a turn could send up to three times its budget. No Store
  migration and no `wrangler.jsonc` change.
- The pinned statuses Kopje reads from a remote account's featured collection no longer have their quotes verified
  there: a pinned status's quote, newly fetched or already stored, is verified when the status reaches Kopje another
  way, as a delivery, a boost, an `Add` or a search, so reading an account's collections leads to no other account
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Remote collections"; RES-6 in
  [docs/threat-model.md](docs/threat-model.md)). Mastodon 4.7.5 verifies them. A quote's verification now applies its
  quoted status's author document at most 6 times however its rounds end, and then ends; its retries are unchanged.
  Migration `0094_quote_author_fetches`: a column of `quotes` with a CHECK, which the upgrade tests against every
  stored quote (745 ms for this file in one local run of the migration bench, at a load average of 30 to 40).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling
  back past it needs a point-in-time restore.
- A boost answered on its own (the reblog response, `GET /api/v1/statuses/:id`, `GET /api/v1/statuses`, its deletion
  and its interaction-policy update), a reported boost in the admin API's reports, and a boost named by a notification
  or a notification request shown alone (`GET /api/v1/notifications/:id`, `GET /api/v2/notifications/:group_key`, a
  streamed notification, `GET /api/v1/notifications/requests/:id`) show its original's `favourited`, `reblogged` and
  `bookmarked`, as Mastodon does; all three were false. On streaming, a boost shows its original's `favourited`,
  `reblogged` and `filtered`, with `bookmarked` and `muted` false and `pinned` false on one's own boost, as
  Mastodon's streaming does.
- A link card's title and description are read from a page's language-tagged JSON-LD values, as Mastodon 4.6 does
  (`mastodon#39190`), and a remote attachment's description from a `summary` or `name` given as an array or a
  language-tagged value, or from `name` when `summary` is blank, and stripped as Mastodon strips it, as Mastodon 4.7
  does (`mastodon#39590`). A post whose attachments now read differently counts its next update as an edit once. No
  Store migration and no `wrangler.jsonc` change.
- Text stripping, the removal of CDATA lines from a link card's structured data, and the matching of usernames take
  linear time on long input. No Store migration and no `wrangler.jsonc` change.
- The settings page's bio shows a stored note that starts with a line break whole, where the browser dropped that
  line break. No Store migration and no `wrangler.jsonc` change.
- A conversation whose stored last status is a boost (only a restored row can name one) shows no last status instead
  of the boost, in `GET /api/v1/conversations`, its read and unread answers and on the `direct` stream. No Store
  migration and no `wrangler.jsonc` change.
- Mastodon API answers carry `Cache-Control: private, no-store` and `Vary: Authorization`, as Mastodon's do, errors and
  the app registration (which holds the client secret) included; the public reads Mastodon lets caches keep (public
  and hashtag timelines, accounts, statuses, polls, hashtags, instance information, custom emoji) carry its public
  `Cache-Control`, now written in Rails' order. Every such read that looks at the token (custom emoji, the instance's
  languages, policies, activity, domain blocks and peer search among them) is public only to a request without one
  and varies by `Authorization`, so no cache serves a stored answer to a signed-in or suspended account. No Store
  migration and no `wrangler.jsonc` change.
- A post's text and content warning are stripped of surrounding whitespace, and a content warning of only whitespace no
  longer marks the post sensitive, as in Mastodon; a poll choice of only U+0085 is dropped and one of U+FEFF kept; a
  remote post whose content or content warning is only whitespace reads its language map; a remote account's profile
  fields are shown without surrounding whitespace. No Store migration and no `wrangler.jsonc` change.
- `PUT /api/v1/media/:id` answers 404 for media attached to a post before it checks the parameters, as Mastodon does.
  No Store migration and no `wrangler.jsonc` change.
- `PATCH /api/v1/accounts/update_credentials` answers validation errors with Mastodon's `details` and messages, in
  the order Mastodon validates: an avatar or header that is too large or not an image is reported as Paperclip reports
  it, and an expired upload as an error of the account. At most 100 invalid attribution domains are listed. A profile
  field's name or value longer than 255 characters is cut to 255 instead of refused (a change from earlier versions),
  surrounding whitespace is stripped as Ruby strips it, a field sent without its `name` or `value` parameter, or with
  either as JSON `null`, is dropped, and a value without a label is refused, as Mastodon reads fields. An attribution
  domain with a label of 64 or more characters as written is refused, as Mastodon refuses it. A profile note is
  counted as Mastodon counts it (characters as shown, a link as 23, a remote mention by its username), so a note Kopje
  refused for length may now be saved; a note longer than 10,000 UTF-16 code units as sent is refused, as a post's
  text is, and the settings page's bio takes up to that many. No Store migration and no `wrangler.jsonc` change.
- An actor document whose `inbox` is missing, null or blank is refused, as Mastodon refuses it: its activities are
  answered without effect and nothing of it is stored. Kopje stored such an actor with no inbox (or, for an empty
  string, with a URL resolved from the document's own), and a refetch of a stored actor cleared its inbox. No Store
  migration and no `wrangler.jsonc` change.
- An `Update(Person)` applies the profile and handle the actor it carries states, so a rename or a profile change no
  longer waits for the sender's actor cache (3 minutes on Mastodon). Keys and inboxes still come only from the actor
  document Kopje fetches ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts). No Store migration and
  no `wrangler.jsonc` change.
- API answers carry Mastodon's `Content-Security-Policy`, `X-Frame-Options` and `Referrer-Policy`, and Mastodon's
  deprecated routes (`/api/v1/instance`, `/api/v1/filters`, `/api/v1/suggestions`, `/api/v1/trends`,
  `/api/v1/accounts/:id/identity_proofs`) its `Deprecation` header. No Store migration and no `wrangler.jsonc` change.
- An `Update` of a remote quote post that changes only its legacy quote form, or names a stamp for a quote that needs
  none (a quote of a local post, as Mastodon keeps it, or a self-quote,
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), Quote verification), no longer sets the accepted quote
  back to pending. No Store migration and no `wrangler.jsonc` change.
- A remote quote post that arrives again (an `Update`, a boost, a search) while its pending quote is being verified no
  longer discards that verification, nor cuts short its wait after a failure that may pass; a fetch refused under the
  key the verification no longer uses, or a stamp gone to it, is retried with the current one rather than rejecting
  the quote. No Store migration and no `wrangler.jsonc` change.
- A stamp's revocation reads a bounded number of the quotes naming it to find the one it approved. No Store migration
  and no `wrangler.jsonc` change.
- Editing a post's poll clears its votes as Mastodon does when the edit leaves out `poll[multiple]`, or sends choices
  that differ from the stored ones before blanks and surrounding whitespace are removed. No Store migration and no
  `wrangler.jsonc` change.
- A remote actor whose `icon` or `image` is not an embedded `Image` (a `Document`, say), or whose `followers` or
  `following` is an object of another type, is stored without that image, where its documents, its signed activities
  and the author proofs of its `Delete`s were refused. Avatars and headers are read as Mastodon 4.7 reads them, and an
  actor's `followers` and `following` as Mastodon stores them (an object's `id`, an array's first value, a URI as
  Mastodon's parser writes it back), for the visibility of its posts, quote policies and the follower sync. No Store
  migration and no `wrangler.jsonc` change.
- An `Accept` or `Reject` that names a local account's follow by its id applies to that follow whatever its embedded
  object gives, as Mastodon's do, before it is read as the answer to a quote request: one typed otherwise than
  `Follow` (`as:Follow` or `QuoteRequest`, say) was ignored, so a rejected follow stayed and kept its access to the
  rejecting account's followers-only posts. The id still names only a follow of the answering actor. No Store
  migration and no `wrangler.jsonc` change.
- A moderation round reads no stored inbox past 4,096 bytes (#1724): a local account's suspension and unsuspension
  `Update` reach each account by the rule its followers' inboxes are read by, and a staged row outside it, which only
  an import or an earlier release's staging holds, is deleted unsent; each round deletes exactly the staged rows it
  read, so a row that is not UTF-8 is no longer read twice or deleted unread
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Delivery recipients"). No Store migration and no
  `wrangler.jsonc` change.
- [docs/upgrade.md](docs/upgrade.md) says what the Store serves in each state `kopje-admin health` can report during
  an upgrade: it refuses every request, reads and sign-ins included, while the new migrations are not all applied,
  and is readonly until they are verified, also when an upgrade fails and holds (#1753). It said that the Store stayed
  readonly throughout. No Store migration and no `wrangler.jsonc` change.
- A media attachment's `meta` has a `focus` only once one was given, as Mastodon's does (#1767): an upload or a remote
  attachment without one has none, where Kopje showed `{"x": 0, "y": 0}`, and a `0,0` given by an upload,
  `PUT /api/v1/media/:id`, an edit or a remote `focalPoint` is shown. A media update, an edit or a remote `Update`
  without a focus keeps the one shown, and an edit that gives one where none was shown records a version, `0,0`
  included. An attachment stored before the upgrade shows its focus when it is not `0,0`. The cutover's conversion
  carries no legacy `focalPoint`, as before, and `verify-conversion` now fails on any focus a converted attachment holds
  and on an earlier version's attachments in any form but the one the conversion writes. Migration
  `0116_media_focus_given`: a column of `media_attachments` and its two triggers, reading no row; the upgrade checks no
  reference, but for one resumed or retried after a failure, which checks the whole Store. `wrangler.jsonc`: unchanged.
  This adds a Store migration, so the release is at least a minor version, and rolling back past it needs a
  point-in-time restore.
- The per-actor retraction cap's count, taken whenever a retraction is recorded, reads only that actor's live
  retractions, and at most 10,000 of them (`MAX_RETRACTIONS_PER_ACTOR`), whatever the Store's statistics and however
  many an import holds; with statistics taken while the table held few actors, it read every actor's live retractions
  (#1787). Migration `0117_retraction_counts`: an index of `inbound_retractions` by actor and expiry, rewriting no row
  (building it over 1,000,000 retractions takes 444 ms in workerd's local Durable Object SQLite, and over 10,000,000
  takes 5,206 ms, medians of three runs); the upgrade checks no reference, but for one resumed or retried after a
  failure, which checks the whole Store. `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at
  least a minor version, and rolling back past it needs a point-in-time restore.

## [0.5.2] - 2026-11-14

A patch release, published under the npm dist-tag `latest`. On a Cloudflare runtime whose SQLite 3.54.1 counts every
table and subquery of a statement toward its expression limit, notifications, push, the home, list and hashtag
timelines, the public hashtag page and the streaming home timeline failed, since a compatibility date does not pin the
runtime; they now work on it ([cloudflare/workerd#8389](https://github.com/cloudflare/workerd/issues/8389)). Cloudflare
has since backed that SQLite change out. Upgrading is recommended.

### Instance changes

- Store schema: no migration. A rollback to 0.5.1 is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)). No
  `wrangler.jsonc` change.

### Changed

- The instance template's deploy workflow (`deploy/ci/github-actions-deploy.yml`) runs on Node.js 26, the current LTS
  line, instead of 24. An instance that copied the workflow keeps Node.js 24 until it copies the new one; both work, as
  `kopje-admin` and wrangler need Node.js 22 or later. No Store migration and no `wrangler.jsonc` change.

### Fixed

- Notifications, the home, list and hashtag timelines, the public hashtag page and the streaming home timeline work
  again on a Cloudflare runtime whose SQLite is 3.54.1. That SQLite refuses a statement that reads a recursive query
  after as many tables and subqueries as its expression limit (100), and writing, listing, grouping and pushing
  notifications, reading those timelines and streaming a followed account's status home each ran one, so they failed
  with "nested too deep". The notification rule now reads an account's coverage by an instance domain block only where
  no other condition of the rule already decides it, the positioned home read takes the coverage of a status's author
  and its original's from the status's row it reads first, and a timeline reads its candidate windows in one pass.
  What the API answers is unchanged, and no statement reads more rows than before. No Store migration and no
  `wrangler.jsonc` change; a code-only rollback is safe ([docs/upgrade.md](docs/upgrade.md)). The deploy template pins
  wrangler 4.160.0.

## [0.5.1] - 2026-11-14

A patch release, published under the npm dist-tag `latest`. One page of grouped notifications can no longer hold the
Store for seconds while every other request to the instance waits, and a status's author can now delete it from servers
that hold it only through another server's boost or quote. Upgrading is recommended.

### Instance changes

- Store schema: no migration. A rollback to 0.5.0 is a code-only rollback ([docs/upgrade.md](docs/upgrade.md)). No
  `wrangler.jsonc` change.

### Changed

- A page of grouped notifications (`GET /api/v2/notifications`) now does its work within one budget. One page could
  take seconds of the Store's time, during which every other request to the instance waited: a page of many groups
  each favourited by hundreds of accounts, cut by its 8 MiB budget, read about 190,000 notifications, and now reads at
  most 9,200. A page whose reads would pass the budget holds fewer groups, down to its first, and its `Link` goes on
  from its last group, so the next page finds the rest; a page whose reads fit answers as before. A group's oldest
  notification is also found with fewer reads. What a client sees is in
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md) ("Grouped notifications"), and the bounds are RES-7 in
  [docs/threat-model.md](docs/threat-model.md). No Store migration and no `wrangler.jsonc` change; a code-only
  rollback is safe ([docs/upgrade.md](docs/upgrade.md)).

- A malformed `import_receipt`, `import_reset` or `published` record no longer fails every operation of the Store,
  and an import record that is not JSON refuses every operation as an import in progress instead of failing it. For
  well-formed records admission decides as before. The Store admits each operation, and answers health, from the five
  operator records admission decides by (maintenance, the import, the unpublished import, the dump and the media
  rebuild's lease) instead of all eight, so a completed dump's receipt, about 60 KB, is no longer handed to every
  operation. No Store migration and no `wrangler.jsonc` change; a code-only rollback is safe
  ([docs/upgrade.md](docs/upgrade.md)).

- `GET /api/v1/instance` no longer counts the remote accounts' domains on every request: `stats.domain_count` is the
  count the 5-minute cron keeps, at most 10 minutes old, and is counted on request only when no kept count is that
  fresh ([docs/mastodon-deviations.md](docs/mastodon-deviations.md) lists when). `GET /api/v2/instance` reads only what
  it presents (`usage.users.active_month`). No Store migration and no `wrangler.jsonc` change; a code-only rollback is
  safe ([docs/upgrade.md](docs/upgrade.md)).

- The `Delete` of a local public or unlisted status now carries its author's RsaSignature2017 signature and is
  addressed to Public alone, as Mastodon sends it, so a booster or quoter can forward it with the author's proof, and
  a server that holds the status only through that boost or quote removes its copy when it applies a relayed `Delete`
  (Mastodon, Misskey and Kopje do) (VIS-3, ID-1). It reaches the same inboxes as before and is sent byte for byte on
  every attempt. When the author's key cannot sign it, the DELETE answers 503 and the status stays; an imported status
  whose uri or actor id can never be signed is deleted with an unsigned `Delete`, logged as
  `kopje.delivery.delete_unsigned`. Private, direct and limited `Delete`s are unchanged, and `Delete`s recorded before
  the upgrade stay unsigned. No Store migration and no `wrangler.jsonc` change; a code-only rollback is safe
  ([docs/upgrade.md](docs/upgrade.md)).

- A status's `Delete` that another server relays (a booster or quoter forwarding the author's `Delete`) is now applied
  as the author's own, with the same effects and forwards, when it carries the author's proof, verified against the
  author's current key, and the status is a public or unlisted original Kopje holds as that author's, on the author's
  origin (ID-1, #1506). So a status its author deletes leaves a Kopje server that holds it only through another
  server's boost or quote. A relayed `Delete` without a proof, of a private, direct or limited status, of a boost or
  of an actor changes no status. An author's proof, on a relayed `Delete` or on an author's own `Delete` to forward,
  is considered only in the sender profiles: Mastodon 4.5's and Kopje's own, their status `Delete` as a Mastodon 4.4
  or 4.5 forwards it, and Fedify 2.4.5's with an FEP-8b32 proof
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), "Forwarded deletes"). A relayed `Delete` in any other
  form, from Misskey for example, is refused, and an author's own `Delete` in such a form is no longer forwarded. No
  Store migration and no `wrangler.jsonc` change; a code-only rollback is safe ([docs/upgrade.md](docs/upgrade.md)).

- An import now refuses a `sqlite_sequence` row naming a table the schema does not declare AUTOINCREMENT
  (`sequence-not-allowed`, with its chunk; RES-6, DATA-3). Kopje's own export, an upgraded Store's too, holds counters
  of those tables only, so only a crafted or corrupted dump is refused. The inbound jobs read the counters by name on
  every round, and an import could otherwise grow them without limit ([docs/dump-format.md](docs/dump-format.md)). No
  Store migration and no `wrangler.jsonc` change.

### Fixed

- `POST /api/v1/statuses` answers 404 for a status replied to or quoted that is missing or hidden from the poster after
  authentication and before validation and the `Idempotency-Key`, as Mastodon does: a reply that also fails validation
  (its length, visibility, poll, media count, `quote_approval_policy` or `scheduled_at`) no longer answers 422, and a
  repeated `Idempotency-Key` no longer answers the earlier status or scheduled status. A quote post that passes
  validation is posted in one Store call instead of two. No Store migration and no `wrangler.jsonc` change.

- `PUT /api/v1/statuses/:id` answers 404 for a status that is missing or not the caller's own before validation, as
  Mastodon does: an edit that also fails validation (its length, media count, poll, `quote_approval_policy`, a media
  description or a thumbnail) no longer answers 422. No Store migration and no `wrangler.jsonc` change.

- An import of a dump that holds an accepted quote, a backup restore included, now verifies: verify keeps each quoted
  status's dumped count instead of counting the quote twice ([docs/dump-format.md](docs/dump-format.md), "Bounded
  work"). An import whose verification began before the upgrade starts its checksums again. No Store migration and no
  `wrangler.jsonc` change.

- NodeInfo's `activeMonth` and `activeHalfyear` count only local accounts that are not suspended, as `total` does, so
  a suspended account that posted in the window no longer makes them exceed `total`. `localPosts` is unchanged and
  still counts a suspended account's statuses, as `/api/v1/instance` does. No Store migration and no `wrangler.jsonc`
  change.

- [docs/setup.md](docs/setup.md) documents `IMAGES_ACCOUNT_MONTHLY_TRANSFORMS`, each local account's monthly share of
  the Images transformations (a tenth of `IMAGES_MONTHLY_TRANSFORMS` when unset), and the instance template's settings
  table points there for the settings it does not list.

## [0.5.0] - 2026-11-13

A minor release, published under the npm dist-tag `latest`. It adds two Store migrations: remote authors' deletions now
reach the servers a local quote carried their status to, and a local `Reject` of a follow request is no longer lost
while the requester is suspended. Upgrading is recommended.

### Instance changes

- Store schema: adds two migrations (0091 and 0092), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts` they took 12,501–12,556 ms (median 12,512 ms) together
  in three runs of the migration bench workflow on a GitHub-hosted runner, in workerd's local Durable Object SQLite,
  including the Store-wide foreign-key check that 0092's new table requires. No `wrangler.jsonc` change.

### Added

- A remote author's proven `Delete` of a public or unlisted status that local accounts quoted is now forwarded through
  each local quote, in any state, as Mastodon does for quotes and as Kopje already did for boosts (#1255, VIS-3): one
  intent per local account, signed by it, carrying its boost and quoting statuses. A public, unlisted or private quoting
  status reaches its author's followers and the inboxes that received it; a direct or limited one reaches only the
  inboxes it was delivered to. A quoting status already being deleted forwards nothing, and at most 64 quoting statuses
  and 16 accounts forward per `Delete`, the boosters keeping their places before any quoter
  (`kopje.inbox.forward_capped` gains a `quotes` field when the quote cap is passed). A `Delete` an earlier build
  applied before the upgrade forwarded through boosts only. Migration `0091_live_local_quotes` copies each local quoting
  status's `withdrawn` onto its quote, kept by triggers, and indexes the live local quotes (one pass over the quotes; a
  median of 581 ms in local runs of the migration bench, 1,202 ms with `0090` on the hosted migration bench).
  `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version, and rolling back
  past it needs a point-in-time restore.

### Fixed

- A local account's `Reject` of a remote follow request that the send-time check dropped, because the requester or its
  domain was suspended, is now held and sent with its original id once the requester is available, so the requester's
  server no longer keeps the request pending (#1463, VIS-30). One hold per (local account, requester) pair, the newest
  `Reject`; at most 100 per local account, past which a new pair's `Reject` is dropped as before and logged
  (`kopje.delivery.reject_hold_capped`). A new `Follow` of the pair, the requester's `Undo` of the held `Follow` (or a
  Misskey pair `Undo`) and its purge end the hold. A `Reject` dropped before the upgrade is not replayed. Migration
  `0092_reject_replays`: an empty table, three empty indexes besides its unique key, and three triggers; as it creates
  a table, the upgrade checks every reference of the Store (a median of 6,614 ms in three local runs of the migration
  bench for the file, 7,336 ms with `0091`). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release
  is at least a minor version, and rolling back past it needs a point-in-time restore.
- Reads of notifications, timelines, lists, follows and inbound follow edges that scanned a table under stale
  statistics now seek by key (#1468), with the same results.

## [0.4.0] - 2026-11-12

A minor release, published under the npm dist-tag `latest`. It adds one Store migration and bounds the domain-block
check for host names longer than any DNS name. Upgrading is recommended.

### Instance changes

- Store schema: adds one migration (0090), applied on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative store
  defined in `test/bench/migration-cost.ts` it took 3–10 ms (median 4 ms) in three runs of the migration bench workflow
  on a GitHub-hosted runner, in workerd's local Durable Object SQLite, skipping the Store-wide foreign-key check as
  declared. No `wrangler.jsonc` change.

### Fixed

- A host whose name is longer than 1,012 bytes as UTF-8 now counts as covered by the instance's domain blocks:
  activities from it are refused, its media is rejected, and it is unavailable wherever a suspend block applies. No
  DNS name can be that long, in either its A-label or its Unicode form (4 × 253; `DNS_NAME_UTF8_BYTES`). Before, such
  a host had every suffix of its name checked against the blocks, at a cost that grew faster than its length. Names
  within the bound are checked as before. No migration, no `wrangler.jsonc` change.
- Reads of quotes, polls, statuses, accounts and local accounts that scanned a table under stale statistics now seek
  by key (#1468), with the same results.
- Removing the last status of a direct-message conversation of an account whose streaming sequence is already at the
  largest INTEGER (only a restored Store can hold one) is now refused and rolled back, as that account's other
  conversation writes already are (#1452, DATA-6). Before, it stored the next value as a floating-point number in the
  conversation and the streaming mark, which the `direct` stream then compared inexactly. Migration
  `0090_exact_conversation_seq` (the trigger made again; it reads no row, 2 ms in one local run of the migration
  bench). `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version.

## [0.3.0] - 2026-11-11

A minor release, published under the npm dist-tag `latest`. It adds two Store migrations, and it changes what some
requests answer: Kopje answers only on the instance domain once it is set, a resolving search stops before any network
work while the Store refuses writes, paged status lists with request conditions can be short or empty pages, and
`kopje-admin verify-conversion` needs `--base-time` for a dump the converter did not write (see Changed).

### Changed

- Once `/setup` has fixed the domain, Kopje answers only on it, as Mastodon does with `config.hosts` (threat model
  WEB-6). A request to another host the Worker is reachable on (its `workers.dev` address, another route, a port) gets
  a 301 to the same path and query on the instance domain for GET and HEAD, and 421 Misdirected Request for any other
  method, so the Mastodon API, OAuth, the web UI, the public pages, federation and the inbox no longer answer there.
  Clients and servers that used another host must use the instance domain. `/health`, the admin API (`kopje-admin`
  with its own admin hostname), media URLs and `/` (a redirect to `/about`) still answer on any host, and nothing
  changes before setup. An inbox delivery spooled during maintenance on another host is dropped when it is replayed,
  and while the Store refuses, a kept federation document is served only on the domain it was rendered on: a document
  kept before this release, which records no domain, is served only on the domain the Store's configuration holds. `GET /oauth/authorize` on
  another host now redirects instead of its 403 page; `POST /oauth/authorize` there still answers 403 for a missing or
  foreign `Origin` and 400 for a malformed form, then 421. `/login` redirects with 301 instead of 302. A Mastodon API
  request makes one more Store read, of the domain; federation, the public pages, the web UI and OAuth read it in their
  own first read. No migration; `wrangler.jsonc`: see Instance changes.
- A page of an account's statuses with `only_media`, `tagged` or `exclude_replies`, or of a hashtag timeline with
  `local`, `remote`, `only_media`, `all` or `none` (the profile's Posts, Media and tagged tabs and the hashtag page
  included), now reads at most 2,000 index entries before applying those conditions, however many statuses they leave
  out: the sum of its streams' limits over the entries the audience rule passes (statuses hidden by their visibility
  are still walked past at their number, the RES-7 gap in docs/threat-model.md). A page whose budget runs out first
  may be short or empty, and its `Link` continues from the last entry read, so a client following `Link` still reaches
  every status; one that stops at a short page stops early, where Mastodon fills the page
  (docs/mastodon-deviations.md). Before, such a page read every status the conditions left out until it had a page. No
  migration, no `wrangler.jsonc` change.
- `GET /api/v2/search` and `GET /api/v1/accounts/search` with `resolve=true` no longer contact other servers while
  the instance does not accept writes: the env's `MAINTENANCE` is `readonly`, the Store is in readonly maintenance, or
  an import is not yet published. The search then answers as without `resolve=true`, from local data. Before,
  `/api/v2/search` fetched the query's target in all three cases and stored it under the env's `MAINTENANCE=readonly`,
  and `/api/v1/accounts/search` fetched it in the last two. When the Store comes to refuse writes while a search is
  resolving, the answer is now the plain search too, so a URL query finds local matches instead of nothing, and a
  token that expired meanwhile is refused. A resolving search also asks the Store fewer times before its first fetch:
  one read, its gate, after the domain read every API request makes (see Changed).
  No migration, no `wrangler.jsonc` change.

### Fixed

- A status's `created_at` is now always a 24-byte ISO time (`YYYY-MM-DDTHH:MM:SS.sssZ`, years 0000 to 9999), and its
  `edited_at` is null or such a time, in the API, the public pages and its ActivityPub Note, Create, Update, Announce
  and Undo; a new edit-history entry's time is one too, and a moved account's and a featured hashtag's
  `last_status_at` and hashtag history days are its 10-character date. A converted or imported status may hold any
  text in its stored times; it is now read as the time it names in another format (a space for the `T`, a zone offset,
  a longer fraction), else as the status's arrival time, and an unreadable edit time as the publication time. Before,
  such a value was copied unchanged, and a page whose first status held an oversized one could fail. The stored values
  are not rewritten, dumps carry them as stored, and a remote `Update` is still ordered by the stored version. A
  remote status, edit or boost dated before year 0 is now stored at its arrival, as one with an unreadable date is.
  The cutover's conversion stores the base time for a status whose `published` and `cdate` are both outside years
  0000 to 9999; `verify-conversion` reads it from a converted dump, and for a dump of the Store it now requires
  `--base-time` (the manifest's `baseTime`), stopping with `base-time-required` without it. No migration, no
  `wrangler.jsonc` change.

- A status posted or edited through a host other than the instance domain (such as the Worker's `workers.dev` address)
  now links its mentions and hashtags on the instance's origin, as a scheduled post already did. Before, the stored
  content, its edit history and the `Create` or `Update` sent to other servers linked to the host the request reached,
  and the length check judged other content than what was stored. The `Add` and `Remove` sent when a hashtag is
  featured or unfeatured now carry the instance's origin too. Content stored before this release keeps its links until
  it is edited. No migration, no `wrangler.jsonc` change.
- The Store keeps INTEGER ids, fences, epochs and generations past 2^53 exact, as restored or imported rows may hold
  them (DATA-6): a suspension's report fence no longer resolves a report the next admin action reopened; a suspension
  from such a credential epoch no longer fails or keeps the earlier epoch's tokens, a code of the earlier epoch is
  refused, and a suspension from the largest epoch, a conversation write from the largest streaming sequence, a poll
  reset from the largest generation or a collection sync request from the largest generation fails and rolls back
  instead of storing a wrong one; a suspended account's tokens round and a refused push delete only their own push
  subscription; a new notification gets its own push and an inbound activity that records one rings the delivery
  doorbell; a direct status joins its own new conversation with its exact streaming sequence; the streaming API no
  longer stalls or skips events and conversation changes past such a journal id or streaming sequence; a favourite
  tracks, undoes and retires its own Like ids; a vote is taken beside one of the poll's earlier generation, and the
  sweep of earlier generations keeps the current one's votes; a remote account's collections are read for such a sync
  request rather than dropped; a remote media slot is reset, retired, claimed and recorded by its own id, and a due slot
  whose id no cached object may name (past 2^53 - 1) is dropped rather than failing the claim; removing an invitation
  removes that one; the admin API answers, logs, reads and deletes an instance domain block by its exact id, now any id
  within the INTEGER range, and an instance domain block, conversation, notification or notification request id past
  that range names none; the moderation log and the push claim order by id across a change of digit count. No
  migration, no `wrangler.jsonc` change.
- A remote quote of a local status that was detached when the quoted status was deleted now stays deleted when an
  `Update` of the quoting status naming it arrives later. Before, that `Update` turned it pending with no quoted status.
  A quote already revived this way stays pending. No migration, no `wrangler.jsonc` change.
- Suspending a remote account through the admin API now keeps its pending follow requests to local accounts, as
  Mastodon does: they stay out of the follow request list and cannot be answered while it is suspended, and can be
  answered again after it is unsuspended. Before, the suspension deleted them, so the remote server kept a request that
  could never be answered. A request deleted by an earlier suspension is not restored. An instance domain block still
  deletes the requests of the accounts it covers, as Mastodon does. No migration, no `wrangler.jsonc` change.
- The `Reject` that a remote account's suspension sends for each of its follows of a local account now goes to the
  follower's personal inbox, as Mastodon sends it, instead of its shared inbox. No migration, no `wrangler.jsonc`
  change.
- Presenting accounts reads each account and its local row by key, and the follow lists and follow requests each
  follow by key, when the Store's statistics are older than the growth of its accounts, local accounts or follows.
  Before, a profile page, `GET /api/v1/accounts/:id`, `verify_credentials`, account lists and other answers that
  present accounts could read every account or every local account for each one shown, and the follow lists every
  follow. No migration, no `wrangler.jsonc` change.
- A local account's `Follow` of a remote account that the instance suspended, or that a `suspend` domain block
  covers, is now held and sent once the account is available again, so the request no longer stays pending forever
  (#1422); likewise the `Accept` of a remote account's follow that a short suspension or block dropped, so its server
  no longer keeps a request that Kopje holds accepted (#1423). A new job family replays each held handshake with its
  original id about 5 to 10 minutes after the account is available, and nothing more is sent while it is not
  ([docs/visibility.md](docs/visibility.md), "Held handshakes"). One dropped before this release is not replayed:
  follow again. The admin's `jobs retry` also recovers a parked replay. Migration `0088_handshake_replays` (an empty
  table, two empty indexes and a trigger on `follows`; it rewrites no row, and since it creates a table the upgrade
  checks every reference of the Store: 7,184 ms for this file in one local run of the migration bench, at a load
  average of about 9); `wrangler.jsonc`: unchanged. This adds a Store migration, so the release is at least a minor version.
- An account's pinned statuses are now bounded in the Store as the writers bound them: at most 5 for a local account
  and 20 for a remote one (#1252). A converted or restored Store could hold any number, which the pinned read
  (`GET /api/v1/accounts/:id/statuses?pinned=true` and the profile page) examined and sorted in full. Migration
  `0089_pin_cap` keeps each account's newest pins in pin order and deletes the rest, sending no `Remove` (a follower
  that kept a deleted pin keeps it until it reads the featured collection again), and refuses a pin past the limit
  from then on; a dump holding more now fails to import with `status_pins: more pins than the account may keep` (a
  dump taken before 0089 is trimmed by the upgrade instead). `wrangler.jsonc`: unchanged. This adds a Store migration,
  so the release is at least a minor version.

### Instance changes

- Store schema: adds two migrations (0088, 0089), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, with 2,400,000 pins past their accounts' limits, the
  two took 15,718–15,863 ms together (median 15,843 ms) in three runs of the migration bench workflow on a GitHub-hosted
  runner, in workerd's local Durable Object SQLite; 0088 alone took 8,066 ms. 0088 adds a table, so the upgrade runs
  the Store-wide foreign-key check; an upgrade retried after a failure runs it too, estimated at 15,843 ms on the same
  store.
- `wrangler.jsonc`: the template sets `"workers_dev": false`, so a deploy removes the Worker's `workers.dev` address,
  where Kopje now only redirects or refuses. Add the same line to the instance's file; attach the instance domain
  first if it has none yet ([docs/upgrade.md](docs/upgrade.md)).

## [0.2.1] - 2026-11-03

A patch release, published under the npm dist-tag `latest`: fixes to follows, and dependencies moved past published
advisories.

### Fixed

- An inbound `Block` of a local account by its remote follower now treats the blocker's own follow as Mastodon does:
  an accepted follow ends with a `Reject`, which withdraws an `Accept` of it not yet sent, so the blocker's server no
  longer ends up following an account it blocks; a pending request stays, and the account's owner may still authorize
  or reject it (unlocking authorizes it too). Before, both were removed without a word, so the two servers disagreed
  afterwards. A `Follow` from an account that blocks the local one, which may arrive after its `Block`, is now taken
  as any other instead of being ignored. No migration, no `wrangler.jsonc` change.
- A remote account's `Follow` of a local account no longer cancels a queued `Reject` that ended or refused an earlier
  follow Kopje had already ended (a removal from the followers, a block, a refused request): a `Follow` sent before
  that follow and delivered late made Kopje drop the `Reject`, so the follower's server kept following while Kopje did
  not. The `Follow` still cancels the earlier `Accept`s of the pair, and the follower's `Undo` of a follow now cancels
  that follow's own unsent `Accept` or `Reject`. No migration, no `wrangler.jsonc` change.

### Security

- OpenTelemetry `sdk-metrics`, `resources` and `core` move from 2.7.1 to 2.12.0, which fixes GHSA-8988-4f7v-96qf
  (unbounded memory in W3C Baggage parsing). The bundle never included the vulnerable propagator, so no path in the
  Worker reached it. The build's undici 6 moves to 6.29.1, past GHSA-xjj6-f33q-929c, GHSA-2m5v-pch6-74hx,
  GHSA-qrxm-fqhp-jwvm, GHSA-4qv8-2p9j-2685 and GHSA-9fm3-97px-rjf6; the bundle never carried it, and carries undici
  7.30.1. No migration, no `wrangler.jsonc` change.

### Instance changes

- Store schema: unchanged from 0.2.0.
- `wrangler.jsonc`: unchanged from 0.2.0.

## [0.2.0] - 2026-10-29

The second release, published under the npm dist-tag `latest`. Two changes refuse what 0.1.0 accepted:
`/oauth/authorize` answers only on the instance's domain, and `/admin/config` refuses a `domain` that is not a domain
name (see Security).

### Changed

- The instance template keeps the instance updated with Dependabot (`.github/dependabot.yml`) instead of Renovate
  (`renovate.json`): a pull request for each new `kopje` and `wrangler` version once it is three days old, and for
  the GitHub Actions in `.github/workflows`, none merged automatically. An instance made from an earlier template keeps
  its `renovate.json`, which still works; the template's README says how to move. Every GitHub release's notes start
  with a line asking to read them and [docs/upgrade.md](docs/upgrade.md) before merging, which Dependabot shows in
  the pull request.
- The header of the pages that read nothing of the site (the OAuth consent and code pages, `/setup`, and the error
  pages answered without the Store) names the server by the host the page is on, still leading to `/`, instead of
  "Kopje", so the consent page shows which server is being authorized.
- The header's mark stands a little further from the server's name (8 px instead of 4 px), as a filled disc reads
  closer to its text than a line icon does.

### Fixed

- A hashtag's name is now a fixed point of its normalization: normalizing a name gives the name back. The single pass
  could leave characters that compose (U+1100 U+0301 U+1161 left U+1100 U+1161, which a second pass makes U+AC00), so
  a hashtag posted under one spelling could be followed, listed or searched under another and not meet. The pass is
  now applied twice, which test-node/tag-key-fixed-points.test.ts proves enough from the runtime's Unicode tables.
  Migration `0087_tag_key_fixed_points` renames the stored names that were not fixed points and merges the rows that
  meet (a status's hashtags, follows, featured hashtags, trends and reviews), sending nothing; a name past its input
  bound or not well-formed, only an imported one, stays as stored (its cost is under Instance changes). Clients see
  such a hashtag under its composed name, and a follower may keep both of two merged featured hashtags
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Hashtags). `wrangler.jsonc`: unchanged.
- `/setup`'s Access step, refused while another run holds it, no longer says the wait is at most two minutes: a
  stalled run keeps the step for its lease and the grace after it, 2.5 minutes, which the message now states.
- A public page's pager no longer offers a newer or older page where nothing lies: a full page offered the side past
  it even when it held the last rows, so the newest page reached by "Newer posts" linked to an empty page above it, and
  an exact last page to an empty one below it. A side is now offered only when the read passed a row past the page,
  its candidate window was cut, or the page was cut by bytes. This holds for every paged public list: the profile tabs,
  the hashtag page, the follow lists, the Featured tab's accounts and a status page's replies, boosts, favourites and
  quotes; the quotes list reads one candidate past its page for it
  ([docs/visibility.md](docs/visibility.md), "Read bounds"). No migration; `wrangler.jsonc`: unchanged.

### Security

- `/oauth/authorize` answers only on the instance's domain. On another host the Worker is reachable on (its
  workers.dev address or another route), the consent page and the decision show a 403 page naming the instance's
  domain, before the sign-in is verified and without a redirect to the app, so the consent page always names the
  account by the instance's domain (threat model WEB-1). `/admin/config` (`kopje-admin config`) now stores `domain` as
  `/setup` does, lowercase with IDNA to ASCII, and refuses a value that is not a domain name (an IP address, a port, a
  path or a trailing dot). No migration; `wrangler.jsonc`: unchanged.

### Instance changes

- Store schema: adds one migration (0087), applied on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative
  store defined in `test/bench/migration-cost.ts`, migration 0087 took 5,849–6,043 ms (median 6,033 ms) in three runs
  of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object SQLite. It
  changes no reference, so the upgrade skips the Store-wide foreign-key check; an upgrade retried after a failure runs
  that check, estimated at 14,088 ms on the same store.
- `wrangler.jsonc`: unchanged.

## [0.1.0] - 2026-10-28

The first release, published under the npm dist-tag `latest`. Its code is that of 0.1.0-rc.26.

### Instance changes

- Store schema: unchanged from 0.1.0-rc.26.
- `wrangler.jsonc`: unchanged from 0.1.0-rc.26.

## [0.1.0-rc.26] - 2026-10-28

A twenty-sixth release candidate of the first release, published under the npm dist-tag `next`.

### Fixed

- An app a user has authorized is no longer removed once its tokens are gone: after the user revoked it (or its tokens
  went with a suspension), the cron removed it a day later and a registration could evict it, so a client that keeps
  its registered `client_id` met "Unknown application" at its next sign-in. Kopje now records on the app that a user
  authorized it, when the first code is issued, and the registration budget counts, evicts and sweeps only apps no user
  ever authorized, as Mastodon never removes an application. The upgrade marks every app that holds a user's code or
  token; an app whose user tokens were all revoked before it stays unmarked and is removed as before
  ([docs/threat-model.md](docs/threat-model.md), RES-6; [docs/mastodon-deviations.md](docs/mastodon-deviations.md);
  [docs/dump-format.md](docs/dump-format.md)). Migration `0086_authorized_apps`; `wrangler.jsonc`: unchanged.

### Instance changes

- Store schema: adds one migration (0086), applied on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative
  store defined in `test/bench/migration-cost.ts`, migration 0086 took 8–51 ms (median 9 ms) in three runs of the
  migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object SQLite. It adds a column
  and an index and marks the apps that hold a user's code or token; it changes no reference, so the upgrade skips the
  Store-wide foreign-key check.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.25] - 2026-10-28

A twenty-fifth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Pages link a favicon and an Apple touch icon (`/assets/favicon.ico`, `favicon-48.png`, `favicon-192.png`,
  `favicon-512.png`, `apple-touch-icon.png`), and `/api/v2/instance` lists the icon in `icon` at 48, 192 and 512 px
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md); WEB-5 in [docs/threat-model.md](docs/threat-model.md)).
  No migration; `wrangler.jsonc`: unchanged.

### Changed

- The repository is now `shuymn/kopje`: the instance's `source_url`, NodeInfo's software `repository` and `homepage`,
  the about page's Software line, the package's `repository`, `bugs` and `homepage`, and the Deploy button point there.
  Links to the old name redirect. No migration; `wrangler.jsonc`: unchanged.

- Breaking: every comparison of emails uses the sign-in's rule, equal after SQLite's `lower()` (ASCII case only) with
  no trim: the OAuth admin's match, `kopje-admin account set-email`, the Access admin's identity against `admin_email`
  and setup's admin email checks (AUTH-5, AUTH-9 and VIS-29 in [docs/threat-model.md](docs/threat-model.md)). An email
  that differs from another only in non-ASCII case (the Kelvin sign, the capital sharp s, the dotted capital I) or in
  surrounding whitespace is another email: as `admin_email` it names neither the OAuth admin nor the Access admin, and
  set-email no longer refuses it as taken. A stored `admin_email` is no longer trimmed. A sign-in that two local
  accounts match (an import can hold emails that differ in ASCII case) is refused with `access_denied` instead of
  signing in to one of them. No migration; `wrangler.jsonc`: unchanged.
- The page header shows Kopje's mark beside the server's name, in place of the server line icon. No migration;
  `wrangler.jsonc`: unchanged.
- The default avatar, header and server thumbnail are Kopje's own images, as JPEG at the same sizes:
  `/assets/avatar.jpg`, `/assets/header.jpg` and `/assets/thumbnail.jpg`. The old `/assets/*.png` defaults are gone:
  a push notification or a client's cached answer from before the upgrade may show no image until it is fetched again.
  No migration; `wrangler.jsonc`: unchanged.
- The package's LICENSE is the full Apache-2.0 text, and a NOTICE keeps the Wildebeest attribution; the legacy
  migrations changed from Wildebeest (`cli/legacy-migrations/0000` to `0010`) say so in a leading comment, and the
  schema they build is unchanged. No migration; `wrangler.jsonc`: unchanged.

### Fixed

- Approving or denying an app on the consent page reaches the app again in Chromium-based browsers: the page's
  `form-action 'self'` blocked the redirect to the app's redirect URI on another origin or a custom scheme. The consent
  page now has no `form-action`, as Mastodon's authorization pages, so the app's own redirects onward are followed too
  (WEB-2 in [docs/threat-model.md](docs/threat-model.md)). No migration; `wrangler.jsonc`: unchanged.
- On narrow screens, the tabs (a profile's, a status page's, Followers and Following) share the row's spare width
  equally, each label centred in its tab: the first and last sat at the row's edges with all the spare width between
  them. No migration; `wrangler.jsonc`: unchanged.

### Instance changes

- Store schema: unchanged.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.24] - 2026-10-28

A twenty-fourth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Status pages have Boosts, Favourites and Quotes tabs beside Replies (`/@user/:id/reblogs`, `/favourites`,
  `/quotes`), each named by its count, and the post's counts link to the tabs
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md); VIS-4 in [docs/threat-model.md](docs/threat-model.md)).
  No migration; `wrangler.jsonc`: unchanged.
- Profiles have a Follow button and status pages an "Open on your server" button: each opens a dialog with a form for
  the viewer's server and the handle or post URL to paste into its search. The form leads to a page here
  (`/@user/interact`, `/@user/:id/interact`) that links to that server's `/authorize_interaction` with the account's
  or post's URI; it never redirects, fetches or stores anything, and accepts the server only as a domain name
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Remote interaction; WEB-2 and WEB-4 in
  [docs/threat-model.md](docs/threat-model.md)). Status pages also offer the post's embed code in a dialog, and name
  the post's oEmbed with a discovery link in the head, as Mastodon's do. On the pages that load the script, a copy
  button beside the handle, the URL and the embed code copies it; without script the text is selected by hand. No
  migration; `wrangler.jsonc`: unchanged.
- Status pages (`/@user/:id`) show the thread: the post's ancestors above it, and a Replies tab below it with its
  direct replies, oldest first and paged both ways; each links to its own page or, from another server, to its origin
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md); VIS-4 and RES-7 in
  [docs/threat-model.md](docs/threat-model.md)). Migration `0082_public_replies`; `wrangler.jsonc`: unchanged.
- An edited post's page has its edit history: the post's "Edited" opens a dialog listing the versions newest first,
  each labelled Current, Edited or Original and dated, with its own content warning, sensitive media and poll choices.
  The dialog opens and closes without script (Esc, its close button or a click outside close it). When older versions
  do not fit the page, the dialog says how many are not shown. The embed shows no history. No migration;
  `wrangler.jsonc`: unchanged.
- Accounts besides the admin's are made by invitation (MD-1): `kopje-admin invitation add <email> <username>`
  (Access only, logged; `invitation` lists, `invitation remove <email>` withdraws) invites an email, and that
  identity's first sign-in through Access makes its account. `POST /api/v1/accounts` stays 403, and passing Access
  alone makes no account ([docs/setup.md](docs/setup.md), "Adding accounts"; threat model AUTH-9). Invitations are
  data: a dump carries them. Migration `0081_account_invitations`; `wrangler.jsonc`: unchanged.
- Remote custom emoji are served from the instance too (`/media/r/<token>/<file>`), each kept per domain and URL:
  the cron fetches an emoji a remote status, its edit or an account names, keeps it only as recognized PNG, GIF or
  WebP below 256 KiB, and shows a still remuxed from an animated one as `static_url`. Only the first 16 emoji of a
  status, an account or a moved-to account show the cached copy; the others keep their remote URLs, so a page stays
  within the Store's memory bound. An emoji is deleted 90 days after the last post or profile that names it, and once
  a domain block covers its domain, when the cron's walk over the cache reaches it. Existing accounts and the remote
  statuses that arrived in the last `MEDIA_CACHE_RETENTION_DAYS` are covered by the backfill
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Custom emoji). No migration; `wrangler.jsonc`:
  unchanged.
- Remote posts' attachments are served from the instance too (`/media/r/<token>/<file>`): the cron fetches the file
  and the icon of each attachment of a remote post that arrived within `MEDIA_CACHE_RETENTION_DAYS` (default 14; 0
  keeps every one), and a status shows them as `url` and `preview_url`, its remote URLs staying in `remote_url` and
  `preview_remote_url`. Images below 16 MiB are cached with their metadata stripped (an animated one with a still);
  video and audio below 40 MiB with a declared length are streamed to the bucket as served, one at a time beside the
  profile images and emoji; Ogg, HEIC and QuickTime keep their remote URLs. A copy is deleted once stored longer than
  the retention, and with its attachment, its post or its account. `MEDIA_CACHE_RETENTION_DAYS` now takes effect; the
  backfill covers the remote attachments within it ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  Media). No migration; `wrangler.jsonc`: unchanged.
- Instance domain blocks take `reject_media` through `POST /api/v1/admin/domain_blocks` and its update, which
  answered 422 for it: nothing of an account a block with it rules (its profile images, its attachments) or of the
  emoji named for its domains is cached, so they keep their remote URLs, and the copies already cached are deleted
  when the cron's walk over the cache reaches them. As with Mastodon, the longest matching block decides, so a nearer
  block without `reject_media` keeps its subdomains cached, and the public block list does not show a block that only
  rejects media ([docs/visibility.md](docs/visibility.md), "Instance domain blocks";
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), Media). No migration; `wrangler.jsonc`: unchanged.
- Profiles have a Featured tab (`/@user/featured`): the account's featured hashtags, at most ten, each linking to its
  hashtag page with its count of posts, and the accounts it endorses, 40 at a time and paged both ways ("Previous" by
  `min_id`, "Next" by `max_id`), as the API lists them to anyone. A page with a cursor is marked `noindex, follow`.
  The page is HTML only. Breaking: a featured hashtag's count that is not an integer from 0 to 2^53−1 (only an import
  stores one) is presented as 0, as account counts are, by `GET /api/v1/featured_tags`,
  `GET /api/v1/accounts/:id/featured_tags` and the page alike, and `GET /api/v1/featured_tags` ranks by that count; a
  stored time is read only up to its date. Migration `0078_featured_tags_order` indexes featured hashtags by account
  and id (reads every featured hashtag once); `wrangler.jsonc`: unchanged.
- A remote author's `Delete` of its own public or unlisted post, carrying the author's proof (an RsaSignature2017
  signature or an FEP-8b32 proof) that verifies, is forwarded as received by each local account that boosted the post
  (at most 16; a direct or limited boost, which only converted data holds, forwards nothing), to that account's
  followers and to the servers its boost reached, signed by that account, before the boost's `Undo`; a body over
  64 KiB is not forwarded. The post is hidden as soon as the `Delete` is received, before
  its removal starts ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Forwarded deletes). No migration;
  `wrangler.jsonc`: unchanged.
- `/@user/followers` and `/@user/following` list the account's followers and the accounts it follows, newest follow
  first, 40 at a time, paged both ways, and the profile's counts link to them; an account that hides its network
  shows only its counts there. The settings page has a "Hide who you follow and who follows you" checkbox
  (`hide_collections`). No migration; `wrangler.jsonc`: unchanged.
- `/tags/:name` is a page of the hashtag's local public posts, replies included and boosts not, as an anonymous
  visitor sees them, newest first and paged both ways ("Older posts" by `max_id`, "Newer posts" by `min_id`). Any
  spelling of a name serves the page of its normalized name, named as canonical; a page with a cursor is marked
  `noindex, follow`. A name that is not a hashtag answers the ordinary 404 page. The page is HTML only, with no
  ActivityPub collection or RSS feed. No migration; `wrangler.jsonc`: unchanged.
- Profiles have tabs: Posts (`/@user`), Posts and replies (`/@user/with_replies`) and Media (`/@user/media`), each a
  full page that pages both ways ("Older posts" by `max_id`, "Newer posts" by `min_id`). The Posts tab now also lists
  the account's boosts whose original an anonymous visitor may see, labelled with the booster's name, and its first
  page shows the account's pinned posts first, labelled "Pinned" (they stay in the list too). Posts and replies lists
  replies and no boosts, Media the posts with media, and `/@user/tagged/:tag` now includes replies. A page with a
  cursor is marked `noindex, follow` and names its first page as canonical. No migration; `wrangler.jsonc`: unchanged.
- Profile tabs, status pages and hashtag pages show each post's time in the viewer's time zone, shortened by its
  distance from now: the time alone today ("18:30"), the date and time within 24 hours ("Dec 31, 23:59"), the date
  alone this year ("Oct 20"), and the date with its year before that ("Oct 20, 2025"). Screen readers read the full
  form, for example "Oct 24, 2026, 08:30 GMT+9", and hovering shows it; the status page always shows it for its own
  post and the edit history for each version, and a poll's end keeps its time ("Oct 30, 21:00"). Without script, and
  on every page that loads none, such as embeds, times stay in full and in UTC; the privacy policy's "Last updated"
  and the settings page's authorized apps show only the UTC date ("Oct 1, 2026"), as Mastodon's policy page does. The
  pages load one small deferred script for it, cached for a year like the stylesheet
  ([docs/web-pages.md](docs/web-pages.md)); their CSP allows only that script (WEB-2 in
  [docs/threat-model.md](docs/threat-model.md)), and every other page stays script-free. No migration;
  `wrangler.jsonc`: unchanged.
- `GET /api/v1/instance/activity` answers Mastodon's 12 weeks (`week`, `statuses`, `logins`, `registrations`, each a
  string) instead of 404, by default, as Mastodon's `activity_api_enabled` does: the local public and unlisted
  statuses and boosts created, the distinct local accounts with a login (an authenticated request, or the setup) and
  the accounts set up, per 6 UTC days, counted from the upgrade on (earlier weeks read 0; imports and restores count
  nothing). The answer is the same for every caller, kept for its UTC day, with Mastodon's `Cache-Control`. To turn it
  off, run `kopje-admin instance activity_api_enabled=false` (or `POST /admin/instance`); it then answers an empty 404. Counts and logins are kept for today, the 184 days before it and tomorrow; the 5-minute cron deletes the
  others, at most 500 rows of each table a run, so an imported backlog takes several runs
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Instance and apps;
  [docs/setup.md](docs/setup.md)).
- Remote accounts' avatars and headers are served from the instance (`/media/r/<token>/<file>`) instead of their
  servers: the 5-minute cron fetches each one through the media sink (https only, at most 3 redirects, 30 seconds),
  keeps it only as recognized JPEG, PNG, GIF or WebP below 2 MiB with its metadata stripped, and stores it
  with a still for an animated one in the media bucket under `remote/`. `avatar_static` and `header_static` show the
  still. Until a file is cached, and when it cannot be, the remote URL is shown as before. Existing remote accounts are
  cached newest first by a backfill; a new avatar or header URL is cached again, and a suspended, blocked or deleted
  account's files are deleted. New optional variables: `REMOTE_MEDIA_CACHE_BYTES` (default 4 GiB) caps the cache's
  bytes in R2, the oldest files deleted to stay below it (0 turns caching off; a positive value below 256 MiB is a
  configuration error, which makes requests answer 503 until it is fixed), and `MEDIA_CACHE_RETENTION_DAYS` (default 14)
  is how long cached remote attachments will be kept (none are cached yet). The cache is not backed up or dumped: a
  restored or imported Store caches again, and the cron deletes the files under `remote/` it does not know a day after
  their upload ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile credentials;
  [docs/setup.md](docs/setup.md); [docs/backup.md](docs/backup.md); [docs/observability.md](docs/observability.md)).
  Migration 0077; `wrangler.jsonc`: unchanged.
- `/authorize_interaction`, where another server's follow button sends a person with an account here, and WebFinger
  names it for every account as Mastodon does (`http://ostatus.org/schema/1.0/subscribe`, with the template
  `https://<domain>/authorize_interaction?uri={uri}`). The page shows a form prefilled with `uri`; its look-up, a POST
  checked like every web form, signs the browser in first if needed and comes back to the form, fetches the account
  or post as search with `resolve=true` does, and shows it as an anonymous visitor would, with a Follow button.
  This instance's own accounts and posts are found by address, profile URL or permalink. Following tells apart a
  follow that took effect, a request sent, one already pending, one refused and an account not found, names the
  account, and wakes delivery at once ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Remote
  interaction).
- Status pages, profile tabs, hashtag pages and embeds show a post's media by type: video, gifv (looping and muted,
  with controls, never playing by itself) and audio play in the page, loading nothing until played, beside images, and
  a file of another type is a link. A video's poster is its own preview only. They show a post's poll (each choice's
  share as text and a bar, how many took part and when it ends; with "hide totals" no share until it has ended; no
  voting), its quoted post nested when an anonymous visitor may see it, or else the quote's state, and custom emoji in
  names, profile fields, content warnings, content and poll choices, up to 64 images a field and 512 a page. The CSP
  of the public pages and the embed adds `media-src 'self' https:`; other pages' is unchanged (WEB-2 in
  [docs/threat-model.md](docs/threat-model.md)). A status page's description holds at most 200 characters of its
  content warning. The public pages read at most 1 MiB of posts or accounts a page, so a page of very large posts
  shows fewer of them (or one as a link) and links on to the rest; the API's pages are unchanged. No migration;
  `wrangler.jsonc`: unchanged.

### Changed

- The web pages follow one design system and one set of UI rules ([docs/web-pages.md](docs/web-pages.md), UI rules):
  spacing, type, radius and colour scales; one box for every button, with at most one primary a page; each page's
  heading above its cards; one alert for every result; pagers that show only the pages offered; a "Share" menu for a
  post's further actions; an "ALT" badge for a described attachment; copy fields that show their result in place; and
  dialogs that close on an outside click. The handoff page names its target above "Continue", the consent page warns of
  admin permissions in a danger alert, and the about page names the contact account, links the contact email and shows
  the Kopje version. Text in an unknown language no longer takes the page's English, and the operator's documents keep
  their headings, on their pages and in `/api/v1/instance/*` as Mastodon's do. No migration; `wrangler.jsonc`:
  unchanged.
- Keyword filters set how much of an answer's text they match from a length stored with each status when it is
  written, so presenting an answer no longer reads every candidate's text first. A status stored before the upgrade,
  converted or imported counts at an upper bound of its text until it is written again, so a keyword deep in a long
  status of a very large answer may be missed sooner than before
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Filters). The shared 400,000 code units now hold for an
  answer whatever the stored lengths say. Migration `0079_filter_text_units`; `wrangler.jsonc`: unchanged.
- Inbound jobs (an actor's purge, a `Move`, a status's removal) are isolated from each other: each batch runs in its own
  savepoint, and a batch that fails, or that leaves work without moving anything, is recorded on its job, which runs
  again after 5, 10, 20, 40 and 80 minutes and parks after its 6th such batch instead of holding back every job behind
  it; a request whose first batch fails still commits the activity. Logged as `kopje.jobs.item.failed` and
  `kopje.jobs.item.parked`. `kopje-admin jobs retry` (`POST /admin/jobs/retry`) makes every failing job fresh again. A
  parked job keeps its status hidden or its actor's tombstone, except a deletion job that arrives already parked (an
  import's) naming a status never hidden: the status stays shown until a delivery of its `Delete` hides it, or that
  retry makes the job runnable and the next round hides it. A remote boost that another status boosts is hidden at its
  `Delete` or `Undo` and removed by a delete job, never at once ([docs/threat-model.md](docs/threat-model.md), RES-5).
  Migration `0080_inbound_job_attempts` adds the retry columns and two indexes to `inbound_jobs` (reads every job once);
  `wrangler.jsonc`: unchanged.
- Every other job family is isolated the same way: a stamp revocation's, a domain block cleanup's, a notification
  request job's, a clear's or group dismissal's and a local or remote moderation job's batch runs in its own
  savepoint, and one that fails is recorded on its row, backs off and parks after its 6th failure, while the next item
  runs; a request whose first batch fails (blocking a domain, answering notification requests, clearing
  notifications or dismissing a group, a stamp's `Delete`) still commits. A new decision makes a parked job fresh (the
  admin suspending the account again, a domain block's transition into or out of suspend, a clear or dismissal
  reaching newer notifications). A round of stamp revocations runs at most 100 batches. An unlock acceptance whose
  authorization fails passes over the request, which stays pending for the account to answer, and logs
  `kopje.jobs.step.failed`. `kopje-admin jobs retry` now resets every family's failing jobs
  ([docs/threat-model.md](docs/threat-model.md), RES-5). Migration `0084_family_job_attempts` adds the retry columns and
  two indexes to each of these job tables (reads each once); `wrangler.jsonc`: unchanged.
- Breaking: a retraction whose targets take more than one batch (a status's `Delete`, a boost's `Undo`, a forwarded
  `Delete`) no longer reads its whole audience and every receipt again in each batch. It reads each source from a
  cursor within bounded reads a batch (RES-6 states them), gathers the targets into a staged set and writes them out
  once every source is read, so a large audience takes about two batches per 500 targets (it took one per 50,000). A
  follower whose inbox changes while the retraction stages is reached at the inbox it has when it is read; a follow
  made after the staging began is not reached. Its targets carry their recipients' accounts only, no domains (the
  send-time check never refuses a retraction). `outbound_activities.staged` of such a retraction now names its
  staging row instead of the last target written: a retraction staging across the upgrade starts again, so a target
  it had written may get it twice, which receivers deduplicate by activity id
  ([docs/threat-model.md](docs/threat-model.md), RES-6; [docs/dump-format.md](docs/dump-format.md)). Migration
  `0085_retraction_staging`; `wrangler.jsonc`: unchanged.
- Breaking: restore refuses a dump holding a boost of a boost (a status boosting a status that is itself a boost),
  which no Kopje writer makes and which the deletion jobs cannot remove; a Store restored earlier with one parks the
  job that meets it ([docs/dump-format.md](docs/dump-format.md), "Bounded work"). No migration; `wrangler.jsonc`:
  unchanged.
- A page, context, search, history or lookup reads its statuses in chunks of at most 416 KiB of row heap (was 448
  KiB): the bound now counts each remote author's and moved-to account's cached profile images and each row's cached
  emoji, and the smaller chunk keeps the Store's peak within half its memory
  ([docs/threat-model.md](docs/threat-model.md), RES-3). No migration; `wrangler.jsonc`: unchanged.
- The public pages (`/about`, the documents, profiles, `/@user/tagged/:tag`, status pages and embeds) each make one
  Store call instead of two: the page's read also reads the instance's domain and documents, in the same snapshot.
  Every public page, its 404 and 410 pages, and the sign-in and settings pages now link the terms of service and the
  privacy policy in the footer when they exist, not only `/about`. A profile's reply-to lines link a parent that an
  anonymous viewer may see. A page whose first post is too large to show beside the profile shows a row linking it
  instead, and its next page starts after it. A full page of posts links older posts even when none remain.
- `/` redirects to `/about` (302, kept 60 s), so oEmbed's `provider_url` opens a page.
- A path shaped like a public page that no page serves (`/@user/...`, `/tags/...`) answers the ordinary 404 page,
  the same bytes as a hidden or missing post or account, instead of a plain-text `Not Found`. A status id is digits (at
  most 19) or a legacy id; anything else there is that 404.
- The web stylesheet is served minified, its comments and whitespace removed (about a third smaller); its rules are
  unchanged. No migration; `wrangler.jsonc`: unchanged.
- HTML pages send `Link: </assets/kopje.<hash>.css>; rel=preload; as=style`, naming the stylesheet the page links, so
  a browser, or Early Hints where the zone enables it, fetches it sooner. No migration; `wrangler.jsonc`: unchanged.
- The OAuth consent page, its out-of-band code page and its messages (`/oauth/authorize`) use the web pages' layout
  and stylesheet, without the site's header links: the consent page lists the app's website as text, the account and
  each requested scope, and the code sits in a field that wraps. They send the web UI's private headers, whose CSP has
  no script source and no `'unsafe-inline'` (WEB-2 in [docs/threat-model.md](docs/threat-model.md)). The fields the
  form posts, every check and every status code are unchanged. No migration; `wrangler.jsonc`: unchanged.
- A browser asking for a page gets an HTML page instead of the API's error answer: a `GET` or `HEAD` of a page
  (the public pages, `/`, `/login`, `/auth/callback`, `/settings`, `/setup`, `/authorize_interaction` and
  `/oauth/authorize`) that fails gets a 503 page, with the same `Retry-After`, while the Store is unavailable or the
  instance is in maintenance, and a 500 page for an unexpected error; one of a path no route serves outside the
  document namespaces (`/api`, `/admin`, the OAuth endpoints, ActivityPub's `/ap`, `/actor`, `/inbox`, `/users` and
  `/emojis`, `/nodeinfo`, `/.well-known`, `/media`, `/assets`, `/health`) gets the ordinary 404 page instead of a
  plain-text `Not Found`. The page is chosen when the `Accept` names no ActivityPub type and gives
  `text/html; charset=utf-8` a higher q than the error answer's own type, read as RFC 9110 §12.5.1 reads it
  (`src/app/negotiation.ts`); a tie or a missing `Accept` keeps the error answer. Both answers of a negotiated request
  carry `Vary: Accept`, with their bodies and statuses unchanged. These pages read nothing of the Store. Every other
  answer is unchanged. No migration; `wrangler.jsonc`: unchanged.
- Breaking: the web UI's sign-in asks for `write:follows` as well, for following from `/authorize_interaction`. A web
  session signed in before the upgrade keeps its scopes and is sent to sign in again when it looks up or follows
  there, which replaces it; until then settings keep working with it.

### Fixed

- `GET /api/v1/statuses/:id/reblogged_by` leaves out a public or unlisted boost whose removal is under way
  (withdrawn), as Mastodon lists kept boosts only: it listed the booster until the boost was deleted, and its `Link`
  header could name the boost's id. Such a boost is no longer a candidate of the page's window. Migration
  `0083_kept_boosts`; `wrangler.jsonc`: unchanged.
- A status id cursor (`max_id`, `min_id`, `since_id`) of more than 18 digits reads as above every id, as its number
  is: `max_id` now keeps the status with the largest id (it was read as that id, and left it out) and `min_id` holds
  nothing. No migration; `wrangler.jsonc`: unchanged.
- The instance actor's outbox, `/actor/outbox`, which the `/actor` document names, is served instead of answering
  404: an empty `OrderedCollection` (`totalItems` 0) with a first page that lists nothing, served as the users'
  outboxes are ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Outboxes). No migration;
  `wrangler.jsonc`: unchanged.
- A family of background jobs that keeps failing no longer stops the others. A jobs round now has seven error
  boundaries: five Store calls (the inbound purges, Moves and deletes with the quote stamp revocations, the domain
  block cleanups, the notification request jobs, the moderation jobs, the unlock acceptances), then the collection
  syncs and the quote verifications. A failure is logged as `kopje.jobs.family.failed` with the family's name, and
  the round goes on with the next family; the deliveries the Store calls recorded are rung before the syncs and
  verifications fetch anything. A job that keeps failing still holds back the jobs behind it in its own family. A jobs
  Queue message is only a nudge and is no longer retried, and a Queue batch runs one jobs round however many jobs
  messages and replayed inbox requests it holds ([docs/threat-model.md](docs/threat-model.md), RES-5). Breaking: the
  `kopje.jobs.failed` log event is gone; query `kopje.jobs.family.failed` instead
  ([docs/observability.md](docs/observability.md)). No migration; `wrangler.jsonc`: unchanged.
- The web pages (the public pages, the embed, settings, sign-in messages, `/setup` and the OAuth consent page) start
  with `<!DOCTYPE html>`, so browsers render them in standards mode instead of quirks mode.
- The pager's "Newer posts" or "Older posts" when not offered keeps WCAG AA text contrast: muted text and a dashed
  border instead of a faded button.
- A remote account that follows again no longer receives an earlier `Accept` or `Reject` that was already attempted:
  the new `Follow` deletes every earlier answer of the pair that is not being sent at that moment, whether it is
  waiting for a retry, given up or retried by an operator. A `Follow` admitted within the pair's bounds removes the
  given-up ones at once, so they stop counting toward the bounds; a history already over a bound (an imported store)
  is still answered 503 until the sweep or the 30-day retention clears it. An answer being sent at that moment keeps
  its place ahead of the new one when both go to the same server origin; it is deleted instead of being sent unless
  its sending was already confirmed, and instead of being retried or given up after it fails. So is an `Accept` that
  a block withdrew while it was being sent. Each such answer caught, and each one delivered after it was superseded,
  is logged as `kopje.delivery.stale_follow_answer` with its type and step only
  ([docs/observability.md](docs/observability.md)). No migration; `wrangler.jsonc`: unchanged.
- An older copy of a remote actor's document no longer replaces a newer one. An inbox activity that took several Store
  rounds stored the document it fetched in every round, so an `Update(Person)` committed between two rounds, a key
  rotation included, was undone and the rotated-out key trusted again for a day; a document fetched before another
  store committed (while a `Move` target, a WebFinger lookup or a later round was awaited) overwrote it the same way.
  Every store of a remote actor's document now issues a new revision, and the inbox sender (in every round, and its
  routing while it is suspended), a relayed `Delete`'s actor, a `Move` target, search resolution (which fetches a URL's
  actor document again after reading the revision) and the refresh of a stale boosted or quoted author store their
  document only while the revision they read before fetching it still holds; so a `Move` is no longer undone by such a
  refresh either. Breaking: an `Update(Person)` or a `Move` that lost such a race answers 503 having written nothing,
  and a sender's retry is judged afresh; another activity, a stale-author refresh and a search use the stored
  account ([docs/threat-model.md](docs/threat-model.md), ID-1;
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts). Migration 0073; `wrangler.jsonc`: unchanged.
- The removal of a remote status after its author's `Delete`, and a remote account's purge, stay within their
  per-batch row budget when a notification of the status still has pushes waiting (up to 1,000 on one notification)
  or the status has more hashtags than one batch can take off the tag index; neither recounts the boosted status for
  each of its boosts any more. Once the status is hidden (or its author's purge has started), a local user's unreblog
  of it and `DELETE` of their boost of it answer 404 and change nothing: before, an unboost could record a second
  `Undo` of the boost and drop the receipts its first `Undo` still had to reach. While its hashtags are still being
  taken off the index, the status is no candidate of a followed hashtag's home stream, so no home page or `Link`
  names it. The status's accepted quote leaves the quoted status's quotes list and `quotes_count` as soon as the
  `Delete` arrives, also for an imported quote. The delivery rounds are asked for as soon as a job round writes more
  targets of an earlier `Undo`, rather than at the next cron. No migration; `wrangler.jsonc`: unchanged.
- `DELETE /api/v1/statuses/:id` of an original no longer deletes the status and everything that names it in the
  request, which a status with many mentions, hashtags, favourites, notifications, boosts, quotes or receivers could
  take past the request's limits. The request answers as before (the status with its source), records the `Delete`,
  hides the status from everyone, its author included (a second `DELETE`, an edit, its source, a favourite, a boost,
  a reply, a quote, a vote or a pin of it answer 404), and removes at once what only it shows: its card, trend row and
  review, its author's pin, its poll's rounds, its own quote (a pending one too: a late `Accept` of it applies
  nothing), its first 100 hashtags from the tag index, the media in the answer, and one from its author's
  `statuses_count` and its parent's `replies_count`. A job then removes the rest in batches of at most 500 rows,
  continued by the Queue and by cron: it writes the `Delete`'s targets while what they are read from is still there
  (every mention, the remote boosters, quoters, parent author and voters of a public or unlisted status, the
  receipts and the earlier deliveries; an inbox an `Update` alone was delivered to meanwhile is kept as a receipt),
  withdraws its local boosts, recounts its author's featured hashtags and detaches the media an edit dropped, with
  the deadline the request gave. Until the job ends, filters and conversations still name the status's id, showing
  nothing of it, as for any status the viewer may not see. Breaking: the `Delete`'s stored audience names the status
  instead of its accounts, and an imported status whose uri or author's actor id is past its stored bound records no
  `Delete` ([docs/threat-model.md](docs/threat-model.md), VIS-1, VIS-3, RES-6). The account's last status, moved back
  when its status is hidden or deleted, is read through its index however stale the statistics. Migration 0074;
  `wrangler.jsonc`: unchanged.
- An unboost (`POST /api/v1/statuses/:id/unreblog`, and `DELETE /api/v1/statuses/:id` of a boost) no longer writes
  its `Undo`'s targets, deletes the boost's receipts and recounts its booster's and its original's counts in the
  request, which a boost delivered to many servers could take past the request's limits. The request answers as
  before (unreblog: the original with `reblogged: false` and one less in `reblogs_count`; the `DELETE`: the boost),
  records the `Undo`, hides the boost from everyone, its booster included, takes one off its booster's
  `statuses_count` and its original's `reblogs_count`, and deletes its reblog notification with that notification's
  pushes, at most 1,329 rows in all. The status-delete job then writes the `Undo`'s targets while the receipts are
  kept (the receipts, the followers at that time and every earlier delivery of the `Announce`) and deletes the
  receipts and the boost in batches of at most 500 rows; the unreblog asks for the job's round. The booster may boost
  the original again at once, and a retried unreblog or `DELETE` by the id of a boost withdrawn since answers 404 and
  changes nothing, as do an unfavourite and an unbookmark by that id. Breaking: the `Undo` is sent once the job has
  written its targets, behind earlier jobs, and a follower who leaves before then without any delivery evidence of
  the boost is not reached ([docs/threat-model.md](docs/threat-model.md), VIS-3, RES-6, ID-7). Migration 0075;
  `wrangler.jsonc`: unchanged.
- A local account's profile link check no longer checks the same values again and again without reaching the last
  one. A round that ran out of its time (four slow links can take longer than it) re-armed the check with its attempts
  reset, and the next claim spent its time on the same slow links that had not verified. A value checked and not
  verified is now recorded until the next save, so a later claim checks only the values left, and a save's values are
  all checked within four claims, at least five minutes apart, while the Store answers each claim in time (a claim
  answered too late leaves its values for the next one); a save clears the record, so every value it keeps that is
  not verified is checked again, as in Mastodon. A record also drops values the fields no longer hold, and writes
  what it keeps in canonical form, so an imported row cannot keep a value from being recorded
  ([docs/threat-model.md](docs/threat-model.md), RES-6; [docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  Profile credentials). Migration 0076; `wrangler.jsonc`: unchanged.
- `kopje-admin verify-conversion` counts the notifications a remote account owns, which the conversion drops, as
  `notifications:owner-remote` in `dropped`, and fails on them unless `--accept-deletions` is given, as the conversion
  does ([docs/cutover.md](docs/cutover.md)). No migration; `wrangler.jsonc`: unchanged.
- The media sweep deletes its rows, and schedules the tombstone of an upload that never completed, with the time taken
  after the R2 delete of their objects, not before it, so a slow delete no longer makes that tombstone fall due early.
  No migration; `wrangler.jsonc`: unchanged.

### Instance changes

- Store schema: adds fourteen migrations (0072 to 0085), applied on the first request after the deploy; a rollback to
  an earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, the fourteen together took 17.6–17.9 seconds (median
  17,804 ms) in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable
  Object SQLite, the Store-wide foreign-key check included. The times below are of each file on that store. A dump
  whose rows are past these bounds is refused on import.
  - `0072_activity_tracking`: the empty `activity_counts` and `activity_logins` with their CHECKs, and triggers that
    hold `activity_api_enabled` to `true` or `false` (an existing row holding anything else is deleted, so it reads
    as on). It creates tables, so the upgrade checks every reference of the Store; of the existing tables it reads
    one `instance_settings` key, and it rewrites no row. 5,889 ms in one local run of the migration bench, the
    Store-wide foreign-key check included.
  - `0073_actor_document_revision`: `accounts.document_revision` (an integer from 0 to 2^53 - 1, 0 on every existing
    row), added with a constant default and no CHECK, so it reads and rewrites no row, and triggers that hold it to
    that bound. 26 ms for this file in one local run of the migration bench, the Store's foreign-key check skipped as
    declared.
  - `0074_last_status_lookup`: the triggers that keep `accounts.last_status_id` recreated with the same effect, their
    lookup pinned to `statuses_feed`; it reads and rewrites no row. 50 ms for this file in one local run of the
    migration bench, the Store's foreign-key check skipped as declared.
  - `0075_boost_withdrawal`: `statuses_reblog` rebuilt without its uniqueness, so a withdrawn boost can wait for its
    job beside a new boost of the same original, and `statuses_account_reblogs` replaced by the unique
    `statuses_account_reblogs_kept` over the boosts not withdrawn. Each index is built by a scan of `statuses`; no
    row is rewritten. It drops a unique index, so the upgrade checks every reference of the Store: 7,483 ms for this
    file in one local run of the migration bench.
  - `0076_field_link_checks`: `local_accounts.unverified_links` (NULL on every existing row, or the values checked
    and not verified since the last save), added with no default or CHECK, so it reads and rewrites no row, and
    triggers that hold it to its stored bound. 5 and 6 ms for this file in two local runs of the migration bench,
    the Store's foreign-key check skipped as declared.
  - `0077_remote_media`: the empty `remote_media`, `remote_media_objects` and `remote_media_usage` (its one row at
    zero) with their indexes and the triggers that hold every column to its stored bound. It creates tables, so the
    upgrade checks every reference of the Store; it reads and rewrites no existing row. 6,408 ms in one local run of
    the migration bench, the Store-wide foreign-key check included.
  - `0078_featured_tags_order`: the index `featured_tags_account_id` on `featured_tags (account_id, id)`, built by
    one scan of `featured_tags`; it rewrites no row. 28 to 31 ms for this file in three local runs of the migration
    bench (100,000 featured hashtags), the Store's foreign-key check skipped as declared.
  - `0079_filter_text_units`: `statuses.filter_text_units` (NULL on every existing row, or the length of the
    status's filter text as its writer measured it), added with no default or CHECK, so it reads and rewrites no
    row, and triggers that hold it to its stored bound and clear it when the status's text changes without a new
    measure. 5 ms for this file in two local runs of the migration bench, the Store's foreign-key check skipped as
    declared.
  - `0080_inbound_job_attempts`: `inbound_jobs.attempts` and `due_at` (0 and NULL on every existing row: every job
    fresh), their CHECKs holding each row to one retry state, and the indexes `inbound_jobs_fresh` and
    `inbound_jobs_failing`; it reads every job and rewrites none. 17 to 18 ms for this file in two local runs of the
    migration bench (10,000 jobs), the Store's foreign-key check skipped as declared.
  - `0081_account_invitations`: the empty `account_invitations` with its CHECKs, its email and username unique
    ignoring ASCII case, a cap of 10 rows and a trigger that refuses any change of a row; it reads and rewrites no
    row. It creates a table, so the upgrade checks every reference of the Store: 6,039 to 7,746 ms for this file
    in four local runs of the migration bench, at load averages of about 7 to 27.
  - `0082_public_replies`: the index `statuses_public_replies` on `statuses (in_reply_to_id, id)` over the public and
    unlisted replies that are not withdrawn, built by one scan of `statuses`; it rewrites no row. 1,532 ms for this
    file in one local run of the migration bench (2,000,000 statuses, 1,000,000 of them replies), the Store's
    foreign-key check skipped as declared.
  - `0083_kept_boosts`: replaces the index `statuses_reblogged_by` on `statuses (reblog_of_id, id)` with the same
    over the public and unlisted boosts that are not withdrawn, rebuilt by one scan of `statuses`; it rewrites no
    row. It drops an index, so the upgrade checks every reference of the Store: 7,004 ms for this file in one local
    run of the migration bench (2,000,000 statuses, 200,000 of them boosts), at a load average of about 3.5.
  - `0084_family_job_attempts`: `attempts` and `due_at` (0 and NULL on every existing row: every job fresh) with
    their CHECKs, and a `_fresh` and a `_failing` index, on `quote_revocations`, `domain_block_cleanups`,
    `notification_request_jobs`, `notification_clears`, `notification_dismissals`, `moderation_jobs` and
    `remote_moderation_jobs`; it reads each of those tables, and rewrites the values earlier builds stored through
    JavaScript numbers into what they meant (a notification request job's cursor becomes inclusive; a REAL follow
    bound, a numeric follower or severing cursor become the INTEGER those builds resumed at). 56 to 111 ms for this
    file in four local runs of the migration bench with those values seeded, the Store's foreign-key check skipped as
    declared.
  - `0085_retraction_staging`: the empty `retraction_stagings` and `retraction_reach` with their CHECKs, the index
    `retraction_stagings_ended`, the partial index `outbound_activities_staging` (it reads `outbound_activities`
    once) and the trigger `outbound_activities_staging_ended`; it rewrites no row. It creates tables, so the upgrade
    checks every reference of the Store. The range 0072 to 0085 took 14,339 to 14,581 ms (median 14,387 ms) in three
    runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, the Store-wide foreign-key check included.
- `wrangler.jsonc`: no change.

## [0.1.0-rc.23] - 2026-10-24

A twenty-third release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Link trends (`GET /api/v1/trends/links`, and the OAuth admin's `GET /api/v1/admin/trends/links`), as Mastodon
  works them out: every 5 minutes the cron's trends round counts the accounts that posted or boosted a link (its card's
  URL after redirects) in the newest 4,000 public posts since yesterday, scores the links with 5 or more today against
  yesterday, and keeps 200 allowed and 50 for review. A link is listed with the card of its newest appropriate public
  copy (an article link with a title, a description, a provider name, a stored image and a supported language) and
  its seven-day `history`, the `Accept-Language` language first. Nothing is listed until reviewed: a link is allowed by
  its own review, else by its publisher's (the longest reviewed suffix of its domain); `trendable_by_default` does not
  apply, as in Mastodon ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), MD-5).
- The link timeline (`GET /api/v1/timelines/link?url=`), as Mastodon's: the public posts, not boosts, by discoverable
  authors who have not moved, whose card has a link that is listed and allowed now, newest first under the viewer's
  blocks, mutes and domain blocks, paged by `max_id`, `since_id` and `min_id` (20 by default, at most 40; `limit=0`
  answers `[]`), with next and prev links on every page that shows a post. Any other link, and every link while
  trends are off, answers 404 ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), MD-5).
- The Access admin reviews links and publishers: `GET /admin/trends/links`, `GET /admin/trends/publishers`,
  `POST /admin/trends/links/approve|reject` (`{url, publisher?}`; with `publisher`, the publisher that decides the
  link, dropping the link's own decision) and `POST /admin/trends/publishers/approve|reject` (`{domain}`), and
  `kopje-admin trends links|publishers`, `trends approve-link|reject-link <url> [--publisher]` and
  `trends approve-publisher|reject-publisher <domain>`, each logged (`PreviewCard`, `PreviewCardProvider`).
  `kopje-admin trends` with no kind lists links too.
- A local upload's `blurhash`, avatars and headers included: computed from a third Images output, the raw RGBA
  pixels of its preview's own input and transformation, read within the preview's checked size, and shown by the
  `MediaAttachment` entity. A Note's `Document` carries it, with Mastodon's `toot:blurhash` context term, when the
  attachment has one. When the RGBA output fails, is not of the preview's size, or is given up (5 seconds after it
  starts, or a minute before the upload's deadline), the upload is still accepted, without a blurhash (Mastodon fails
  it), and `kopje.media.no_blurhash` is logged; a 9422 from it alone answers 200. `kopje-admin media-rebuild` computes
  one for each row it makes again, keeping the stored one when the RGBA output fails; a 9422 from it stops the run
  after that row. Uploads stored by an earlier release keep none ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Media).

### Changed

- A card image's blurhash is computed from a second Images output of the same fetched image and transformation, as
  raw RGBA pixels, instead of decoding the stored WebP in the Worker: the Worker decodes no image, and the package
  ships no WebP decoder and no `.wasm` file in `dist/`. Each image now charges `IMAGES_CARD_MONTHLY_TRANSFORMS` up to
  twice, once right before each output (Images may bill the two as one transformation), so the same share stores at
  most half as many images with a blurhash. When the RGBA output fails, is not of the image's size, or the share runs
  out between the two outputs, the image is still stored, without a blurhash; a claim given up at its deadline or one
  whose fence was lost is not stored, as before ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Link
  previews).
- Breaking for the Store RPC: `recordCard`'s card fields carry the link type (`linkType`) and the final URL
  (`finalUrl`), and `trendsRound` answers `links` beside `tags` and `statuses`.
- The trends round's row-heap cap is 33,855,900 bytes (was 8,222,200): it holds the link part's reads too.
- An upload, avatar or header now charges three transformations to `IMAGES_MONTHLY_TRANSFORMS` and to the account's
  share (the full image, the preview and the preview's RGBA, which Images may bill as one with the preview, so the
  count is a ceiling), instead of two; `kopje-admin media-rebuild` charges a rebuilt row three, to
  `IMAGES_MONTHLY_TRANSFORMS` only. A custom emoji, and a rebuilt emoji's row, still charge two. At the defaults, 4,000
  transformations cover 1,333 uploads a month and an account's share 133.

### Instance changes

- Store schema: adds one migration (0071), applied on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the representative
  store defined in `test/bench/migration-cost.ts`, migration 0071 took 11.3–11.9 seconds (median 11,812 ms) in three
  runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object SQLite, the
  Store-wide foreign-key check included. It creates tables, so the upgrade checks every reference of the Store; it
  rewrites no row. A dump whose rows are past these bounds is refused on import.
  - `0071_link_trends`: three columns on `status_cards` (the link type, the final URL and whether the card is a
    public status's), defaulted so no existing card trends, the table's two triggers recreated over every column
    with the rule that only an attached card with a final URL under a public status is public; two partial indexes
    (the public cards by final URL, the public boosts by original), each built by reading `status_cards` or
    `statuses` once; and the empty `trend_links`, `link_trend_reviews` and `link_provider_reviews` with their
    triggers.
- `wrangler.jsonc`: no change. No new outbound request: a link's card and image are the ones already fetched. To keep
  storing as many card images a month as before, double `IMAGES_CARD_MONTHLY_TRANSFORMS`; to keep as many uploads,
  raise `IMAGES_MONTHLY_TRANSFORMS` by half. Keep the two together within what the account's Images allowance covers
  ([docs/setup.md](docs/setup.md), Before you start).

## [0.1.0-rc.22] - 2026-10-23

A twenty-second release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Account `fields[].verified_at` for remote accounts: when a remote actor's document is stored, the first 4 of its
  shown fields whose value is a single link (`<a href="X">X</a>`, Mastodon's markup with its spans included) to an
  `https` URL are checked by the same round of the 5-minute cron as local accounts, after them: verified when the page
  links back to the account's profile URL (or its actor id) with rel `me`, or its first rel=me link redirects there. A
  verified field shows its time and its value as a shortened link. A time is kept while the link and the profile URL
  stay; an unverified link is checked again at a later store at most once a day; a pending check expires after a day.
  Accounts stored before the upgrade are checked at their next store
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts).
- Status cards from oEmbed and `twitter:player`, as Mastodon makes them: a page's oEmbed endpoint (a JSON
  `<link>`) is tried before its OpenGraph fields, and a host's endpoint is cached for a day; a card now has a `type`
  (`link`, `photo` or `video`), `width` and `height`, and a video's `html` is an iframe of the embed's src in a fixed,
  sandboxed template (never the provider's markup). `embed_url` stays `''`. At most two GET chains a card (up to
  eight HTTP GETs, redirects included), through the same sink as pages
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Link previews).
- Status card images: a card's `image`, `blurhash` and `image_description`, as Mastodon shows them. The image
  (`og:image`, an oEmbed card's `thumbnail_url`, a photo's `url`; `https` only) is fetched by a new round of the
  5-minute cron, at most 3 a round, re-encoded once by Images to a still WebP resized to fit a box aimed at 230,400
  pixels (an output of at most 262,144 pixels and 512 KiB is accepted, as Images may round an edge up), stored in
  the media bucket and served from the instance's own `/media/…/full.webp`; the blurhash is computed in the Worker.
  A stored image is reused for 14 days by other cards of the same image URL and kept while any card names it. Off by
  default: set `IMAGES_CARD_MONTHLY_TRANSFORMS` to the transformations card images may start each month
  ([docs/setup.md](docs/setup.md), Before you start;
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), Link previews).
- `kopje.store.unavailable`: an HTTP request that met a Store unable to serve it (an upgrade, a hold, an import and
  so on) is logged with the reason, except maintenance the instance's `MAINTENANCE` setting turned on.
- [docs/observability.md](docs/observability.md): where an instance's logs are, the events to act on, what Workers
  Logs costs and what it records, and when and how to turn invocation logs or traces on, with what they then disclose.

### Changed

- The public web pages (profiles, posts, the about page, the privacy policy and terms of service, the embed and the
  error pages) and the settings page have a new look: colours follow the system's light or dark setting, a header
  names the server and links its about page, and a footer links the about page (and, on it, the documents). Times show
  in UTC with their zone; counts and dates are formatted for English. Pages keep working without script and send the
  same headers as before. The stylesheet is now served at `/assets/kopje.<hash>.css` and cached for a year;
  `/assets/kopje.css` stays for one more release for pages cached before an upgrade.
- Failure events are now logged at the `error` level, among them `kopje.store.upgrade.failed`, Store import and
  backup failures, which were logged at `info`: an operator filtering on the level sees them. A bound or degraded mode
  hit as designed stays at `warn`.
- The Store's per-status event for a scheduled status that failed to publish is renamed from
  `kopje.scheduled.publish_failed` to `kopje.scheduled.status.failed`, with `recorded` saying whether the failure was
  recorded for a retry. `kopje.scheduled.publish_failed` now only counts a round's failures. Update saved queries.
- Log events carry less request-derived text: `kopje.admin.error` logs the method, route template and error class
  instead of the path and message, `kopje.store.import.chunk-failed` the refusal code instead of the message,
  `kopje.snapshot.save-failed` and `kopje.store.snapshot.unreadable` the key's kind (`path` or `webfinger`) instead of
  the key, and `kopje.media.transform_failed` no longer passes on the image service's message.
- A boost or quote of a status by a remote account Kopje stored more than a day ago now refetches that account first,
  as Mastodon does, so its avatar, header, name and audience are current. What a failed refetch stores is in
  [docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts.
- Profile link verification admits every hop's domain policy as a Store write, before and after its DNS check (as
  link cards do), so no redirect, DNS check or request starts once the Store enters maintenance; a value whose policy
  read fails is checked again after the claim's hold instead of counting as not verified.
- The link card round fetches 3 cards at a time (was 2), within the same minute.
- Breaking for the Store RPC: a `claimCards` claim carries its host's cached oEmbed template (`oembed`), and
  `recordCard`'s card fields carry the type, the dimensions and the embed, with an optional `endpoint` to cache.
- Breaking for the Store RPC: `recordCard`'s card fields carry the image's source URL (`imageUrl`) and alt text
  (`imageDescription`), and the reservation of an upload or emoji answers `retry` (503, `upload-retry` for emoji)
  when its file token is held by another owner of the media bucket's keys (in practice never).
- Breaking for the Store RPC: `cardHopRefused` is renamed `webHopRefused` and serves both rounds; a claim of
  `claimFieldLinks` names its target (`local` or `remote`) and the instance origin, and reports the remote checks it
  expired.
- An inbound activity that needs a remote fetch (an unknown or stale key, an actor's update, an object given by id, a
  boost of an unknown status) makes fewer sequential Store calls: the Store answer that decides the fetch (the inbox's
  first read, or the answer that asks for a document) carries the signing key, still wrapped, and the domain policy's
  verdict for the fetch's first request. Redirect hops and later requests still ask the Store; an activity that
  fetches nothing is handed no key.
- Breaking for the Store RPC: `signingKey` and `followerKey` are replaced by `fetchSigner`; `inboxGate` takes `now`
  and `fetches` and answers `prefetch`; a `receiveActivity` need carries `prefetch`. While a deploy reaches the Store,
  a Store of the previous build refuses the Worker's calls at admission as a version mismatch, and the inbox spools
  the request (or replay requeues it); a missing `fetchSigner` that slips past is a narrower fallback, failing the
  fetch as one that may pass (503, so the sender retries).

### Instance changes

- Store schema: adds three migrations (0068–0070), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, migrations 0068–0070 together took 12.4–12.6 seconds
  (median 12,456 ms) in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local
  Durable Object SQLite, the Store-wide foreign-key check included. Each creates a table, so the upgrade checks every
  reference of the Store; none rewrites a row. A dump whose rows are past these bounds is refused on import.
  - `0068_remote_field_verification`: an empty `remote_field_links` table (one row per remote account with a link
    to check) with two indexes and the triggers that bound it.
  - `0069_card_embeds`: six columns on `status_cards` (the card's type and dimensions, a video's iframe src and
    dimensions), defaulted so every existing card stays a link, the table's two triggers recreated over every
    column, and an empty `card_oembed_endpoints` table (one row per host with a cached oEmbed endpoint) with its
    expiry index and the triggers that bound it.
  - `0070_card_images`: three columns on `status_cards` (the image's source URL and id and its alt text), defaulted
    so every existing card has no image, an index of the image link, the table's two triggers recreated over every
    column, and an empty `card_images` table (one row per image source URL, pending or stored) with six indexes and
    the triggers that bound it; `card_images` is not in a dump.
- New variable `IMAGES_CARD_MONTHLY_TRANSFORMS` (default 0: no card image is fetched). With it set, the cron makes
  outbound requests to card image URLs (at most 3 GETs a tick, 864 a day, each up to 4 HTTP requests with its
  redirects) through the same sink as pages, makes up to 3 Images transformations a tick within the monthly ceiling,
  and writes the images to the media bucket (`files/<token>/full`). Keep it and `IMAGES_MONTHLY_TRANSFORMS` within the
  account's Images allowance together ([docs/setup.md](docs/setup.md)).
- The cron makes outbound requests to the oEmbed endpoints the pages of status links declare (at most one more GET
  chain a card, up to four HTTP GETs with its redirects; at most 3,456 chains and 13,824 GETs a day in all), through
  the same sink as the pages.
- The cron makes outbound requests to the sites remote accounts' profile fields link to (at most 4 values a tick,
  shared with local accounts' links), through the same sink as local profile link verification.
- `wrangler.jsonc`: `observability` is now an explicit block that keeps Kopje's own log events, turns the platform's
  invocation logs off, asks the platform to remove query strings from request URLs in logs and traces
  (`redact_query_string`; verified for incoming query strings in stored invocation logs) and leaves traces off.
  Invocation logs record request headers verbatim, such as a streaming client's subprotocol, which can carry its
  access token. Apply this change unless you have accepted the invocation-log opt-in risks in
  [docs/observability.md](docs/observability.md): replace the block with `{ "enabled": true,
  "redact_query_string": true, "logs": { "enabled": true, "invocation_logs": false, "head_sampling_rate": 1 },
  "traces": { "enabled": false, "head_sampling_rate": 1 } }` and redeploy; until then the instance keeps storing
  invocation logs, query strings and request headers included. Request status stays visible in the Worker's metrics
  and in `wrangler tail`; [docs/observability.md](docs/observability.md) says when turning invocation logs or traces
  on is reasonable.

## [0.1.0-rc.21] - 2026-10-23

A twenty-first release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Account `fields[].verified_at` for local accounts: after a profile save (`update_credentials` or the settings page),
  a job round of the 5-minute cron checks each `https` field value and records when the page it names links back to
  `https://<domain>/@<username>` with an `<a>` or `<link>` whose rel has the token `me` (in any letter case), or when
  the first such link redirects there; the time shows in account entities and in `source.fields`, as Mastodon's
  `DateTime#xmlschema(3)` writes it. A save that changes a value drops its time; one that keeps it (a field renamed
  or moved) keeps it. Checks of an account are at least 5 minutes apart, and a value checked and not verified is
  checked again only after the next save. Remote accounts' fields keep `verified_at: null`
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Profile credentials).
- Status `card` (link previews): the first link of a public or unlisted original (a local post or text edit,
  a remote status's creation or significant update) is fetched by a round of the 5-minute cron, at most 6 a round, and
  its title, description, author, provider, language and publication time are kept with the status (OpenGraph,
  JSON-LD and the page title, as Mastodon's `LinkDetailsExtractor` reads them). Only `https` links on the default port
  are fetched, hosts the domain policy refuses never; private, direct and limited statuses get no card, where
  Mastodon fetches every visibility. A status that links a URL another status fetched within 14 days copies its card.
  The card is shown on the status and in a boost's `reblog`, as type `link` with no image, its title cut to 512
  JSON-escaped bytes, its description to 1,024 and its author and provider names to 512; a quoted status shows none
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Link previews).

### Changed

- A local account's fields, wherever they are shown (account entities, `source.fields`, the actor document), are,
  among its first 4 stored entries, those whose name and value are strings of at most 255 code points; a stored value
  past 16 KiB of JSON, or one that does not parse, shows no fields instead of failing the request. Only converted or imported rows
  can hold anything else ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts).
- An inbox POST makes one Store read before its activity is applied, instead of separate sequential calls for the
  domain, write admission, the inbox owner, the actor's domain block and the stored key. The shared and personal
  inboxes answer as before: 404 for an inbox of nobody, then 503 before setup, then 202 spooled while the Store
  refuses writes. One difference: when that read fails transiently, the request is spooled at once (202, replayed
  later with every check), where before a failed owner check let it through to the next calls. A replay makes the
  same read after the hand-off check.
- Breaking for the Store RPC: `inboxWritable` and `inboundDomainBlocked` are removed and `inboxGate` added. The Worker
  and the Store deploy as one build; while a deploy reaches the Store, an inbox request that meets a Store of the
  previous build is spooled (or requeued on replay) as for any version mismatch.

### Instance changes

- Store schema: adds two migrations (0066, 0067), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, migrations 0066–0067 together took 8.0–8.3 seconds
  in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object
  SQLite; most of it is the Store-wide foreign-key check that 0067's new table requires.
  - `0066_field_verification`: five `local_accounts` columns (when a check is due, its claim and the verified
    values) with the CHECKs and triggers that bound them; each of its four ALTERs with a CHECK scans the local
    accounts and no other row, and no account has a check due. A dump whose values are past these bounds is refused on import.
  - `0067_status_cards`: an empty `status_cards` table (one row per status: its link, its claim and its card) with
    four indexes and the triggers that bound it; it reads no row, and since it creates a table the upgrade checks
    every reference of the Store. A dump whose rows are past these bounds is refused on import.
- The cron makes outbound requests to the sites public and unlisted statuses link to (at most 6 pages a tick), through
  the same sink as profile link verification.
- `wrangler.jsonc`: the Queue consumer sets `"max_batch_timeout": 1`, so a batch waits at most 1 second to fill
  instead of the platform's default 5, and a delivery round or a spool replay is handed over sooner. Optional: add
  the key to your existing `queues.consumers[]` entry (keep its queue name) and redeploy; without it the instance keeps
  the longer wait. Smaller batches can mean somewhat more consumer invocations and Store calls.

## [0.1.0-rc.20] - 2026-10-22

A twentieth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Notification `filtered`: `true` on a notification the recipient's policy filtered, as `GET /api/v1/notifications`
  (with `include_filtered` or `account_id`) and `GET /api/v1/notifications/:id` show it; absent otherwise. Grouped
  notifications, notification requests and the streaming `notification` event never carry it, as in Mastodon.
- Status `application`: a local status shows the app it was posted through (`name`, and `website` or null when blank),
  to every viewer and wherever statuses are shown, streaming included; a scheduled status is published through the
  app it was scheduled through. A local boost, a status posted before this version and one whose app was removed show
  `application: null`; a remote status has no key. An edit keeps the status's app, and edit history shows none. A name
  or website past its presented bound (an app registered earlier, or imported) shows `application: null` or
  `website: null` ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Posting).

### Changed

- Breaking: Kopje's Worker config enables the compatibility flag `global_fetch_strictly_public`, so every outbound
  fetch uses public routing (NET-1 in [docs/threat-model.md](docs/threat-model.md)); an instance must add it to its
  `wrangler.jsonc` (Instance changes). The health report (`kopje-admin health`, `GET /admin/health`) gains a `runtime`
  check that fails, with the fix, while the running Worker lacks the flag, and the public `/health` then answers 503.
- Breaking: `POST /api/v1/apps` refuses a `client_name` longer than 60 characters (counted in code points), Mastodon's
  limit; it allowed 255 UTF-16 code units. Apps already registered keep their name.
- Breaking: `POST /api/v1/apps` refuses a `website` holding any of C0 controls (U+0000–U+001F), the space, DEL (U+007F),
  C1 controls (U+0080–U+009F), the other whitespace JavaScript's `\s` matches (Unicode spaces, line terminators,
  U+FEFF), and `"` `'` `<` `>` `\` `^` `` ` `` `{` `|` `}`, or longer than 2,000 UTF-8 bytes (`Website is invalid`),
  after trimming surrounding whitespace.
- A scheduled status's `params.application_id` is the client_id of the app it was scheduled through (it was always
  null).
- The statuses of a page (timelines, contexts, search, histories and lookups) are hydrated in chunks planned to at most
  448 KiB of row heap (was 704 KiB); chunking does not change the answer, and a single status is read whole whatever
  its size. Each attachment's added `remote_url`, `preview_remote_url` and `blurhash` take part of the existing answer
  budget, so an answer of very large statuses may admit fewer of them; the next page continues after the last one
  shown.
- Breaking: following or featuring a hashtag whose name, normalized, is past 256 code points or 1,024 UTF-8 bytes
  answers 422 (`Name is too long (maximum is 256 characters)`), and so does featuring one whose spelling is; Mastodon
  sets no such bound. `POST /api/v1/tags/:id/follow` and `/feature` and `POST /api/v1/featured_tags` refuse it even
  when the account already holds the name (an import's), and a remote account's featured hashtag past it is not
  learned. Unfollowing, unfeaturing and deleting such a row still work, and a restored dump keeps it.
- Breaking: the hashtag lists (`GET /api/v1/followed_tags`, `featured_tags/suggestions`, the featured hashtags of
  `GET /api/v1/featured_tags` and `/api/v1/accounts/:id/featured_tags`, and the actor's `featuredTags` collection)
  leave out a stored name past that bound, with a NUL, or whose bytes are not well-formed UTF-8 (an import's). A page
  of followed hashtags that leaves names out still links the next page by the follows it read.
- Breaking: `POST /api/v1/admin/measures` answers 422 (`measure <key> is not served`) to the OAuth admin for
  `active_users`, `interactions`, `tag_accounts`, `tag_uses`, `tag_servers` and `instance_statuses`, the whole
  request; they were left out of the answer ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), MD-2). Only
  unknown keys are left out.
- Breaking: a measure key that reads its object (`instance_*`, `tag_*`) without one answers 400, and an invalid
  `start_at` or `end_at` 422, to every caller, in Mastodon's order; only `instance_follows` did. `new_users`,
  `opened_reports` and `resolved_reports` without both dates answer 422 (Mastodon answers 500). A `start_at` or
  `end_at` whose date, as written or as a UTC instant, is before 1583-01-01 or after 9998-12-31 answers 422
  (`Invalid date supplied`).
- Breaking: with `include_subdomains`, the series of `instance_follows` counts the domain itself only, as Mastodon
  4.5.11 does; its total still counts the subdomains. Its walk counts every follow edge of the local accounts,
  pending requests included, toward the 20,000 cap, so a store with many pending requests answers 422 sooner.

### Fixed

- MediaAttachment `remote_url` and `preview_remote_url`: a remote attachment shows its URL and its icon (null without
  one); a local one shows null, as in Mastodon. A status's edit history shows them as recorded with each version.
- MediaAttachment `blurhash`: a remote attachment shows the BlurHash it was sent with when it has at most 5 by 5
  components and the length they give (Mastodon's rule), else null; one stored before this version shows null until
  its next accepted explicit `Update`, and a local upload shows null
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Media). `text_url` stays null (MD-6).
- An attachment URL, live or in edit history, shows null unless, as stored and decoded, it is within 2,048 UTF-8 bytes,
  well-formed and free of NUL, other C0 controls and DEL, and, normalized, an http(s) URL within 2,048 bytes; edit
  history showed recorded URLs unchecked, and a control in a path or query was shown percent-encoded.
- An attachment whose stored meta is not an object of dimensions (an imported `null`, say) is shown without its sizes;
  the status read failed before.
- A remote `Update` that changes only an attachment's icon records an edit, as Mastodon does; one that changes only its
  BlurHash records none.
- Account `followers_count`, `following_count` and `statuses_count` of a remote account are the `totalItems` of its
  followers, following and outbox collections, read by its background collection sync after each stored actor
  document, as Mastodon reads them; they were always 0, and follow suggestions and account search rank remote accounts
  by that follower count. The sync also fetches the outbox, and the followers collection even when the following
  collection hides its items. A collection without a count, on another origin, gone or unreadable keeps the count; one
  that may be read later is read again. A fraction is cut, a negative count is 0, and one past 2^53−1 or not a number
  is not taken. The three documents are read with at most one redirect and 512 KiB each, so they fit one round's
  fetch budget; one past either is unreadable: it gives no count, and a following or followers collection past them
  hides the account's network (one past 1 MiB already did). An existing remote account shows 0 until its document is
  stored again ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts).
- A stored count that is not an integer from 0 to 2^53−1 (an imported row) shows as 0 wherever accounts are shown,
  ranked or counted (the outbox's `totalItems`, the instance's status count).
- Tag `history` in v2 search hashtags, `GET /api/v1/followed_tags` and `GET /api/v1/featured_tags/suggestions`
  shows seven days, today (UTC) first, as `GET /api/v1/tags/:id` does; it was `[]`, on which Mastodon's web client
  fails: it reads the first day unguarded (v4.5.11 `components/hashtag.tsx:91` for search,
  `features/followed_tags/index.tsx:45` for followed hashtags). It counts public originals of available authors, the
  same for every viewer. A list counts at most the hashtag's newest 20 public posts of the seven days (the trends lists
  200), so it can count fewer than `GET /api/v1/tags/:id` ([docs/mastodon-deviations.md](docs/mastodon-deviations.md),
  Hashtags).
- `POST /api/v1/admin/measures` serves `new_users`, `opened_reports` and `resolved_reports` (with `previous_total`),
  `instance_accounts`, `instance_followers`, `instance_reports` and `instance_media_attachments` (always 0 bytes, as
  Kopje stores no remote media files) besides `instance_follows`, each computed once per request however often it is
  named. Each walks at most 20,000 rows and, for `instance_accounts` with `include_subdomains`, 10,000 known domains,
  and answers 422 past them or for a stored time not in Kopje's ISO form, never an undercount; a request of all eight
  reads at most 700,000 rows with 1,000 local accounts. The totals' windows read the dates as written, offsets kept,
  and the series' axis the instants to the microsecond, as Mastodon does
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Admin measures).
- The `instance_follows` walk can no longer read every follow before its cap: SQLite could build a Bloom filter over
  the whole table when its statistics were older than the Store's growth.

### Instance changes

- Store schema: adds two migrations (0064 and 0065), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, migrations 0064–0065 together took 9–10 milliseconds
  in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object
  SQLite; neither reads a row, so the Store-wide foreign-key check is skipped.
  - `0064_status_applications`: `statuses.application_id`, with the triggers that bound it; it reads no row, and
    existing statuses read as posted through no app. A dump whose `application_id` is past its bound is refused on
    import.
  - `0065_media_blurhash`: `media_attachments.blurhash`, with the triggers that bound it; it reads no row, and
    existing media have no BlurHash. A dump whose `blurhash` is past its bound is refused on import.
- Breaking: `wrangler.jsonc`: add `global_fetch_strictly_public` to `compatibility_flags`, as in the template
  (`"compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"]`); every instance must make this change.
  With it, every outbound fetch uses public routing, so a request to a host in the instance's own zone goes through
  Cloudflare like one from the Internet instead of straight to the zone's origin ([docs/upgrade.md](docs/upgrade.md)).

## [0.1.0-rc.19] - 2026-10-22

A nineteenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- `indexable` is stored, federated (`toot:indexable`) and shown: `PATCH /api/v1/accounts/update_credentials` and the
  settings page set it, remote actors' value is read, and Account `indexable`, CredentialAccount `source.indexable` and
  `source.discoverable` present it. It changes no search result. A remote account reads false until it is fetched
  again.
- The `contact_username` instance setting (`kopje-admin instance contact_username=…`): the address of an account Kopje
  knows, shown as `contact_account` on `/api/v1/instance` and `contact.account` on `/api/v2/instance`.
- `usage.users.active_month` on `/api/v2/instance` counts the available local accounts with an authenticated request
  in the last 28 UTC days, today included; each account's day is recorded at most once a day.
- Account and CredentialAccount `uri` (the actor id), and for local accounts `roles` (the OAuth admin's Owner role) and
  `noindex` (always false).
- Account `moved`: the account a remote account moved to, set by its actor document's `movedTo` naming an account
  Kopje knows and by a verified `Move`, and cleared by a document without one. It is shown one level deep, without
  note or fields ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Accounts).
- `GET /oauth/token/info` and `POST /oauth/introspect` (RFC 7662), as Doorkeeper answers them
  ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), OAuth).
- `POST /api/v1/admin/accounts/:account_id/action` with type `none` warns a local account: it stores the warning, with
  `text` and the named report's `status_ids`, logs it, and writes the account a `moderation_warning` notification
  (Notification and NotificationGroup `moderation_warning`) unless `send_email_notification` is false. No email is
  sent ([docs/mastodon-deviations.md](docs/mastodon-deviations.md), Admin account actions).

### Changed

- Breaking: `/oauth/authorize` refuses an unsupported `response_mode` with `unsupported_response_mode`.
- Newly started Store upgrades can skip the full foreign-key scan when all pending migrations preserve references and
  referenced keys. Resumed upgrades and retries still scan the Store; see [the upgrade guide](docs/upgrade.md).
- Breaking: avatar and header uploads from the settings page take files under 8 MB (JPEG, PNG, GIF or WebP); AVIF
  and files from 8 MB to 16 MB are refused.
- Breaking: for repeated parts of a file parameter the last one is read, as Rails does: on `POST /api/v{1,2}/media`
  a text part followed by a file now uploads, and a file followed by a text part now answers 422.
- Breaking: JSON requests exceeding 10,000 generated parameter paths or the 2,097,152 UTF-16 code-unit flattening
  budget answer 413; nesting beyond 32 levels answers 400.
- Breaking: notifications read `types` and `exclude_types` only as `types[]` and `exclude_types[]`; a value sent
  without `[]` is ignored, as Mastodon ignores it.
- Account `avatar_static` and `header_static` are a still image for an uploaded avatar or header whose served file is
  animated; images uploaded before this change, and remote accounts' images, keep the image as their static.
- The `preview_url` of a newly uploaded or rebuilt animated image, status media included, is a still image.
- Hashtag search avoids repeated status-table scans with stale Store statistics.
- Request reads and background and moderation work stay index-driven when the Store's statistics are stale: status
  presentation, context, conversations, search, tags, filters, relationships, mentions, media, login, outbound reach,
  delivery checks and receipts, inbound Flags, follow answers, purges, poll sweeps, domain restoration and report
  resolution.

### Fixed

- `POST /api/v1/apps` includes `scopes`, `redirect_uris` and `client_secret_expires_at`.
- `GET /api/v1/apps/verify_credentials` includes `id`, `scopes`, `redirect_uris` and `redirect_uri`: the
  application's, not the token's.
- The instance thumbnail is served (`/assets/thumbnail.png`), and `thumbnail` on `/api/v1/instance` is its URL.
- `languages` on `/api/v1/instance` and `/api/v2/instance` is `["en"]`.
- `GET /api/v1/preferences` includes `reading:autoplay:gifs` (false).
- A suspension resolves every report it froze when report ids pass 2^53 (imported ids): its bound and cursor are
  kept as decimal ids, so none is skipped or left out.
- `PATCH /api/v1/accounts/update_credentials` sets `avatar` and `header` from multipart files (under 8 MB each; JPEG,
  PNG, GIF or WebP), all or nothing with the other fields and with one profile Update to other servers. A file
  parameter sent as text answers 400.
- An empty JSON object for `fields_attributes` clears the profile fields, and `POST /api/v1/markers` with
  `{"home":{}}` saves the marker.
- Unlocking an account accepts pending follow requests asynchronously and sends the Accepts. Relocking stops
  acceptance; unavailable or blocked requesters remain pending.
- `POST /api/v1/statuses` and `PUT /api/v1/statuses/:id` answer 422 `Media … not found or already attached to another
  post` for a `media_ids[]` entry that is unknown, another account's, attached to another post or held by a scheduled
  post, instead of leaving it out. A scheduled post whose media is gone when it is due is dropped.
- `POST /api/v1/statuses` reads `allowed_mentions[]`: a post that would mention an account not listed answers 422
  with `unexpected_accounts`. A scheduled post is checked when it is published and dropped if it would; its
  `params.allowed_mentions` shows the list.
- Notifications (`/api/v1/notifications`, `/api/v2/notifications` and both `unread_count`): `types[]=` with an empty
  value matches no type instead of all.
- The public and hashtag timelines with `local=true&remote=true` answer local and remote posts.
- An `Idempotency-Key` is kept for one hour after the post it made; reused later, it posts anew.
- `GET /api/v2/search` reads `exclude_unreviewed` (hashtags the admin reviewed, and the exact match). With
  `resolve=true&following=true`, a resolved account the viewer does not follow is left out.
- `GET /api/v1/accounts/relationships` reads `with_suspended`: unavailable accounts (suspended, being deleted, or on a
  suspended domain) are left out unless it is true.
- `GET /api/v1/accounts/search` reads `resolve`: a `user@domain` query at offset 0 is looked up through WebFinger and
  the account found is shown first, as on `/api/v2/search`; with `following=true`, only when followed. When the lookup
  fails or cannot be stored, or the Worker is in readonly maintenance, the answer comes from local data. `limit=0`
  answers an empty list.
- `GET /api/v2/search` with `resolve=true` and a `user@domain` query checks the token again after the lookup, so a
  token that expired during it answers 401.
- `thumbnail` on `POST /api/v1/media`, `POST /api/v2/media` and `PUT`/`PATCH /api/v1/media/:id`, and
  `media_attributes[][thumbnail]` on `PUT`/`PATCH /api/v1/statuses/:id`, answer 422
  `Validation failed: Thumbnail must be blank`, as Mastodon does for images. `PUT`/`PATCH /api/v1/media/:id` takes a
  multipart body of at most 1 MiB plus 16 KiB.
- `POST /api/v1/admin/accounts/:account_id/action` answers 404 for any non-blank `warning_preset_id` (Kopje has no
  presets) and 422 for a `text` past 10,000 UTF-8 bytes or with a NUL, before any change.

### Instance changes

- Store schema: adds six migrations (0058–0063), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, migrations 0058–0063 together took 18.3–19.0 seconds (median 18.5)
  in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable Object
  SQLite with the whole Store's foreign keys verified, within the 20-second upgrade budget.
  - `0058_profile_credentials`: `accounts.indexable` and the unlock acceptance cursor, with the triggers that bound
    them; it reads the local accounts once and no other row.
  - `0059_contact_and_activity`: `local_accounts.active_on` (the day of an account's last authenticated request,
    counted as `usage.users.active_month`) and the triggers bounding the `contact_username` setting; a stored
    `contact_username` past that bound is deleted, and none is rewritten.
  - `0060_account_moves`: `accounts.moved_to_account_id` with its triggers and a partial index; every existing row
    reads as not moved.
  - `0061_account_static_images`: `accounts.avatar_static_url` and `accounts.header_static_url` with their
    triggers; every existing row reads as having its image as its static image, and no row is read.
  - `0062_account_warnings`: the empty `account_warnings` table with its index and triggers, and
    `notifications.account_warning_id` with a partial index; no existing row is changed.
  - `0063_account_warning_notifications_key`: rebuilds `notifications_natural` with the warning, over every
    notification; no row is changed.
    A dump past the new bounds is refused ([docs/dump-format.md](docs/dump-format.md)).
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.18] - 2026-10-20

An eighteenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The instance's documents and public block list, as Mastodon 4.5 serves them:
  - `GET /api/v1/instance/privacy_policy` and `GET /api/v1/instance/terms_of_service` (and `/:date`) serve the
    privacy policy and the terms of service, and `GET /api/v1/instance/extended_description` the extended
    description, each sanitized as remote HTML is. The terms of service are one current version with its effective
    date (`effective` once the date has passed, `succeeded_by` always null). A converted document's `updated_at` is
    null until it is edited.
  - `/api/v2/instance` names `configuration.urls.privacy_policy` and `terms_of_service` while they are set.
  - The web pages `/privacy-policy`, `/terms-of-service` and `/terms-of-service/:date`; `/about` shows the extended
    description and links to them.
  - `GET /api/v1/instance/domain_blocks` lists the suspend blocks by `show_domain_blocks` and their public comments
    by `show_domain_blocks_rationale` (`disabled`, `users` or `all`; unset is `disabled`), obfuscated where a block
    says so, with the SHA-256 of each domain.
- Access admins can edit public instance settings with `kopje-admin instance` or `GET`/`POST /admin/instance`.
  Changes are logged without their values. Set these settings after publishing a cutover import; see
  [Instance details](docs/setup.md#instance-details).
- Follow suggestions (`GET /api/v1/suggestions` and `/api/v2/suggestions`, which used to answer `[]`): the accounts
  the people you follow follow, Mastodon's "friends of friends", ranked by how many of them follow each account, then
  by follower count (fewest first), then newest first. Only accounts that chose to be discoverable are suggested, never
  one you follow or requested to follow, block, mute, or block the domain of, one that blocks you, or an unavailable
  one; a follow only counts when you are shown that account's following list. Mastodon's other sources (accounts the
  admin features, trending accounts, similar profiles) are not offered. v2 shows each with
  `"sources": ["friends_of_friends"]`.
  - The ranking reads bounded windows (your 1,000 newest follows, each one's 100 newest follows, 10,000 in all), so
    it is an approximation of Mastodon's: a follow outside them does not count.
  - Kopje does not learn a remote account's follower count, so it ranks one as having none: at equal counts, remote
    accounts come before local ones.
  - At most 40 accounts are suggested; an offset of 40 or more answers `[]`, where Mastodon answers 500. There is no
    15-minute cache: the list is worked out on each request, so an offset is stable only while follows, blocks,
    mutes and dismissals stay the same.
- Dismissing a suggestion (`DELETE /api/v1/suggestions/:id`) is stored, and the account is not suggested again; it
  still answers `{}` whatever the id.
- Remote custom emoji, as Mastodon 4.5 shows them: the `Emoji` tags of a remote status (a Note, a Question, a converted
  object) and of a remote account are kept, and `emojis` (which used to be `[]`) lists the ones its texts reference on
  statuses, polls (those its choices reference), edit history versions and accounts. Each object keeps what it tagged:
  an account's are replaced by every refresh and `Update`, a status's by every newer `Update` (a change of emoji alone
  adds no history entry). A boost shows none of its own and a suspended account none. `static_url` is the same as
  `url`, and images are linked, never fetched. 64 tags are read per object, and a snapshot keeps the emoji that fit
  its bounds ([docs/dump-format.md](docs/dump-format.md); 40 typical ones per status and 20 per account fit), dropping
  the rest from the first that does not fit. A reference is any shortcode between two colons, so `:aa:bb:` shows both where Mastodon shows neither.
- Local custom emoji:
  - The Access admin adds, changes, disables and enables them with `kopje-admin emoji` (`GET`/`POST /admin/emojis`,
    `POST /admin/emojis/:id`), each logged in the moderation log. An image is a PNG, GIF or WebP below 256 KiB of at
    most 1024x1024 pixels, re-encoded (GIF and WebP as WebP), and refused when the re-encoded image is 256 KiB or
    more (what Mastodon downloads); it costs two Images transformations and belongs to the OAuth admin (refused with
    `no-oauth-admin` when there is none). A shortcode is 2 to 128 ASCII letters, digits and underscores, one enabled
    emoji each, at most 1,000 enabled; a category is up to 64 characters. `--replace` disables the enabled emoji of
    the shortcode in the same step. Emoji are never deleted: a disabled one keeps its files, its place in backups and
    in every post and profile that used it.
  - `GET /api/v1/custom_emojis` (which answered `[]`) lists the enabled emoji shown in the picker, in shortcode
    order, with `category` when there is one.
  - A post, a scheduled post when it is published, an edit and a profile save keep the enabled local emoji their texts
    reference (unlisted ones too) in `emojis`, as remote emoji are kept; earlier posts keep what they showed after a
    disable or a replace.
  - Notes, the actor and its `Update` carry the `Emoji` tags of those emoji (with `toot:Emoji` in the context), and
    `GET /emojis/:id` serves any local emoji's `Emoji` object, disabled ones included. A disable, an enable or a
    replace delivers nothing; peers keep emoji by shortcode, so a replaced image can change what they show on earlier
    posts (the accepted risks in [docs/threat-model.md](docs/threat-model.md)).
  - `kopje-admin media-rebuild` holds an emoji's image to the same limits and reports one past them (`failed` with
    `emoji-input`, `emoji-output`, `emoji-too-large` or `emoji-actual`), writing and deleting nothing for it.
- Reports from other servers: an inbound `Flag` (what Mastodon sends when a user forwards a report, and Misskey when a
  moderator forwards one) files a report of each local account it names, and of a remote one only with a named status
  of it that replies to a local account, as Mastodon does. Its reporter is the remote actor, its category `other`; the
  named statuses it may attach and what the admin is shown: R34 and R37 in [docs/visibility.md](docs/visibility.md).
  The OAuth admin is notified (`admin.report`) as for a local report.
  - Its bounds (101 objects, ids within 4,096 JSON-escaped UTF-8 bytes and a comment of at most 5,000 code points,
    100 unresolved reports per remote actor) and where it differs from Mastodon (a redelivery or a Flag whose id is
    not on its actor's server files nothing): ID-6, ID-7, RES-7 and the accepted risks in
    [docs/threat-model.md](docs/threat-model.md).
- Announcements, as Mastodon 4.5 serves them:
  - `GET /api/v1/announcements` (which answered `[]`) lists the published ones, oldest first, with `read`, the
    mentions of known accounts, the hashtags, the enabled local emoji the text references and the reactions.
    `with_dismissed` is ignored, as Mastodon ignores it.
  - `POST /api/v1/announcements/:id/dismiss` marks one read, and `PUT`/`DELETE
    /api/v1/announcements/:id/reactions/:name` (which answered 404) adds or removes a reaction: a Unicode emoji or
    an enabled local custom emoji, at most 8 different ones, with Mastodon's errors.
  - The `user` stream carries `announcement`, `announcement.reaction` and `announcement.delete`.
  - The Access admin writes them with `kopje-admin announcement` (`GET`/`POST /admin/announcements`, `POST
    /admin/announcements/:id`, `…/publish`, `…/unpublish`, `…/delete`), each write logged in the moderation log
    (a delete keeps the text's first 200 characters). The text is plain text of at most 10,000 bytes, linked when
    shown.
  - Scheduled ones are published by the cron within 5 minutes, and ended ones are taken down there, with no event.
  - Where they differ from Mastodon: MD-4 in [docs/mastodon-deviations.md](docs/mastodon-deviations.md).
- Trends, as Mastodon 4.5 works them out: `GET /api/v1/trends/tags` (and `/api/v1/trends`) and
  `GET /api/v1/trends/statuses`, which answered `[]`, list the trending hashtags and posts, worked out every 5 minutes
  from stored posts with Mastodon's scores and thresholds. Nothing trends until the Access admin approves it
  (`kopje-admin trends`, logged) unless `trendable_by_default=true`, and `trends=false` turns trends off
  ([docs/setup.md](docs/setup.md#instance-details)). Which posts may trend, and for whom:
  [docs/visibility.md](docs/visibility.md) (R41). Link trends are not implemented, and where trends differ from
  Mastodon: MD-5 in [docs/mastodon-deviations.md](docs/mastodon-deviations.md). The Mastodon admin API's trends lists
  answer the public trends; its approve and reject answer 403.

### Changed

- `GET /api/v1/trends`, `/trends/tags`, `/trends/statuses` and `/trends/links` read the token a request sends, so an
  invalid one answers 401, as Mastodon's do; without a token they may be cached for 15 seconds.
- Answers of the instance endpoints Kopje did not serve change shape, as Mastodon's: an unset privacy policy or terms
  of service answers 404 `{"error":"Not Found"}` (a `/terms-of-service/:date` other than the stored date still
  answers `Record not found`), and `GET /api/v1/instance/activity` and a hidden block list answer 404 with an empty
  body. The activity stays unserved: its weekly logins count requests Kopje does not record.
- `GET /api/v1/instance/domain_blocks` now reads the token: a suspended user's is refused with 403 `Your login is
  currently disabled` whatever the settings; any other invalid token reads as anonymous.
- The upgrade (migration `0049_instance_bounds`) rewrites instance settings past their bounds and keeps no copy: a
  title is cut at 1,024 and a description at 200 code points; a contact address past 254 bytes, rules past 65,536
  bytes or not a JSON array, and an extended description, privacy policy or terms of service past 50,000 bytes are
  removed, as is any of these that is blank (only spaces, tabs, line feeds, vertical tabs, form feeds and carriage
  returns). From then on the Store refuses such a value. To recover one, restore the point-in-time bookmark taken
  before the upgrade ([docs/upgrade.md](docs/upgrade.md)), or run the conversion again for a converted one.
- `kopje-admin convert` stores the legacy settings as the Worker stores them: a blank one, or a document that
  sanitizes to no text, is dropped, and one past its bound is cut or dropped and stops the conversion unless
  `--accept-truncation` is given (the counts: [docs/cutover.md](docs/cutover.md), "What the conversion does").
  `verify-conversion` expects the same, and fails when a dropped setting is in the dump.
- A Follow whose pair has more than 32 answers still waiting is answered 503, writing nothing, until they settle; a
  server whose own retries run out meanwhile needs its user to follow again.
- A given-up answer to a Follow that a later activity superseded is deleted by the next delivery sweep instead of
  after 30 days, and no longer shows in `kopje-admin deliveries`: nothing could send it again.
- A Like id is held once in the instance (a Like under an id any favourite already holds is ignored), and a new one
  longer than 4,096 bytes (JSON-escaped UTF-8) is not stored: such a Like is ignored. An id stored before the upgrade
  keeps working whatever its length.
- An untyped Undo (an id alone) that matches nothing stored is answered 503 when the actor's retractions are at their
  cap (10,000), where it was answered 202 and not recorded: it may undo a Like or boost still on its way.
- An Undo of a Like naming a status that is not a local one, and that no stored favourite matches, records nothing:
  servers also send the Undos of reactions to other servers' posts to the reactor's followers, and these took the
  actor's retraction allowance.
- An instance domain block's `reject_reports` is enforced: a Flag from a server it covers files nothing (it was stored
  but never applied). A nearer block without it, a `noop` included, exempts its subdomains, as on Mastodon.
- A local suspension's `Update` (and the unsuspension's) also reaches the servers of the accounts that reported the
  suspended account, as Mastodon's reach includes reporters.

### Fixed

- A remote account that follows again (after its Undo, a block and unblock, a rejected request, or a remote
  suspension and unsuspension) no longer receives the earlier answers (`Accept`, `Reject`) still waiting for it in
  the delivery queue: only the new Follow's answer, or the owner's decision on a request, is sent (NET-2 in
  [docs/threat-model.md](docs/threat-model.md)). An answer a delivery attempt has already taken is still sent, so the
  two sides can disagree until the follower follows again (see the accepted risks there).
- Replacing a reaction with an Undo and a new Like now preserves the correct favourite in either delivery order. A
  favourite may hold four outstanding Like ids; another Like returns 503 until an Undo or retirement of a tracked id
  received at least seven days earlier makes room. Converted favourites and retained pre-upgrade ids have the
  compatibility limits described under ID-7 in [the threat model](docs/threat-model.md).
- `EmojiReaction` is read as a Like, as `Like` and `EmojiReact` are, and an Undo of one removes it.

### Instance changes

- Store schema: adds nine migrations (0049–0057), applied on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). On the
  representative store defined in `test/bench/migration-cost.ts`, migrations 0049–0057 together took 10.7–11.1
  seconds in three runs of the migration bench workflow on a 4-CPU GitHub-hosted runner, in workerd's local Durable
  Object SQLite, within the 20-second upgrade budget; on slower runners of the same size, 0049–0056 took up to 17.2
  seconds.
  - `0049_instance_bounds`: rewrites instance settings past their bounds (above), adds the triggers that refuse
    them, and indexes the suspend blocks by domain.
  - `0050_follow_recommendation_mutes`: the table of dismissed suggestions; it reads no existing row.
  - `0051_follow_answer_pairs`: records the remote follower of each follow answer and whether a delivery was ever
    claimed; every existing delivery of a follow answer counts as claimed, so none of them is cancelled.
  - `0052_favourite_likes`: a remote favourite's Like ids are rows of the new `favourite_likes` table, and its
    `favourites.uri` holds only the id it kept from before the upgrade, until that id's Undo. It adds the empty
    table with its indexes and triggers, and an index of the favourites by stored Like id; no existing row is
    changed. A dump past the new table's bounds is refused ([docs/dump-format.md](docs/dump-format.md)).
  - `0053_custom_emoji_snapshots`: `statuses.emojis`, `status_edits.emojis` and `accounts.emojis` hold the custom
    emoji snapshots, bounded by triggers; they read as none on every existing row, and no row is read or changed.
    A dump past their bounds is refused, and `verify-conversion` fails on a converted row holding one, reporting
    `emojis` counts by table ([docs/dump-format.md](docs/dump-format.md), [docs/cutover.md](docs/cutover.md)).
  - `0054_remote_reports`: rebuilds `reports` so that a report's reporter may be any account; a report id is never
    given twice and stays within 18 digits; one report per Flag id and reported account; the comment, uri and
    `status_ids` have stored bounds ([docs/dump-format.md](docs/dump-format.md)), and a dump past them is refused.
    Every report, notification, push and id is kept. It fails before writing anything on the conditions its
    [header](migrations/0054_remote_reports.sql) names; a stored report past the new bounds (none of Kopje's writers
    makes one) leaves the Store held until it is fixed and retried (`kopje-admin upgrade retry`,
    [docs/upgrade.md](docs/upgrade.md)).
  - `0055_local_custom_emojis`: the empty `custom_emojis` table with its index and triggers; it reads no existing
    row. A dump whose emoji image is not a kept local PNG or WebP upload within the recorded 1024-pixel edges, or
    with more than 1,000 enabled emoji, is refused ([docs/dump-format.md](docs/dump-format.md)), and
    `verify-conversion` fails on any `custom_emojis` row, counted in `emojis`.
  - `0056_announcements`: the empty `announcements`, `announcement_reactions` and `announcement_dismissals` tables
    with their indexes and triggers; the streaming journal (`stream_events`) is rebuilt to admit the announcement
    events, with its rows, ids, triggers and index kept. A dump past the new bounds is refused
    ([docs/dump-format.md](docs/dump-format.md)).
  - `0057_trends`: five empty tables (trend scores and the admin's reviews) with their indexes and triggers, and
    triggers bounding the `trends` and `trendable_by_default` settings; it reads no existing row. A dump past the
    new bounds is refused ([docs/dump-format.md](docs/dump-format.md)).
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.17] - 2026-10-19

A seventeenth release candidate of the first release, published under the npm dist-tag `next`.

### Changed

- A boost no longer shows a quote, attachments, mentions, hashtags or a poll of its own (a converted row could attach
  them to the boost): as on Mastodon, a reblog's `quote` and `poll` are null and its `media_attachments`, `mentions` and
  `tags` are empty, and its original's are shown inside `reblog`.
- A page of 40 statuses now takes about a dozen queries instead of about two hundred, and grouped notifications and
  admin reports batch their status reads too. Answers stay the same, except that the dropped quote of a boost above
  can change which other statuses' text a keyword filter matches, as the answer's text allowance is shared. A batch
  whose rows pass its memory bound is read again one status at a time and logs `kopje.presenter.row-cap-exceeded`
  with the status ids: the bound misses a row cost, so report it.
- Incoming text has U+0000 removed, and a lone surrogate (half of a character outside the Basic Multilingual Plane)
  becomes U+FFFD, one character where a read showed three: display names, bios, status content, content warnings,
  source text and media descriptions, from remote servers and from the API alike. Display names are cut at 2,048 and
  media descriptions at 10,000 code points, as Mastodon counts them, where they were cut by UTF-16 code units.
- A post whose text is only U+0000 is refused as blank, as an edit is.
- The upgrade (migration `0048_stored_bounds`) rewrites stored values past their bounds to what the API already
  shows, and keeps no copy:
  - content, source text and bios past their JSON bounds become empty; content warnings are cut to 2,730 code
    points, display names to 2,048 and media descriptions to 10,000;
  - profile, status and media URLs past their bounds become null (a media URL becomes empty), as does a media meta
    past 1,024 bytes;
  - the content, content warning and poll choices of earlier versions change the same way.

  From then on the Store refuses a write of such a value. A local status stored past a bound now shows the same value
  in its ActivityPub Note as in the API. To recover a rewritten value, restore the point-in-time bookmark taken before
  the upgrade (it restores the whole database, within the last 30 days; see [docs/upgrade.md](docs/upgrade.md)); for
  a remote row, re-derive it from its stored `raw` document (refetching does not restore content); for a converted
  row, run the conversion again from the legacy export.

- `kopje-admin convert` stores display names, profile, status and media URLs, media descriptions and the attachments
  of earlier versions as the Worker stores them, which is what the API already showed: a URL past its bound becomes
  empty (null for a profile or status URL), a long text is cut, and U+0000 is removed from text. Each change is
  counted among the normalized values as `stored:<table>.<column>`; `edits:media-field-over-bound` is now
  `stored:status_edits.media_json`. Verification expects the same values.

### Fixed

- NodeInfo, the other `/.well-known` documents and local actor documents can be read by browser clients on other
  origins (GET, and its preflight), as Mastodon allows. Elk's NodeInfo request no longer fails with a CORS error. The
  profile page stays closed to other origins as HTML.

### Instance changes

- Store schema: adds one migration, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0048_stored_bounds`: rewrites stored values past their bounds (above) and adds the triggers that refuse them.
    On a benchmark store of 1,000,000 accounts, 2,000,000 statuses, 500,000 media attachments and 100,000 earlier
    versions, the whole upgrade (a check of the media attachments, one rewrite scan of each of the four tables and
    the foreign-key check of the whole Store) took 7.4 to 8.0 seconds in three runs in workerd's local Durable
    Object SQLite. The upgrade fails, and the Store stays readonly and unchanged, with
    `CHECK constraint failed: tokened_media_url_within_2048_bytes` if the URL of an uploaded media file passes 2,048
    bytes, which Kopje never builds: report it.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.16] - 2026-10-18

A sixteenth release candidate of the first release, published under the npm dist-tag `next`.

### Changed

- Answers that present statuses stop at a response body of 8 MiB, a whole status at a time; realistic content does
  not come near it (a page of 40 long posts with polls and described attachments takes under a quarter of it):
  - a timeline, account statuses, bookmarks, favourites or quotes page that reaches it stops early and offers its
    `next` link (`prev` for `min_id`), which continues after the last status shown; the profile web page likewise.
    Pinned statuses (`pinned=true`) answer with no paging links at all, cut or not (`limit` still caps them, and
    `max_id` and `min_id` still bound them by status id); one that reaches it shows the pins that fit, in pin order;
  - a thread's context shows the nearest ancestors, within half of it, and the first descendants in the rest, and
    an edit history shows the newest versions, oldest first, as Mastodon orders them;
  - `GET /api/v1/statuses?id[]=` leaves out the ids past it, as it leaves out unknown ones;
  - search (`/api/v2/search`, and `/api/v1/accounts/search`) counts its accounts, statuses and hashtags, and the
    account `resolve=true` found, in one answer, and returns fewer results when it reaches it. A client that
    advances its `offset` by the number received continues after them; Mastodon's web client takes the short answer
    for the last one.
- Notifications, conversations, reports and the remaining lists of accounts stop at the same 8 MiB, a whole item at a
  time (a notification with its account and status, a group with the accounts and statuses it adds, a conversation, a
  report):
  - notifications (`/api/v1/notifications`), notification requests, conversations, blocks, mutes, followers,
    following, follow requests, `favourited_by`, `reblogged_by`, list members and endorsements stop early and offer
    their `next` link (`prev` for `min_id`), which continues after the last item shown;
  - grouped notifications (`/api/v2/notifications`) stop after the last group that fits, in the order the page found
    them: `next` and `prev`, and each group's `page_min_id` and `page_max_id`, are those of the groups shown, and a
    group may appear again on the next page with its older notifications. Unread counts and markers do not change;
  - the admin's report and account lists stop at a whole report or account and offer the next page. A report shows
    its statuses in order while they fit 2 MiB, the first always, so a report naming very large statuses shows fewer
    of them than it holds (the report keeps them all); its detail and action answers show it the same way;
  - the profile directory returns fewer accounts, as search does; a client that advances its `offset` by the number
    received continues after them.
- An outbox page holds its activities within the same bound, newest first, and continues after the last one shown.
  The featured collection shows its pinned Notes within it, and any pin past it by its uri. A Note shows the hashtags,
  mentions and attachments the API shows for the same status.
- The cutover's conversion stops on a local status that addresses more than 1,000 accounts, naming it
  (`statuses:local-addressing-over-bound:<object id>`), rather than drop any recipient: its Create would not fit an
  outbox page. A post's 500 characters name at most about 170.

### Instance changes

- Store schema: unchanged.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.15] - 2026-10-18

A fifteenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The admin can suspend a remote account through the Mastodon admin API (`POST /api/v1/admin/accounts/:id/action`
  with `type=suspend`, which used to answer 422) and lift that suspension (`POST /api/v1/admin/accounts/:id/unsuspend`,
  which used to answer 403), with Mastodon's answers and errors. Lifting the suspension makes the account visible
  again; ended follows stay ended, and Kopje does not fetch the account again as Mastodon does. Unlike Mastodon, which
  still delivers to suspended accounts what was queued before, Kopje checks every delivery again right before sending
  it. From the moment the suspension is saved:
  - the account is shown to nobody: its posts, boosts, notifications and interactions are hidden everywhere, its
    profile is shown blank with `suspended: true` (in the admin entity too), it is listed under `status=suspended`
    and not `active`, and its follow requests are neither listed nor accepted;
  - nothing more is sent to it but withdrawals (deletions, undos, and the rejections below), including deliveries
    queued earlier, pushes caused by it, and follows of it by local users, which are kept but not sent;
  - activities from it are ignored, except its deletions, undos and rejections. Its profile and keys stay frozen;
    only its inbox addresses can change, so the rejections reach it. An ongoing move of its followers stops;
  - its reports are resolved, and its follows of local users are ended in the background, each with a rejection
    sent to it (a pending request is removed without one), as Mastodon does.
- The admin can block domains through the Mastodon admin API (`/api/v1/admin/domain_blocks`: list, show, create,
  update and delete, as Fedilab and Fediblockhole call them), with Mastodon's entity, paging and errors, including
  Mastodon's refusal of a block that is already there or no stricter than the one ruling its domain. A block of
  severity `suspend` covers the domain and its subdomains (a more specific `noop` block exempts its own): from the
  moment it is saved, their accounts are treated as suspended (shown to nobody, sent nothing but withdrawals, their
  activities ignored but deletions, undos and rejections, and nothing fetched from them), and in the background they
  are marked suspended and their follows with local users are ended both ways, as Mastodon does. Deleting the block
  makes them visible again; ended follows stay ended. A `noop` block stores its flags and comments. Every change is
  written to the moderation log (`kopje-admin moderation-log`). Differences from Mastodon:
  - severity `silence` is not built, and answers 422; as it is Mastodon's default, so does a create without a
    severity;
  - `reject_media=true` answers 422 (Kopje keeps no copies of remote media to reject); `reject_reports` and
    `obfuscate` are stored but change nothing yet;
  - a domain of more than 8 labels, and a comment longer than 1,000 characters, answer 422, as does, like on
    Mastodon, a domain of 256 characters or more or with a label longer than 63;
  - while the background work of a block or unblock runs, the admin account lists `status=active` and
    `status=suspended` answer 503 with `Retry-After` ("moderation in progress, try again") instead of a page that
    could be wrong; searches by name or domain still answer;
  - lifting the suspension (`POST /api/v1/admin/accounts/:id/unsuspend`) of an account that only a domain block
    holds answers 403: delete or lower the block instead. An account suspended on its own and covered by a block
    answers 200 and stays suspended by the block (`suspended: true`) until the block goes.
- The measure `instance_follows` (`POST /api/v1/admin/measures`), which Fediblockhole checks before a block stricter
  than silence: the number of accepted follows by local users of the domain's accounts (with `include_subdomains`, of
  its subdomains' too), and a per-day series between `start_at` and `end_at`. Other measure keys are left out of the
  answer, as Mastodon leaves out keys it does not know. With its default `max_followed_severity` (silence),
  Fediblockhole lowers a block of a domain that local users follow to `silence`, which Kopje refuses with 422. For a
  new block, Fediblockhole logs that error and goes on with the next one; for a block it raises (an update), it stops
  the whole run with an error, leaving the rest of its list unpushed. A domain with only pending follow requests is
  blocked as asked. Differences from Mastodon:
  - a follow is counted in the series on the day it was requested, not accepted;
  - the series has at most 366 points, a request names at most 16 measure keys, and the count walks at most 20,000
    follows by local users in all; beyond any of these, the answer is 422, never a partial count. An instance whose
    users follow more than 20,000 accounts in all cannot use the measure, and Fediblockhole then stops its whole run
    with an error at the first block stricter than silence.

### Changed

- The admin's role (`role.permissions` in the credential account) is now 1080: it adds manage_federation (domain
  blocks; domain allows answer an empty list to the admin and refuse a create, as there is no limited federation
  mode) and view_dashboard (the measure above; dimensions and retention answer an empty list). Measures, dimensions
  and retention used to answer 403 to everyone.
- The follow request list leaves out unavailable requesters (suspended, or being deleted) and reads a bounded window
  of requests per page, as the other filtered lists do: it may return a short or empty page while its `next` link
  still leads on.
- One account's size is bounded. A remote bio is stored within 64 KiB as a JSON string, cut by sanitizing a shorter part
  of it so it stays valid HTML (realistic bios take at most about 28 KB), and a remote profile URL (`url`, avatar,
  header) longer than 2,048 characters is ignored, as an invalid one is. Accounts already stored are shown within the
  same bounds wherever they appear, mentions included: a longer bio as empty, a longer URL as none, the display name cut
  at 2,048 characters and the username at 255, until the account is fetched again. One account then serializes to at
  most about 123 KB (RES-3 in [docs/threat-model.md](docs/threat-model.md)).
- Pages of followers, following, follow requests, `favourited_by` and `reblogged_by` read only the profiles of the
  accounts they return.
- Answers that present many accounts at once (list members and endorsements with `limit=0`, familiar followers) stop at
  a response body of 8 MiB; 1,000 typical accounts, about 2 KiB each, still fit whole. A `limit=0` answer that stops
  short sends a `Link` header whose `next` answers the rest through `max_id`, which these answers honour, a deliberate
  deviation from Mastodon, which ignores `max_id` with `limit=0`. Familiar followers share the 8 MiB among the requested
  accounts that have followers to show, so one with large followers does not crowd out the others, and the answer does
  not depend on their order.
- One status's size is bounded. A remote status's content is stored within 128 KiB as a JSON string, cut by sanitizing a
  shorter part of it so it stays valid HTML (realistic posts at Misskey's, Pleroma's, Akkoma's and GoToSocial's limits
  take at most about 35 KB), its content warning within 16 KiB, cut at a character, and a media URL or preview longer
  than 2,048 characters is ignored, as an invalid one is. A remote status whose id is longer than 4,096 bytes is not
  stored, and an actor whose id is longer than 2,048 bytes as a serialized URL is not either. A local post or edit whose
  rendered text passes these bounds, which only hundreds of mentions of accounts with long profile URLs reach, is
  refused as too long. Statuses already stored are shown within the same bounds wherever they appear, edit history (each
  earlier attachment included), `/source` and a redacted quote included: content or source text past the bound as empty
  (the status keeps its link to the original), a content warning cut, at most 4 attachments with longer URLs as none and
  descriptions cut at 10,000 characters, and an actor or status URI past its bound as empty. The largest presented
  shapes are listed in RES-3 of [docs/threat-model.md](docs/threat-model.md).
- A status presents at most 70 hashtags, the first by name, of the up to 100 it stores, and its content links every one.
  A conversation presents at most 12 participants, the first in stored order. Mastodon presents all of them. Reading a
  status costs no more for the mentions and hashtags it stores beyond those it presents, or for hidden attachments. A
  hashtag longer than 256 characters is recorded but not presented, so a post whose such hashtag sorts before more than
  70 others presents 69.
- A presented profile or attachment URL stays within 2,048 characters once normalized or derived: an account's profile
  URL falls back from its stored URL to one derived from its actor id or from this instance, and is empty when none
  fits.
- A remote account's username follows Mastodon's remote format; a stored one outside it (converted at a cutover), or
  holding a NUL, is shown cut at 42 characters.
- `kopje-admin convert` and `verify-conversion` apply the same bounds to status content, content warnings and source
  text, of current and earlier versions, counting each cut as a truncation that `--accept-truncation` accepts. They
  refuse a remote actor id longer than 2,048 bytes as written or as a serialized URL, a status or boost URI longer than
  4,096 bytes, and a remote username outside Mastodon's remote format, and the conversion counts an earlier version's
  attachment that is shown cut (`edits:media-field-over-bound`).

### Instance changes

- Store schema: adds three migrations, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). Applied together in one upgrade, as
  an instance coming from rc.14 applies them, the three took 8.2 seconds on the benchmark store (on a loaded machine),
  within the 20-second budget for a release.
  - `0045_remote_suspension`: lets the admin suspend remote accounts. It adds two account columns, builds two
    indexes over the accounts and one over the queued outbound activities (one pass over each), drops one index, and
    adds a table: on the benchmark store of 1,000,000 accounts and 500,000 outbound activities its upgrade took 7.1
    seconds (7.0 in two more runs), most of it the overhead of an upgrade on a store that size, which an upgrade
    applying several files pays once.
  - `0046_instance_domain_blocks`: the table of instance domain blocks. It adds an empty
    table and reads nothing: on the same benchmark store its upgrade took 5.9 seconds (6.0 and 6.4 in two
    more runs), the overhead of an upgrade on a store that size.
  - `0047_status_mentions_shown`: an index of the mentions a status shows, so a status read takes them without
    passing the silent ones. It builds a partial index in one pass over the mentions: on the same benchmark store,
    with 2,000,000 mentions, its upgrade took 7.1 seconds (7.2 in another run, and 9.7 in a first run on a loaded
    machine).
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.14] - 2026-10-18

A fourteenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The admin (the account whose email is the instance's admin email) is notified when another Kopje user files a
  report (`admin.report`, as on Mastodon), with the report attached, in the notification lists of the API v1 and v2,
  the streaming API and Web Push (the `admin.report` alert). As on Mastodon, only the first unresolved report of an
  account notifies; the admin's own reports notify nobody; notification policies never filter it.
  - Only the current admin sees these notifications: when the admin email changes, or no single active account
    matches it, they disappear from every list, count, stream and push, and come back if the admin does. A report
    deleted with its reported remote account takes its notification along.
  - Difference from Mastodon: reports from other servers are not received, so they notify nobody.
- `GET /admin/reports/<id>`, which clients open when the admin taps a report notification, redirects to the reported
  account's profile. It is behind the `/admin` Access application like the rest of `/admin`: anyone else is refused
  before the report is looked up, and an unknown report answers 404.

### Changed

- Content (posts, edits, boosts, likes, follows, profile updates) is checked right before it is sent, and what is
  sent is read at that moment: it is not sent to an inbox whose recipients are all deleted or being deleted by then;
  deletions and other withdrawals still go. A delivery queued before this version knows no recipients and is checked
  by its sender only. Each delivery costs one more call to the Store.
- Lists that hide some of their rows from the viewer (timelines, account statuses, bookmarks, favourites,
  notifications, followers and following, who favourited or boosted, notification requests, list members,
  endorsements, the profile page and the outbox) read a bounded window of rows per request, so a long run of hidden
  rows (from accounts being deleted, or blocked, muted or domain-blocked by the viewer) costs a request the same as a
  short one. Such a list may now return a short or empty page while its `next` link still leads on, as Mastodon's
  lists do where it filters after paginating; clients that follow `next` reach everything behind it. A post
  hidden by its own visibility never supplies an id, and the quotes list never shows the id of a quote the reader may
  not see (stricter than Mastodon, which pages every accepted quote); a post hidden only by availability or by the
  viewer's own blocks, mutes and domain blocks may supply the id a `next` or `prev` link pages from.
- An outbox's `totalItems` is the account's post count (`statuses_count`), as on Mastodon, instead of the number of
  posts the outbox serves.

### Fixed

- Suspending an account through the admin API leaves reports filed, reopened or edited after the suspension
  unresolved, whatever times the requests carried.
- A page of remote accounts no longer risks the isolate's 128 MB memory limit when their actor documents carry huge
  profile-field lists. Each account now reads at most 16 fields, cut to their shown length and to 32 KiB of JSON, and
  shows only the leading fields whose sanitized names and values fit 32 KiB once serialized, dropping the rest whole.
  An answer of N accounts thus carries at most N × 32 KiB of profile fields (a list's 1,000 members with `limit=0`:
  32 MiB; familiar followers of 20 accounts, up to 1,600 presentations: 50 MiB). Profiles within these bounds show the
  same fields as before; existing accounts are covered without a migration.

### Instance changes

- Store schema: adds five migrations, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md). Applied together in one upgrade, as
  an instance coming from rc.13 applies them, the five took 11.0 seconds on the benchmark store with favourites and
  boosts (on a heavily loaded machine), within the 20-second budget for a release.
  - `0040_report_notifications`: lets a notification name a report. It reads each stored notification once and no
    other table: on a benchmark store of 1,000,000 accounts, 3,000,000 follows, 2,000,000 statuses and 2,000,000
    notifications its upgrade took 3.1 seconds (3.1 in a second run) in workerd's local Durable Object SQLite.
  - `0041_report_notifications_key`: lets each report keep its own notification, and processes all stored
    notifications. On the same benchmark store its upgrade took 5.0 seconds on an idle machine (5.0 in two more
    runs; up to 7.6 on a loaded one). An instance with millions of notifications should expect a pause of several
    seconds on the first request after the deploy.
  - `0042_report_action_fence`: lets a suspension tell which reports were changed after it. A suspension still
    resolving reports at the upgrade whose moderation log entry has already been pruned (the log keeps the newest
    10,000) resolves none of them: resolve them by hand in your admin client. Its work grows with the moderation log
    (at most 10,000 entries) and the suspensions still resolving reports, not with the number of reports. On the same
    benchmark store its upgrade took 3.1 seconds (3.1 in two more runs; 6.1 on a loaded machine), a pause of a few
    seconds on the first request after the deploy.
  - `0043_read_window_indexes`: indexes the following list, who favourited a post and who boosted it in their
    paging order. It builds three indexes and reads nothing else: on the same benchmark store with 2,000,000
    favourites and 200,000 boosts added, its upgrade took 8.1 seconds (8.2 and 8.6 in two more runs), of which about
    6 is the overhead of an upgrade on a store that size (0042, upgraded alone there, took 6.0 and 5.9); an upgrade
    that applies several files pays it once. Expect a pause of several seconds on the first request after the deploy.
  - `0044_delivery_provenance`: lets each delivery record the recipients behind it. It changes the schema only and
    reads no row, however many deliveries are queued. On the same benchmark store its upgrade took 5.9 seconds (5.9
    and 5.8 in two more runs), all of it the overhead of an upgrade on a store that size, which an upgrade applying
    several files pays once.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.13] - 2026-10-17

A thirteenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Kopje users can quote posts as on Mastodon 4.5. `POST /api/v1/statuses` accepts `quoted_status_id` (also in scheduled
  posts' `params`): a public or unlisted post whose policy permits it, or the poster's own post unless direct. Other
  targets, including blocks by either party, return 404 (`The post you are trying to quote does not appear to exist.`)
  before any 422, as Mastodon does. Scheduled quotes are rechecked at publication and dropped if refused. Quoting
  one's own followers-only post makes the quote followers-only; a direct quote of another author's post must mention
  them (422 otherwise). Quote text may be empty.
  - A quote of a Kopje post is accepted at once, and its author is notified (`quote`). A quote of a remote post is
    `pending` until its author's server approves it, then `accepted`; a refusal makes it `rejected`, and a later
    withdrawal `revoked`. The quoted author always sees the quote.
  - The post's text starts with an `RE:` link to the quoted post (class `quote-inline`), unless the text already
    links it, so clients and servers without quote support show the link.
  - `quote_approval.current_user` reports `denied` when the viewer cannot quote (including blocks in either
    direction), `automatic` for their own posts, and otherwise the policy's answer.
  - Clients offer quoting: Elk (it reads `current_user`), and with API version 7 (below) Phanpy, Ice Cubes and the
    official iOS and Android apps, which also show quote-policy controls and the quotes list.
  - Authors of quotes are notified when a post they quoted is edited (`quoted_update`), at most 100 per edit, newest
    quotes first.
  - Limits: Misskey ignores updates of posts, so a Misskey server keeps the first version of a quote it received
    and never learns of its approval or withdrawal. A deletion of a remote quoted post is not passed on to the servers
    that received the quote (as for boosts). A quote request, or the update announcing an approval, that falls while
    the quoting account is suspended is not sent later.
- Remote posts' quote policies are read and stored when a post is first received and whenever it is updated. Remote
  posts Kopje already stored stay unquotable until this instance receives an update of the post carrying its quote
  policy. Opening or resolving them again does not refresh it, and some may stay unquotable for good. Nothing is
  backfilled.

### Changed

- `/api/v1/instance` and `/api/v2/instance` declare Mastodon 4.5: `version` 4.5.0 and `api_versions.mastodon` 7, so
  clients switch on quote posts. Phanpy then hides the `RE:` fallback line of quotes. `/api/v2/instance` gains
  `configuration.timelines_access`, which says that anyone may read the public, hashtag and link timelines, as before.
- If a post's earlier delivery to a server is still in flight, an edit sends that server the new version followed by
  the edit, so it ends with the edited version even if the earlier delivery fails.

### Instance changes

- Store schema: adds one migration, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0039_quotes_local`: marks which quotes Kopje users wrote. It reads each stored quote once and no other table:
    on a benchmark store of 1,000,000 accounts, 3,000,000 follows, 2,000,000 statuses and 200,000 quotes its upgrade
    took 2.6 seconds (2.6 and 4.1 in two more runs) in workerd's local Durable Object SQLite.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.12] - 2026-10-17

A twelfth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Clients are shown the quote posts Kopje stores and verifies, as Mastodon 4.5 shows them. A status carries `quote`
  and `quotes_count` (its accepted quotes). Phanpy, Elk, Ice Cubes and the official iOS and Android apps embed a quoted
  post whatever the server's API version; Phanpy also shows the `RE:` line below API version 7. None of them offers a
  quote button: Kopje declares API version 6, and `quote_approval` tells every viewer they may not quote (below). Tusky
  shows the `RE:` line. Remote posts keep their `quote-inline` class, so clients can hide that line.
  - `quote` is `{state, quoted_status}`: the quoted post, presented for the same viewer (its own favourite and other
    flags, filters, media and poll), whose own `quote` is `{state, quoted_status_id}`, one level deep. A boost carries
    its original's quote in `reblog`. `state` is one of Mastodon's nine: `pending`, `rejected`, `revoked` and
    `deleted` without a post; `unauthorized` when the viewer may not see the quoted post (a public quote of a
    followers-only post, for one); `blocked_domain`, `blocked_account` and `muted_account`, with the post, when the
    viewer blocks its author's domain, blocks its author or mutes it, in that order; `accepted` otherwise, and always
    for the quoted author. A legacy quote (Misskey's, Fedibird's) is not shown until it is accepted, as Mastodon's;
    a self-quote is accepted.
  - `DELETE /api/v1/statuses/:id` answers with the quoted post of a quote in any state, when the viewer may see it,
    for redrafting.
  - `GET /api/v1/statuses/:id/quotes` (a token with `read:statuses`; an app token is answered as an anonymous viewer,
    as Mastodon's) lists the posts that quote a post the viewer may see, by their accepted quotes, newest first;
    `limit` 20 by default, at most 40. The quoted author sees every quote they may see, also those of accounts they
    block or mute, as in Mastodon; anyone else not those. Where Kopje differs from Mastodon: the cursor (`max_id`,
    `since_id`, `min_id`) is the quoting post's id, not the quote's. Each page reads a window of `limit` quotes and
    leaves out those the viewer may not list, so a page may be short or empty while its `next` link still leads on,
    as on Mastodon.
- Users on Mastodon and other FEP-044f servers can quote Kopje posts that are public or unlisted, as each post's quote
  policy allows; quoters the author blocks, or who block the author, are refused. Kopje users still cannot post quotes
  themselves (`quote_approval.current_user` stays `denied`). Edits and deletions of a quoted post also reach the
  accounts that quoted it. Requests for private and direct posts are never answered, so an answer never reveals that
  one exists.
  - Kopje users are notified of new quotes (`quote`, filtered by notification policies like a mention, and available
    to push subscriptions), and always see quotes of their own posts.
  - The quoted author can revoke a quote with `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke`
    (`write:statuses`; Android's "Remove quote", Phanpy's revoke): 404 for a post the caller may not see or a quote
    that is not of it, 403 for someone else's post, otherwise 200 with the quoting post (a stand-in showing only its
    id, address, time, author and visibility when its author blocks the caller). The quoter's server and everyone
    who received the post are told; a revoked approval never becomes valid again.
  - Limits, as on Mastodon: a quoter whose quote was revoked can ask again and is accepted again while the policy
    allows it (a narrower policy or a block stops that). Where Kopje differs: a revoke also rejects each request it
    answered for the quote, so a Mastodon server that processes the withdrawal before an earlier approval still ends
    with the quote removed; one that processes an approval and a rejection at the same moment can still keep it.
- Quote policies, as Mastodon 4.5 has them: who may quote a post. Posts publish their policy to other servers, and
  Kopje's answers to quote requests follow it.
  - `POST /api/v1/statuses` takes `quote_approval_policy`: `public`, `followers` or `nobody`; none (or a blank one)
    is the account's default; any other value is answered 422 `Record invalid`, as Mastodon. A private or direct
    post always gets `nobody`. A scheduled post keeps the policy it was sent with, or the account's default when it
    was scheduled, in its `params` (`quote_approval_policy`), and is published with it.
  - `PUT /api/v1/statuses/:id` takes `quote_approval_policy` only when it is sent, as Mastodon 4.5.5. Where Kopje
    differs: a change of the policy alone is not an edit (no history entry, no `edited_at`).
  - `PUT` and `PATCH /api/v1/statuses/:id/interaction_policy` (`write:statuses`) change the policy of one's own post
    (none sent is the account's default) and answer with the post: 404 for a post the caller may not see, 403 for
    someone else's, then 422 for another value. The official Android app's "Change quote policy" uses it. A change
    is sent to other servers as an update of the post; quotes already accepted stay, as on Mastodon.
  - `source[quote_policy]` on `PATCH /api/v1/accounts/update_credentials` sets the account's default (`public`
    until changed; another value is refused with 422), shown in `source` of `verify_credentials` and as
    `posting:default:quote_policy` in `GET /api/v1/preferences`, as the official iOS app's default quote policy
    setting uses it.
  - Every status carries `quote_approval`: the `automatic` and `manual` flags of its policy (`public`, `followers`,
    `following`, `unsupported_policy`, in Mastodon's order; a boost shows its original's), and `current_user`, which
    is `denied` for every viewer while Kopje cannot post quotes itself. Posts written before the quote policies
    existed have `nobody`, and so does every remote post: Kopje does not read other servers' policies.

### Changed

- An edited post reaches a server that has never been sent it as the new version followed by the edit (one extra
  delivery to that server, the first time only), so a server that fetched the post on its own (to boost or quote it)
  also ends with the edited version.

### Instance changes

- Store schema: adds three migrations, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0036_quotes_list`: adds the index the quotes list reads (each status's accepted quotes in quoting-post order). It
    reads the quotes once and no other table: on a benchmark store of 1,000,000 accounts, 3,000,000 follows,
    2,000,000 statuses and 200,000 quotes its upgrade took 2.4 seconds (2.3 in a second run) in workerd's local Durable Object SQLite.
  - `0037_quote_policy`: adds each status's quote policy (every stored post gets `nobody`) and each local account's
    default (`public`). It changes the schema alone, reading and rewriting no status: on the same benchmark store its
    upgrade took 2.3 seconds (3.2 in a second run) in workerd's local Durable Object SQLite.
  - `0038_quote_requests`: adds the approvals of quotes of local posts and the record of answered quote requests.
    It reads each stored quote once and no other table: on the same benchmark store its upgrade took 2.5 seconds
    (2.6 in a second run) in workerd's local Durable Object SQLite.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.11] - 2026-10-17

An eleventh release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The streaming API's `list` stream (`read` or `read:statuses`, with `list` naming one of the account's lists) carries
  the list's timeline: `update` and `status.update` when a status enters it or one in it is edited (as
  `GET /api/v1/timelines/list/:id` would show it at its place), and `delete` when a status or boost it held is deleted.
  The stream is echoed as `["list", "<id>"]`. A missing `list` answers `Missing list name parameter`, another
  account's list `Not authorized to stream this list` (401), as Mastodon; a value that is not a list id answers
  `Invalid parameter` (400).
- The `direct` stream (`read` or `read:statuses`) carries `conversation` whenever one of the account's conversations
  changes (a new status, read or unread, its last status deleted), as the conversation list presents it. Deleting a
  conversation sends nothing, as in Mastodon. Where Kopje differs: after a burst (accepting a request that adds many
  conversations at once) only the 20 newest changes are sent; the conversation list shows the rest.
- `notifications_merged` (payload `"1"`) is sent on `user` (with `read` or `read:notifications`) and
  `user:notification` when the account's last pending accepted notification request has had its notifications
  unfiltered, or a dismiss replaces it, as Mastodon's. Where Kopje differs: nothing is sent when the sender's purge
  cancels the job.
- The `public`, `public:local`, `public:remote`, `public:media`, `public:local:media` and `public:remote:media` streams,
  and `hashtag` and `hashtag:local` (with `tag`), carry `update` and `status.update` (`read` or `read:statuses`) when a
  public status that is not a boost is posted or edited, as `GET /api/v1/timelines/public` (with `local`, `remote` and
  `only_media`) or `GET /api/v1/timelines/tag/:tag` (with `local`) would show it at its place, presented as REST
  presents it to the account, with its matching filters in `filtered`. As Mastodon's: `public*` leaves out replies to
  others and the hashtag streams keep them; a status whose author the account blocks, mutes or domain-blocks, whose
  author blocks the account, or that mentions an account the account blocks or mutes, is not sent; a post published
  more than 6 hours before it arrived is not sent as `update`; and `delete` (the id) is sent for a public status, never
  a boost, on the streams it would have reached: its local or remote stream, the media streams if it had media, and
  the hashtag streams of its hashtags (`hashtag:local` for a local status).
  - The `tag` is echoed as the client sent it (`["hashtag", "#Cats"]`) and matched as Kopje normalizes hashtags, so
    `#Cats` and `cats` are one subscription. A missing `tag` answers `Missing tag name parameter`; one over 256
    bytes, as sent or normalized, answers `Invalid parameter` (400).
  - Where Kopje differs from Mastodon: an account the status's author blocks is sent no `delete` of it; there are no
    chosen languages or feed access settings to apply, and no silenced accounts.
  - Every stream Mastodon's streaming server knows is now served. Only other names (Ice Cubes' `local`, for one)
    answer `{"error":"Unknown stream type","status":400}`; announcements and server-sent events are still not
    served.
- Quote posts received from other servers are stored and verified, as Mastodon 4.5 does (FEP-044f). Nothing shows them
  yet: the API, the web pages and the notifications are unchanged, and a quote is still seen as its `RE:` link.
  - A post that quotes another (Mastodon's `quote`, or Misskey's and Fedibird's `_misskey_quote`, `quoteUrl` and
    `quoteUri`) keeps its quote, with every path that stores a post: delivered, boosted, found by search or fetched
    as a pin. A quote of a deleted post (a `Tombstone`) is kept as deleted. A quoted post embedded by its own author
    is taken as embedded, so a followers-only self-quote its server serves to nobody is still verified.
  - A quote is accepted when it quotes its own author's post, or when the quoted author's approval (the stamp, a
    `QuoteAuthorization` fetched from its own server) names exactly that quote of exactly that post. Other quotes stay
    pending, as Mastodon keeps them; one whose stamp is gone is rejected. Verification fetches the quoted post and its
    author when Kopje does not have them, runs in the background rounds the delivery asks for (seconds later, or at
    the next cron run), signed by a local recipient or follower when there is one, and is retried five times over
    about 15 hours; a verification that needs more fetches than a round allows goes on in the next round from where
    it stopped. A post first stored only as the target of a quote is verified like any other once it is delivered,
    boosted, searched for or pinned for itself.
  - The quoted author's `Delete` of a stamp revokes the quotes of their posts approved by it, for good; nobody else's
    `Delete` of the same address revokes anything of theirs. The same `Delete` relayed by
    another server (the quoting server forwards it) is applied when it carries the author's own signature (a Linked
    Data Signature or an FEP-8b32 proof); without one, Kopje only checks the stamp again.
  - Kopje's own posts now say that nobody but their author may quote them (`interactionPolicy.canQuote`), as Mastodon
    already assumes of a post without a policy.

- The admin API's accounts are served to the admin: the role's `manage_users` is granted with local suspension
  (below), so `GET /api/v1/admin/accounts`, `GET /api/v2/admin/accounts` and `GET /api/v1/admin/accounts/:id`, and
  `POST .../enable`, `unsilence`, `unsensitive`, `approve` and `reject`, as described for 0.1.0-rc.10, now answer the
  admin; everyone else is still answered 403. `GET /api/v1/accounts/verify_credentials` shows the admin's role with
  the permissions served (`1040`: manage_reports and manage_users).
- Local suspension through the admin API: `POST /api/v1/admin/accounts/:id/action` with `type` `suspend` suspends a
  local account, and `none` resolves the report named by `report_id`, if any; the answer is `{}`.
  `POST /api/v1/admin/accounts/:id/unsuspend` lifts a local suspension and returns the account.
  - A suspended account is unavailable at once: hidden as before, and every access token, web session, unused
    authorization code and push subscription it had is refused from that moment, also after it is unsuspended, so
    the user signs in again, which works as soon as it is unsuspended. This needs no clock: each credential carries
    the account's credential epoch, which a suspension moves. Its tokens are deleted afterwards, in the background.
  - Its unresolved reports filed before the suspension are resolved, in the background, unless the admin changed one
    since, even in the suspension's own millisecond; a report filed later stays open.
  - Other servers are sent an `Update` of its actor, redacted and marked `suspended`, and on unsuspension one of the
    full actor, as Mastodon sends them: to its remote followers, the remote accounts its posts of the two days
    before the suspension mention, and those it followed or asked to follow in those days. The audience is gathered
    in the background, in bounded rounds, so the `Update` leaves within minutes rather than at once.
  - While suspended, the account's posts, boosts and other activities still waiting for delivery are dropped when
    the queue reaches them, which it does within moments; only its retractions (deletes, undos) and the
    suspension's `Update` go out. A delivery already in flight when the suspension commits may still be sent.
  - Where Kopje differs from Mastodon: `disable`, `sensitive` and `silence` are answered 422
    `Validation failed: Type is not included in the list`, as an unknown type is (Kopje has none of these states);
    `suspend` of a remote account is answered 422 for now; `text` and `warning_preset_id` are accepted and dropped
    (Kopje keeps no warnings and sends no email); no action may target the admin's own account (403), as Mastodon
    refuses the Owner acting on the Owner; report resolution and the `Update`s finish in background rounds; and the
    `Update`s' recent mentions and follows count at most 2,000 inboxes each that no earlier source of the same
    `Update` reached, where Mastodon counts each source's own distinct inboxes.
- `POST /admin/accounts/unsuspend` and `kopje-admin account unsuspend <username>` (Access only) unsuspend a local
  account as the admin API does, logged with the Access identity. It recovers a suspended admin, whom no admin can
  unsuspend.

### Fixed

- The streaming API no longer sends a status (`update`) or an edit (`status.update`) over and over, with turns that
  never end, when it reaches more listeners than one turn of the fan-out serves (a status in the home timelines of more
  than 64 listening accounts, for one): the turn that went on with the event's remaining listeners moved its position
  back to where it resumed, so the next turn sent them the event again. Each listener now receives it once. A
  notification, which has one recipient, was not affected.

### Instance changes

- Store schema: adds four migrations, applied in order on the first request after the deploy; a rollback to an
  earlier version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0032_streaming_lists`: rebuilds the streaming journal (at most a 4,096-id span of rows) to admit conversation
    events, adds a column of the streaming position, lets a list subscription journal statuses and edits (the
    journal's triggers recreated), adds the per-account conversation mark table (left out of dumps and backups, as the
    other streaming tables are), a `stream_seq` column on conversations with a constant default and an index on it,
    and recreates the trigger that moves a conversation's last status back so it also takes the owner's next change
    sequence. It reads each conversation once, for the index, and the journal's rows; nothing else: on a benchmark
    store of 1,000,000 accounts, 3,000,000 follows and 2,000,000 statuses its upgrade took 2.3 seconds in workerd's
    local Durable Object SQLite.
  - `0033_quotes`: adds the empty `quotes` and `quote_revocations` tables, their indexes and the triggers that keep
    the new `statuses.quotes_count`. The column has a constant default and no constraint, so stored statuses are
    neither read nor rewritten; nothing is backfilled (stored posts keep their quote properties in `raw`), so the
    migration's work does not grow with the instance: on the same benchmark store its upgrade took 2.2 seconds.
  - `0034_admin_suspension`: adds the credential epoch columns to the local accounts and the OAuth tokens, and the
    empty tables of the moderation jobs and their staged audience. The columns have a constant default, so it reads
    no row: on the same benchmark store its upgrade took 2.2 seconds (2.7 in a second run).
  - `0035_streaming_public`: lets a `public*` or hashtag subscription journal public statuses that are not boosts,
    and their edits (the journal's status triggers recreated), and adds the table of a deleted public status's
    streaming tombstone (left out of dumps and backups, as the other streaming tables are). It creates a table and
    triggers and reads no row: on the same benchmark store its upgrade, with the kernel's bookmark and schema
    verification, took 2.2 seconds.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.10] - 2026-10-16

A tenth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The streaming API's `user` stream (`read` or `read:statuses`) carries the home timeline, as Mastodon 4.5's does:
  `update` when a status or boost enters it (the account's own included), `status.update` when a status in it is
  edited, and `delete` (the id) when a status or boost the account could see is deleted or unboosted. Each status is the
  one `GET /api/v1/timelines/home` would show at its place, presented as REST presents it to the account.
  - An edit of a post that mentions the account (one whose mention notification its list shows) is also sent as
    `status.update` on `user` when the token has `read` or `read:notifications`, and on `user:notification`, as
    Mastodon sends edits to the accounts a post mentioned.
  - As Mastodon, a post published more than 6 hours before it arrived (a remote post fetched late) is not sent as
    `update`.
  - `public*`, `hashtag*`, `list` and `direct` still answer `{"error":"Unknown stream type","status":400}`.
  - Where Kopje differs from Mastodon: at most 40 boosts of a deleted status are deleted on each account's stream,
    those by the account and by accounts it follows; nothing is sent when an account is purged; and a post of a
    followed hashtag is sent even when a page of home read from the top would leave it out behind 40 or more newer
    posts the account's home hides (`max_id` paging shows it at its place).
- The Mastodon admin API's 63 routes (`/api/v1/admin/*` and `GET /api/v2/admin/accounts`) are routed, each with its
  admin scope and an optional token, as Mastodon's. None is served yet: each answers as Mastodon answers a caller whose
  role lacks the route's permission.
  - `GET /api/v1/admin/trends/tags`, `/links` and `/statuses` answer `[]`, as the public trends do.
  - `GET`, `PUT`, `PATCH` and `DELETE` of one domain block, domain allow, IP block, email domain block or canonical
    email block answer 404 `Record not found`: Kopje stores none.
  - Every other route answers 403 `This action is not allowed`, to everyone, the admin included.
  - A token sent must be valid, or the answer is 401. It must cover the route's scope, or the answer is 403
    `This action is outside the authorized scopes`. An app token is let through, as by Mastodon.
  - The admin these routes will serve is the one local account whose email equals `admin_email`, compared trimmed
    and lowercased. There is none when `admin_email` is unset or empty, when no local account matches, when the match
    is suspended, or when two accounts match; nothing is picked then. The match is read in each request, so existing
    tokens follow a change of `admin_email` at once. `/setup` after bootstrap uses the same match.
  - `GET /admin/health` (Access only) shows `oauthAdmin`: `status` (`ok`, `unset`, `none`, `suspended` or
    `ambiguous`) and the matched `username`.
- The admin API's reports are served to that admin (the role's `manage_reports`), as Mastodon 4.5 serves them:
  `GET /api/v1/admin/reports` and `GET`, `PUT` and `PATCH /api/v1/admin/reports/:id`, and `POST .../assign_to_self`,
  `unassign`, `resolve` and `reopen`. Everyone else is still answered 403, a missing report included.
  - The list shows the unresolved reports, or with `resolved` (whatever its value, as Mastodon) the resolved ones,
    by `account_id` (the reporter) and `target_account_id`, newest first, with `Link` headers. It holds 100 reports
    by default and at most 200, and stops early, offering the next page, once its reports name 100 statuses.
  - A report shows its reporter, reported account, assignee and resolver as admin accounts (a local account's email
    and role; for a remote account the fields of a missing user are null), its rules, and the statuses it names
    that its reporter may still see; Mastodon shows them all.
  - `PUT` and `PATCH` change `category` and `rule_ids` with Mastodon's validations and messages; an unknown
    category is answered 422 where Mastodon fails.
  - The reporter's report shows `action_taken` once it is resolved.
  - `GET /api/v1/accounts/verify_credentials` shows the admin's role as `Owner` (id 3) with the permissions
    served (`16`); every other account keeps the default role.
- The admin API's accounts, for the admin once Kopje grants the role `manage_users`, which it does with local
  suspension (until then these routes still answer 403 to everyone, the admin included): `GET /api/v1/admin/accounts`,
  `GET /api/v2/admin/accounts` and `GET /api/v1/admin/accounts/:id`, and `POST .../enable`, `unsilence`,
  `unsensitive`, `approve` and `reject`.
  - The lists take Mastodon's filters: v1's names and defaults (active local accounts unless `remote` or a state is
    sent; the last state sent wins; `staff`), and v2's `origin`, `status`, `permissions=staff` and `role_ids`
    (one or many), with `username` (a prefix, a leading `@` dropped), `display_name` (a prefix), `email` (a
    prefix), `by_domain` (which replaces the origin, v1's default included, as in Mastodon), `ip` and
    `invited_by`. An unknown `origin` or `status` is answered 400 `Unknown origin: x` or
    `Unknown status: x`. Newest first, with `Link` headers; 100 accounts by default and at most 200.
  - Unlike Mastodon, v2 reads the v1 names Fedilab sends it (`local`, `remote`, the five states, `staff`) when no
    v2 filter name is sent: exactly one of `local` and `remote` gives the origin, exactly one state gives the
    status, so Fedilab's "all" lists every account.
  - No account is pending, disabled, silenced or sensitized, and no IP or invite is recorded: those filters, and
    roles other than Owner (`3`) and the default role (`-99`), list nothing. An account being deleted is listed as
    suspended, as its entity shows it.
  - A username, display name or domain search reads at most 2,000 accounts: a broader one is answered 422
    `search term too broad; add a filter or a longer prefix`, where Mastodon pages through it. A domain with more
    than 2,000 known accounts needs a username prefix too. Prefixes are literal (Mastodon reads `_` and `%` in them
    as wildcards) and compare letters case-insensitively in ASCII only.
  - `enable`, `unsilence` and `unsensitive` change nothing, log the action and return the account (`enable` needs a
    local account); `approve` and `reject` are answered 403, as Mastodon answers them for an approved user.
- The moderation log: every admin write through the admin API, and every account repair through `/admin`, is
  recorded with who made it (the admin's account and client, or the Access identity), in the write's transaction.
  It keeps the newest 10,000 entries. `GET /admin/moderation-log` and `kopje-admin moderation-log` show it, to
  Access only. Dumps and backups carry it; the cutover has none to carry.
- `POST /admin/accounts/email` and `kopje-admin account set-email <username> <email>` (Access only) set a local
  account's email, refusing one another local account has after trimming and lowercasing. It repairs a missing or
  ambiguous admin match.

### Instance changes

- Store schema: adds four migrations, applied in order on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0028_streaming_home`: adds the triggers that journal a status inserted while an account subscribes to `user`,
    and an edit while one subscribes to `user` or `user:notification`, the empty `stream_delete_viewers` table (a
    delete's capture), a column of the streaming position and an index of the subscription registry. The registry
    and the position hold only the open sockets' rows (every socket closes on the deploy), so its work does not grow
    with the Store. The new table is left out of dumps and backups, as the other streaming tables are.
  - `0029_admin_reports`: adds the reports' moderation columns (when resolved and by whom, the assignee, the time of
    the last change) and their indexes, replacing two, and the moderation log table. It reads only the reports: on a
    benchmark store of 1,000,000 accounts, 3,000,000 follows, 2,000,000 statuses and 10,000 reports its upgrade took
    2.3 seconds in workerd's local Durable Object SQLite.
  - `0030_admin_accounts`: adds an index of the accounts' lowercased display names, for the admin's display name
    search. It reads only the accounts: on the same benchmark store its upgrade took 2.8 seconds.
  - `0031_admin_accounts_available`: adds an index of the accounts whose deletion has not started, by id, so the
    admin's list of active accounts skips none awaiting their purge. It reads only the accounts: on the same
    benchmark store its upgrade took 2.8 seconds.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.9] - 2026-10-16

A ninth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- A remote account's pinned posts, featured hashtags and hidden network, learned as Mastodon 4.5 learns them:
  `GET /api/v1/accounts/:id/statuses?pinned=true` and `GET /api/v1/accounts/:id/featured_tags` now show a remote
  account's, and its `hide_collections` is shown and hides its followers and following lists as a local account's
  setting does.
  - Kopje reads the account's `featured` and `featuredTags` collections, and whether its `followers` or `following`
    collection hides its items, each time it stores the account's profile, in the background rounds a few minutes
    apart at most. A pinned post it does not have is fetched, signed by a local follower of the account if it has
    one. An `Add` or `Remove` of a post or a hashtag to the account's own featured collection (or of a hashtag to its
    featuredTags collection) changes one pin or featured hashtag at once.
  - Pins and featured hashtags are shown by the same rules as a local account's: a followers-only pin only to the
    account's followers, nothing of an account that blocks you. A featured hashtag counts, when it is shown, the
    account's public and unlisted posts with it among the newest 200 Kopje has of it.
  - A sync reads the featured collection, the followers and following collections, and the featuredTags collection
    as three parts, each applied as soon as it is read; a round reads the parts not read yet, so one cut short by the
    fetch budget is read in the next round. The pinned posts Kopje does not have are fetched in later rounds, as many
    as each round's fetch budget allows, and one that cannot be fetched is dropped. A collection that cannot be read
    for now (a timeout, a 5xx) is read again later, at most three times in a row without progress, and leaves what
    was learned as it was meanwhile; the pending pinned posts are fetched even then. A profile update while a sync
    runs is read again afterwards, with its own three tries.
  - Where Kopje differs from Mastodon: an account keeps at most 20 pins and 10 featured hashtags (Mastodon keeps any
    number for a remote account), from the first 20 items of its featured collection and the first three pages of its
    featuredTags collection; a collection is read only on the account's own server, and a pin only when it is the
    account's own post there; a followers or following collection that cannot be read for now hides nothing unless the
    other one hides its items (Mastodon takes it as hidden); a featured hashtag of a remote account counts its posts
    among the newest 200 Kopje has of it (Mastodon counts them all and keeps the count); a newly learned pin is
    ordered as the collection lists it (the first is the newest); and a remote account's featured hashtag links to
    `/@username@domain/tagged/:tag`, which leads to its profile on its server (Mastodon's link,
    `/@username/tagged/:tag`, names a local account of the same username).
- The streaming API's WebSocket, as Mastodon 4.5's streaming server serves it, for the notifications: clients open
  `wss://<domain>/api/v1/streaming` (any path below it is taken too) with the token as the subprotocol (echoed, as
  masto.js needs) or in the `Authorization` header, then send
  `{"type":"subscribe","stream":"user:notification"}` (or `user`, or `?stream=` on connect). `user:notification`
  (`read` or `read:notifications`) and `user` (`read` or `read:statuses`, with notifications only if the token also has
  `read:notifications`) carry `notification` events: each new notification the recipient's list shows, as REST
  presents it, and not one their notification policy filtered, as Mastodon. Other streams (`public*`, `hashtag*`,
  `list`, `direct`, and a name Mastodon does not know) answer `{"error":"Unknown stream type","status":400}`, and
  `user` carries no `update`, `status.update` or `delete` yet. `GET /api/v1/streaming/health` answers `OK`. SSE is not
  served (a request that is not an upgrade answers 404); no surveyed client uses it.
  - Delivery is at most once and live, with no replay: a client reads REST again after a gap, as with Mastodon.
  - A socket closes when its token is revoked, its web session signed out or its account suspended (at the next
    write), and when the token expires (within 5 minutes); every socket closes on each deploy, as Durable Objects
    drop WebSockets then, and clients reconnect.
  - Limits: 16 sockets per account (429 `Too many connections`), 256 per instance (503), 16 subscriptions per
    socket (`Too many subscriptions`), and incoming messages of text only (1003), at most 4 KiB and 120 a minute
    (1008).
  - Where Kopje differs from Mastodon: there is no protocol ping every 30 seconds (hibernated sockets are answered by
    the platform without waking the Store); the message rate counts every message a socket sends; and the token is
    not taken from an `access_token` query parameter, which would reach the platform's request logs (masto.js and
    Ice Cubes send it as the subprotocol), so a request with only that answers 401 `Missing access token`.

### Instance changes

- Store schema: adds two migrations, applied in order on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0025_remote_collections`: lets `status_pins` and `featured_tags` hold any account's rows (each table is rebuilt
    and its rows copied), adds `accounts.hide_collections`, and adds the empty `collection_syncs` and
    `collection_pins_pending` tables. Only local accounts have pins and featured hashtags until then, at most five and
    ten each, so its work grows with the local accounts alone (about four rows read per pin or featured hashtag). The
    new column has no default and no constraint, so the remote accounts and their statuses are neither read nor
    rewritten.
  - `0026_streaming`: adds the streaming API's registry of subscriptions, journal of events and position, and a
    trigger that journals a new unfiltered notification while its recipient has a subscription. It only creates
    empty tables (and the position's row) and the trigger, so its work does not grow with the Store. The three
    tables are left out of dumps and backups: they describe one object's open sockets.
- `wrangler.jsonc`: unchanged. The sockets live in the Store, which already exists, so no Durable Object migration
  (and no rollback barrier) is added.

## [0.1.0-rc.8] - 2026-10-16

An eighth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- oEmbed, as Mastodon 4.5 has it: `GET /api/oembed?url=` (no token) answers a `rich` embed of a status, with
  `author_name`, `author_url`, `provider_name`, `provider_url`, `cache_age` (a day), `width` (`maxwidth`, 400 by
  default) and `height` (`maxheight`, else null), and HTML that links to the status and loads `/assets/embed.js`. The
  script replaces the link with an iframe of the status's embed page, `/@username/:id/embed`, sized to the post. A
  status can be embedded exactly when its page shows it: a public or unlisted post, not a boost, of a local account that
  is not suspended; anything else, and any URL that is not a status page or object URI of this instance, answers 404.
  The embed page is the one page other sites may frame; every other page still refuses framing.
  - Where Kopje differs from Mastodon: the URL must name the status's author (`/@alice/:id` of another account's
    status answers 404, as its page does), and `/@alice@this.domain/:id` and the object URI (`/ap/o/...`) are taken;
    the HTML says "View on Kopje" without Mastodon's logo; the script is at `/assets/embed.js` (Mastodon:
    `/embed.js`) and frames only the `blockquote` embeds (not the older `iframe` ones).
- The follow limit of Mastodon 4.5 (`FollowLimitValidator`, at its defaults): `POST /api/v1/accounts/:id/follow` refuses
  a new follow or follow request with 422 and `Validation failed: You cannot follow more than 7500 people` once the
  account follows 7,500 accounts, or, past that, 1.1 times its followers (rounded). Pending requests do not count;
  changing an existing follow's options, authorizing a request (locally or by a remote `Accept`) and a `Move`'s
  follower transfer are not limited, as in Mastodon. It is an admission rule on the account's own follows, not a
  bound on what a home timeline reads.
  - Where Kopje differs from Mastodon: the limit and ratio are fixed (Mastodon reads `MAX_FOLLOWS_THRESHOLD` and
    `MAX_FOLLOWS_RATIO`).
- Attribution domains, as Mastodon 4.5 has them: `PATCH /api/v1/accounts/update_credentials` takes
  `attribution_domains[]` (the websites allowed to credit the account as the author of their articles), normalized as
  Mastodon does (surrounding whitespace and an `http://`, `https://` or `*.` prefix removed, blanks and duplicates
  dropped) and validated with its messages (each a domain name, at most 100). The credential account shows them in
  `source.attribution_domains` (`[]` when none), and the actor document publishes them as `attributionDomains` when
  there is one, which reaches other servers with the account's Update.
- An about page at `/about`: the server's title (else its domain), description, rules and contact address, as the
  instance endpoints give them. `/api/v2/instance` names it as `configuration.urls.about`, and the instance actor's
  `url` already pointed there.

### Changed

- A full Tag (`/api/v1/tags/:id` and its `follow`, `unfollow`, `feature` and `unfeature`, `/api/v1/followed_tags`,
  `/api/v1/featured_tags/suggestions` and the hashtags of `/api/v2/search`) has Mastodon's `id` (sent since 4.3.1).
  Kopje has no table of hashtags, so the id is derived from the normalized name (its 64-bit FNV-1a hash cut to 63
  bits, in decimal): the same on every endpoint and instance. No route takes it back; `/api/v1/tags/:id` still takes
  the name, as in Mastodon.
- Instance rules have Mastodon's `hint` and `translations` on every endpoint that shows them (`/api/v1/instance`,
  `/api/v2/instance`, `/api/v1/instance/rules`): the hint is the `hint` of a rule given as an object in the `rules`
  setting (else `""`), and `translations` is `{}`, since Kopje stores none. The about page shows the hint under its
  rule.
- `/api/v1/instance` and `/api/v2/instance` declare Mastodon `4.4.0` (was `4.0.2`), and `/api/v2/instance` adds
  `api_versions: { "mastodon": 6 }`, the number Mastodon 4.4 sends. Clients choose APIs by these numbers, and every
  API they switch on up to 6 is now served: grouped notifications (`/api/v2/notifications`), the notification policy,
  the link timeline, `delete_media`, the `blur` filter action, featured hashtags and OAuth PKCE. With this, Phanpy,
  Ice Cubes, Moshidon and the official iOS and Android apps use grouped notifications, Phanpy and Tusky offer the `blur`
  filter action, the official Android app signs in with PKCE, and the official iOS app shows an account's featured
  tab. Kopje stays below 7 (Mastodon 4.5) because 7 tells clients that quote posts are served, and they are not yet.
  - The official iOS app also shows a default quote policy in its privacy settings at 6. Kopje ignores it: no one can
    quote a Kopje post whatever it says.
  - `/api/v2/instance` has Mastodon 4.4's other fields with Kopje's values: `icon` (none), `configuration.urls`
    `about` (the about page), `status`, `privacy_policy` and `terms_of_service` (null),
    `configuration.accounts.max_pinned_statuses` (5), `configuration.media_attachments.description_limit` (1500),
    `configuration.limited_federation` (false), and `registrations.reason_required` (false), `min_age` and `url`
    (null).

### Fixed

- Authorizing a local account's follow request counts the follow in that account's `following_count` at once (it was
  counted only at the account's next follow change).

### Instance changes

- Store schema: adds one migration, applied on the first request after the deploy; a rollback to an earlier version
  needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0024_attribution_domains`: adds `local_accounts.attribution_domains`, an empty list for every account. Adding a
    column with a constant default reads no row, so its work does not grow with the Store.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.7] - 2026-10-16

A seventh release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The notification policy and notification requests, as Mastodon 4.5 has them: `GET`, `PATCH` and `PUT` of
  `/api/v1/notifications/policy` (`filter_not_following`, `filter_not_followers`, `filter_new_accounts`,
  `filter_private_mentions`, each true for filter and false for accept) and `/api/v2/notifications/policy`
  (`for_not_following`, `for_not_followers`, `for_new_accounts`, `for_private_mentions`, `for_limited_accounts`, each
  `accept`, `filter` or `drop`), with the `summary` of pending requests; `GET /api/v1/notifications/requests` (40 by
  default, at most 80, with Link headers), `GET /api/v1/notifications/requests/:id`,
  `POST /api/v1/notifications/requests/:id/accept` and `/dismiss`, the bulk `POST /api/v1/notifications/requests/accept`
  and `/dismiss` (`id[]`), and `GET /api/v1/notifications/requests/merged`. Scopes are `read:notifications` and
  `write:notifications` (or `read` and `write`).
  - A notification from an account you do not follow, from one that has not followed you for three days, from an
    account younger than 30 days you do not follow, or a private mention from an account you do not follow that
    answers none of your private mentions of it, is accepted, filtered or dropped as your policy chooses. Mentions,
    favourites, boosts, follows and follow requests are filtered or dropped; posts, edits and poll ends never are.
    By default, as on Mastodon, private mentions are filtered and the rest accepted.
  - A dropped notification is not written. A filtered one is written but left out of the notifications, the grouped
    notifications and both unread counts unless you ask with `include_filtered=true` (or, in v1, `account_id`); it is
    not pushed, joins no group, and a private mention does not reach your conversations. A filtered mention opens or
    updates a request for its sender, which counts up to 100 of them.
  - Blocking an account deletes its request and the permission you gave it by accepting one.
  - Accepting a request lets its sender through from then on, shows the sender's filtered notifications, and adds
    the private mentions among them to your conversations. Dismissing one deletes the sender's filtered notifications.
    Both happen in the request for up to 2,000 of the sender's notifications and in the background rounds for the
    rest; `merged` answers false until an accepted request's notifications are all shown.
  - Where Kopje differs from Mastodon: Kopje has no silenced accounts, so `for_limited_accounts` is kept but never
    matches, and no staff role that bypasses blocks, so no sender is exempt as staff; a follow counts from when it was
    requested, not when it was accepted; a request's count is kept as its mentions arrive, so deleting one of them
    does not lower it and the request stays until it is answered; the summary looks at 100 requests at most (Mastodon
    names that limit, but its query counts all of them); a v2 value other than `accept`, `filter`, `drop` or 0 to 2
    answers 422 (`'x' is not a valid for_not_following`) and changes nothing, where Mastodon answers 500; a v1 form
    value of `false` or `0` accepts, where Mastodon filters for any value sent; a domain block keeps the permissions of accepted requests from accounts there (Mastodon's
    AfterBlockDomainFromAccountService deletes them), so after an unblock those senders pass your policy again; the bulk
    forms take at most 100 ids
    (more answer 422); and `merged` reflects the work an accepted request has left, which Kopje runs in rounds a few
    minutes apart rather than at once. As on Mastodon, the bulk dismiss deletes the requests alone and leaves their
    filtered notifications, and `GET /api/v1/notifications/:id` and `GET /api/v2/notifications/ungrouped-:id` show a
    filtered notification.
- Reports, as Mastodon 4.5 has them: `POST /api/v1/reports` (`account_id`, `comment`, `category`, `rule_ids[]`,
  `status_ids[]`, `forward`, `forward_to_domains[]`), under the `write:reports` scope (or `write`), answered as Mastodon's
  Report entity. The report is stored for the instance's moderation; nothing else shows it yet.
  - The reported account must be available, and each reported status one of its statuses you may see on its profile
    (a private one only if you follow it, a direct one only if it mentions you); anything else answers 404, as on
    Mastodon. Blocking the account does not stop you from naming its statuses.
  - `rule_ids` make the category `violation` and must name rules of `GET /api/v1/instance/rules`, each once; a
    comment is at most 1,000 characters. Errors answer 422 in Mastodon's words.
  - With `forward` true, a report of a remote account is sent as a `Flag` from the instance actor (it does not name
    you) to the account's server when its domain is in `forward_to_domains` (by default its own; `forwarded` says
    whether it was), and to the servers of the accounts the reported posts reply to on the listed domains. It carries
    your comment and the addresses of the account and the reported posts.
  - A report stays when a reported post is deleted, naming it by its id; it goes with the reported account when a
    remote account is deleted.
  - Where Kopje differs from Mastodon: nobody is notified of a new report, as Kopje has no admin notification (no
    staff notification or email); Kopje has no admin view of reports yet; a report names at most 100 posts and 100
    forward domains (more answer 422, where Mastodon sets no limit); an unknown category answers 422
    (`Category is not included in the list`), where Mastodon answers 500; the `Flag` goes to a server's shared inbox
    when the account has one (as Kopje sends every activity without `to`), where Mastodon sends it to the reported
    account's personal inbox; its id is `https://<domain>/actor#reports/<uuid>`; and the application a report was made
    with is not kept.
- Mastodon 4.5's remaining small endpoints, under Mastodon's scopes, answered as Mastodon answers when the feature has
  nothing to show or is not configured: `GET /api/v1/annual_reports` (none),
  `GET /api/v1/instance/translation_languages` (`{}`), `GET /api/v1/emails/check_confirmation` (`true`) and
  `DELETE /api/v1/suggestions/:id` (`{}`); 404 for
  `GET /api/v1/timelines/link`, `GET /api/v1/annual_reports/:id`, `POST /api/v1/annual_reports/:id/read`,
  `POST /api/v1/announcements/:id/dismiss`, announcement reactions, `GET /api/v1/instance/terms_of_service/:date`,
  `POST /api/v1/statuses/:id/translate` and `GET /api/v1_alpha/async_refreshes/:id`; and 403 for
  `POST /api/v1/emails/confirmations`. `GET /api/v1/peers/search` finds up to 10 known peers by domain prefix, and
  `PATCH /api/v1/push/subscription` updates as `PUT` does.
- The profile directory, `GET /api/v1/directory`, as Mastodon 4.5 has it (token optional, any scope): the discoverable
  accounts, the most recently active first (`order=active`, the default; accounts that have not posted come last) or
  the newest first (`order=new`), all of them or the local ones (`local=true`), 40 by default and at most 80 by `limit`,
  from `offset`. A local account is listed when its owner made it discoverable, a remote account when its actor says
  `discoverable: true`. Suspended accounts and accounts being deleted are never listed, and a signed-in viewer is not
  shown the accounts they block or mute, those on domains they block, nor those that block them. An answer without a
  token may be cached for 15 seconds, as Mastodon's.
  - Where Kopje differs from Mastodon: an offset above 400 answers no accounts, and a page looks at most twice offset
    plus limit accounts of the directory, so when more than half of them are hidden from you (accounts you block or
    mute, say), that page comes back shorter; `order=active` goes by an account's newest public, unlisted or private
    post or boost as stored, the one its `last_status_at` shows, so the account moves back when that post is deleted,
    and accounts that have not posted are ordered newest first (Mastodon leaves their order open); an unknown `order`
    reads as `active` (Mastodon fails); Kopje has no silenced accounts, and it does not record that an account moved, so a moved
    account stays listed while its actor says it is discoverable.

### Changed

- Hashtags are normalized as Mastodon 4.5 normalizes them (HashtagNormalizer): NFKC, lowercase, Latin letters with
  diacritics folded to ASCII by Mastodon's table, and the characters a hashtag cannot hold dropped. `#Café`, `#cafe`
  and `#CAFÉ` are one hashtag, as on Mastodon, wherever a hashtag is named: in a posted or received status (a received
  `Hashtag` loses every `#` with the rest), on hashtag timelines, in home through a followed hashtag, in search, on
  the tagged profile page, and among featured hashtags, so featuring `blahaj` after `BLÅHAJ` is refused as taken.
  A hashtag in status text that leaves nothing once normalized (a lone combining mark) stays text, and hashtag search
  drops the spaces of its query rather than finding nothing. The cutover and `verify-conversion` name hashtags the same
  way. Stored names are renormalized by the migration below.
- Clearing notifications (`POST /api/v1/notifications/clear` and `/api/v2/notifications/clear`) and dismissing a group
  (`POST /api/v2/notifications/:group_key/dismiss`) answer as before, and what they remove is gone at once from the
  lists, a notification by id, the grouped notifications, both unread counts and the pushes waiting; the request
  deletes up to 2,000 notifications and the background rounds delete the rest, so however many notifications others
  sent, one request's work is bounded. A notification that arrives afterwards shows as usual.

### Instance changes

- Store schema: adds five migrations, applied in order on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0019_tag_normalization`: renames the stored hashtags (`status_tags`, `tag_follows`, `featured_tags`) to
    Mastodon's normalization. Names that become one are merged: a status keeps one row of the hashtag, an account
    keeps its earliest follow and its earliest featured hashtag (with its spelling), and the featured hashtags left
    are recounted from the account's statuses; a featured hashtag merged away sends no `Remove`, since Mastodon
    servers already hold the names as one featured hashtag. A name that leaves nothing is deleted. A stored name
    made from a word-final capital sigma keeps its `ς` (Mastodon would store `σ`), since the stored name cannot tell
    it from a typed `ς`. It reads each table once to find the names with a character other than `a`–`z`, `0`–`9`
    and `_`, walks each such distinct name's characters, and rewrites the rows of the renamed names through indexes,
    so its work grows linearly with the hashtag rows stored.
  - `0020_notification_policies`: adds `notifications.filtered` (every stored notification stays shown), the
    partial index of unfiltered notifications the lists read, and the tables of notification policies, permissions,
    requests and their background work. Adding the column reads no row; building the index reads each stored
    notification once and writes an entry for each, so its work grows linearly with the notifications stored.
  - `0021_directory`: adds `accounts.last_status_id` (each account's newest public, unlisted or private status, kept
    by triggers as statuses are stored, deleted or hidden), fills it with one lookup per account through an index, and
    indexes the discoverable accounts by the directory's two orders. Its work grows linearly with the accounts
    stored, whatever the statuses.
  - `0022_reports`: adds the table of reports. It only creates an empty table and its indexes, so its work does not
    grow with the Store.
  - `0023_notification_clears`: adds the empty tables of cleared notifications and dismissed notification groups
    waiting to be deleted. It reads no row.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.6] - 2026-10-16

A sixth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- `GET` and `POST /oauth/userinfo`, as Mastodon 4.5 has it: for a token with the `profile` scope, the OpenID Connect
  claims of its account (`iss`, `sub`, `name`, `preferred_username`, `profile`, `picture`). A token without `profile`
  is refused with 403, an app token with 422.
- `GET /.well-known/oauth-authorization-server` (RFC 8414), as Mastodon 4.5 has it: the OAuth endpoints, including
  `userinfo_endpoint` and Mastodon's `app_registration_endpoint`, the scopes, and the supported response types and
  modes, grant types, client authentication methods and PKCE methods.
- Filters, as Mastodon 4.5 has them: `/api/v2/filters` with keywords (`keywords_attributes`, `_destroy`) and statuses,
  `/api/v2/filters/:id/keywords`, `/api/v2/filters/keywords/:id`, `/api/v2/filters/:id/statuses` and
  `/api/v2/filters/statuses/:id`, and the v1 `/api/v1/filters` over the same filters. Every status shown to you carries
  in `filtered` your active filters that match it, whatever their context and action, and your client hides or warns by
  context, as with Mastodon. An account has at most 50 filters, a filter 20 keywords and 200 statuses. A status is
  matched on the beginning of its text: at most 10,000 characters each, and a response's statuses share 400,000 (short
  ones whole, long ones on an equal share), so a page is matched in full but a keyword deep in a long status of a very
  large thread may be missed (filtered statuses always match). Keywords match case-insensitively by simple Unicode case
  folding; the multi-character folds Mastodon also applies (ß and ss, İ and i̇) do not match. Deleting a v1 filter also
  deletes its filter when that leaves it with no keyword and no status.
- Conversations in the Mastodon API, as Mastodon 4.5 has them: `GET /api/v1/conversations` (paged by the last status
  with Link headers, 20 by default and at most 40), `DELETE /api/v1/conversations/:id` and
  `POST /api/v1/conversations/:id/read` and `/unread`. Scopes are `read:statuses` and `write:conversations` (or `read`
  and `write`); another account's conversation answers 404.
  - Your direct statuses, and the direct statuses you are notified of as a mention, are grouped by thread and by the
    other accounts in them. A received status that names its conversation, as Mastodon's do, joins that thread even
    when it arrives before the status it replies to. A new status from someone else marks the conversation unread; your own does not.
  - Deleting a status takes it out of its conversations; a conversation with none left goes. Deleting a
    conversation keeps its statuses, and a later one makes a new conversation. Blocking an account ends your
    conversations with it.
  - A conversation's last status is shown only while you may still see it (its author is not suspended and does not
    block you); otherwise it is `null`.
  - The conversations of the direct statuses already stored are made when the instance upgrades, and the cutover
    makes them of the statuses it carries.
- Timeline markers in the Mastodon API, as Mastodon 4.5 has them: `GET /api/v1/markers` (`timeline[]`: `home`,
  `notifications`; other names are ignored) and `POST /api/v1/markers` (`home[last_read_id]`,
  `notifications[last_read_id]`), each marker with its `last_read_id`, `version` and `updated_at`. Scopes are
  `read:statuses` and `write:statuses` (or `read` and `write`). An update that changes a marker counts a version; the
  same value changes nothing. `last_read_id` is kept as sent, up to 255 characters; a blank one answers 422 with
  Mastodon's message. Updates are applied one at a time, so two at once both succeed instead of one answering 409.
- Scheduled statuses, as Mastodon 4.5 has them: `POST /api/v1/statuses` with `scheduled_at` answers a
  `ScheduledStatus`, checked as a post is, at least 5 minutes ahead, at most 300 per account and 25 per day (a time
  not in the future posts at once). `GET /api/v1/scheduled_statuses` lists them, and `GET`, `PUT`, `PATCH` and
  `DELETE` on `/api/v1/scheduled_statuses/:id` show, move and delete one. The cron publishes each when it is due
  (within its 5-minute schedule) as an ordinary post, and drops one that no longer passes (the status it replies to is
  gone, or its account is suspended); one that fails with an error is retried four times over about five hours, then
  dropped. An `Idempotency-Key` that scheduled a status answers with it on a repeat, with or without `scheduled_at`.
  Media attached to a scheduled status is kept until it is published or deleted.
- Polls, as Mastodon 4.5 has them: `POST /api/v1/statuses` takes `poll[options][]`, `poll[expires_in]`,
  `poll[multiple]` and `poll[hide_totals]` (2 to 4 choices of at most 50 characters, 5 minutes to a month, refused
  with media), and every status shows its `Poll`. `GET /api/v1/polls/:id` shows a poll to whoever may see its status,
  and `POST /api/v1/polls/:id/votes` (`choices[]`) votes, with Mastodon's validation and messages; a voter who blocks
  the author is refused. `hide_totals` hides the counts from everyone until the poll ends, and who voted is never
  shown. Editing a status's poll moves its end, and changed choices drop the votes cast; an edit without a poll
  removes it. A scheduled status keeps its poll and creates it on publication. When a poll ends, its local author and
  local voters are notified (`poll`, with Web Push), by the cron within its 5-minute schedule.
  - Over ActivityPub, a poll is a `Question` in its Create, Update and served object; votes in a local poll update
    it with an Update about 3 minutes after the first new vote (one for all, and one when it ends), and a vote in a
    remote poll goes to its author as Mastodon's vote Note. A received `Question` is stored with its poll, an
    Update refreshes its counts and end, and a received vote counts in a local poll once, from an account that may
    see it, and is never stored as a status.
  - Where Kopje differs from Mastodon: a poll's id is its status's id; a voter who blocks the author's domain is
    refused, since the vote could not be delivered; a remote poll keeps at most 100 choices of 1,000 code units, and a
    choice cut to that length cannot be voted for; any Note naming a choice in reply to a local poll is treated as a
    vote, never as a status; a local poll's `Question` says `closed` once the cron has ended it, within 5 minutes of
    its end; and the Update of counts reaches remote voters only for a public or unlisted status.
- `PATCH /api/v1/media/:id`, the same update as `PUT`, and `DELETE /api/v1/media/:id`, as Mastodon 4.5 has them (scope
  `write:media`): your own media only, else 404. Media a status uses, or a scheduled status holds, answers 422 with
  Mastodon's message, and so does an image the cutover kept unattached (one only earlier versions of a status show, or
  one legacy kept); otherwise the media is deleted with its files and the answer is `{}`.
- `DELETE /api/v1/profile/avatar` and `DELETE /api/v1/profile/header`, as Mastodon 4.5 has them (scope
  `write:accounts`): the account shows the default image again, the removed image's files are deleted, followers'
  servers receive the profile `Update`, and the answer is your `CredentialAccount`.
- Followed hashtags, as Mastodon 4.5 has them: `POST /api/v1/tags/:id/follow` and `/unfollow` (scope
  `write:follows`), and `GET /api/v1/followed_tags` (scope `read:follows`; newest follow first, 100 by default and at
  most 200, with Link headers). A name that is not a hashtag answers 404; any other name may be followed, used or not.
  Home also shows the public statuses, not boosts, with a hashtag you follow, from anyone, unless you block or mute
  their author or an account they mention, block their author's domain, or their author blocks you. The Tag entity
  shows `following` and `featuring` to a signed-in user wherever it appears, search's hashtags included.
  - Where Kopje differs from Mastodon: an account follows at most 100 hashtags; home shows a followed hashtag's
    statuses posted before the follow too (home is read, not filled as statuses arrive), and they leave it at once
    on an unfollow; the followed hashtags and the suggestions below show each hashtag with an empty `history`, as
    search's do; and home looks at most two pages (at least 40) of a followed hashtag's newest statuses for a page, so
    when most of them are hidden from you (say, a blocked account's), that page shows fewer of the hashtag's
    statuses.
- Featured hashtags, as Mastodon 4.5 has them: `GET` and `POST /api/v1/featured_tags`,
  `DELETE /api/v1/featured_tags/:id`, `GET /api/v1/featured_tags/suggestions` (the hashtags of your newest 1,000
  statuses you do not feature yet, the most used first), `POST /api/v1/tags/:id/feature` and `/unfeature` (scopes
  `read:accounts` and `write:accounts`), and `GET /api/v1/accounts/:id/featured_tags`, public, empty for a suspended
  account. An account features at most 10 hashtags, with Mastodon's validation and messages. Each shows the number of
  your public and unlisted statuses with it and the date of the newest, kept as you post, edit and delete. Its `url`,
  `/@username/tagged/:tag`, is your public profile page with only your posts with the hashtag.
  - Over ActivityPub, the actor publishes `featuredTags` (its featured hashtags as `Hashtag`s) and `featured` (its
    pinned statuses, below), and featuring or unfeaturing a hashtag sends your followers Mastodon's `Add` or
    `Remove` of the `Hashtag`; before an account's first one, its followers are sent the actor again, as servers that
    stored it earlier know no `featured` collection to add to. Kopje does not read the featured hashtags of remote
    accounts.
  - Where Kopje differs from Mastodon: an edit that adds a hashtag to an older status keeps the newest date rather
    than taking the older status's.
- The remaining account endpoints of Mastodon 4.5:
  - Private notes: `POST /api/v1/accounts/:id/note` (`comment`, at most 2,000 characters; a blank one deletes the
    note) answers the Relationship. Every Relationship now carries your note on the account in `note`; nobody else
    is shown it.
  - Endorsements: `POST /api/v1/accounts/:id/endorse` and `/unendorse` (also as `/pin` and `/unpin`), which answer
    the Relationship, now with a real `endorsed`; `GET /api/v1/endorsements` (yours, 40 by default and at most 80
    with Link headers, or all at once with `limit=0`, up to 1,000), which no longer answers empty; and
    `GET /api/v1/accounts/:id/endorsements` (anyone's, to anyone). You can endorse only an account you follow (else
    422 with Mastodon's message), and the endorsement goes when the follow ends, however it ends. Suspended accounts
    and accounts being deleted are not listed. Endorsements are not federated, as in Mastodon 4.5.
  - `POST /api/v1/accounts/:id/remove_from_followers` ends the account's follow of you: a remote follower is sent a
    `Reject`, as when a block ends its follow. A pending request is left alone.
  - `GET /api/v1/accounts?id[]=` shows up to 40 accounts at once, as `GET /api/v1/accounts/:id` shows each; more
    answer 422.
  - `GET /api/v1/accounts/:id/identity_proofs` answers `[]`, as Mastodon's deprecated endpoint does.
  - `POST /api/v1/accounts` (registration) answers as Mastodon does with registrations closed: 403 `Forbidden` for an
    app token with `write:accounts`, after Mastodon's token checks. Kopje has no open registration.
- The remaining status actions of Mastodon 4.5:
  - Pins: `POST /api/v1/statuses/:id/pin` and `/unpin` (scope `write:accounts`), which answer the status. You can pin
    up to 5 of your own statuses, not boosts or direct statuses; anything else answers 422 with Mastodon's messages,
    and pinning a status again answers 422 `Duplicate record`. Your statuses now carry a real `pinned`, and
    `GET /api/v1/accounts/:id/statuses?pinned=true` lists an account's pins, newest pin first, to whoever may see
    each. Your actor publishes its `featured` collection of pins (the post of a public or unlisted one, the address
    of any other), and your followers' servers are sent an `Add` or `Remove` when you pin or unpin; before an
    account's first one, pin or featured hashtag, its followers are sent the actor again. A later `Add` or `Remove` of
    the same status replaces an earlier one still waiting or given up. Deleting a pinned status unpins it.
  - Conversation mutes: `POST /api/v1/statuses/:id/mute` and `/unmute` (scope `write:mutes`) mute the conversation
    of a status you may see, and every status of it then shows `muted: true` to you. While it is muted, nothing in
    it notifies you (mentions, favourites, boosts, poll ends, edits), and its direct statuses no longer reach your
    conversations; notifications you already had stay.
  - `GET /api/v1/statuses?id[]=` shows up to 20 statuses at once, those you may see and have not filtered out by a
    block, mute or domain block, each as `GET /api/v1/statuses/:id` shows it, in the order asked; more answer 422.
  - `PATCH /api/v1/statuses/:id` edits a status, as `PUT` does.
- Grouped notifications, as Mastodon 4.5 has them: `GET /api/v2/notifications` answers `accounts`, `statuses` and
  `notification_groups` (with `types[]`, `exclude_types[]`, `grouped_types[]`, `expand_accounts=partial_avatars` and
  paging with Link headers, 40 groups by default and at most 80), `GET /api/v2/notifications/:group_key` shows one
  group, `GET /api/v2/notifications/:group_key/accounts` lists its accounts, and
  `POST /api/v2/notifications/:group_key/dismiss` and `POST /api/v2/notifications/clear` delete. Favourites and
  boosts of the same status, and follows, group by the hour, joining a group of the same kind from up to 11 hours
  before; v1 notifications show their `group_key` too. Scopes are `read:notifications` and `write:notifications` (or
  `read` and `write`).
  - A group counts and shows only the notifications you are shown in v1: a notification from an account you have
    since blocked or muted, or about a status you may no longer see, is left out.
  - Each group on a page counts and samples its notifications up to the page's newest, those below the page
    included, as Mastodon does.
  - Where Kopje differs from Mastodon: a group counts at most 400 notifications, and a page reads at most 2,000
    notifications, skipping those of the groups it has found, so a page ends early, with the groups found and a `next`
    link that goes on from there, only when its walk meets more than that of the groups it found (in practice a status
    favourited by thousands within a few hours). A dismissed group is not remembered, so a later notification within
    its hours starts a new one. Dismissing a group and clearing hide its notifications, or all of them, from every
    read at once; the request deletes up to 2,000 of them and the background rounds delete the rest.
  - Notifications stored before the upgrade stay ungrouped, each a group of its own, as Mastodon left those it
    stored before it grouped them.
- `GET /api/v1/notifications/unread_count` and `GET /api/v2/notifications/unread_count`, as Mastodon 4.5 has them: the
  notifications (v1) or groups (v2) newer than your notifications marker, up to `limit` (100 by default, at most 1,000),
  with the same filters as the lists.

### Changed

- A missing, unknown or expired bearer token is refused with a `WWW-Authenticate: Bearer` challenge
  (`error="invalid_token"`), as Mastodon refuses it.
- The public timeline, account statuses, notifications, favourites and bookmarks read a bounded number of rows for a
  page anywhere in the history, and home and list timelines no longer read the statuses of followed accounts they
  hide entirely. Home reads only the mentions of you in direct and limited statuses by accounts you follow, not every
  mention of you, and the statuses of an account that blocks you, that you block, or that is suspended or being deleted
  are no longer read to show its empty profile.
- A page of a list's members (`GET /api/v1/lists/:id/accounts` with `max_id` or `min_id`) is read from its cursor, not
  from the newest member.

### Fixed

- Media an edit removes from a status stays with the status, as with Mastodon, so the status's edit history still
  shows it: it is no longer deleted a day after the edit. The status no longer shows it, and it cannot be attached to
  another status or a scheduled status; a later edit of the same status can attach it again, and it is deleted with
  the status (at once with `delete_media`, otherwise after the grace period, as the status's other media). An image
  that only earlier versions of a converted status show now belongs to that status too, so it is no longer offered as
  an unattached upload, and goes with the status.

### Instance changes

- Store schema: adds eleven migrations, applied in order on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0008_status_mentions_requires_mention`: adds `status_mentions.requires_mention` and `status_mentions.author_id`,
    marks the mentions in direct and limited statuses with their status's author, and indexes them by recipient and
    author. Its work grows linearly with the mentions stored (one pass, with a lookup of each one's status); locally,
    200,000 mentions took under a second.
  - `0009_conversations`: adds `statuses.thread` (the thread a status belongs to, given to each status stored, from
    the start of each reply chain down, and to each new one by a trigger), the `conversations` and
    `conversation_statuses` tables, the trigger that takes a deleted status out of its conversations, and the
    conversations of the direct statuses stored. It rewrites every status once (its thread) and reads each a few
    times, so its work grows linearly with the statuses stored; locally, 500,000 statuses, 50,000 of them direct in
    two long reply chains, took about 1.2 seconds.
  - `0010_markers`: adds the `markers` table. It is quick.
  - `0011_scheduled_statuses`: adds the `scheduled_statuses` table and `media_attachments.scheduled_status_id`, with
    their indexes. Its work grows linearly with the media stored (one pass to add the column and one to build its
    partial index).
  - `0012_filters`: adds the `filters`, `filter_keywords` and `filter_statuses` tables, empty. Its work does not grow
    with the Store.
  - `0013_polls`: adds the `polls` and `poll_votes` tables, with their indexes, and `status_edits.poll_options`. It is
    quick.
  - `0014_account_notes_and_pins`: adds the `account_notes` and `account_pins` tables, empty, and the trigger that
    deletes an endorsement with its follow. Its work does not grow with the Store.
  - `0015_media_shown`: adds `media_attachments.shown`, rebuilds the index `media_attachments_status` with it, and
    gives back to its status, not shown, each kept upload that earlier versions of exactly one status of its author
    name (an image the cutover kept for earlier versions, or media an edit detached that is more than an hour from
    its sweep); other uploads stay as they are. Its work grows linearly with the media and the edits stored (one pass
    over the media for the column and one for the index, and one over the edits' media, grouped by id, with a
    lookup of each named upload).
  - `0016_tags`: adds the `tag_follows` and `featured_tags` tables, empty, and `local_accounts.featured_announced`.
    It is quick.
  - `0017_notification_groups`: adds `notifications.group_key`, empty for the notifications stored, and its partial
    index by recipient and group. It reads each notification once to build the index, so its work grows linearly
    with the notifications stored.
  - `0018_status_pins_and_conversation_mutes`: adds the `status_pins` and `conversation_mutes` tables, empty. Its
    work does not grow with the Store.
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.5] - 2026-10-15

A fifth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- `kopje-admin keys rewrap` moves the private keys of local accounts and the instance actor from the KEK in
  `USER_KEK_PREVIOUS` (unset reads as the empty KEK) to `USER_KEK`, keeping the same key pairs. Keys already under
  `USER_KEK` are skipped, so it can run again; a key neither KEK unwraps is reported and left unchanged. See "Rotating
  the KEK" in docs/setup.md.

### Changed

- Home and list timelines read a bounded number of rows per page.

### Instance changes

- Store schema: unchanged.
- `wrangler.jsonc`: unchanged. `USER_KEK_PREVIOUS` is a new optional secret, set only while rotating the KEK.

## [0.1.0-rc.4] - 2026-10-15

A fourth release candidate of the first release, published under the npm dist-tag `next`.

### Added

- Lists in the Mastodon API, as Mastodon 4.5 has them: `GET` and `POST /api/v1/lists`, `GET`, `PUT`, `PATCH` and
  `DELETE /api/v1/lists/:id` (`title`, at most 256 characters; `replies_policy` `followed`, `list` or `none`, `list` by
  default; `exclusive`), at most 50 lists per account; `GET`, `POST` and `DELETE /api/v1/lists/:id/accounts`
  (`account_ids[]`; the members paged by Link headers, 40 by default and at most 80, or all at once with `limit=0`, up
  to 1,000); `GET /api/v1/accounts/:id/lists`; and `GET /api/v1/timelines/list/:id`. Scopes are `read:lists` and
  `write:lists` (or `read` and `write`). Errors answer as Mastodon's do (422 with its validation messages, 404 for an
  unknown account or a list of someone else's).
  - A list holds you and accounts you follow or have asked to follow; anyone else is refused. An account whose
    request is pending is listed but adds nothing to the timeline until you are accepted.
  - The list timeline has the public, unlisted and private statuses and boosts of its members, filtered as home
    filters them (blocks, mutes, domain blocks, a follow's boosts and languages), with the list's `replies_policy`
    deciding which replies to others are shown. Like home, it is worked out when read, so it also shows what members
    posted before they were added.
  - An exclusive list keeps its members' statuses and boosts out of home. Post notifications (`notify` on a follow)
    are still sent for them, as in Mastodon.
  - When your follow of a member ends (you unfollow it, either of you blocks the other, a domain block's cleanup
    reaches it, it rejects or removes your follow, or its account is deleted), it leaves your lists, and following it
    again does not bring it back. When an account you follow moves, its new account takes its place in your lists.

- Blocks, mutes and domain blocks in the Mastodon API, as Mastodon 4.5 has them: `POST /api/v1/accounts/:id/block`,
  `/unblock`, `/mute` (`notifications`, default true, and `duration` in seconds, 0 for no expiry) and `/unmute`, which
  answer the Relationship; `GET /api/v1/blocks` and `GET /api/v1/mutes` (with `mute_expires_at`), paged by Link
  headers; and `GET`, `POST` and `DELETE /api/v1/domain_blocks` and `GET /api/v1/domain_blocks/preview`. Scopes are
  `read:blocks`, `write:blocks`, `read:mutes`, `write:mutes` or `follow`.
  - A block ends the follows between the two accounts both ways. A blocked remote account is sent an `Undo` of our
    follow, a `Reject` of its follow, and the `Block`; an unblock sends the `Block`'s `Undo`. A blocked account (or
    one on a blocked domain) is not mentioned in, or sent, the statuses you write after the block (deliveries already
    queued are sent as queued, as in Mastodon).
  - A mute is not federated. It expires after its duration: it stops applying at that time, whether or not it has
    been removed yet. `muting_expires_at` in relationships shows the expiry.
  - A domain block takes the domain as Mastodon normalizes it and refuses this instance's own domain. As in Mastodon
    4.5, it ends your follows to and from accounts on that domain (a `Reject` to each follower, an `Undo` of each of
    your follows). Kopje does this in the background in bounded batches until done (the Queue and the 5-minute cron
    continue it); meanwhile what you post is not delivered to followers there. Unblocking the domain stops the rest.
  - `GET /api/v1/domain_blocks/preview` needs `write:blocks` (or `write` or `follow`), as in Mastodon.

- Web Push, as Mastodon 4.5 offers it. `POST`, `GET`, `PUT` and `DELETE /api/v1/push/subscription` keep one
  subscription per access token, under the `push` scope, with Mastodon's alerts (per notification type) and policy
  (`all`, `followed`, `follower`, `none`) and `server_key` from `VAPID_JWK`. The endpoint must be a public https URL
  and the client keys valid, or the request answers 422. Each new notification is pushed to the recipient's
  subscriptions that want it, from the Queue consumer, with the retries of deliveries; right before each POST, the
  notification is checked again and the push dropped if it is gone or no longer shown. Pushes are encrypted as the
  subscription asks (`standard`: RFC 8291 aes128gcm; otherwise the aesgcm draft most clients use), signed with VAPID
  (RFC 8292), and carry Mastodon's payload, the subscription's access token included. A push service answering a 4xx
  other than 408 and 429 ends the subscription, as Mastodon 4.5 does. Revoking a token or suspending an account
  deletes its subscriptions. Without `VAPID_JWK`, the endpoints answer 404 and the instance advertises no key; Kopje
  never makes one.

- Mastodon API endpoints that clients read at startup and that answered 404 before. `GET /api/v1/preferences` shows
  the account's posting defaults (visibility, sensitive, language) and Mastodon's defaults for the reading preferences
  (`reading:expand:media` `default`, `reading:expand:spoilers` false).

- `GET /api/v1/instance/rules` (the rules `/api/v2/instance` shows), `/api/v1/instance/peers` (the domains of known
  remote accounts, at most 10,000), `/api/v1/instance/extended_description` (none set) and `/api/v1/instance/languages`
  (ISO 639-1). `privacy_policy`, `terms_of_service`, `activity` and `domain_blocks` answer 404, as Mastodon does when
  none is configured or the feature is off.

- `GET /api/v1/tags/:id`: any valid hashtag, with seven days of history counted from public statuses.
  It needs no scope; `following` is false for a signed-in viewer, since tag follows do not exist yet.

- `GET /api/v1/accounts/familiar_followers`: for each requested account, the accounts the user follows that follow it
  among up to 10,000 of the user's follows (at most 20 ids and 80 accounts each), without accounts the user blocks,
  mutes (while the mute lasts) or whose domain the user blocks.

- Empty answers, under the scopes Mastodon requires, for features Kopje has no data for yet: `GET /api/v1/filters`,
  `/api/v2/filters`, `/api/v1/followed_tags`, `/api/v1/featured_tags`, `/api/v1/accounts/:id/featured_tags`,
  `/api/v1/endorsements`, `/api/v1/announcements` (any user token), `/api/v1/trends` (and `/trends/tags`,
  `/trends/statuses`, `/trends/links`), `/api/v1/suggestions` and `/api/v2/suggestions`.

- `hide_collections`, Mastodon's setting to hide an account's network: `PATCH /api/v1/accounts/update_credentials` takes
  it, and the Account entity and the credential account's `source` show it (`null` for a remote account, whose setting
  Kopje does not learn). While it is on, the account's followers and following are listed to nobody but the account
  itself, familiar followers show none of its followers (to anyone, as Mastodon) and leave it out as a follower, and the
  ActivityPub followers and following collections show their size (`totalItems`) only and refuse a page (403), as
  Mastodon's do.

- The `profile` OAuth scope, as Mastodon 4.5 has it: an app may register and request it alone or with other scopes. A
  `profile` token reads `GET /api/v1/accounts/verify_credentials` (the same answer as with `read:accounts`) and no other
  route that requires a scope; `read` does not include `profile`.

### Changed

- An inbound `Announce` of a local status by an account its author blocks, or by an account on a domain its author
  blocks, is ignored, as an inbound `Like` (a favourite or a reaction) by a blocked account already was; a `Like` by an
  account on a blocked domain is now ignored too. A public or unlisted status is not visible to a remote account on a
  domain its author blocks, as in Mastodon 4.5's status policy. Mastodon stores such favourites and boosts and filters
  only their notifications.

- `GET /api/v1/accounts/:id/followers` and `/following` read an optional token (`read:accounts`), as Mastodon does,
  and list as Mastodon 4.5 lists for the viewer: nothing when the account is suspended, or, to anyone but the account
  itself, when it blocks the viewer or hides its network; and without the accounts the viewer blocks, mutes (while
  the mute lasts) or is blocked by. A suspended account stays in the lists, shown redacted. The ActivityPub followers
  and following collections of a suspended account answer 404, as its outbox does.

- Who an outbound activity goes to is decided by one rule, by what the activity does. Content (a new status, an edit,
  a boost) still goes to no account you block or whose domain you block, and to no unavailable account (suspended, or
  a remote account being deleted). The `Undo` of a boost now names and reaches the boosted status's author even when
  you block them or their domain, as every other `Delete` and `Undo` does. A profile change, and a `Delete` or `Undo`,
  now also reach a follower on a domain you have just blocked, until the domain block's cleanup has ended that follow,
  as Mastodon 4.5 sends them; new statuses still do not reach that follower.

- Home and mention notifications also leave out a status that mentions or replies to an account you block or mute
  (for mention notifications, a mute that hides notifications), as Mastodon filters them; so do post notifications
  of accounts you follow with `notify`, whenever home leaves the status out.

- A post notification (`notify` on a follow) is no longer created, shown or pushed for a post by an account you mute,
  even with a mute that keeps notifications, as Mastodon creates none: home leaves that post out.

- Home leaves out a reply whose conversation partner is unknown: a reply to a status the instance never stored, or one
  continuing such a reply, as Mastodon's home does. A reply to an account whose deletion has been processed counts as
  one, so removing that account no longer brings into home a reply that home left out. A reply whose parent is deleted
  keeps its partner and stays in home as before. Your own replies are shown as before. Such a reply also creates, lists
  and pushes no post notification (`notify` on a follow), as home leaves it out.

- The cutover leaves out a legacy list member that is neither the list's owner nor an account the owner follows or has
  asked to follow, counted (`list_accounts:not-followed-left-out`): legacy kept members whatever the follows, while a
  list in Kopje, as in Mastodon, holds an account only while you follow it. `verify-conversion` expects the same.

- The cutover converts a legacy domain block as Kopje's API stores one: lowercase, in punycode and without a trailing
  dot, the form domain blocks are matched in. Rows that become the same block are merged, and a value that is no
  domain name is dropped and counted (`domain_blocks:invalid-domain`), so the conversion stops on it until
  `--accept-deletions`.

- `verify-conversion` also compares hashtags, status language and edit time, actor type and discoverability, each
  local account's aliases and posting defaults (visibility, sensitivity, language), follow languages, the Like and
  Block records of favourites and blocks, and client websites.

- The cutover converts a status's language as Kopje reads one from a remote object: the primary subtag of the first
  language in `contentMap` (else `nameMap`, `summaryMap`), when it is two or three letters. It used to keep the whole
  tag, and only when `contentMap` had a single language.

- The cutover names hashtags as Kopje does: a received `Hashtag` tag loses only its one leading `#`, and a legacy
  `note_hashtags` value is kept whole, both then NFKC and lowercase. It used to drop a leading `#` or `＃` from either,
  so a tag named `＃Foo` became `foo` rather than `#foo`.

- The cutover carries a local account that never set `discoverable` as not discoverable, as legacy showed and published
  it, rather than as unset. A remote account that omits it stays unset, as Kopje stores a fetched actor.

- `VAPID_JWK` must hold the private key (`d`), not only the public point: a key without it now makes the instance
  answer 503 as misconfigured, as any invalid value does.

- Hashtag timelines and a tag's history read only the statuses that can appear on them: each hashtag records whether
  its status is public, and these reads go through an index of those hashtags, so their work no longer grows with the
  tag's unlisted, private, direct or limited statuses. A hashtag timeline also reads each requested tag in status id
  order from the page's cursor and stops once it has a page, so a page's work no longer grows with the tag's history.
  What they show is unchanged. The cutover writes the mark and `verify-conversion` compares it.

- The content of an account being deleted is hidden as soon as its deletion starts: from the transaction that accepts a
  remote account's `Delete`, its statuses, boosts, notifications and interactions are shown to nobody, it cannot be
  followed, mentioned, boosted or found, and the account itself is shown redacted (`suspended: true`), while its purge
  removes what it has in the background. Blocks and mutes of the account are removed last, so a post that mentions it
  stays filtered for whoever blocks or mutes it while that mention remains.

- A suspended account's rescue documents (its actor document and WebFinger answers, served while the Store refuses
  requests) are removed when the account is suspended: they answer 503 until a live request keeps the redacted
  document, which is then served.

### Fixed

- A `Move` whose new account a follower may not follow (the follower blocks it, or its domain) leaves that follower's
  follow of the old account, and the old account in the follower's lists, as they are, as in Mastodon. Before, the old
  follow was ended anyway.

- The cutover reads a legacy export that holds `d1_kv`, a table D1 now creates in a database by itself: the table list
  of the export (`kopje-admin fingerprint tables-sql`) leaves it out, as it leaves out `_cf_*`, and the fingerprint and
  the conversion ignore both in an export that has them. Before, such an export was refused as a schema mismatch.

- A remote actor that deletes itself again, after its earlier deletion's 30-day record has expired and it was stored
  again, is purged to the end and its record renewed, also when the expired record has not been cleaned up yet.

- Home applies its rule to your own direct and limited statuses too. A converted Store can hold a legacy direct boost
  of yours, and home used to list it with its original even when you may no longer see the original (its author
  blocks you or is suspended, or it is private and you no longer follow its author) or you filter its author; such a
  boost is now left out, as your other boosts are.

### Instance changes

- Store schema: adds seven migrations, applied in order on the first request after the deploy; a rollback to an earlier
  version needs the point-in-time restore described in [docs/upgrade.md](docs/upgrade.md).
  - `0001_blocks_and_mutes`: `mutes.expires_at` with an index, and the `domain_block_cleanups` table. It is quick.
  - `0002_web_push`: the subscription's encoding and sealed token on `push_subscriptions`, and the
    `push_deliveries` table.
  - `0003_domain_block_form`: drops the trailing dot that earlier converters kept on a legacy domain block, so the
    block keeps applying now that blocks are compared as stored, and merges a row that then repeats a block of the
    same account. It is quick.
  - `0004_status_tags_public`: adds `status_tags.public`, marks the hashtags of public statuses, and indexes them.
    Its work grows linearly with the hashtags stored (one pass, with a lookup of each one's status); locally, 500,000
    hashtags took a few seconds.
  - `0005_hide_collections`: adds `local_accounts.hide_collections`, 0 for every account. It is quick.
  - `0006_account_deletion`: adds `accounts.deleted_at` with a partial index, and marks the account of a purge that
    is still running. Its work grows linearly with the accounts stored (one check and one index pass); locally,
    200,000 accounts took under a second.
  - `0007_list_members`: removes the list members whose list's owner neither is nor follows them (a Store converted
    by an earlier release keeps them), and adds the trigger that removes a member with the follow. Its work grows
    linearly with the list members stored (one check of each); it is quick.
- `wrangler.jsonc`: unchanged. Set the `VAPID_JWK` secret to turn Web Push on.

## [0.1.0-rc.3] - 2026-10-14

A third release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The cutover can move a legacy instance's images out of Cloudflare Images. `kopje-admin images-export` downloads the
  images the legacy data references under the operator's Images account, through the Images API with a token read
  from `CF_IMAGES_TOKEN`, or else from the delivery URLs, which give copies in the stored format that may be resized.
  It checks them as Kopje checks an upload and records them in `images.json`; a rerun downloads only what is new.
  `kopje-admin convert --images` then maps avatars, headers, attachments and earlier versions of edited statuses to
  local media rows, each with a file token and an original of its own (also when several show one image), drops
  legacy's default profile images so Kopje's defaults apply, and writes the originals for R2 under their media ids.
  `verify-conversion --images` checks the result independently. A missing image stops the conversion unless
  `--accept-missing-images` is given. The served files are made by `kopje-admin media-rebuild` (below). Without
  `--images`, the conversion is unchanged. See docs/cutover.md ("Media") and docs/cutover-runbook.md.

- `kopje-admin media-rebuild [--dry-run]` (`POST /admin/media/rebuild`, Access admin only) makes the served files of
  local media whose files are missing from their originals in R2: media restored from a backup, which holds only the
  originals, and images moved by the cutover. Each is re-encoded as an upload is, and its sizes in `meta` are corrected
  to the files made. Rows whose files exist are skipped, so it can be run again; it reports rows whose original is
  missing, whose type does not match their URLs, or that fail to re-encode, and stops on the Images quota or the
  monthly transformation budget (exit 3). It writes only while nothing can delete media: before publication, or once
  the Store's maintenance (`kopje-admin maintenance on`) has lasted 20 minutes (otherwise `rebuild-needs-readonly` or
  `rebuild-settling`, exit 3). One call runs at a time under a Store lease, during which imports, resets, publication,
  leaving maintenance, PITR restores and every media-deleting write are refused; after a PITR restore it waits for the
  settle period again. A restore or a cutover thus serves its images when published
  ([docs/backup.md](docs/backup.md), [docs/cutover-runbook.md](docs/cutover-runbook.md) step 8).

- Publication of a cutover converted with `--images` sends an `Update(Person)` to the followers of each local account
  whose avatar or header the conversion changed, so other servers show the new profile images before Cloudflare Images
  is retired. `convert --images` lists those accounts in the dump (the `kopje_state` row `profile_updates`), which
  `verify-conversion` checks; `kopje-admin publish` queues the Updates in its transaction, reports them as
  `profileUpdates`, and queues none when repeated; it is refused while a dump runs (`dump-in-progress`). The list
  holds at most 100 distinct accounts: more changed profiles stop the conversion (`profile-updates-over-limit`). A dump
  that declares fewer restorable `kopje_state` names, such as one from 0.1.0-rc.2, is still accepted
  ([docs/cutover.md](docs/cutover.md), "Media").

### Changed

- The setup guide and the instance template's README state that Kopje needs the Workers Paid plan: the Free plan's
  10 ms of CPU time and 50 subrequests per request are exceeded by signature checks on federated requests, the daily
  backup and media processing.

### Instance changes

- Store schema: unchanged (`0000_initial`).
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.2] - 2026-10-14

A second release candidate of the first release, published under the npm dist-tag `next`.

### Fixed

- The cutover tools read a real D1 export: `convert`, `verify-conversion` and `fingerprint export` accept the
  `DELETE FROM sqlite_sequence` line that `wrangler d1 export` writes, match columns by name (a legacy database may
  have re-added a column in another position, nullable), drop the notifications legacy created for the author of a
  remote post and never showed (`--accept-deletions`), read outbox rows written before legacy migration 0016 as
  targets, and replace lone surrogates in carried text, counting each.

- `kopje-admin import` bounds each call by what it writes, so a real-sized import no longer stops on the Durable
  Object CPU limit: a chunk holds at most 2,000 statements in 4 MiB, and link statements are applied during verify in
  bounded steps. An interrupted import saved by an earlier version cannot be resumed (`import-chunks-outdated`): run
  `import-reset` and import again.

- An activity without addressing (a Follow, Accept, Reject, Like or their Undo) now goes to the recipient's shared
  inbox when it has one, and to its personal inbox only otherwise. Some servers accept such activities at a personal
  inbox but never process them, so a follow could stay pending. If the shared inbox answers 404, 405 or 410 (some
  servers advertise one they have disabled), the activity is sent to the recipient's personal inbox on the same
  server instead. An addressed activity that reaches a recipient without naming it still goes to that recipient's
  personal inbox.

- The cutover rollback no longer reads a Queue holding only delayed messages as empty: Queues leaves a delayed message
  out of the backlog's message count, so `kopje-admin cutover drain` and `kopje-admin cutover close` now count a Queue
  as empty only when its message count and byte count are both 0, and fail closed on a malformed reading. Before, a
  drain could finish while an older request was still delayed in Kopje's Queue, and `cutover close` could remove the
  handoff receipts while a delayed copy of a handed-off request remained.

### Instance changes

- Store schema: unchanged (`0000_initial`).
- `wrangler.jsonc`: unchanged.

## [0.1.0-rc.1] - 2026-10-13

A release candidate of the first release, published under the npm dist-tag `next`.

### Added

- The first release: the Mastodon API, ActivityPub federation, media, search, the `/setup` wizard, the daily
  encrypted backup and the `kopje-admin` CLI.
- The instance template (`deploy/` in the repository), with the Deploy to Cloudflare button.
- The cutover from a legacy Wildebeest instance: `convert`, `verify-conversion`, `cutover-preflight`, `fingerprint`,
  `maintenance-worker`, `maintenance-worker-check` and `cutover` in `kopje-admin`, and
  [docs/cutover-runbook.md](docs/cutover-runbook.md).

### Instance changes

- Store schema: `0000_initial`.
- `wrangler.jsonc`: as in the template, compatibility date `2026-10-11`. Tested with wrangler 4.149.0. The Queue
  consumer has a dead-letter queue (`dead_letter_queue`), which must exist before the deploy.

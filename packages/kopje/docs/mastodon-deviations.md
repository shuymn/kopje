# Compatibility with Mastodon

This page states which Mastodon release Kopje follows, how it follows newer ones, and the departures it has decided.
Other documents point here rather than repeat the release.

## What Kopje follows

- **Client API.** Kopje follows the client API as **Mastodon v5.0.0** serves it, the reference release, apart from the
  departures below and the gaps open issues track. A fix from a later patch of the reference series may be followed
  early; the entry or code comment that describes it names that release. The conformance checks compare Kopje with the
  reference release's source: routes, their access and the routes Kopje leaves unrouted
  (`test/mastodon-access.test.ts`), request parameters (`test/mastodon-params.test.ts`) and entity fields
  (`test-node/mastodon-entities.test.ts`); `test-node/mastodon-reference.test.ts` checks that their fixtures name the
  release this page does. An unrouted gap is listed in `UNROUTED` (`test/mastodon-routes-exceptions.ts`) with its issue.
  - `GET /api/v2/admin/server_checks` answers 404: none of the checks Mastodon reports there is one Kopje runs (#1985).
  - Links, URL lengths and mention hosts in a post's text follow the twitter-text extraction Mastodon 4.7 used, not
    v5.0.0's UTS #58 URL extraction and wider `MENTION_RE` hosts (#1986).
- **What clients are told.** `/api/v2/instance` advertises `version` 4.6.1 and `api_versions.mastodon` 12, and
  `/api/v1/instance` the same `version` (`src/mastodon/instance.ts`). Clients switch features on by these values, so
  they name the API level whose features Kopje serves, and rise only when every feature a client switches on at the
  higher value is served. `version` 4.6.1 is the first release to advertise 11, and no client switches on by it a 4.6 or
  4.7 feature Kopje does not serve. Each step past 7 signals a feature Kopje serves: 8 `exclude_direct`
  (`mastodon#37763`), 9 and 11 the image descriptions of `/api/v1/profile` and `update_credentials` (`mastodon#38221`,
  `mastodon#39574`), 10 collections (`mastodon#39210`; Collections, below) and 12 the home timeline's `exclude_*`
  filters (`mastodon#40833`).
- **Streaming.** Kopje serves the streaming API of the reference release over WebSocket only (MD-8), with bounds on the
  subscriptions a socket and an account hold, past which a subscription is refused (`src/stream-hub.ts`; DATA-5, VIS-26,
  RES-6, RES-7). Accepted, 2026-11-15, and at 254 KiB, 2026-11-17.
  - An event whose payload, as the streaming API encodes it, passes 254 KiB (`STREAM_LIMITS.payloadBytes`) is not sent
    (RES-6) and is logged (`kopje.stream.payload-skipped`); Mastodon sends every event. The next REST read shows what it
    carried.
  - A media description's character takes 1 to 4 bytes of the payload, 4 past U+FFFF and for `"` and `\`, 7 for a
    control character written `\u00XX` and 3 for a tab, newline, carriage return, backspace or form feed; formatted text
    grows (a link is written twice). Posts with long descriptions or many long links, a moderation warning whose account
    is at its limits, and an announcement near its derived maximum (498,046) are skipped
    (`test/streaming/public.test.ts`, `test/streaming/announcements.test.ts`).
- **Streaming output.** Kopje cannot see whether a client reads what it is sent (the runtime gives no signal of unsent
  output and cannot ping), so it charges each connection everything it hands it until the connection ends; Mastodon
  closes no connection for its volume, only one that does not answer its pings within a minute (`src/stream-output.ts`,
  `test-node/stream-output.test.ts`). Accepted, 2026-11-17.
  - Before a frame would take a connection past `STREAM_OUTPUT.socketBytes` (5 MiB), or all connections past
    `instanceBytes` (16 MiB), Kopje closes that connection with 1013, so a connection that reads is closed after 491 to
    800 frames of 4 to 2 KB. While the instance's allowance is full it refuses new connections (503): at the shipped
    caps it holds 212 fresh connections, so the limit of 256 is reached only if it allows. After an upgrade it streams
    nothing and refuses new connections until the previous release's have ended.
  - Clients reconnect (masto.js 7.12 after 1 s); Mastodon's web client backs off exponentially per close in the page's
    life and, until reloaded, keeps showing what was edited or deleted while it was away.
- **Federation.** Kopje federates with every Mastodon series upstream still supports (its `SECURITY.md`), so it names no
  single release here. A behaviour takes as its reference the release its code and the threat model name: remote-status
  ingestion and handle confirmation follow Mastodon v4.7.7, with Kopje's failure handling under NET-4, and local
  collections are published as its FEP-7aa9 documents. A supported series whose activities Kopje refuses or misreads is
  a gap.

## Following a Mastodon release

Kopje follows one reference release for its client API and federates with servers of every series upstream supports. So
every release of the reference series is read for the client API, every release of every supported series for
federation, and a series other than the reference one for federation only, until a switch of the reference series is
considered (below). A change found is fixed, accepted here as a departure, or opened as a gap, and the reference release
moves only when every change up to it has had one of these. An entry of the changelog is traced to the services, models
and libraries that implement it, since a change there (what an account's deletion removes, say) shows in the API without
touching a route.

- **A patch of the reference series.** Read its changelog and the diff of `config/routes*`, `app/controllers/api`,
  `app/controllers/oauth`, `app/controllers/concerns`, `app/serializers/rest` and `streaming/`. A patch can change
  access, required parameters and values without changing a route, a field or `api_versions`. To move the reference
  release, regenerate the access fixture from the new tag with `scripts/mastodon-scopes.mjs` (and add any new entity to
  its `ENTITIES`), rename the hand-written fixtures and their imports after re-checking them against it, review each new
  exception and each route the route check reports, and change the release on this page.
  - The checks see whether a parameter is read and a field is present, not a parameter read and then dropped, or applied
    wrongly. So when the reference release moves, review the parameters Kopje reads against Mastodon's source for how
    each is applied. This step goes once a test checks how parameters are applied.
- **A new minor series.** Whether to make it the reference series is decided, when that switch is considered, on what it
  adds to the surface Kopje already serves, judged at its latest patch. Following it is the same move with a larger
  inventory; raising `version` and `api_versions` is a separate step, as above. Before the reference series leaves
  upstream support (5.0: no date in v5.0.0's `SECURITY.md`, which supports 4.7 with no date either and ends 4.6 and 4.5
  on 2027-02-20 and 4.4 on 2026-12-17), decide whether to follow a supported one.
- **Federation in any supported series.** Read the diff of `app/lib/activitypub`, `app/services/activitypub`,
  `app/serializers/activitypub`, `app/controllers/concerns/signature_verification.rb`, `app/lib/request*`,
  `app/helpers/context_helper.rb` and `app/helpers/json_ld_helper.rb`: what is sent and received, contexts, signatures
  and proofs, identifiers, forwarding, and which activities are authorized; and compare `full_context`
  (`NAMED_CONTEXT_MAP`, `CONTEXT_EXTENSION_MAP`) and `LinkedDataSignature#sign!` at the new tag with
  `MASTODON_NAMED_CONTEXTS`, `MASTODON_CONTEXT_TERMS` and `PROFILES`: a difference is a gap, tracked by an issue until a
  profile covers it. Re-capture `test/fixtures/ld-signed/` with its scripts at the new tag: a reading Mastodon changed
  fails its row. This applies whether or not the reference release moves.

## Deciding a difference

A difference the checks find is either a gap, tracked by an issue until it is fixed, or a departure that has been
decided. This page lists the decided ones. Each has an id (`MD-n`) that the checks' exceptions cite as `{ status:
'accepted', deviation: 'MD-n' }`; every entry here is cited by at least one exception, and every id cited is defined
here once (`test-node/docs-ids.test.ts`, `test-node/mastodon-entities.test.ts`).

Behaviour the checks cannot see (how a value is judged, rather than whether a parameter or field is read) is listed
without ids under [Differences the checks cannot see](#differences-the-checks-cannot-see).

A cap that drops protocol-visible data (a field, an item or part of a value Mastodon presents or federates) is a
behaviour change: check what Mastodon does first, and cap only within it or as a departure decided here. A code comment
calling a difference deliberate is not a decision. To accept a departure, add an entry here with the reason, ending
"Accepted, <date>.", and change the exceptions that cite the gap.

Every entry on this page, with or without an id, gives its reason, or the id in [threat-model.md](threat-model.md) or
[visibility.md](visibility.md) that holds it. An entry for something Kopje has not built says so and names what reopens
it or the issue that tracks it, rather than stating a refusal. An entry where Kopje drops, withholds or changes
something Mastodon presents or federates also ends "Accepted, <date>.", the date of the decision. An entry holds one
difference, so that each carries its own reason and date, and a statement that Kopje matches Mastodon belongs in its
section's lead-in, not in the list.

A pull request that fixes a gap removes the exceptions that cite it.

## Departures

- **MD-1: Registration through the API is closed.** `POST /api/v1/accounts` answers 403, as Mastodon does with
  registrations closed (without the `Deprecation` header Mastodon 5.0 sets only past that check), and `POST
  /api/v1/emails/confirmations` refuses. Besides the admin's, made by `/setup`, an account is made only by invitation
  through Cloudflare Access ([setup.md](setup.md), "Adding accounts"; AUTH-9). Accepted, 2026-10-15; the invitation
  rule, 2026-10-27.
- **MD-2: Admin operations withheld from Mastodon's API.** Every admin route answers 403 `Forbidden` to any caller but
  the OAuth admin, after the 403 `Your login is currently disabled` of a suspended owner's token, before any lookup or
  body check; the OAuth admin's token then answers 401 when expired or issued before its last suspension, and 403 `This
  action is outside the authorized scopes` without the route's scope (`src/domain/auth.ts`). A revoked or swept token is
  deleted, so it answers `Forbidden` where Mastodon (Doorkeeper 5.9.9) answers 401 until its vacuum. The role holds
  `manage_reports`, `manage_users`, `manage_federation` and `view_dashboard` (`ADMIN_PERMISSIONS`). Past that gate:
  - Domain allows: the list answers `[]`, a create 403 `This action is not allowed`, and `GET` or `DELETE` by id 404,
    where Mastodon serves them to `manage_federation` (`domain_allows_controller.rb:19-47`, `domain_allow_policy.rb`).
    Allowlist federation is not built, so no allow exists; an operator who wants it reopens this. Accepted, 2026-10-16;
    the list's answer, 2026-11-29.
  - IP, email domain and canonical email blocks: the lists, creates and canonical email test answer 403 `This action is
    not allowed`, as Mastodon answers a role without `manage_blocks` (its test answers 400 first without `email`,
    `canonical_email_blocks_controller.rb:59-61`), and an id 404, as Mastodon answers an id that names no record. Kopje
    has no sign-ups and records no IPs, so it stores no such record. Accepted, 2026-10-16.
  - Trend reviews (hashtags, posts, links, publishers) and the link publishers list answer 403 `This action is not
    allowed`, as Mastodon answers a role without `manage_taxonomies` (`preview_card_provider_policy.rb`,
    `preview_card_policy.rb`, `tag_policy.rb`, `admin/status_policy.rb:20-22`): trend reviews are the Access admin's
    (`kopje-admin trends`; AUTH-5). Accepted, 2026-10-16; the reason, 2026-11-29.
  - Admin tags answer 403 `This action is not allowed`, an unknown id included, where Mastodon answers 404 for one
    (`tags_controller.rb:11,42-44`). Kopje has no tags table (a hashtag's id is derived from its name) and stores no
    `usable`, `listable` or `display_name`, and whether a hashtag may trend is the Access admin's review. Accepted,
    2026-10-16; the reason, 2026-11-29.
  - `DELETE /api/v1/admin/accounts/:id` answers 403 `This action is not allowed` for any id, where Mastodon answers 404
    for an unknown id and then 403 to a role without `delete_user_data` (`accounts_controller.rb:13,69-74`,
    `account_policy.rb:20-22`). Deleting a local account is not built (#1997). Accepted, 2026-11-29.
  - `POST /api/v1/admin/dimensions` answers `[]` and reads no body. `software_versions` and `space_usage` report
    Mastodon's own software and storage and `sources` its sign-ups, none of which Kopje has; the other keys are not
    built, reopened when an operator asks for one. Mastodon serves nine keys and answers 400 for a key's missing object
    and 422 for an unreadable date (`dimensions_controller.rb:7-27`, `dimension.rb:4-21`). Accepted, 2026-10-16; the
    reason, 2026-11-29.
  - `POST /api/v1/admin/retention` answers `[]`, after a 400 for a missing `start_at` or `end_at` and a 422 for an
    invalid date, as Mastodon 4.7.5 answers. Mastodon groups users into cohorts by sign-up period
    (`admin/metrics/retention.rb:47-63`); Kopje has no sign-ups. Accepted, 2026-10-16.
  - `POST /api/v1/admin/measures` answers 422 `measure <key> is not served` for the whole request, after Mastodon
    4.7.5's 400 and 422, for `interactions` (no daily count survives an undo), `tag_accounts`, `tag_uses` and
    `tag_servers` (a hashtag's API id names no stored row) and `instance_statuses` (Kopje keeps no count of a server's
    statuses, and a walk capped at `MEASURE_ROWS` cannot count a busy server's). Accepted, 2026-10-22; the reasons of
    the hashtag keys and `instance_statuses`, 2026-11-29.
  - Silencing and memorializing are not built, reopened when an operator needs a temporary restriction; `silence`
    answers 422 (why: Admin account actions, below). Moderation that severs relationships writes no
    `severed_relationships` notification (why: Remote suspension, below). So an Account's `limited` and `memorial` and a
    notification's `event` are never sent. Accepted, 2026-11-15.
- **MD-3: Features Kopje does not offer answer as Mastodon with the feature off.** Kopje has no donation campaign
  setting, so `GET /api/v1/donation_campaigns` answers 204, and no mailer, so `POST
  /api/v1/accounts/:account_id/email_subscriptions` answers 404 (`Record not found` for an id that names no local
  account) and Account has no `email_subscriptions`. Accepted, 2026-11-15; the reasons, 2026-11-29.
- **MD-4: Announcements differ in what they embed and when they change.**
  - `statuses` is always `[]`: Mastodon embeds the statuses the text links, each up to a whole quote, unpaged; the links
    stay in `content`. An unpaged list of whole statuses would be a collection with no bound (RES-3). Accepted,
    2026-10-20; the reason, 2026-11-29.
  - At most 16 mentions (of available accounts, among the first 64 references, resolved when read as Mastodon's
    `Announcement#mentions` does) and 16 hashtags are listed; Mastodon lists every one (`announcement.rb:62-78`). The
    caps keep an announcement within the answer bounds (RES-3). Accepted, 2026-10-20; the reason, 2026-11-29.
  - A text must be 1 to 10,000 UTF-8 bytes with no NUL and not blank; Mastodon validates only that it is present
    (`announcement.rb:30`). A text whose rendering passes 64 KiB of JSON is refused, and one that passes it later (a
    mentioned account's URL grew) is shown escaped with no link (RES-1, RES-2, RES-3). Accepted, 2026-10-20; the text's
    bound and the reason, 2026-11-29.
  - A scheduled announcement is published by the 5-minute cron within 5 minutes after `scheduled_at`, with
    `published_at` = `scheduled_at`; Mastodon queues it for `scheduled_at` (`scheduled_statuses_scheduler.rb:26-34`) and
    records the time its worker runs (`announcement.rb:50-51`). Accepted, 2026-10-20.
  - At most 16 are published or scheduled and 1,000 kept; Mastodon sets no limit. The list holds every published one, so
    the caps bound its read and the stored rows (RES-3, RES-4). Accepted, 2026-10-20; the reason, 2026-11-29.
  - Reactions are grouped by name (Mastodon groups by name and emoji), and a Unicode reaction is any fully qualified RGI
    emoji or its unqualified form, a superset of Mastodon's emoji map (`src/platform/emoji-names.ts`; an accepted risk
    in [threat-model.md](threat-model.md)). Accepted, 2026-10-20.
- **MD-5: Trends are worked out from Kopje's stored statuses.** Accepted, 2026-10-20; the link rules, 2026-10-24.
  - Every 5 minutes Kopje counts again from the newest 4,000 public originals with ids from yesterday 00:00 UTC on, by
    publication day, where Mastodon counts on receipt; the 400 hashtags, posts and links with the most accounts or
    interactions are scored, and stored trending posts are scored again while they qualify (`trends/statuses.rb:45-61`).
    The window keeps a round's reads flat (RES-7): past 4,000 public originals in two days the oldest go uncounted, an
    accepted risk there. A link's `history` counts at most 200 posts and 200 boosts, so it may undercount.
  - At most 200 allowed hashtags, posts and links are listed, with 50 of each not allowed kept for review (unreviewed
    before rejected), and 3 posts per author; an offset of 200 or more answers `[]`. A hashtag whose stored name is not
    normalized (an imported one) never trends. Reviews are the Access admin's, take effect at once and send no e-mail.
    While trends are off, public lists are empty and the next round clears stored trends, where Mastodon clears nothing.
  - Posts and links are ordered by the `Accept-Language` language alone (no user locale, chosen languages or `lang`),
    and by `en` when the header names none, since the instance's language is the web UI's (`languages`: Instance and
    apps, below); Mastodon falls back to the operator's `DEFAULT_LOCALE` (`localized.rb:10-21`,
    `config/initializers/i18n.rb:104-108`).
  - A link is its card's URL after redirects: no canonical URL is read, because a page's claim of its URL is unverified,
    and on Mastodon a page can take another page of its host's card by naming it (`link_details_extractor.rb:183-185`,
    `fetch_link_card_service.rb:160`); URLs that differ only in tracking parameters are separate links. Accepted,
    2026-11-14. A link trends while one of its 8 newest public cards is appropriate for trends (Mastodon's
    `PreviewCard#appropriate_for_trends?`, with a stored image).
  - A link's review is its own, else that of the longest reviewed suffix of its domain; Mastodon takes the longest
    stored publisher row, reviewed or not (`preview_card_provider.rb:38-40`, `trends/links.rb:81-85`), so an unreviewed
    subdomain hides its parent's approval there.
  - `GET /api/v1/timelines/link` answers 404 while trends are off, where Mastodon's does not read the setting
    (`timelines/link_controller.rb:20-22`), and does not read `local` and `remote`, which Mastodon reads only to require
    a user for a non-public topic feed. Its answer is cached publicly only when no `Authorization` header was sent
    (WEB-7).
- **MD-6: Media have no short link.** MediaAttachment `text_url` is always null. Mastodon shows it only for a local
  attachment with a shortcode and has assigned none since v3.5.0; Kopje assigns none and serves no short link route.
  Accepted, 2026-10-22.
- **MD-7: Mastodon's web app API and FASP are not served.** `/api/web/*` (Mastodon's web app's settings, embeds and push
  subscriptions) and `/api/fasp/*` (Fediverse Auxiliary Service Providers' callbacks) answer 404. Kopje has no Mastodon
  web app: its pages are its own ([web-pages.md](web-pages.md)), and clients use `/api/v1/push/subscription` and
  `/api/oembed`. FASP is not built, reopened when an operator wants an outside search or discovery provider. Accepted,
  2026-11-15.
- **MD-8: Streaming is WebSocket only.** `/api/v1/streaming` and the paths below it answer 404 to a request that is not
  a WebSocket upgrade, so Server-Sent Events are not served, except `/api/v1/streaming/health`, which answers 200 `OK`
  as Mastodon's does. The token is read from the `Authorization` header or `Sec-WebSocket-Protocol`, never from the
  `access_token` query parameter; Mastodon's streaming server serves SSE and reads the query token too. No surveyed
  client uses SSE, and a token in a URL would reach the platform's invocation logs (DATA-5). Accepted, 2026-11-15.
- **MD-9: Annual reports have no share page.** An annual report's `share_url` is always null, and no
  `/@:username/wrapstodon/:year/:share_key` page is served: the share page is not built, reopened when a user asks to
  share a report. No notification carries an `annual_report`: Mastodon 4.7.5 writes none, and Kopje has none from
  earlier versions. Accepted, 2026-11-15.

## Differences the checks cannot see

### Access tokens

(every API route; streaming's own rule is MD-8)

- A token is read from the `Authorization` header only, never from the `access_token` or `bearer_token` parameter, which
  Mastodon also reads (Doorkeeper's default `access_token_methods`, `config/initializers/doorkeeper.rb:131`; Doorkeeper
  5.9.9 `lib/doorkeeper/config.rb:609-615`). A token in a URL would reach the platform's invocation logs, as for MD-8
  (DATA-5). Accepted, 2026-11-29.

### Profile credentials

(`PATCH /api/v1/accounts/update_credentials`, `GET`, `PATCH` and `PUT /api/v1/profile`, the settings page)

- `avatar` and `header` are multipart files, or on the API routes a base64 data URI in a text value; any other non-empty
  text answers 400 (Mastodon's handling: Request parameters, below). Each image must be under 8 MB and JPEG, PNG, GIF or
  WebP by its signature; AVIF is refused. A data URI's image is at most about 786,000 bytes, within the request's 1 MiB
  of text, past which it answers 413, where Mastodon takes one under 8 MB.
- Mastodon refuses an image past 33,177,600 pixels, and a GIF past 921,600, for profile images, card images, custom
  emoji and media alike (`attachmentable.rb:8-9,52-63`); the other sections compare Kopje's pixel limits with these
  figures. A profile image past 33,177,600 pixels answers 422 here, where Mastodon keeps the account unchanged and
  answers 200 (`update_account_service.rb:18-21`). Kopje has no separate limit for a GIF, so it stores a GIF between the
  two figures.
- An avatar is cropped to 400×400 around its centre and a smaller one enlarged, a GIF too, where Mastodon's GIF path
  never enlarges (a 600×300 GIF is 200×200 there). A header past 750,000 pixels is scaled down into Mastodon's box, up
  to a pixel of rounding. Every image keeps within 3,840 px on its long edge, which Mastodon's box does not (8000×50 is
  3840×24 here).
- An uploaded animated header's `header_static` is a still of at most 640 px on the long edge, where Mastodon's is the
  GIF's own size, and only for a GIF; an animated avatar's `avatar_static` is a 400×400 still, as Mastodon's.
- A local animated WebP stays animated when Cloudflare Images returns an animated WebP of its shape, where Mastodon
  flattens it to one frame; an APNG is served as a still PNG, as Images makes animated output only as GIF or WebP.
- `indexable` decides whether a status text search with `account_id` reaches the account's public statuses beyond the
  viewer's own posts and interactions (Mastodon's `searchable_by`), as Mastodon's public index does. A search takes as
  candidates, per request, the newest 2,500 of each source (the account's or viewer's originals, the viewer's boosts,
  favourites, bookmarks, mentions and vote rows) and pages the eligible ones by offset up to `MAX_SEARCH_OFFSET`. A
  status outside every window is not found, where Mastodon's index finds it: 2,500 newer candidates that are not results
  can hide an older match. A search without `account_id` returns only the viewer's own posts and those interactions: an
  account's being indexable makes none of its public statuses a result on its own.
- An attribution domain (`attribution_domains[]`) whose written form passes 1,020 UTF-8 bytes is refused as not a valid
  domain name; Mastodon accepts a host padded in up to about 128 labels. Stored domains and lists past the presented
  bounds (a domain's JSON past 1,022 bytes, a list past 102,302) are hidden from `source.attribution_domains` and the
  actor's `attributionDomains`. Accepted, 2026-11-15.
- A refusal lists at most 100 invalid attribution domains, where Mastodon lists every one; each is written twice, so the
  cap bounds the answer (`test/accounts.test.ts`). Accepted, 2026-11-16.
- An unknown `source[privacy]`, `source[quote_policy]` or `source[language]` is refused with 422 and nothing is saved;
  Mastodon saves the account's other changes and answers 500. Accepted, 2026-11-16.
- A JSON `true` or `false` sent as a text parameter is stored as `true` or `false`, as Kopje reads every JSON scalar
  where it expects text; Mastodon casts it to `t` or `f`, and drops a field whose name or value is not a string. Either
  is a client's error, and `true` is what the client sent. Accepted, 2026-11-16.
- A bio (`note`) longer than 10,000 UTF-16 code units as sent is refused before it is counted, as a post's text is
  (`MAX_RAW_LENGTH`); Mastodon counts each link as 23 characters, so it accepts a longer bio of long links. Which runs
  count as links is linkify-it's, as for posts: a link right after `#` or `@` counts as 23, where Mastodon's pattern
  reads no link there. Accepted, 2026-11-16.
- Kopje stores the bio once, as the HTML it presents and federates, so a bio blank once stripped is stored empty
  (`source.note` `''`, where Mastodon gives the whitespace back), `source.note` gives line breaks as `\n` with one blank
  line between paragraphs (Mastodon gives the bio back as sent), and `note` writes `<br>` for `<br />`. Accepted,
  2026-11-16.
- A profile change sends an `Update(Person)` only when the published actor document changed, where Mastodon sends one
  after every update (`credentials_controller.rb:17`, `profiles_controller.rb:16`). An image description is published
  only on its image, so a description changed while the image is absent sends none.
- While the Store refuses reads during an upgrade, a local actor's document is answered from the copy the last normal
  GET kept (`src/federation/snapshot.ts`); a copy kept by an earlier release publishes the exact creation time as
  `published`, where the current release publishes its day's midnight UTC, as Mastodon does, until a normal GET keeps a
  new copy. Accepted, 2026-11-28.
- The Profile's `featured_tags` are the account's first 10 featured hashtags in the order they were featured, as Kopje's
  writers keep at most 10; Mastodon lists every one, in no stated order. Only an imported account can have more, which
  `GET /api/v1/featured_tags` still lists; one whose key is `.` or `..` is passed over (Public pages, below).
- Unlocking accepts the pending follow requests in job rounds after the response, at most 20 a round; relocking stops
  it. Requests from an unavailable requester, or one the account or its blocked domains cover, stay pending. The rounds
  keep one edit from accepting an unbounded number of requests (RES-6).
- While a media rebuild holds its lease, a profile edit answers 503, since replacing an image dooms the upload behind
  it.
- A profile edit with an image goes through the media upload's pipeline, so it answers 429 as an upload does when the
  account's or instance's monthly Images budget is used up, and 503 when Images' own quota is; the settings page answers
  a 422 page with the same message. Mastodon processes images itself and has no such state. The budgets bound what the
  operator is billed (RES-6).
- Field verification (`fields[].verified_at`, local accounts) runs in the 5-minute cron's round after a save, one
  account a round, checks of an account at least 5 minutes apart, where Mastodon queues it at once. A value a check did
  not verify is retried only after the next save, as in Mastodon; values a round could not check are checked by a later
  round.
- A value is checked only when it is printable ASCII of at most 255 bytes, `https` with no userinfo on the default port,
  a host of lowercase letter, digit, `_` and `-` labels, and a path with no `%` and no dot segment; Mastodon's
  `verifiable?` accepts more (`test/field-verification.test.ts` lists it). Literal IPs, local and single-label names,
  and hosts the domain policy refuses are never contacted.
- The page is read through the web-page sink (NET-3), whose rules field verification and link previews share: at most 3
  redirects within 10 seconds in all, where Mastodon gives each response 30 seconds (`request.rb:15,86`); only a 200
  HTML page, its first 1 MiB after decoding (`src/platform/html-charset.ts`).
- A rel=me after markup the scanner does not follow (`src/platform/html-scan.ts` states the rules) is not found, so such
  a page does not verify where Mastodon's does, and only the first 32 rel=me elements are compared
  (`SCAN_LIMITS.relMe`), where Mastodon compares every one (`verify_link_service.rb:29-31`). The scan's caps bound what
  a page costs to read (RES-2).
- Converted or imported fields past 16 KiB of JSON or 4 entries are never verified.

### Link previews

(a status's `card`, Mastodon's `FetchLinkCardService`)

- `embed_url` is always `''` (a privacy choice: it names a third-party media URL, which Mastodon's web client never
  reads).
- `authors[].account` is always null, where Mastodon shows the account a page's `fediverse:creator` names when its
  attribution domains or a trendable publisher cover the page's host (`fetch_link_card_service.rb:163-168`). An Account
  in every status's card would take the status lists past their answer budgets (RES-3), and Kopje stores neither the
  handle nor remote accounts' attribution domains. Accepted, 2026-10-23.
- `missing_attribution` is `true` only for the local account a page's `fediverse:creator` names directly, by its
  username alone or with the instance's domain; another spelling of the instance (Unicode, a port, an alias domain)
  names no account, where Mastodon's WebFinger lookup may resolve it.
- A quoted status (`quote.quoted_status`) shows no card, where Mastodon's `ShallowStatusSerializer` shows it, so a
  status with its quote stays within the answer budgets (RES-3); the quoted status's own read shows it.
- A local status's Note lists its card as a FEP-8967 `Link`, as Mastodon 4.7 does, only where the API shows the card (a
  public or unlisted status), where Mastodon lists the card it fetched for any visibility.
- Only public and unlisted originals get a card, a privacy choice: Mastodon fetches the link of every visibility, which
  tells the linked site that the instance holds the post. A status with a shown attachment or any quote, a boost, and
  one whose author is unavailable get none.
- A remote status's link is its first FEP-8967 `Link` attachment whose `href` is an `http(s)` URL with an authority, as
  Mastodon 4.7 reads it (a non-string `href`, on which Mastodon fails the activity, is skipped), else, of its first 16
  anchors other than hashtags' and microformats ones, the first that is not a mentioned account's URL, relative, of
  another scheme or the instance's own; Mastodon reads every anchor (`fetch_link_card_service.rb:79-106`), and the 16
  bound what a capture keeps (`CARD_CANDIDATES`).
- That link is final: an `http` link, a port, an IP literal or local name, a URL past 2,048 characters or holding a
  character outside printable ASCII or one of ``"<>\^`{|}`` gives no card, where Mastodon fetches `http` links and other
  ports. Hosts the domain policy refuses are never contacted, after any redirect either.
- The mention test compares an anchor with mentioned accounts' stored URLs as Mastodon does, but reads only the first
  200 remote accounts that store one url, so an anchor naming a mentioned account's url past them is an ordinary link,
  where Mastodon skips it. A url is stored only on its actor's host, so a host would have to give more than 200 of its
  own actors one url; rows an earlier release stored or a dump imported count toward the 200 too. Accepted, 2026-11-17.
- Links are fetched by the 5-minute cron, at most 6 a round, the most recently due first, not within a minute as
  Mastodon queues every one; a link still unfetched a day after it was queued is dropped, so under a backlog the oldest
  links are dropped. A status gets another status's card of the same URL fetched within 14 days without a request.
  Accepted, 2026-11-29.
- Pages are read through the web-page sink (its rules: Profile credentials, above) with `Accept-Language: en, *;q=0.5`,
  where Mastodon sends its configured default locale, for which Kopje has no setting. A page that is not UTF-8 and
  declares no charset can show a garbled title here, where Mastodon's charset detector guesses it
  (`link_details_extractor.rb:286-306`). The scan keeps at most 128 metas and 4 JSON-LD scripts of 32,768 characters
  each, values of at most 2,048 characters, and the first `<title>` anywhere, where Mastodon reads head's. No canonical
  URL is read (MD-5).
- oEmbed is tried before OpenGraph, as in Mastodon, in at most two GET chains a claim: a page then the endpoint it
  declares, or a host's cached endpoint then the page for OpenGraph only. Kopje fetches no further endpoint after a
  cached one fails, where Mastodon fetches it again; a card from a cached endpoint is kept without fetching the page,
  where Mastodon's failed page fetch throws that result away.
- Discovery reads JSON endpoints only (no XML) among the page's first 64 `<link>` elements; an `http` endpoint is
  upgraded to `https` as Mastodon does, and one with another scheme, a port, an IP literal or a local name is not tried,
  where Mastodon tries it. An answer is read whole within 64 KiB (Mastodon: 1 MiB), 10,000 values and 32 levels, by
  JavaScript's `JSON.parse`, so a `version` of `1` passes as `1.0`.
- An oEmbed `type` that is blank to Rails, or a non-string or blank `title`, falls back to OpenGraph
  (`fetch_oembed_service.rb:102-104`), and any other `type` that is not a string is no card, where Mastodon reads the
  integers 0 to 3 as types (`preview_card.rb:57`) and saves some blank-titled cards
  (`fetch_link_card_service.rb:120-149`). A `twitter:player` page with a blank title is no card, where Mastodon saves
  one with its html.
- `width` and `height` are an integer within 0 to 65,535, else 0; Mastodon fails the job on a value its 4-byte columns
  cannot hold (`db/schema.rb`, `preview_cards`).
- A video's `html` is Kopje's fixed iframe template, sanitized as Mastodon's serializer does, built from the src alone:
  an oEmbed `html` must hold exactly one iframe and no other media, and the src must be an absolute `http(s)` URL of at
  most 512 bytes. A video without one is a `link` card.
- A card's image is fetched only from an `https` URL that passes the link's URL rules and only on a final `200`, where
  Mastodon takes `http` and any `2xx`: this was chosen for now, reopened when cards are seen missing images Mastodon
  shows. `image_description` is `og:image:alt` (`''` for oEmbed). Images are off by default: each costs Images
  transformations billed to the operator, and a card image is served only as Images output (MEDIA-3), so every `image`
  is null until `IMAGES_CARD_MONTHLY_TRANSFORMS` is set ([setup.md](setup.md)). Accepted, 2026-11-14.
- Images are fetched by the 5-minute cron, at most 3 a round, within the month's `IMAGES_CARD_MONTHLY_TRANSFORMS` starts
  (attempts, two per image), the image a card needed most recently first, where Mastodon downloads it within the card's
  fetch. An image still waiting 24 hours after the last card that named it is dropped and its card keeps `image` null,
  so under a backlog the images no card needed for longest are dropped, and their links cannot trend. A claim given back
  for a reason that is not the image's waits, past its 5-minute hold, another hold doubled for each earlier claim of the
  image, at most 256 holds. The order is accepted, 2026-11-29.
- The image is read below 8 MiB (as Mastodon), JPEG, PNG, GIF or WebP (AVIF refused), within 16,777,216 pixels, 921,600
  for a GIF (Mastodon's figures: Profile credentials, above), and re-encoded by Images to a still WebP without metadata
  of at most 512 KiB, where Mastodon keeps a small image as fetched and turns a GIF into JPEG.
- An image of more than 230,400 pixels is resized to fit a square of `floor(sqrt(230400 × L / S))`, so its long edge can
  be one pixel shorter than Mastodon's.
- The blurhash is computed from the image fitted within 100 pixels by area averaging, where vips resamples; when it
  fails the card keeps its image with a null blurhash, where Mastodon drops the image or fails the job.
- A stored image is reused by another card of the same image URL within 14 days of being stored, then fetched again,
  close to Mastodon; a card copied from another status whose image failed is fetched again (Mastodon's
  `missing_image?`).
- JSON-LD shapes Mastodon fails on or reads oddly are skipped (`link_details_extractor.rb:64-71,103-108`), times are
  read as ISO 8601 only, and a character reference to a surrogate or past U+10FFFF is kept as written, where Mastodon
  raises.
- The texts are cut to Kopje's own bounds, where Mastodon bounds only the url
  (`link_details_extractor.rb:69-71,199-201`): a title of 512 JSON-escaped UTF-8 bytes, a description of 1,024, an
  author or provider name of 512 and `image_description` of 256 (`CARD_IMAGE_DESCRIPTION_JSON_BYTES`), and an author or
  provider URL that is not an absolute `http(s)` URL within 1,024 bytes is `''`. The bounds keep a status with its card
  within the answer budgets (RES-3).
- A failure attaches nothing, where Mastodon may attach an older card of a redirect's or canonical URL.
- Each status keeps its own copy of a card: a later fetch does not update earlier copies, and an edit that keeps the URL
  fetches it again unless another status holds a fresh copy. The edits that reset a card are Mastodon's: a local edit
  that changes the text, and a significant remote update, which a change of the `Link` attachments or the quote alone is
  not (`process_status_update_service.rb`).

### Accounts

(the `Account` and credential account entities)

- A local account's fields (in the `Account`, `source.fields` and the actor's attachments) are, among its first 4 stored
  entries, those whose name and value are strings within 255 code points each; a stored value past 16 KiB of JSON, or
  not a JSON array, shows none. Mastodon cuts each at 255 characters and leaves out only an entry it cannot read
  (`account/field.rb:16-20,67-73`, `account.rb:391-397`). Kopje's writer stores only valid entries, so only a converted
  or imported row can differ.
- A remote account shows at most its first 16 fields, within 32 KiB as presented, each name cut at 255 UTF-16 code units
  and each value at 4,096 before it is sanitized; Mastodon keeps 50 and cuts each at 2,047 characters. Each is stripped
  as Ruby's `strip` does, as Mastodon's `Account::Field` does, but after the cut where Mastodon strips first.
- `noindex` is `false` for every local account, Mastodon's default: in Mastodon it is a web settings preference the API
  only reads (`credentials_controller.rb:26-41`, `settings/privacy_controller.rb:21-23`), and Kopje has no such setting.
  Accepted, 2026-11-14.
- `roles` of a local account is the OAuth admin's Owner role while that account is available, otherwise `[]`: Kopje has
  no other role to highlight.
- `uri` is `''` for an imported actor id whose JSON passes 2,048 bytes.
- An account whose handle another account has taken (stored username `! <id>`, as Mastodon's `invalidate_username!`
  writes it) shows `invalid_handle`, its id as `username` and `<id>@handle.invalid` as `acct`, as Mastodon 4.7 does, and
  lookup finds it by that placeholder only; Mastodon's lookup also matches the stored username
  (`finder_concern.rb:27-35`). A search with `resolve=true` of the placeholder answers as without `resolve`, where
  Mastodon's `ResolveAccountService` answers the account (`resolve_account_service.rb:31-34`), and its featured
  hashtags' URLs name it by the placeholder, where Mastodon's name its stored username.
- A remote account's handle is its actor's `webfinger` (FEP-2c59), else its `preferredUsername` at its host, once
  WebFinger confirms it, as Mastodon 4.7's `ProcessAccountService#check_webfinger!` does (NET-4). Where Mastodon drops a
  document whose new handle it cannot confirm, Kopje keeps the stored handle and stores the rest
  (`process_account_service.rb:49-51`), so an unconfirmed rename never blocks a key rotation.
- A new actor id that confirms a handle another account holds gets an account of its own, and the holder's handle is
  invalidated; Mastodon moves the held account to the new id (`process_account_service.rb:53-55`). Kopje keys an
  account's identity (ID-1, ID-7) by actor id, so a WebFinger answer alone moves no local follow; a server that changes
  implementation can send `Move`. The refetch an invalidation asks for runs at most once per account a day, where
  Mastodon bounds none, so two actors whose WebFinger answers alternate stop taking the handle from each other.
- A remote account's shared inbox is read as Mastodon 4.7.5 reads it (`process_account_service.rb:225`, `:235-245`) and
  kept only when it is spelled so that Kopje and Mastodon send to the same URL (`sharedInboxUri` in
  `src/federation/remote-actor.ts`); otherwise the personal inbox is used, where Mastodon delivers to its normalized
  form (`request.rb:97`, `:212-214`; `test/fixtures/shared-inbox/spellings.json`). Accepted, 2026-11-16.
- A remote account its `Delete` removes stays stored, unavailable (R1), while its purge runs; Mastodon destroys it after
  purging (`app/services/delete_account_service.rb`). Meanwhile the account routes and lookup answer 404 and lists leave
  it out, as Mastodon 4.7 answers for a deleted account (`accounts_controller.rb:86-91`,
  `accounts/base_controller.rb:7`, `lookup_controller.rb:16`, `relationships_controller.rb:8-9`); nested in another
  entity it is shown redacted, and Kopje's `identity_proofs` placeholder answers 404, where Mastodon answers `[]` for
  any id.
- An actor whose own URI answers 410 to Kopje's fetch is deleted as by its `Delete`, as Mastodon's
  `FetchRemoteActorService` does (`fetch_remote_actor_service.rb:21-24,46-54`). Kopje follows same-origin redirects on
  an actor fetch where Mastodon follows none (`json_ld_helper.rb:242`), and a 410 at the end of a redirect deletes
  nothing; the 410 counts only under the revision read before the fetch (ID-1).
- `last_status_at` is computed when read from the newest stored status that reaches followers, so deleting that status
  moves it back, where Mastodon 4.7.5 keeps the newest it counted (`account/counters.rb:53-75`).
- `moved` is set or cleared by every stored actor document's literal top-level `movedTo`, as Mastodon reads
  `@json['movedTo']` (`process_account_service.rb:293`), with no JSON-LD context applied, and by a verified `Move`. It
  names the stored account whose actor id is the value without its fragment (`tag_manager.rb:300`); an array or object,
  on which Mastodon fails, is read as its first value or `id`, and a relative, empty or malformed value names none.
  Accepted, 2026-11-28.
- A `movedTo` naming an unknown account is resolved one hop later by the account's background collection sync
  (`src/federation/collections.ts`), where Mastodon fetches it while processing the account
  (`process_account_service.rb:516-519`): until then `moved` is absent. Only an `https:` id on a public host is fetched,
  signed as the instance actor, without redirects, and taken only when its `id` matches exactly
  (`json_ld_helper.rb:242-252`), it names no `movedTo` of its own (`fetch_remote_actor_service.rb:33`) and WebFinger
  confirms its handle. The sync's read claims bound the requests one document leads to (RES-6). Accepted, 2026-11-28.
- Mastodon processes an accepted `Move` once per source account for 7 days (`move.rb:38`), Kopje once per activity id
  while its job is kept (30 days), so a replay never moves a follow made after it. Accepted, 2026-10-21.
- Mastodon's refresh on a signature can fetch an actor in a key-only mode that leaves `movedTo` as it was
  (`signature_verification.rb:133-142`, `process_account_service.rb:217,289-293`); Kopje has no key-only refresh, so
  every store sets or clears it. A stored move moves no follower: followers move only on a verified `Move` whose target
  lists the source (ID-4). Accepted, 2026-10-21.
- A local account cannot move away: Kopje sends no `Move` and a local account's aliases cannot be set, so a `Move` to it
  is ignored unless a converted row lists the source (ID-4). Mastodon's migration and aliases are web settings pages
  (`config/routes/settings.rb:64-72`), outside the API surface Kopje serves. Accepted, 2026-11-14.
- An account that has moved cannot be followed: the follow API answers 403 `This action is not allowed`, also to change
  an existing follow's options, as Mastodon's `FollowService` does (`follow_service.rb:23-24,57`). A move counts when
  `moved` shows its target. A `Move` whose target has itself moved leaves each follower on the source, as Mastodon's
  `UnfollowFollowWorker` does.
- Lists leave out moved accounts as Mastodon's do. Account search and the link timeline count a move when `moved` shows
  its target; the profile directory leaves out any account whose `moved_to_account_id` is set, as Mastodon's
  `Account.discoverable` does, since only that term can be indexed (migration `0126_directory_unmoved`). The readings
  differ only for an imported row naming no account or an overlong target. Accepted, 2026-11-29.
- While an account's move is being resolved, following it answers 503 `Remote data could not be fetched` and writes
  nothing, and a held follow request is not sent; Mastodon fetches the destination inline and answers 200 or 403, its
  503 with this body being a failed fetch (`error_handling.rb:22-24`). Once the move resolves, following answers 403;
  once it settles with nothing (gone, refused, or given up after `MAX_SYNC_ATTEMPTS`), the follow is judged as for any
  account. A peer that keeps restoring an unresolved destination keeps the account in this state.
- A verified `Move` whose target's own move is being resolved moves no follower; the source's move is set and blocks and
  mutes are carried. Mastodon, finding the target's destination gone or moved, moves the followers to the target
  (`move_worker.rb`, `follow_service.rb:18`), where Kopje keeps them on the source.
- A remote actor's document is stored only while the revision read before its fetch holds (ID-1), where Mastodon stores
  whatever it processes last (`process_account_service.rb:95-103`). So an `Update(Person)` or `Move` that raced another
  store answers 503 having written nothing, and a retry is judged afresh.
- An `Update(Person)` applies the embedded actor's profile, handle and `movedTo`, as Mastodon does (`update.rb:23-27`),
  but not its keys or inboxes, which Mastodon also takes (`process_account_service.rb:222-232`, `:264-270`): they change
  only at Kopje's next fetch of the actor's document, which nothing schedules. Reason: a holder of a still-trusted key
  could otherwise renew its trust and move the actor's deliveries without a fetch (ID-1). Accepted, 2026-11-16.
- The account `moved` nests is a bounded projection, with `note` and image descriptions `''`, `fields` `[]`, the display
  name cut at 100 code points and URLs past 512 bytes unset, where Mastodon nests the full account
  (`account_serializer.rb:14`); a client that caches nested accounts by id, such as Mastodon's web client, shows the
  target with an empty bio until it fetches it again. The projection keeps a nested account within RES-3's budgets
  (`MOVED_ACCOUNT_MAXIMA`). Accepted, 2026-11-29.
- A remote account's `followers_count`, `following_count` and `statuses_count` are its collections' `totalItems`, as
  Mastodon sets them (`process_account_service.rb:289-291`), read by the background collection sync, so an account shows
  0 until its first sync; Mastodon also moves them by its own deliveries (`status.rb:480-493`, `follow.rb:62-70`). A
  collection on another origin than the actor's is not read (Remote collections, below; RES-6), where Mastodon fetches
  any host's (`process_account_service.rb:502-514`), and a following or followers collection there or past
  `NETWORK_CAPS` hides the network (`hide_collections` `true`).
- Mastodon queues a refresh of an account a `Create` or `Update` arrives from when its last full refresh is a week old
  or its handle is invalidated (`account.rb:69-70,288-310`; `create.rb:8`, `update.rb:8`); Kopje has no such background
  refresh.
- Mastodon signs the count fetches as `Account.representative` (`json_ld_helper.rb:273-278`); Kopje signs them as its
  other collection fetches, by a local follower's key, else the instance actor's (DATA-7).
- Before storing a status by another account than the sender (a boost's original, a quoted status), Kopje refetches that
  account when its document is a day old, as Mastodon's `account_from_uri` does
  (`fetch_remote_status_service.rb:67-71`). Where a failure other than a 404 or 410 would make Mastodon store nothing or
  retry, Kopje stores the status under the stored account and stamps it fetched, so a transient failure does not cost
  the status and the stored key's trust is not extended (ID-1). Accepted, 2026-11-29. The pinned statuses a collection
  sync fetches use the stored account, where Mastodon checks the account when it fetches them.
- `source.follow_requests_count` counts, among the account's newest 120 pending follow requests, those of available
  accounts (R1), at most 40, where Mastodon 4.7.5 counts up to 40 among all requests of accounts not suspended or
  pending deletion (`credential_account_serializer.rb:17`, `account/suspensions.rb:7-9`). Counting all would let
  suspended requesters grow every `verify_credentials` read without bound (RES-7). Accepted, 2026-11-15.
- A remote account's `avatar` and `header` are Kopje's cached copy on the instance's origin (`/media/r/…`) once the cron
  has fetched it, else the remote URL, where Mastodon shows its own copy or `missing.png`; while the remote URL is
  shown, the remote host sees the viewer's address (an accepted risk in [threat-model.md](threat-model.md)). A copy is
  the remote file's bytes with metadata stripped, never converted, since the cache keeps only bytes it verified
  (MEDIA-6): only JPEG, PNG, GIF and WebP from https URLs below 2 MiB (Mastodon takes 8 MB) and within 16,777,216
  pixels, with no rotation or mirroring in their metadata. `avatar_static` and `header_static` are a still made from the
  cached file (an animated GIF's or WebP's first frame, an APNG's default image), where Mastodon makes one for a GIF or
  an image it converts; without a cached copy they equal the remote URLs. Accepted, 2026-11-29.
- Cached profile images do not expire by age, but the cache is capped by `REMOTE_MEDIA_CACHE_BYTES`: near the cap the
  oldest files are deleted (`RECLAIM_ORDER` in `src/domain/remote-media.ts`) and the account shows the remote URL until
  its next store (MEDIA-7). Accepted, 2026-11-29.
- A suspended account's copies are deleted, where Mastodon keeps them and shows its default image
  (`suspend_account_service.rb:66-68`, `account_serializer.rb:81-99`): the cache keeps a profile image only for an
  available account (R1), and the images return with its next store. Accepted, 2026-11-29.
- A remote account's images and their descriptions are read from its actor's `icon` and `image` as Mastodon 4.7 reads
  them (`process_account_service.rb:354-379`), but a description is cut at 150 code points, where Mastodon keeps 10,000
  (`:368`): every description Mastodon writes is within 150, and an account is embedded in nearly every answer, so
  10,000 would put one conversation past the 8 MiB answer budget. An image given by reference is not fetched, where
  Mastodon fetches it. Accepted, 2026-11-15.
- A remote actor or key document is read as Mastodon 4.7.5 reads it, each member by its literal spelling without
  applying its JSON-LD context (`actorProjection` in `src/federation/remote-actor.ts`), except that key material past
  `KEY_PEM_CHARS` or `KEY_MULTIBASE_CHARS` and a legacy PEM Fedify cannot import are left out, a name, bio or username
  given as an array is read as its first, an actor or key type also matches its prefixed and full IRI spellings
  (`as:Person`), and a relative key id, owner, controller or alias, which can match nothing, is left out. Accepted,
  2026-12-03.
- A remote actor's `manuallyApprovesFollowers`, `discoverable` and `indexable` are read as Mastodon 4.7.5 casts them
  (`process_account_service.rb:252-256`; `test/fixtures/actor-booleans.json`), except that an empty string leaves the
  stored values and stores the rest, where Mastodon's `NOT NULL` columns refuse the save, and a float zero is false, as
  `JSON.parse` does not tell it from `0`. Accepted, 2026-11-17.
- A remote account's profile URL is chosen from its actor's `url` as Mastodon 4.7.5 chooses it
  (`process_account_service.rb:454-465`, `json_ld_helper.rb:46-61`), else the actor id is shown, but hosts are compared
  as the URL parser reads them, a URL past 2,048 bytes is none, and where Mastodon raises and stores no account Kopje
  stores it without a profile URL (`test/fixtures/profile-url/urls.json`). Accepted, 2026-11-17.
- A new remote account's `created_at` is its actor's `published` as Mastodon casts it (`process_account_service.rb:231`)
  on the forms `railsTime` in `src/federation/json-shapes.ts` reads, else the Store's time, where Mastodon reads more
  forms (`test/fixtures/rails-time.json`) or fails the actor. Accepted, 2026-11-17. A known account's `created_at` stays
  the first stored, where Mastodon assigns `published` on every update.
- A remote account's `show_featured`, `show_media` and `show_media_replies` change only when the actor's `showFeatured`,
  `showMedia` or `showRepliesInMedia` is a JSON boolean (`process_account_service.rb:258-260`); Mastodon casts other
  values as form values and fails the document on `null` or `""`.
- Remote accounts' fields are verified in the same 5-minute round after local accounts, one account a round in all, not
  after Mastodon's random delay at every full processing (`process_account_service.rb:92-97,336-338`,
  `account/field.rb:35-55`). Only the first 4 link fields of the 16 shown are tracked (Mastodon checks up to 50), and
  only a `PropertyValue` whose value is one plain `<a>` whose href equals its text and passes the local rule (Profile
  credentials) is a candidate (`test/field-verification.test.ts` lists what Mastodon accepts beyond this).
- A remote verified time stays while the href and the link back stay, where Mastodon checks again at every full
  processing; an unverified link is checked again at most once a day. Checking at every store would arm more checks than
  one a round serves, and Mastodon keeps a local account's time the same way (`account.rb:399-411`).
- An individually suspended account's document, unless a `suspend` block covers it, updates only its inbox and shared
  inbox, so moderation's `Reject`s reach a current inbox (R38); Mastodon updates more and lifts a remote suspension
  (`process_account_service.rb:213-233,296-305`). Neither updates the fields meanwhile. Accepted, 2026-11-29.
- The link back is the stored profile URL when it is on the actor id's host (else the actor id), compared with rel=me
  hrefs lowercasing ASCII only, where Mastodon compares the raw string with Unicode `downcase`; so Kopje's verified set
  is not a strict subset of Mastodon's.
- A verified remote value shows the shortened link Kopje writes for local text: 30 characters shown where Mastodon may
  show 31, and no `translate="no"`.

### Remote collections

(an account's featured statuses and hashtags, and the collections its counts come from; Mastodon's
`JsonLdHelper#collection_items`; RES-6 in [threat-model.md](threat-model.md))

- Kopje reads an account's collections only on its actor's origin, within one request's fetch budget per round
  (`src/federation/collections.ts`): the featured collection's first page, pinning its first 20 items, at most 3 pages
  of `featuredTags`, and one document each of the following, followers and outbox collections for their counts. Mastodon
  4.7.5 reads the whole featured first page, and featured hashtags up to 10 or 10 pages, both on the actor's host only.
  Accepted, 2026-11-15.

- A pinned status a sync stores has its quote verified only when the status reaches Kopje another way (a delivery, a
  boost, an `Add`, a search), so that reading an account's collections leads to no other account (RES-6); Mastodon 4.7.5
  verifies it as any quote (`fetch_featured_collection_service.rb:34`). Accepted, 2026-11-15.

- An actor's collection URI is the one Mastodon 4.7.5's `valid_collection_uri` stores
  (`process_account_service.rb:235-245`), except for a value holding a NUL, a lone surrogate or U+FFFD, or a line feed
  in its authority or decoded port, which the Store's JSON functions and Ruby's line-anchored expressions read
  differently. No addressing names such a collection, so a status addressed to it is direct where Mastodon may make it
  private. In `canQuote` and `canFeature`, entries are read in Mastodon's order (`status_parser.rb:179-196`,
  `interaction_policy_parser.rb:22-40`), and past such a collection a string adds only the public flag, so no one may
  quote, feature or ask where Mastodon refuses. Accepted, 2026-11-16.

- An `Add` or `Remove` of a `Hashtag` aimed at the actor's `featuredTags` collection features or unfeatures it, as one
  aimed at `featured` does, since both name the actor's featured hashtags; Mastodon 4.7.5 ignores it
  (`activity/add.rb:8`, `:18`). Accepted, 2026-11-18.

- The `Remove` of an imported featured hashtag whose name or account path cannot be written as Mastodon's `href` (`.`,
  `..`, past the name bound) names it by `name` alone, which is all Mastodon's receiver reads (`activity/remove.rb`);
  none is sent for a spelling that is malformed or past `REMOVE_SPELLING_UNITS`, or while another featured hashtag holds
  its normalized name. Accepted, 2026-12-01.

- A remote account keeps at most 20 pins and 10 featured hashtags, ignoring an `Add` past either, so the pinned read of
  a remote profile stays within `MAX_REMOTE_PINS` rows (RES-4 in [threat-model.md](threat-model.md)); Mastodon 4.7.5
  limits only local accounts (`status_pin_validator.rb:10`, `featured_tag.rb:77`). Accepted, 2026-11-18; the reason,
  2026-11-29.

### Followers synchronisation

(Mastodon's `Collection-Synchronization` header and `/users/:username/followers_synchronization`)

- Kopje neither sends nor reads the header and serves no partial followers collection, so a follow one side lost is not
  repaired by a later delivery. This is not built, and is reopened when a follow is reported out of step between
  servers. Accepted, 2026-11-15.

### Replies collections

(the context's refresh, `GET /api/v1_alpha/async_refreshes/:id` and the replies a created status lists; Mastodon's
`ContextsController#show`, `FetchAllRepliesWorker`, `AsyncRefresh` and `Create#fetch_replies`; RES-6 in
[threat-model.md](threat-model.md))

- A context read starts a refresh as Mastodon 4.7.5's does, but none while `MAX_RUNNING_REFRESHES` run or the instance
  does not accept writes (a read then answers as one not due), and none for a boost, whose URI names its `Announce`,
  where Mastodon starts one (`should_fetch_replies?`). Accepted, 2026-11-16.
- A refresh records at most 200 statuses and reads at most 100 collection documents, each fully (Mastodon: 1,000
  statuses and 500 pages, the first 5 items of a reply's collection): the caps bound the work, and the 5-item stop loses
  replies Mastodon itself means to fetch. Accepted, 2026-11-16.
- A refresh or walk stores only replies whose chain of stored parents reaches the status, where Mastodon stores every
  status a collection lists. Accepted, 2026-11-16.
- Only the refreshed status is paced, so a reply a refresh reached may refresh at once when opened, where Mastodon skips
  each fetched status for 15 minutes; such a reply verifies its quote one hop short of a delivered status's. Accepted,
  2026-11-16.
- A refresh's id is the status's while its record is kept (an hour after it finished, a day after an unfinished start),
  then a new one, where Mastodon's repeats. Accepted, 2026-11-16.
- A status created from a delivery or a user's request has the first 5 replies its replies collection lists on its
  server fetched, as Mastodon's `Create` does, and so on up to 20 statuses and 10 documents a thread (Mastodon: 1,000
  statuses a request); a status Kopje stores otherwise has none fetched, where Mastodon fetches them for every status it
  creates, so no chain of replies, quotes and pins starts walks without end. A walk not ended a day after its status
  arrived is dropped. Accepted, 2026-11-16.
- A created status's walk runs only for a public or unlisted status (Mastodon checks no visibility) and takes items only
  on the listing status's origin, and both walks read documents only on the origin of the status whose replies they
  hold, where Mastodon compares hosts only (`non_matching_uri_hosts?`). Accepted, 2026-11-16.
- A refresh also fetches a node's stored public replies the collection did not list, as Mastodon does
  (`fetch_all_replies_service.rb:33-49`), but whoever follows their authors, where Mastodon fetches only those whose
  author has no local follower or a local follow newer than the reply's last update (`fetch_replies_concern.rb:27-33`),
  since Kopje keeps no status's update time, and at most `REPLY_SCAN_ROWS` a refresh, continuing at the next; what a
  refresh had no room for waits for the next ones, and replies more than 199 links below the post are left to a nearer
  reply's refresh (Mastodon: 1,000, `fetch_all_replies_worker.rb:15-17`). Accepted, 2026-11-16.

### Annual reports

(`/api/v1/annual_reports`, `wrapstodon` of `/api/v2/instance`; MD-9)

- `generate` makes the report within the request and answers 200 `{}`, and `state` never answers `generating`, where
  Mastodon answers 202 with `Mastodon-Async-Refresh` and makes it in a job: the caps below keep both calls within one
  request's work (RES-7 in [threat-model.md](threat-model.md), `BUDGET_MS`). Accepted, 2026-11-15.
- An account past `REPORT_YEAR_STATUSES`, `REPORT_HASHTAG_USES`, `REPORT_HASHTAG_BYTES` or `REPORT_FOLLOWERS` gets no
  report (`state` answers `ineligible`) and `kopje.annual_reports.capped` is logged; Mastodon reads any number. Tracked
  by #1601.
- The year is the UTC year exactly; Mastodon's bounds fall at random within its first and last second. Accepted,
  2026-11-15.
- The top status is among public or unlisted originals with a reply, boost or favourite, ties to the oldest, where
  Mastodon takes any with a stats row and leaves ties unordered; the top hashtag is counted by normalized name, ties by
  name, passing over a name past the hashtag bound (an imported one). Accepted, 2026-11-15.
- A follow accepted before Kopje 0.10.0, or converted from legacy wildebeest, counts in the year of its request, since
  no acceptance time was stored; Mastodon counts the year it was accepted. Accepted, 2026-11-15.
- `index` lists at most `REPORTS_LISTED` (40) pending reports, newest year first, with their top statuses within the
  answer budget; Mastodon lists all, unordered. Accepted, 2026-11-15.
- The campaign runs December 10 to 31 (UTC), switched off with `kopje-admin instance wrapstodon=false`. Kopje has no
  path for an admin to generate a report by hand, as Mastodon's console has. Accepted, 2026-11-15.

### Collections

(`/api/v1/collections`, `/api/v1/accounts/:id/collections` and `/in_collections`; R45 in [visibility.md](visibility.md))

- An unavailable member is left out of `items` and `accounts`, where Mastodon shows it (R1). Accepted, 2026-11-16.
- `GET /api/v1/collections/:id` of an unavailable owner's collection answers 404, where Mastodon 4.7.7 answers 403
  (`collection_policy.rb:9`): Kopje finds such a collection nowhere (R1), and a client shows it on neither answer.
  Accepted, 2026-12-05.
- A suspend domain block makes owners unavailable by stored domain or actor host from its commit (R38), where Mastodon
  4.7.7 suspends the domain's and subdomains' accounts by stored domain, in a job; each answer here follows its server's
  availability. Accepted, 2026-12-05.
- A local member's `FeatureAuthorization` is served while the owner is unavailable, where Mastodon 4.7.7 answers 404
  (`feature_authorizations_controller.rb:22-29`): it states only the member's consent, and a 404 makes a Mastodon
  verifier end the membership. Accepted, 2026-12-05.
- A request signed by an account a local collection's owner domain-blocks, by stored domain or actor host, gets 404 for
  the collection's documents, where Mastodon 4.7.7 matches the stored domain alone (`account/interactions.rb:158-169`),
  so an account confirmed on another domain does not escape a block of its actor's server. Unsigned requests are
  unchanged. Accepted, 2026-12-06.
- A local member's `FeatureAuthorization` answers 404 to a request signed by an account the member blocks or
  domain-blocks, where Mastodon 4.7.7 checks only the owner, so the member's block holds; a Mastodon verifier then marks
  the item rejected (`verify_featured_item_service.rb:6-12`). Accepted, 2026-12-06.
- `/api/v2/search` resolving an unavailable owner's remote collection omits it, where Mastodon 4.7.7 answers 403 to the
  whole search (`resolve_url_service.rb:31-34`). Accepted, 2026-12-05.
- The `Link` headers of `GET /api/v1/accounts/:id/collections` continue while a page is full, step by its limit and
  never go negative, where Mastodon's `next` stops after the first page and its `prev` can be negative. Accepted,
  2026-11-16.
- `GET /api/v1/accounts/:id/in_collections` lists newest first (Mastodon: no order) by a bounded window, so a page may
  be short or empty before later memberships; its `Link` headers carry `max_id`/`min_id`, and an `offset` past 400 gets
  an empty page. Accepted, 2026-11-16.
- Creating a collection with more than 25 distinct `account_ids[]` answers the too-many error before looking them up,
  where Mastodon first answers 404 or 403 for an unknown or refused one. Accepted, 2026-11-16.
- An 11th collection answers 422 "Collections are too many, no more than 10 are allowed", where Mastodon's text is a
  missing translation. Accepted, 2026-11-16.
- An `Accept` of a feature request changes only a pending membership, where Mastodon accepts whatever the state, and a
  member's `Delete` arriving before the `Accept` is kept 30 days and ends the membership as revoked, where Mastodon
  ignores it (ID-7). Kopje's `FeatureRequest` names the owner as `actor` (Mastodon's names none), and removing a pending
  remote member sends no `Remove`, where Mastodon sends one no server holds an item for. Accepted, 2026-11-18.
- A post tags only collections Kopje stores, at most 4, each kept by its first 100 posts (Mastodon fetches what it lacks
  and has no number):
  - an unstored remote collection is not fetched, and a remote post's embedded collection is not stored, so the tag
    shows only after an edit once Kopje stores it; a remote collection's tags go when a complete read stops listing it,
    where Mastodon waits for a `Remove`;
  - a link tags a remote collection only when it is the stored `url` as spelled, on the origin of its id and owner, so a
    server spelling its `url` otherwise is not tagged; a link tags a local collection by id, page or route under its
    owner, where Mastodon's route takes the id alone;
  - an unavailable owner's collection is never tagged, and `tagged_collections` omits one the viewer may not see, where
    Mastodon shows it;
  - Kopje's Notes name a tagged collection by id, which is all Mastodon reads of the embedded object.

  Accepted, 2026-11-19.

- `feature_approval.current_user` is `denied` when either account blocks the other or the account is unavailable, and
  for the contact account (no viewer), where Mastodon may answer `automatic` and then refuse, and caches one viewer's
  answer for the instance. Accepted, 2026-11-16.
- An `added_to_collection` notification is deleted with its membership and a `collection_update` with its collection,
  where Mastodon keeps an `added_to_collection` whose item is gone, presented without a collection. Accepted,
  2026-11-16.
- A collection update a member's mute keeps from notifying leaves the earlier `collection_update` in place, where
  Mastodon's `LocalNotificationWorker` deletes it first. Accepted, 2026-11-16.
- A collection's ActivityPub documents omit an unavailable member, whose `FeaturedItem` answers 404, and a suspension
  sends no `Update`; Mastodon lists every accepted item. Accepted, 2026-11-16.
- `featured_collections` reads a `page` Mastodon fails on: a number whose offset passes PostgreSQL's bigint (from
  1844674407370955163) is the empty page past the last, `page[]` is the root, and bad UTF-8 is replaced, where Mastodon
  answers 500, 500 and 400. Accepted, 2026-11-16.
- A collection's ActivityPub path chooses its format as Rails does for Mastodon's `CollectionsController`, but sends to
  the page a request that prefers HTML with neither HTML nor JSON first (`*/*`), and sorts a `q` Ruby reads as infinite
  first, where Mastodon answers 500. Accepted, 2026-11-16. A query past Rack's limits is 400 where Mastodon answers 500,
  a `format` in a GET body is not read, and a trailing or doubled `/`, which Rails routes, or an extension Rails routes
  nowhere is 404. Accepted, 2026-11-17.
- A deleted collection's `Remove` also reaches its members, where Mastodon's per-member delivery does not, and Kopje's
  collection `Add` and `Remove` carry an `id` and `to`. Accepted, 2026-11-16.
- A member's revocation in a local collection, by its route or a block, is sent as the owner's `Remove` of the item,
  where Mastodon sends the member's `Delete` of its `FeatureAuthorization`: a Mastodon server holding a copy applies the
  `Remove` (`activity/remove.rb:50-51`) but such a `Delete` only to its own collections (`activity/delete.rb:77`,
  v5.0.0). Accepted, 2026-11-16.
- A collection's page (`/collections/:id`) is served for a local collection only, since a remote one's `url` is its own
  server's. The profile pages do not list collections, where Mastodon's web client does: not built, reopened when an
  operator wants it. Accepted, 2026-11-16.
- A remote account's collections are read from at most 2 pages of 512 KiB, 10 collections of 25 members (Mastodon: 10
  pages, 50, 150), stopping at a larger page or a redirect and skipping what is not embedded (Mastodon fetches it). One
  a complete read no longer lists is deleted unless a local account is a member, so Kopje holds at most 50 and refuses a
  feature request past them; Mastodon waits for a `Remove`. An unknown member is not fetched. Accepted, 2026-11-18.
- A remote collection whose `totalItems` is not a whole number from 0 to 2^31 − 1 is not stored, its language is kept
  only as an ISO 639-1 code, and a member's `created_at` is its `published` only when no later than its arrival with a
  year from 0 to 9999; Mastodon stores what it can read. Accepted, 2026-11-17.
- A member's authorization is checked once per value, in rounds, five attempts and `OWNER_CHECKS_PER_DAY` per owner,
  where Mastodon checks on every processing; one over 64 KiB, redirected, unmatched or given up on stays unshown until
  the owner changes it, and a 501 is retried where Mastodon rejects. A member who withdrew is shown while the owner
  lists it, until its `Delete` or the owner's `Remove`. Accepted, 2026-11-17.
- A member's `Delete` of its current authorization, relayed or not, revokes its membership of a remote collection too,
  where Mastodon applies it to local collections only, and is kept 30 days against a later listing of it. Accepted,
  2026-11-17.
- A local member in a remote collection:
  - its revocation goes to the owner and the member's followers (Mastodon: the collection's reach); one by a block, and
    the `Delete` answering a listing, go to the owner alone without an LD signature, as Mastodon applies them from the
    HTTP signer (`delete.rb:6`);
  - a `FeatureRequest` without an actor is the signer's only when the key id is the signer's actor id;
  - a request for a member already in it is answered `Accept` while the membership stands, whatever the policy, or
    `Reject` once revoked, where Mastodon answers only a refusal (`feature_request.rb:14-18`); one past 25 local members
    is refused.

  Accepted, 2026-11-18.

- A local membership of a remote collection is shown to the member at once and to others once the owner lists it; a
  `Remove` or a read that omits it hides it without ending it, its authorization still served. Mastodon shows it at once
  and deletes it on either. A lost or delayed activity stands until a read covers the item, and past 10 collections or
  25 entries a read keeps what was last observed (R45). A listing of an authorization Kopje no longer serves is answered
  with the member's `Delete`, where Mastodon sends nothing. Accepted, 2026-11-18.

- A remote `FeaturedCollection` tag or Flag object with an explicit default port names the local collection, as URL
  parsing drops the port, where Mastodon's `local_uri?` keeps it and names nothing
  (`activitypub/tag_manager.rb:240-247`). Reason: one parser for every URL. Accepted, 2026-12-01.
- One that Addressable cannot read (`https:///…`, backslashes, a leading space) is read by URL parsing, where Mastodon
  names nothing or drops the whole activity. Reason: as above, and one malformed id does not cost the activity.
  Accepted, 2026-12-01.

### Hosts

(Mastodon's `config.hosts`, `config/initializers/1_hosts.rb`; threat model WEB-6)

- Mastodon answers 403 on a host other than its configured ones, judging `Host` and `X-Forwarded-Host`. Kopje judges the
  request URL's host, the domain only, port 443 only: a GET or HEAD elsewhere is redirected (301) to the domain, any
  other method answers 421, and streaming is covered, where Mastodon's streaming server is not. Mastodon exempts only
  `/health`; WEB-6 lists the routes Kopje answers on any host and the answers that precede the check.

### API answer headers

(the security headers, `Deprecation`, `Cache-Control` and `Vary` of the Mastodon API; threat model WEB-5, WEB-7)

- No `X-RateLimit-*`: Kopje limits no API requests per token, user or address, so it has none to report, and its 429s
  carry none either. Accepted, 2026-11-16.
- No `X-XSS-Protection`, `Server`, `X-Request-Id` or `X-Runtime`: the first is a legacy header current browsers ignore,
  the others report a server's internals. Accepted, 2026-11-16.
- No `Strict-Transport-Security` from the Worker: HSTS is the operator's Cloudflare zone setting. Accepted, 2026-11-16.
- OAuth's token endpoints, WebFinger, NodeInfo and ActivityPub documents carry `nosniff`, not Rails' `X-Frame-Options`
  and `Referrer-Policy`: they are JSON, not pages a browser frames or links from. Accepted, 2026-11-16.
- An unrouted path under `/api/` carries the API's `default-src 'none'`, not Mastodon's app-wide policy: the answer is
  JSON and loads nothing. Accepted, 2026-11-16.
- `Vary` names what the route declares, not Mastodon's `Origin` and `Accept`: Kopje's CORS answer is `*` and an API
  answer is JSON whatever `Accept` says. Accepted, 2026-11-16.
- No `ETag` and no 304, where Mastodon tags every 200 or 201 that has a body and answers a matching `If-None-Match` 304
  (Rack's `ETag` and `ConditionalGet`): a full 200 answers any conditional request correctly, and matching would hash
  every body for a saving only on repeated identical reads. Accepted, 2026-11-16.
- An error answer is never public (WEB-7), where Mastodon's terms of service 404 is. Accepted, 2026-11-16.
- The nine instance reads that read the token are public for 5 minutes only without `Authorization`, with
  `Vary: Authorization` (WEB-7); Mastodon makes them public for everyone, so a cache may serve one caller another's
  answer. Accepted, 2026-11-16.
- OAuth's tokens, token info and introspection keep Doorkeeper's `no-store` (RFC 6749 §5.1), adding `Pragma: no-cache`
  to errors too, and a revocation's `{}` and the server metadata, which hold no secret, carry none where Mastodon adds
  `max-age=0, private, must-revalidate`. Accepted, 2026-11-16.

### Public pages

([web-pages.md](web-pages.md))

- A profile, its tabs and a post's page send no `robots` meta on their first page, as Mastodon's for an account not
  asking `noindex`; their cursor pages send `noindex, follow`, and the handoff pages `noindex`
  ([web-pages.md](web-pages.md), "Robots"). Accepted, 2026-11-16.
- `/tags/:name` is HTML whatever `Accept` says, so `/tags/:name.json` answers 404, where Mastodon 4.7.5 answers a
  collection that lists no statuses (`tags_controller.rb:30-33`). Any spelling serves its normalized name without a
  redirect; a name with no statuses is an empty page, since Kopje keeps no table of hashtags (Mastodon: 404); a name
  past the hashtag bound or 1,000 UTF-16 code units answers 404, where Mastodon finds the tag of any spelling. Accepted,
  2026-12-01.
- `/tags/:name` serves a normalized name that is not a hashtag name while a public status carries it, so a hashtag's
  links lead to its posts, where Mastodon answers 404 (`tag.rb:51`). Accepted, 2026-12-01.
- `/tags/:name` lists local public statuses only (VIS-4), where Mastodon's web app lists remote ones too
  (`config/settings.yml:17-18`): remote posts are left to their servers' pages. Accepted, 2026-11-29.
- Kopje serves no RSS (Mastodon 4.7.5: `/@user.rss`, `/@user/tagged/:tag.rss`, `/tags/:name.rss`,
  `accounts_controller.rb:25-31`, `tags_controller.rb:26-28`): not built, tracked by #1998. Accepted, 2026-11-14.
- `/@user/:id` shows the ancestors an anonymous visitor may see, of the 40 nearest, and the direct replies, oldest
  first, 20 a page, the ancestors within half of `WEB_PAGE_BYTES`, which keeps the page within the isolate's memory;
  Mastodon's web app shows a tree of up to 40 ancestors and 60 descendants (`statuses/contexts_controller.rb:17-19`).
  Accepted, 2026-11-29.
- `/@user/:id/reblogs`, `/favourites` and `/quotes`, and `/@user/featured` (at most ten hashtags), are pages of what the
  API lists an anonymous client; Mastodon serves its single-page app there.
- `/@user/tagged/:tag` answers 404 past 1,000 UTF-16 code units, where Mastodon serves any segment
  (`config/routes.rb:167`): the page renders the segment in its heading and links. Accepted, 2026-12-01.
- `/@user/tagged/:tag` with a segment Rails reads as blank lists no posts, where Mastodon lists every post
  (`account_statuses_filter.rb:155-157`): the heading would name a hashtag the posts do not carry. Accepted, 2026-12-01.

### Instance and apps

(`/api/v1/apps`, `/api/v{1,2}/instance`, `/api/v1/peers/search`, `/api/v1/preferences`)

- An application's `id` is its `client_id`, Kopje's only stable key of one and a public identifier (RFC 6749 §2.2).
- A registration's `scopes` that is empty once trimmed takes the default, where Mastodon does so only when absent
  (`Api::V1::AppsController#app_scopes_or_default`). Accepted, 2026-11-18.
- `active_month` and NodeInfo's `activeMonth` and `activeHalfyear` count available local accounts with a successful
  authenticated request, a signed-in `/settings` or their creation on one of the last 29 and 169 UTC days
  (`src/domain/instance-activity.ts`); Mastodon counts logins, suspended users included.
- `stats.domain_count` counts remote account domains, refreshed by the cron; Mastodon's also counts blocked and allowed
  domains without accounts (`db/views/instances_v01.sql`).
- `GET /api/v1/instance/activity` counts from migration `0072_activity_tracking` and counts nothing an import or cutover
  brings; its logins are days an account was active, exact but read from at most `ACTIVITY_LOGIN_ROWS` a week, where
  Mastodon's are a HyperLogLog estimate. The answer is kept for its UTC day (Mastodon: 24 hours), and week 0 is today
  only.
- `thumbnail` is always Kopje's default image: an upload is not built, reopened when an operator asks for one.
- `icon` lists 48, 192 and 512 px; Mastodon lists nine sizes.
- `languages` is `["en"]`, the web UI's language.
- The reading preferences are Mastodon's defaults: storing them is not built, reopened when a user asks for it.
- `contact_username` and `contact_email` can each be removed alone (Mastodon's admin form requires both).
- With no privacy policy set, `GET /api/v1/instance/privacy_policy` answers 404 and its URL is null, where Mastodon
  serves its built-in template (`privacy_policy.rb:9-17`), which describes Mastodon's handling of data. Accepted,
  2026-11-29.
- The operator's documents are HTML, sanitized alike for the API and the pages (HTML-3; [setup.md](setup.md)), keeping
  h2 to h4 and absolute http(s) links; Mastodon 4.7.5 renders them from Markdown with Redcarpet
  (`REST::PrivacyPolicySerializer`, `REST::TermsOfServiceSerializer`, `REST::ExtendedDescriptionSerializer`), keeping h1
  to h6 and relative links. Accepted, 2026-10-28.
- `GET /api/v1/peers/search` answers `[]` for a `q` IDNA cannot encode, where Mastodon 4.7.5 answers 500
  (`TagManager#normalize_domain`): such a `q` names no peer. Accepted, 2026-11-18.
- Every local status shows its app, as Mastodon at its default `show_application`; a name or website past the presented
  bounds (RES-3), a non-http(s) website or a name holding U+0000 shows as `null`.
- An app website holding a control character, whitespace or one of `"` `'` `<` `>` `\` `^` `` ` `` `{` `|` `}` is
  refused at registration (surrounding whitespace is trimmed first) and shown `null`, since these split an HTML
  attribute or URL in common parsers; Mastodon's `UrlValidator` may accept some.
- An application carries `vapid_key`, which Mastodon 5.0 dropped there (mastodon#41859) but still presents elsewhere, so
  a client still reading it gets the instance's key. Accepted, 2026-12-06.
- An app website is bounded at 2,000 UTF-8 bytes, the bound a status's presentation reads (RES-3), where Mastodon 4.7.5
  counts characters (`application_extension.rb:8`). Accepted, 2026-11-29.

### Translation

(`POST /api/v1/statuses/:id/translate`, `GET /api/v1/instance/translation_languages`, the instance's
`configuration.translation`)

- Kopje has no translation service, so it answers as Mastodon does with none configured
  (`TranslationService.configured`): translation is disabled, the languages are `{}`, and a translation answers 404.
  Accepted, 2026-10-20.

### OAuth

(`/oauth/authorize`, `/oauth/token`, `/oauth/revoke`, `/oauth/token/info`, `/oauth/introspect`)

- A scalar parameter sent more than once to `/oauth/token`, `/oauth/revoke` or the body of `/oauth/introspect` answers
  400 `invalid_request` (RFC 6749 §3.2, AUTH-3), where Doorkeeper reads one of them. Accepted, 2026-11-18.
- A scope string and `redirect_uris` are also split at non-ASCII white space (and scopes at a literal `+`), where
  Doorkeeper splits at ASCII white space only (`OAuth::Scopes.from_string`) and finds an unknown scope or invalid URI.
  Accepted, 2026-11-18.
- Every authorization shows the consent page and `force_login` is not read, so a code needs the user's consent, where
  Mastodon skips the page for a confidential client holding the user's token and for its web app
  (`oauth/authorizations_controller.rb:20-22`, `config/initializers/doorkeeper.rb:175-177`). Accepted, 2026-11-29.
- `prompt` is not read, `prompt_values_supported` is empty and `registrations.oauth` is false: nobody signs up through
  an app (MD-1), and Cloudflare Access, not Kopje, signs the user in. Mastodon 5.0 offers sign-out for `login` and
  registration for `create` (`oauth/authorizations_controller.rb:38-61`). Accepted, 2026-11-29.
- Every authorization answer goes in the query, whatever `response_mode`, as Mastodon's consent form answers, though
  Doorkeeper honours the mode of a decision posted directly or made without the page; `response_modes_supported` lists
  `query` only (Mastodon's all three), and an unknown mode answers `unsupported_response_mode`.
- `lang` has no effect: the consent page is English only, as Kopje's UI is for now, and is reopened when the UI is
  translated.
- A token is read from the `Authorization` header only, and introspection reads the body only, where Doorkeeper reads a
  query's value over the body's.
- `token/info` `resource_owner_id` is the account id, a string (Mastodon: the integer user id).
- A suspended account's token is invalid at `token/info` and inactive at introspection; Mastodon shows it.
- Introspection ignores `token_type_hint`, since Kopje has no refresh tokens; Doorkeeper with `refresh_token` answers an
  access token inactive.
- Introspection by a bearer token answers 401 `invalid_token` for a revoked target of the same client, which Kopje
  deletes at once (AUTH-1), where Mastodon answers `active: false` until its daily vacuum
  (`vacuum/access_tokens_vacuum.rb:11-14`); an authorization code as the caller is `invalid_token` too, where Doorkeeper
  answers 400.
- A failed client authentication answers 401 `invalid_client` with Kopje's text and `WWW-Authenticate: Basic` (RFC 6749
  §5.2), where Doorkeeper sends its locale's text and `Bearer`. Accepted, 2026-11-29.
- `/oauth/revoke` follows RFC 7009: 401 for a failed client authentication, 200 `{}` for another client's token, 400 for
  a missing `token`, where Doorkeeper 5.9.9 answers 403, 403 and 200 (`tokens_controller.rb:18-33`). Accepted,
  2026-11-29.

### Expired and revoked tokens on routes that need none

(`GET /api/v1/donation_campaigns`, `POST /api/v1/accounts/:account_id/email_subscriptions`; MD-3; AUTH-1 and AUTH-2 in
[threat-model.md](threat-model.md))

- An expired, revoked or old-epoch token of an available owner is answered as no token (donation campaigns' 422, e-mail
  subscriptions' 404), where Mastodon takes its owner through `Api::BaseController#current_user` and answers 204: such a
  token is no credential on any route (AUTH-1). Accepted, 2026-11-15.
- A suspended owner's token answers 403 while its row exists, as Mastodon's `require_not_suspended!` does, except on the
  instance reads that read no token (AUTH-2). Kopje deletes the tokens shortly after the suspension, so the 403 ends
  then, where Mastodon's lasts the whole suspension. Accepted, 2026-11-15.
- `POST /api/v1/apps` with a suspended owner's token answers 403 where the registration limiter would answer 429, as
  Kopje judges the owner on every anonymous route (AUTH-2) and Mastodon's Rack::Attack throttles first. Accepted,
  2026-11-15.

### Remote interaction

(`/authorize_interaction`, the subscribe template and the FEP-3b86 `Object` intent of WebFinger)

- Mastodon's GET signs the browser in, resolves `uri` and redirects to its web client. Kopje's GET fetches nothing and
  shows a form; its POST looks the target up and shows it with a Follow button, and replies, favourites and boosts stay
  in clients ([web-pages.md](web-pages.md)).
- A status is shown only when an anonymous viewer may see it, as nothing the instance actor fetched is shown
  (`src/domain/interaction.ts`); Mastodon also hides a public status whose author blocks the signed-in account
  (`authorize_interactions_controller.rb:24-33`). Accepted, 2026-11-29.
- `uri` is used only as an http(s) URL or an address of at most 2,048 bytes without whitespace or controls.
- Following from the viewer's own server: Mastodon's web client asks that server's WebFinger from the browser for an
  intent. Kopje's pages work without script ([web-pages.md](web-pages.md)), so a handoff page links to
  `https://<server>/authorize_interaction?uri=<uri>` and shows the handle to paste.
- The embed code reads "View on Kopje" without Mastodon's logo, where Mastodon's reads "View on Mastodon"
  (`oembed_serializer.rb:74-85`): it names the software that serves it. Accepted, 2026-11-29.

### WebFinger

(`/.well-known/webfinger`; Mastodon's `WebfingerResource` and `WebfingerSerializer`)

- The instance actor answers for `/actor` and `acct:<domain>@<domain>`, its `preferredUsername` the domain where
  Mastodon's is `mastodon.internal`, and nothing else finds it. It is looked up after the local accounts, where Mastodon
  looks it up first, so an old local account named as the domain (refused now, ID-5) keeps that handle and the instance
  actor has none.
- There is no `Create` intent (Mastodon's `/share`), since posting happens in clients ([web-pages.md](web-pages.md));
  the instance actor's `profile-page` is `/about`. The aliases are the actor id alone, a URI query's subject is that URI
  (Mastodon's: the handle), there is no `Cache-Control` (Mastodon: 3 days), and the links come in Fedify's order, which
  RFC 7033 leaves free across `rel`s.
- The domain itself as a resource has no answer (404, or 400 without a scheme), where Mastodon answers its instance
  actor; Mastodon's web client then opens Kopje's `/authorize_interaction`.

### Profile directory

(`GET /api/v1/directory`)

- A page reads a window of `DIRECTORY_WINDOW` × (`offset` + `limit`) discoverable, unmoved accounts and lists those R12
  shows the viewer, so a viewer hiding many can get a short or empty page, where Mastodon applies the exclusions before
  paging. Reason: RES-7's window bound keeps a page's reads in proportion to `offset` + `limit`. Accepted, 2026-11-29.

### Search

(`/api/v2/search`, `/api/v1/accounts/search`)

- An `acct:user@domain` query is read as `user@domain`; Mastodon's `MENTION_RE` gate does not take it
  (`account_search_service.rb`).
- A moved account is listed only for its exact address, as Mastodon's `exact_match`, but at its rank, where Mastodon
  lists it first at offset 0 only. With `resolve=true` the resolved account leads offset 0 and later pages are cut from
  the search's own results, as Mastodon's (`account_search_service.rb:199-231`), so a client paging by count can skip
  one, an exception to [engineering.md](engineering.md) ("Queries"). Reason: without `resolve=true`, one ranked sequence
  skips no account. Accepted, 2026-11-29.
- `resolve=true` fetches nothing while the instance does not accept writes, answering from local data: Kopje could not
  store what it fetched. Accepted, 2026-11-29.
- Hashtags are found only within windows of the viewer's own activity and the instance's newest public originals
  (`HASHTAG_LIBRARY_LIMIT`, `HASHTAG_PUBLIC_WINDOW`), even by exact name, where Mastodon 4.7.5 searches every listable
  hashtag (`tag_search_service.rb:19-20`); the windows bound the reads (RES-7). Accepted, 2026-11-29.
- A `q` over 500 UTF-16 code units answers 400 `Search query is too long (maximum is 500 characters)`, and an `offset`
  past 10,000 empty lists; Mastodon 4.7.5 bounds neither (`api/v2/search_controller.rb`). The bounds keep a request's
  work bounded (RES-1, RES-3, RES-7). Accepted, 2026-11-29.
- A URL lookup whose answer would be empty anyway (an `offset` past 0, a `type` it cannot answer) fetches nothing, where
  Mastodon 4.7.5 fetches and stores first (`search_service.rb:19-20`). Accepted, 2026-11-16.
- A `limit` or `offset` given as an array or nested is not read, where Mastodon 4.7.5 answers 500. Accepted, 2026-11-17.
- A `q` given as an array or nested answers 400 `Missing parameter q` on both searches, where Mastodon 4.7.5 answers 500
  (`AccountSearchService#call`, `SearchService#call`). Accepted, 2026-11-18.
- An account search matches each word of the normalized query as a substring, split at white space but U+0085
  (`src/domain/search-text.ts`), where Mastodon 4.7.5's PostgreSQL search (`Account::Search`) matches word starts split
  also at emoji; matching Mastodon's split would change which accounts existing queries find. Accepted, 2026-11-18.
- A `q` that normalizes to no hashtag name finds no hashtag, where Mastodon 4.7.5 without Elasticsearch finds every
  listable one (`Tag.matches_name`). Accepted, 2026-11-18.
- An absent or blank `q` at `/api/v2/search` answers 400 `Missing parameter q`, Mastodon's text being
  `param is missing or the value is empty or invalid: q`. Accepted, 2026-11-18.
- An empty `account_id=` is absent; Mastodon answers 404 with Elasticsearch
  (`StatusesSearchService#convert_deprecated_options!`) and searches no statuses without it. Accepted, 2026-11-18.
- A URL that answers HTML is followed to the document its `Link` header or `<link rel="alternate">` names, as Mastodon's
  `FetchResourceService` does, but Kopje joins `Link` fields, takes no page alternate where HTMLRewriter cannot place a
  `<link>` as Nokogiri does (resolving nothing, never another document), shares the request's fetch budget, and follows
  at most 5 same-origin redirects (Mastodon: 3, any origin) (`src/federation/resolve.ts`).
- A URL that resolves nothing is answered from stored data as Mastodon's `process_url_from_db`, a fetch Kopje refuses
  counting as no answer; a boost is never answered, where Mastodon's lookup may find one by its `Announce` id.
- A URL of this instance is read as Mastodon's router reads its own, but `/@user@<this domain>` finds the local account,
  a status id is matched as written (Mastodon casts `0123` to 123), and a URL RFC 3986 does not admit finds nothing
  (Mastodon: 404).
- A query beginning `http://` or `https://` in any case is a URL, where Mastodon's `url_query?` takes lower case only
  (`search_service.rb:70-72`). Reason: a pasted URL wants what it names. Accepted, 2026-12-01.
- `https:///…` and `https://\…` are read as WHATWG URL parsing reads them, where Mastodon's Addressable fails
  (`resolve_url_service.rb:38-62`). Reason: one parser reads every URL. Accepted, 2026-12-01.

### Polls

(`GET /api/v1/polls/:id`)

- A remote poll is refreshed when Mastodon's `Poll#possibly_stale?` holds, but at most once a minute whatever the
  outcome, where Mastodon tries at every read until one applies, and a failed refresh answers the poll as stored
  (Mastodon: 503); nothing is fetched while the instance does not accept writes.
- A public or unlisted post is fetched as the instance actor, telling its server nothing about the reader, and another
  as the reader, where Mastodon always signs as the reader; a refused fetch is not retried with the other signer.

### Hashtags

(the `Tag` entity)

- A name is Mastodon's `HashtagNormalizer#normalize` applied twice (`normalizeTag`), so normalizing gives it back, where
  a single pass can leave two characters that compose (U+1100 U+0301 U+1161 is a tag apart from U+AC00 in Mastodon). A
  received post is filed under it whatever its `href`. Migration 0087 merged older names without sending an activity, so
  a Mastodon follower may keep both of two merged featured hashtags.
- Kopje keeps the `http` or `https` ending Mastodon drops from a hashtag before `://`
  (`Extractor#extract_hashtags_with_indices`): `#taghttps://example.com` is `taghttps`, Mastodon's `tag`.
- `history` is counted on read: public originals by publication day, exact `accounts`, without deleted statuses or
  unavailable authors, edits under their current hashtags; Mastodon counts on receipt, by HyperLogLog, never
  decrementing; there is no `usable` flag, so every hashtag is counted.
- A list counts at most the newest 20 public entries of a hashtag's 7 days (200 in trends, MD-5), where one hashtag's
  read counts every one; the cap bounds a list's reads (RES-7, its accepted risk). Accepted, 2026-11-29.
- `featured_tags/suggestions` reads the newest 1,000 statuses of the year as Mastodon 4.7.5 does, but a status pending
  removal keeps its place.
- A name past 256 code points or 1,024 UTF-8 bytes cannot be followed or featured (422
  `Name is too long (maximum is 256 characters)`) and is not learned from a remote account, where Mastodon checks only
  its format; lists omit stored names past the bound or malformed.
- A `Tag`'s `name` is the normalized name, where Mastodon 4.7.5's is the stored `display_name`
  (`tag_serializer.rb:19-21`): Kopje keeps no table of hashtags. Accepted, 2026-11-29.
- An account follows at most `MAX_FOLLOWED_TAGS` (100) hashtags (422
  `Validation failed: You have reached the maximum number of followed hashtags`), where Mastodon 4.7.5 bounds the rate
  only (`tag_follow.rb:23`); home reads each followed hashtag on every page (RES-7, VIS-20). Accepted, 2026-11-29.

### Admin account actions

(`POST /api/v1/admin/accounts/:account_id/action`)

- No email is sent: Kopje has no mailer. `send_email_notification`, cast as Rails casts it, decides only the
  `moderation_warning` notification.
- `text` is at most 10,000 UTF-8 bytes without NUL (422); Mastodon has no bound, and a NUL is its 500.
- Kopje has no warning presets, so any non-blank `warning_preset_id` answers 404, as an unknown one does in Mastodon.
- Whether the target is notified is judged in the action's transaction, where Mastodon judges it later in
  `LocalNotificationWorker`, so a target suspended in between is notified in Kopje, hidden while suspended, and not in
  Mastodon; one suspended at the action and unsuspended before that worker runs is notified in Mastodon, never in Kopje.
- A warning's `appeal` is always `null`: appeals are not built, reopened when an operator needs them.
- There is no `/disputes/strikes/:id` page, which Mastodon 4.7.5's web client links from the warning
  (`moderation_warning.tsx:76`): without appeals there is nothing to do there, and the notification holds the text.
  Accepted, 2026-11-29.
- `type` `disable`, `sensitive` and `silence` answer 422, where Mastodon performs them (`admin/account_action.rb:4-10`):
  Kopje has none of the three, and refusing is safer than accepting an action without effect. Accepted, 2026-11-14.
- A warning's `status_ids` is `null` when a restored report's stored ids are malformed; the action succeeds.
- Kopje keeps a warning only where it notifies one; Mastodon also keeps a strike for `suspend`, for a remote target and
  with the notification off, of which its API shows at most a suspension's.

### Remote suspension and instance domain blocks

(`POST /api/v1/admin/accounts/:account_id/action` and `/unsuspend` for a remote account, `/api/v1/admin/domain_blocks`;
R38 in [visibility.md](visibility.md))

- A `suspend` block deletes no content, only cached files, so that it stays reversible: the accounts show again once it
  is lifted. Mastodon deletes the accounts' data (`block_domain_service.rb:44-49`). Accepted, 2026-11-14.
- A suspended account is never purged, where Mastodon 4.7.5 deletes it after 30 days (`account/suspensions.rb:36-41`) or
  through `DELETE /api/v1/admin/accounts/:id` (MD-2). Accepted, 2026-11-14.
- A child `noop` block exempts its subdomains from a parent's `suspend`, where Mastodon suspends the domain and all
  subdomains.
- Severing writes no `severed_relationships` notification, for an instance domain block or a user's own, where Mastodon
  4.7.5 writes one for each (`block_domain_service.rb:52-64`, `after_block_domain_from_account_service.rb:60-65`): Kopje
  stores no severance events, and at this scale the admin can tell the members. Accepted, 2026-11-14.
- Severity `silence`, Mastodon's default (`domain_block.rb:14`) and so a create without `severity` too, answers 422,
  after a conflicting block's or an unknown id's answer as in Mastodon. Silencing is not built, reopened when an
  operator needs it; until then refusing is safer than accepting a block without effect. Accepted, 2026-11-14.
- A block's domain past `MAX_BLOCK_LABELS` (8) labels or comment past `MAX_BLOCK_COMMENT` (1,000) characters answers
  422, bounding the rule's suffix walk and a page of blocks, where Mastodon bounds only a domain
  (`domain_validator.rb:4-7`). Accepted, 2026-11-29.
- A host is ruled and claimed without its trailing dots, so an actor on `blocked.example..` claims a handle on
  `blocked.example`, where Mastodon's Addressable drops one dot (`tag_manager.rb:17-23`); both blocks cover it, and
  Kopje keeps one key for every check. Accepted, 2026-11-17.
- A suspended actor's `Update` of a status is ignored, where Mastodon 4.7.5 applies it (`activity/update.rb:29-43`): the
  suspension holds its content as it was (R38). Accepted, 2026-11-29.
- Unsuspension refetches nothing, where Mastodon refetches the actor (`unsuspend_account_service.rb:23-37`): Kopje
  applies a suspended actor's `Delete` of itself, so no deletion is missed. Accepted, 2026-11-29.
- Only retractions reach an unavailable account (VIS-30); a `Follow`, `Accept` or `Reject` is held until it is available
  ([visibility.md](visibility.md), "Held handshakes"), at most `HELD_REJECTS_PER_ACCOUNT` `Reject`s, a bound set by
  storage and recheck load. Mastodon sends them (`delivery_worker.rb:25-36`).
- Unsuspending an account a `suspend` block covers keeps it unavailable under the block, and one held by the block alone
  answers 403; Mastodon clears the suspension.

### Notification fallbacks

(`supported_types`, Mastodon 4.7.5's `NotificationFallbackConcern`)

- The summary of an `admin.report`, a `moderation_warning` and a collection notification links `Visit <domain>.` to the
  instance's front page, where Mastodon links its web app and a strike's dispute page: Kopje has neither. Accepted,
  2026-11-15.
- Only those four types carry one: Kopje writes no other type past Mastodon's baseline.
- A `collection_update`'s title names the owner by its mention link, and a collection type's Web Push title is its
  fallback sentence with the owner's display name, where Mastodon's are a default text and a missing translation.
  Accepted, 2026-11-16.
- A title names an account within the presented bounds (RES-2), where Mastodon writes the stored values whole.

### Web Push

(`/api/v1/push/subscription` and the pushes sent; PUSH-1 and PUSH-2 in [threat-model.md](threat-model.md))

- A push's title is Mastodon's English subject (`TITLES` in `src/domain/push.ts`), but a `moderation_warning`'s and a
  `quoted_update`'s is the account's name alone, not Mastodon's subject for them (`notification_mailer` in
  `config/locales/en.yml`).
- A subscription missing `endpoint` or a key answers 400
  `param is missing or the value is empty or invalid: subscription` (Mastodon: 500 without `keys`,
  `subscriptions_controller.rb:54`, 422 for a blank one), and Kopje answers the first failing check, where Mastodon
  lists every error; undecodable keys answer `Key p256dh is invalid` or `Key auth is invalid` (Mastodon:
  `is not a valid Ed25519 or Curve25519 key`), and an endpoint that is not a public https URL (PUSH-2) is
  `Endpoint is invalid`, where Mastodon takes any http(s) URL. Accepted, 2026-11-18.
- An empty `data[policy]` is `all`, and an unknown one answers 422 before the subscription is looked up, where Mastodon
  stores it and pushes nothing for it (`Web::PushSubscription#policy_allows_notification?`), and answers 404 with no
  subscription. Accepted, 2026-11-18.

### Request parameters

- The query and a urlencoded or multipart body are each read as Rack and Rails nest them, in the order sent (a POST body
  without a media type as a urlencoded one, as Rack reads it; a `Content-Type` header sent empty is read the same way,
  where Mastodon answers 406): a name nested as two kinds (`limit=1&limit[]=2`) answers 400, as Mastodon's does, and a
  later plain name replaces what an earlier one built under it (`limit[]=2&limit=1` reads `limit` as 1). Kopje answers
  that 400 on the routes that read their parameters, after the token where the route checks one; Mastodon answers it on
  every route, before the token, as Rack::Attack reads every request's parameters in a middleware. The routes that read
  their query on their own do not refuse it: the account lookup, oEmbed and the peer search, and Kopje's own pages,
  which read the first of a repeated name (the public pages' `max_id`, `min_id` and `server`, `/login`,
  `/auth/callback`, `/settings` and the admin pages); nor do the routes that read no parameter. A query or a urlencoded
  body past one of Rack's limits (more than 4,096 fields, more than 4 MiB), and a multipart body of 4,096 parts or 128
  file parts, are 400, where Mastodon answers 500; a part with an empty filename, which Rack counts as a file part,
  counts as a text part. A multipart text part that is not UTF-8 is read with each bad sequence replaced, where Rails
  answers 400, as Kopje does for the query and a urlencoded body; a multipart part with an empty name answers 400, where
  Rack reads it under its filename or its content type and `[]` (`text/plain[]`).
- An array parameter's objects (`media_attributes`, `keywords_attributes`, `fields_attributes`) are read as Rails'
  strong parameters permit them, but for two kinds: a Hash with no index holding an object
  (`keywords_attributes[id]=1&keywords_attributes[keyword]=a`, or its JSON) is read as no object, where Rails permits it
  as one, whose values Mastodon then reads as the objects (answering 500 for a value that is not one) or, for
  `keywords_attributes` holding an `id`, as the keyword to update; and a JSON body's objects under indexes
  (`{"fields_attributes":{"1":{…},"0":{…}}}`) are read in index order, where Mastodon reads them in the order sent, as
  Kopje does a form's.
- Mastodon 4.7.5 reads text sent as a file parameter through Paperclip's adapters (kt-paperclip 8.0.0, with
  `Paperclip::DataUriAdapter` registered by `config/initializers/paperclip.rb:3`): a base64 data URI is taken as the
  file, empty text assigns nothing, and other text raises `Paperclip::AdapterRegistry::NoHandlerError`. What Kopje
  does with a thumbnail and a profile image is under `thumbnail` (below) and "Profile credentials". By route:
  - `file` on `POST /api/v{1,2}/media`: a data URI is the upload; empty text answers 422 `Validation failed: File can't
    be blank`; other text answers 500 `Error processing thumbnail for uploaded media`, as the controller rescues every
    `Paperclip::Error` (`api/v1/media_controller.rb:13-21`, `api/v2/media_controller.rb:4-12`). Kopje takes a
    multipart file only: any text answers 422 `Validation failed: File can't be blank`.
  - `thumbnail` on that upload: a data URI is the thumbnail, empty text is none, other text answers 500, as for `file`.
  - `thumbnail` on `PUT /api/v1/media/:id`, and `media_attributes[][thumbnail]` on `PUT /api/v1/statuses/:id` for an
    entry whose `id` is one of the media the edit's `media_ids` keep (Mastodon reads no other entry,
    `update_status_service.rb:28,54-60`): a data URI is the thumbnail, empty text changes nothing, other text answers
    400, as `NoHandlerError` reaches `ErrorResponses` (`concerns/error_responses.rb:8`).
  - `avatar` and `header` on `PATCH /api/v1/accounts/update_credentials` and `/api/v1/profile`: a data URI is the image,
    empty text changes nothing, other text answers 400 the same way.
- Of repeated parts of a declared file parameter (`avatar`, `header`, `file`, `thumbnail`), text or file, the last is
  the one read, as Rails assigns them; on `/api/v{1,2}/media` a file followed by text answers 422 `Validation failed:
  File can't be blank`, where Mastodon reads the text as above. While video and audio uploads are active
  ([media-processor.md](media-processor.md)), a request whose first `file` part is video or audio answers 422
  `Validation failed: File was sent more than once` to any later `file` part, file or text, where Mastodon takes the
  last.
- A query value of a declared file parameter is read only when the body has none; Rails lets the query win
  (`request_parameters.merge(query_parameters)`, actionpack 8.1.3.1 `lib/action_dispatch/http/parameters.rb:57`), as
  Kopje does for every other name.
- An integer parameter (`limit`, `offset`, a mute's `duration`, a filter's `expires_in`, `poll[expires_in]`, oEmbed's
  `maxwidth` and `maxheight`) whose `to_i` is past 9,007,199,254,740,991 (2^53 − 1) is read as that, where Ruby reads
  any length: oEmbed's `width` and `height` show 9,007,199,254,740,991 for a larger `maxwidth` or `maxheight`, where
  Mastodon shows the number sent. A JSON number past a Float's range (`1e400`) is read as that too, where Mastodon
  answers 500.
- A vote choice Ruby's `Integer()` cannot read (`08`, `1.5`, `1e0`, text after the number) answers 422 `Validation
  failed: The chosen vote option does not exist`, and an empty one is dropped (with none left, the choices are missing:
  400), where Mastodon answers 500 for either. A choice holding a NUL character is refused too, where Ruby reads some
  (`"0b1_0\u0000junk"` is 2). Accepted, 2026-11-17.
- A `limit` whose `to_i` is 0 (`0`, `-0`, `abc`) answers `[]` without a `Link` on the timelines and the notifications
  (v1 and v2), as Mastodon's do, and reads as 1 on the other lists paged by `max_id`, `since_id` and `min_id`: an
  account's statuses, followers, following and endorsements, bookmarks, favourites, conversations, blocks, mutes, domain
  blocks, follow requests, endorsements and a list's members (but `limit=0`, which answers every item, as Mastodon's
  do), a status's favourites, boosts and quotes, scheduled statuses, followed hashtags, notification requests, a
  notification group's accounts, and the admin reports, accounts and domain blocks. Mastodon 4.7.5 answers 500 on those,
  as `records_continue?` holds for the empty page and its cursor is read (`Api::Pagination#pagination_max_id`).
- A cursor (`max_id`, `since_id`, `min_id`, each the last value sent) is read only as 1 to 19 decimal digits (`CURSOR`
  in `src/mastodon/pagination.ts`); any other value is ignored, as if absent, and a 19-digit value past a signed 64-bit
  integer is a cursor like any other, with no range refusal of its own. Mastodon casts it on each path: a list it reads
  from its database by ActiveModel's integer type (`Paginable`, so `5abc` reads as 5), the home and list timelines by
  `String#to_i` (`Feed#get`, so `max_id=abc` reads as 0, an empty page, and any length is read whole).
  `test/pagination-params.test.ts` ("cursors"). Accepted, 2026-11-18.
- The body of a `GET` (or `HEAD`) request is not read; Mastodon reads a `GET`'s JSON body as its parameters too, so
  `{"limit":1}` sent with a `GET` of a list limits its page there. Accepted, 2026-11-18.
- An array parameter of a filter sent as one value without `[]` (`context=public` on `POST /api/v1/filters` or
  `/api/v2/filters`) is read as a list holding it. Mastodon's strong parameters permit `context` only as an array
  (`context: []`) and drop a single value, so the filter has no context and answers 422. Accepted, 2026-11-18.
- A JSON body holding an unpaired surrogate escape (`"\ud800"`) is read with that code unit, which the Store keeps as
  U+FFFD. Mastodon refuses it as Rails reads it: 400 for one in a value (its parser, json 2.21.2, refuses a high
  surrogate no low one follows, and Rails a lone low one's invalid UTF-8) and 500 for a lone low surrogate only in a
  key, as for an inbox body ("Reading inbound activities", below). Accepted, 2026-11-18.
- Text holding a NUL is stored as sent: a list's title, a filter's title, a keyword, a v1 filter's phrase, a report's
  comment and an account note. An account note that starts with a NUL (`{"comment":"\u0000"}`), which the Store's
  length check reads as empty (SQLite's `length()` stops at the first NUL), answers 422 `Validation failed: Comment
  can't start with a NUL character`. A collection's name, whose NULs are dropped before its presence is judged, of
  NULs alone answers 422 `Validation failed: Name can't be blank`. Mastodon answers 500 to each, as PostgreSQL refuses
  a string with a null byte. Accepted, 2026-11-18.
- A marker's `last_read_id` (`POST /api/v1/markers`) is kept as sent, up to `MAX_LAST_READ_ID` characters
  (`src/domain/markers.ts`); one that starts with a NUL, which the Store's length check reads as empty, answers 422
  `Validation failed: Last read can't start with a NUL character`. Mastodon reads it as a bigint (Ruby's `to_i`, so
  `abc` and a value that starts with a NUL as 0) and answers 200. Accepted, 2026-11-18.
- A report's `category` that is not blank and names no category (U+FEFF, an emoji, a NUL) answers 422 `Validation
  failed: Category is not included in the list`; Mastodon answers 500, as assigning a value its `category` enum does
  not hold raises `ArgumentError`. Accepted, 2026-11-18.
- A domain sent to a domain block (`/api/v1/domain_blocks` and its preview, `/api/v1/admin/domain_blocks`) is
  trimmed of JavaScript's white space before it is normalized; Mastodon's `TagManager#normalize_domain` (through
  `DomainNormalizable`) strips it as Ruby strips (NUL and ASCII white space only), so other white space around it
  (U+00A0, U+3000, U+FEFF) reaches its host encoding and domain validator. Accepted, 2026-11-18.
- `GET /api/v1/domain_blocks/preview` answers 400 to an absent `domain` or one empty once trimmed (JavaScript's white
  space, U+FEFF included). Mastodon's preview requires none and counts the accounts whose domain is the one it
  normalizes, `nil` for an absent one, so it counts the local accounts followed and following. Accepted, 2026-11-18.
- `thumbnail` on an image (`/api/v{1,2}/media`, `/api/v1/media/:id`) and `media_attributes[][thumbnail]` on a status
  edit, for any attachment, answer 422 `Validation failed: Thumbnail must be blank`; Mastodon accepts the edit's for a
  video or audio attachment, which Kopje refuses for every input, a multipart file or a data URI, as an attached
  upload's thumbnail would need an edit-time Images run and an `Update`. A video's or audio file's thumbnail on upload
  and on `/api/v1/media/:id` is the "Media" section's. Any file part or non-empty text is a thumbnail; empty text or
  JSON `null` is none on an image. Text that is not a data URI answers 422, where Mastodon answers 500 on an
  upload and 400 on `/api/v1/media/:id` and for an edit's entry it reads (above). The check runs
  before the file is processed on an upload, after the media is found on `/api/v1/media/:id` (as Mastodon: media that
  is not the caller's unattached media answers 404 first), and on an edit after the status is found and before
  `media_ids` are looked up, for any entry with an `id` (Mastodon reads only entries for the post's media).
  Mastodon may report other validation errors first or alongside it. On `/api/v1/media/:id`, a multipart body holding
  more than 1 MiB plus 16 KiB besides a `thumbnail` file of up to 16 MB answers 413, and so does a malformed one
  larger than that.
- `PUT /api/v1/media/:id` judges its form (the description's length, then a thumbnail against the media's type, once
  the media is found) before the upload's processing state, so a form it refuses answers that 422 for a failed video
  or audio upload too, where Mastodon's `check_processing` answers 422 `Error processing thumbnail for uploaded media`
  first. Either way nothing is written or charged.
- An upload (`/api/v{1,2}/media`, `/api/v1/media/:id`) with more than 16 text pairs as sent (the query's
  included), or with a text value other than `description` and `thumbnail` longer than 20,000 UTF-16 code units, answers
  422 `Validation failed: A form field is too long`, so a small image cannot carry megabytes of text (RES-1); Mastodon
  has no such bound.
- A request whose parameters Kopje refuses as Rack does (a conflicting shape, past a Rack limit) answers 400 with a
  JSON `error` (`Malformed request body`), where Mastodon answers an empty HTML page.
- A multipart part with an empty filename is read as a text value, as workerd's parser reads it (Rack drops it as an
  empty file field): empty, it reads as absent; with bytes, a profile image answers 400.
- A JSON body exceeding 10,000 generated parameter paths (object members, array objects and empty arrays; scalar
  array items do not count), or the 2,097,152 UTF-16 code-unit flattening budget, answers 413, as does a query or a
  form body whose nesting passes the same paths (each name built or assigned, a replacing one included) or code units;
  Mastodon reads any number. Nesting beyond 32 levels answers 400: for the query and a form body that is Rack's
  `param_depth_limit`, as Mastodon's, and for a JSON body it is Kopje's own, where Rails reads JSON with `JSON.parse`,
  whose default `max_nesting` is 100 (activesupport 8.1.3.1 `ActiveSupport::JSON.decode`, json 2.21.2), so Mastodon
  answers 400 only past 100 levels.
- An empty JSON object counts as sent: `{"fields_attributes":{}}` clears the fields and `{"home":{}}` saves the home
  marker, as in Mastodon; `{"poll":{}}` is still no poll.

### Paged status lists with request conditions

- `GET /api/v1/accounts/:id/statuses` with `only_media`, `tagged`, `exclude_replies`, or `exclude_direct` with
  `exclude_reblogs`, `GET /api/v1/timelines/tag/:hashtag` with `local`, `remote`, `only_media`, `all` or `none`, the
  profile's Posts, Media and tagged tabs and `/tags/:name` read at most 2,000 index entries within the audience a page
  before applying the conditions ([visibility.md](visibility.md), "Read bounds"). A page whose budget runs out first
  holds what it found, possibly nothing, and its `Link` continues from the last entry read: `next` by `max_id` (`prev`
  by `min_id` for a `min_id` request). Mastodon applies the conditions in SQL and answers a full page
  (`AccountStatusesFilter#results`, `TagFeed#get`); the account's statuses send `next` only when the page is full
  (`accounts/statuses_controller.rb:42-44`, `records_continue?`), and the hashtag timeline for any page that is not
  empty (`timelines/base_controller.rb:4`). Clients that page by
  `Link` reach every status; one that stops at a short or empty page stops early. Accepted, 2026-11-11.
- The `Link` of `GET /api/v1/accounts/:id/statuses` keeps `exclude_direct`, as it keeps every other parameter, so the
  next page leaves direct posts out too. Mastodon's drops it (`AccountStatusesFilter::KEYS` lacks it), so its next page
  lists them.
- `GET /api/v1/timelines/home` with `exclude_direct`, `exclude_reblogs`, `exclude_quotes` or `exclude_replies` applies
  them to the same merged window a page without them reads, as it applies the follow's options and the home filter
  ([visibility.md](visibility.md), "Read bounds"). A page whose window holds fewer passing statuses than `limit` is
  short or empty. When such a page's window was cut and byte admission did not cut the page, its `Link` in the direction
  of travel (`next`, or `prev` for `min_id`) continues from the window's last entry rather than the page's last status,
  and an empty page also links back from the window's first entry. Mastodon 5.0 filters the entries of its cached feed,
  at most 800, within the cursor range and answers up to `limit` matching entries, linking both ways from a nonempty
  page (`Feed#from_redis`). Clients that page by `Link` reach every status; one that stops at a short or empty page
  stops early. Accepted, 2026-12-06.
- The official iOS app, which sends home's `exclude_*` from its filter menu, loads an older home page on demand, on a
  pull past the list's end or its Load Older accessibility action, and follows `next` past an empty page. A home whose
  windows the filters empty, such as one where many boosts precede the originals asked for with `exclude_reblogs`,
  takes one more such request for each empty page before the next status shows. Mastodon 5.0 filters its cached feed
  before it applies `limit`. Checked on the released app on 2026-12-11 with 600 boosts above 21 originals: about five
  pulls and some ten seconds on Kopje, where the pull's trigger point moves after each load; on Mastodon 5.0 the 21
  originals showed without a pull. Accepted, 2026-12-11.
- Home's `exclude_replies` leaves out every reply (`in_reply_to_uri IS NULL`). Mastodon 5.0 keeps a reply whose
  `in_reply_to_id` is null or equals the viewer's account id (`feed.rb:30`), so it shows a reply whose parent was
  deleted after it arrived, a reply reaching home through a followed hashtag whose parent it never fetched, the
  viewer's own reply whose parent it never fetched, and a reply whose parent's id equals the viewer's account id. Kopje
  shows none of them: the client asked for no replies.
- Home's `exclude_*` are read as Rails casts booleans: `false`, `0`, `f`, `off` (and `FALSE`, `F`, `OFF`), a blank
  value and a bare name do not exclude. Mastodon 5.0 excludes on any value but a bare name, `exclude_reblogs=false`
  and `exclude_reblogs=` included.
- Home's `exclude_quotes` leaves out a status with a quote in any state, and keeps a boost of a quote, as Mastodon 5.0
  does. Both read only the first element of each quote property (`quote`, `_misskey_quote`, `quoteUrl`, `quoteUri`, in
  that order), never a later element of the same array; Kopje takes the first http(s) URI found and Mastodon the first
  value or object id found (`StatusParser#quote_uri`), so an unusable `quote` beside a usable `_misskey_quote` still
  stores a quote and the status is left out. Kopje shows a status whose quote properties name no http(s) URI though one
  is a nonblank, non-Tombstone reference, or whose chosen URI is the status's own, for which it stores no quote and
  Mastodon does (until that ingestion gap is closed, #1987). A Tombstone `quote`, with or without an id, is stored as a
  deleted quote and left out.

### Notification policy

(`PATCH`/`PUT /api/v1/notifications/policy` and `/api/v2/notifications/policy`; the policy's conditions themselves
follow 4.7.5)

- The v1 booleans (`filter_not_following`, `filter_not_followers`, `filter_new_accounts`, `filter_private_mentions`,
  `filter_bots`) are read as Rails casts booleans: `0`, `f`, `F`, `false`, `FALSE`, `off`, `OFF` and a blank value
  accept. Mastodon's setters take any value Ruby holds true (`notification_policy.rb`), so a form's `false`, `0` or
  `off` filters there and only JSON `false` or `null` accepts; clients mean these values as booleans. Accepted,
  2026-11-15.
- A v2 value (`for_not_following`, `for_not_followers`, `for_new_accounts`, `for_private_mentions`,
  `for_limited_accounts`, `for_bots`) other than `accept`, `filter`, `drop` or 0 to 2 answers 422
  `'<value>' is not a valid <field>` and changes nothing. Mastodon's enum raises an error no handler rescues, so it
  answers 500. Accepted, 2026-11-15.

### Notifications and timelines

(`GET /api/v1/notifications`, `/api/v1/timelines/home`, `/list/:id`, `/public` and `/tag/:hashtag`)

- A page links `next` when it is full or was cut (`Page.cut`: its read stopped at its byte or candidate bound, so a
  page short of its `limit`, even an empty one, continues from where the read stopped), and `prev` whenever it has an
  item. An uncut page short of its `limit` has no `next` and is the end. Every Kopje list paged by `max_id` shares
  this rule (`linkHeader` and `pageResponse` in `src/mastodon/pagination.ts`), which is Mastodon's on its other lists
  (`next_path` with `records_continue?`). On these five Mastodon 4.7.5 links `next` whenever the page is not empty:
  `Api::V1::NotificationsController#next_path` (`notifications_controller.rb:75-76`) and the timelines'
  `next_path`, which has no condition, behind `Api::V1::Timelines::BaseController`, which skips the `Link` of an empty
  page alone. A client that follows `next` past an uncut short page there reads an empty page, where Kopje's has no
  `next` to follow. The link timeline builds its own `Link` with Mastodon's rule. Accepted, 2026-11-18.

### Grouped notifications

(`GET /api/v2/notifications`; the bounds and what enforces them are RES-7 in [threat-model.md](threat-model.md))

- A page's walk reads at most 2,000 notifications (`GROUP_WALK`), shown or hidden; a page whose walk meets more of the
  groups it has found (in practice a status favourited by thousands within a few hours) holds the groups found and its
  `Link` continues from the last notification read. A group's count, samples and newest are of the shown among its
  newest 400 notifications up to the page's upper end, shown or hidden (`GROUP_COUNT`), with the notification the page's
  walk found it by when those leave it out, so a larger group counts at most 400; its oldest is the first shown among
  its 400 oldest from the page's lower end up, or the notification the walk found it by when none is. Mastodon reads
  every notification of the group in the page's range (`NotificationGroup.load_groups_data`).
- A page's group reads share one work budget across the passes that admit it again after a byte cut. A page whose
  reads would pass it is shorter: it holds the groups its last pass admitted, from the first, as far as the reads it
  made hold for a page that ends there (its statuses matched against keyword filters within the text allowance of the
  requested page, not of a page asked for with that many groups), or else its first group alone (with the groups
  before it that show nothing), and its `Link` continues from its last group's discovery position, so the next page
  finds the rest. This shortens a page whose groups hold more than about 6,000 / `limit` notifications each (fewer
  when the rule hides some of their oldest), or one cut by bytes after more than 40 groups. Mastodon has no such
  bound. Accepted, 2026-11-14.

### Home and lists

(`/api/v1/timelines/home`, `/api/v1/timelines/list/:id` and their streams; Mastodon's `FeedManager#add_to_feed`)

- Every boost by a followed account that passes the follow's options is shown and streamed, also when the original or
  another boost of it is among the newer entries. Mastodon leaves such a boost out, unstreamed, when the original or a
  boost of it is among the 80 newest entries of the feed as the boost arrives (`REBLOG_FALLOFF`; 40 before 4.7), unless
  the user turned off its web preference `aggregate_reblogs` (on by default). Kopje reads home and lists from stored
  statuses on each request and keeps no record of a feed's order at the time a boost arrived. Accepted, 2026-11-15.
- Once a remote account's `Undo` of its `Accept` turns a local account's follow of it back into a request, home no
  longer shows the statuses the follow brought there, those received before included, as home reads them from accepted
  follows on each request; one that reaches home otherwise stays (a public status under a hashtag the local account
  follows). Mastodon's `revoke_request!` ends the follow without unmerging the home feed (`follow.rb`), so the statuses
  merged before stay in home until they fall off. Accepted, 2026-11-18.
- The same `Undo` takes the account out of the local account's lists, and a list then shows none of its statuses,
  those received before included, as a list is read on each request from its members the local account follows
  (accepted). Mastodon's list membership goes by its foreign key's cascade, which unmerges nothing, and its list
  endpoint reads the list's feed as it was merged (`Api::V1::Timelines::ListController`, `ListFeed`), so those statuses
  stay in the list until they fall off. Accepted, 2026-11-18.
- Home and the `user` stream show the user's own boosts, and `/api/v1/preferences` reports `displaying:own:boosts` (and
  `displaying:own:posts`) true. Mastodon 5.0 stops adding a user's own boosts to home unless the user turns on the web
  setting `display_own_boosts`, off by default (`user_settings.rb`, `FeedManager#push_to_home`); own boosts cached in
  the feed before an upgrade can stay, turning the setting off removes them (`MultiMergeIntoOwnHomeWorker`), and
  regenerating the feed can bring recent ones back (`FeedManager#populate_home`). Kopje has no such setting, so it keeps
  showing own boosts; following 5.0's default would hide every own boost, past ones included, with no way to show them
  again. With the setting on, Mastodon still leaves a boost out of home when its original is already there
  (`FeedManager#add_to_feed`'s aggregation); Kopje adds the boost above the original and sends it on the `user` stream.
  Accepted, 2026-12-06.

### Feed streams

(the `public*` and `hashtag*` streams of `/api/v1/streaming`; Mastodon's `FanOutOnWriteService` and its streaming
server's per-connection filter; R33 in [visibility.md](visibility.md))

- A status on `public*` and `hashtag*` is presented as REST presents it to the subscriber: its `favourited`,
  `reblogged`, `muted`, `bookmarked`, `pinned`, poll `voted` and `own_votes`, quote approval, quote state, card
  `missing_attribution` and the accounts' `feature_approval.current_user` are the subscriber's, and `filtered` follows
  REST's filters (keyword and status filters, every match). Mastodon renders these streams once with no viewer (the
  flags and votes absent, quote approval and feature approval `denied`, quotes judged for a signed-out reader) and adds
  `filtered` from keyword filters alone; Mastodon's web client, which replaces the status on `status.update`, then shows
  the subscriber's favourite and bookmark as unset (Elk replaces the text and keeps its marks).
  Kopje's payload is what the subscriber's next read shows (`test/streaming/public.test.ts`). Accepted, 2026-11-16.

### Admin measures and retention

(`POST /api/v1/admin/measures` and `/retention`; the keys not served are MD-2)

- `instance_media_attachments` counts the bytes Kopje's cache of remote media holds for the domain's accounts'
  attachments: each cached attachment file and its icon (thumbnail), the stills Kopje made (an animated image's, charged
  with its file, and a video's) included, and nothing for avatars, headers, emoji or files not cached (yet, any more, or
  ever). Mastodon counts each attachment's original and custom thumbnail (`combined_media_file_size`), not the stills,
  and counts until its files are removed; Kopje counts while the cache holds them, whatever the account's or domain's
  state. `human_value` is ActiveSupport 8.1.3.1's `number_to_human_size` in English (`1.21 KB`), where Mastodon writes
  it in the request's locale. The total is exact or refused (422) for a Store in which each cached file's slot names its
  own attachment's account, which every Kopje path keeps; on a Store edited by hand to break that, the file's slot
  domain refuses and the attachment owner's domain answers without those bytes. A cached file whose ledger no Kopje
  writer produces answers 422 `measure instance_media_attachments: stored values not readable; the total is not known`,
  with or without dates. A Store imported from a dump counts 0 until the cache fills again; after a point-in-time
  restore the total follows the ledger as `kopje.remote_media.usage` does, until its validation.
- An absent, null or empty `domain` counts 0, since the request names no server. Mastodon's totals
  (`Account.where(domain: params[:domain])`) count the local accounts, and their follows, statuses, reports and media,
  for an absent or null one while `include_subdomains` is not true, and nothing for an empty one (`domain = ''`); with
  `include_subdomains` the `Instance.by_domain_and_subdomains` subquery replaces the domain, and it leaves out the local
  `NULL` domain (`instance_accounts_measure.rb:20-24`, `instance.rb:30`). Accepted, 2026-11-29.
- A `domain` is trimmed of JavaScript's white space and normalized as a domain block's (a trailing `/`, then a trailing
  `.`, dropped, the host lowercase and in punycode: `blockedDomain` in `src/platform/domain-name.ts`); Mastodon reads it
  as sent (`Account.where(domain: params[:domain])`), so a domain written in capitals or in Unicode counts no account
  there.
- `include_subdomains` is read as Rails casts a boolean: empty, `0`, `f`, `F`, `false`, `FALSE`, `off` and `OFF` are
  false; Mastodon takes any value sent as true, `"false"` included. The series counts the domain itself only, as
  Mastodon 4.7.5 does.
- `active_users` counts exactly the local accounts with a login, as the instance activity records one (the setup's
  account and an authenticated request), on each UTC day of its window, where Mastodon estimates with HyperLogLog. Its
  window is the dates as written, both days whole; its series has one point per day of that window, dated
  `YYYY-MM-DDT00:00:00Z`. A window past 366 days answers 422 `date range too long`, and the UTC instants' axis caps
  only the other keys of a request, so a window of 366 written days whose instants span 368 steps is served alone. The
  days before the upgrade that added login rows (`0072_activity_tracking`) and outside the days kept (today less 184
  days to tomorrow, judged on the Store's clock, RES-4 in `docs/threat-model.md`) read 0, an unpruned row of such a day
  included. Written dates in reverse order answer `"0"`, `"0"` and `data` `[]`, where Mastodon answers 500. More than
  20,000 candidate login rows (the rows of the kept days of both windows) answer 422 `too many logins to count (more
  than 20000); the total is not known`. `activity_api_enabled` does not turn it off, as on Mastodon. The reasons:
  Kopje stores one row per account and day, so it counts where Redis estimates; the series is bounded by its window,
  so its window is capped as the axis is for the other keys; the login rows are kept only for the instance activity's
  retention (RES-4); an empty window has no day to count; and the read is exact or refused within the walks' row
  bound (RES-7). Accepted, 2026-11-29.
- `active_users`, `new_users`, `opened_reports` and `resolved_reports` without both dates answer 422; Mastodon
  answers 500, a server error Kopje does not reproduce. Accepted, 2026-11-29.
- `start_at` and `end_at` (of measures and of retention) are read as ISO 8601 only, and only when both the date
  written and the UTC instant lie from 1583-01-01 to 9998-12-31; any other value answers 422 `Invalid date
  supplied` to the OAuth admin, as an unreadable date does. The bound keeps every date of the answer in
  four-digit years. Mastodon's measures read any date `DateTime.parse` reads, and Mastodon 4.7.5's retention any
  date `Date.parse` reads, such as `October 1, 2026`, or `2026-10-01T25:00:00Z` read as its date.
- A measure's `start_at` or `end_at` of JavaScript's white space alone (U+FEFF included) is absent, and one of U+0085
  alone is a date that does not parse (422). Mastodon's `String#to_datetime` reads a value blank to Rails (U+0085
  included) as absent and parses any other, so U+FEFF fails there (422). Retention requires both dates as Rails'
  `params.require` does (blank to Rails is missing). Accepted, 2026-11-18.
- The previous window (`previous_total`) can still reach before the Gregorian reform. Kopje counts it in the proleptic
  Gregorian calendar, while Ruby's `Date` is Julian before 1582-10-15, so `previous_total` can differ there: for the
  period 1583-01-01 to 1584-01-01, Kopje's previous window starts on 1581-12-31 and Mastodon 4.7.5's on
  1581-12-21. The axis, `total` and the series are not affected.
- A measure past the bounds of its walk or its request ([docs/visibility.md](visibility.md), the admin measures) answers
  422 and no count, never an undercount; pending requests, accounts being deleted, and for `instance_media_attachments`
  accounts without a cached file and cached files of other kinds count toward the walk's. A stored time that is not the
  ISO form Kopje writes (an import's) answers 422 too, where the answer needs it: always for `new_users`,
  `opened_reports` and `resolved_reports` with dates, and for an `instance_*` measure only when its series has a point
  (dates whose UTC instants give no day answer the total and `data` `[]`). Mastodon sets no bound on the walk. Of the
  range, Mastodon 4.7.5 clamps a `start_at` more than two years before `end_at` to two years before it and answers for
  those two years; Kopje refuses a range past 366 days, so it answers no range the clamp would move.
- `instance_follows` and `instance_followers` date a request accepted before Kopje 0.10.0, or converted from legacy
  wildebeest already accepted, by the request, since no acceptance time was stored for it (a dump keeps the stored
  time); Mastodon dates it by its acceptance, when it creates the follow (`follow_request.rb:33-45`), as Kopje does for
  a request accepted since. The totals are the same. Accepted, 2026-11-29.
- Each request reads the Store; Mastodon caches each measure for 5 minutes.

### Custom emoji

(the `CustomEmoji` entities of a status, its poll and an account, and `GET /api/v1/custom_emojis`)

- A local emoji's category is a name with no featured emoji, so the listing shows `featured: false` beside each
  `category`.
- A remote emoji's `url` is Kopje's cached copy on the instance's own origin (`/media/r/…`) once the cron has fetched
  it, kept per (domain, url), the domain being the account's whose object named it; `static_url` is a still remuxed
  from it, or the cached file itself when it is still or no still can be made. Mastodon serves its own copy and a
  static PNG it generates. Only PNG, GIF and WebP below 256 KiB from https URLs are cached; anything else, an emoji not
  fetched yet and one whose fetch failed keep the remote URL, where Mastodon does not save an emoji whose image fails.
  While a domain block with `reject_media` rules the account's stored domain, none is listed, as Mastodon's.
- In a status's, an account's or a moved-to account's snapshot, only the first 16 snapshot positions with a valid
  cached pair show their cached copy; an entry at a later position, or with no valid pair, keeps its remote URLs.
  Reading more with each row would pass the Store's memory bound for a page.
- A snapshot is presented in its stored order. Each entry considered has its URL normalized again, and an entry whose
  URL no longer passes is dropped. A moved-to account keeps only the entries its display name, cut at 100 code points,
  references. An entry at one of the first 16 positions with a valid cached pair takes its cached URLs. The entries are
  then shown until adding the next, measured with the URLs it shows, would take the array past the presenter's byte
  bound, and at most 64. A poll shows those of the status's presented entries its options reference, so an entry past
  the status's cut is missing from the poll even when it alone would fit. The bound is 12,288 bytes for a status, its
  poll and an edit-history version, 6,144 for an account and 2,048 for a moved-to account. Mastodon lists the emoji it
  resolves, each with its own copy, with no byte bound.
- A stored snapshot can show fewer entries than it holds: once its emoji are cached, where the cached URLs are longer
  than the remote ones; where normalizing grows an imported URL; and as a moved-to account, whose bound is below the
  6,144 bytes an account's snapshot is stored within. For example, take 12 one-character shortcodes with 200-byte
  remote URLs, all referenced by the display name. They are stored in 2,509 bytes and shown whole on the account
  itself, in 5,617 bytes uncached. As a moved-to account, 4 of them show uncached. Once each has a cached pair on
  `https://kopje.test` with a 43-character token, 8 show with a WebP file and still, and 9 with a static PNG (one URL
  for both).
- Edit history (`StatusEdit`) shows each version's stored snapshot with its remote URLs, without reading the cache, and
  lists none under a block with `reject_media`. Mastodon 4.7.5 looks each version's shortcodes up in its current emoji
  table and serves its own copies (`status_edit.rb:76-83`, `custom_emoji_serializer.rb:13-19`). The remote URLs are an
  accepted risk ([threat-model.md](threat-model.md), "Accepted risks", "edit history included"). Accepted, 2026-11-29.
- A cached emoji is deleted 90 days after the last snapshot that names it was stored (`EMOJI_UNSEEN_MS` in
  `src/domain/remote-media.ts`), and once a domain block covers its domain or rejects its media, each when the cron's
  validity walk reaches it (500 slots a round). Mastodon 4.7.5 deletes a remote emoji by no time: on a domain's purge, a
  `suspend` block, `reject_media`, `tootctl emoji purge` or an admin's deletion (`purge_domain_service.rb:24-26`,
  `block_domain_service.rb:32-36`, `clear_domain_media_service.rb:31-35`, `lib/mastodon/cli/emoji.rb:121-130`,
  `form/custom_emoji_batch.rb:94-101`). After the 90 days an emoji shows its remote URL until a newly stored snapshot
  names it again. The cache is bounded and disposable (MEDIA-7). Accepted, 2026-11-29.

### Media

(the `MediaAttachment` entity)

- A local status image is JPEG, PNG, GIF, WebP or AVIF by its signature, at most 33,177,600 pixels
  (`IMAGE_MATRIX_LIMIT`), and is served as PNG for a PNG and WebP for the rest, within 3,840 pixels on its long edge
  (`FULL_EDGE`, `src/platform/images.ts`). An avatar or header is JPEG, PNG, GIF or WebP (an AVIF is refused), served
  the same way; its sizing is under "Profile credentials". Mastodon 4.7.5 keeps a JPEG, PNG or WebP in its format (and
  re-encodes a local one to strip its metadata, `lazy_thumbnail.rb:22-37`), makes a
  GIF a video, converts HEIC, HEIF and AVIF to JPEG, and fits a status image within 8,294,400 pixels
  (`media_attachment.rb:64-65,75-97,323-329`). Images' output is PNG or WebP only, the formats whose metadata it
  discards (MEDIA-3). Accepted, 2026-11-29.
- `configuration.media_attachments.supported_mime_types` lists `image/avif` and a status image may be uploaded as
  AVIF (above), where Mastodon 5.0 neither lists nor accepts it: a security fix (GHSA-62j4-hvj7-px3f, with
  mastodon#40542) left HEIC, HEIF and AVIF out of `IMAGE_MIME_TYPES` (`media_attachment.rb:53,64-65`). Kopje hands an
  upload to Cloudflare Images, which serves it as PNG or WebP. Two still 8-bit AVIFs, one opaque and one with alpha,
  uploaded to a deployed instance through `POST /api/v2/media` were served as WebP at both `url` and `preview_url`, at
  the expected sizes and with the alpha kept; nothing else was checked. The check does not show which decoder Images
  runs, so it does not show that the flaw behind Mastodon's fix cannot reach Kopje. Accepted, 2026-12-06.
- A local upload is an image, or, while the media processor accepts uploads ([media-processor.md](media-processor.md)),
  a video or audio file, which is always re-encoded (Mastodon passes an H.264 and AAC MP4 through): video to an H.264
  and AAC MP4 of at most 1080p at 60 fps, 720p at 30 fps past 120 s and 480p at 30 fps past 300 s, audio to MP3; a
  video past the processing envelope its endpoint publishes at its duration's rendition is encoded at a lower one. The
  file is at most 90 MiB (`video_size_limit` 94,371,840; Mastodon takes 99 MiB) and refused past it with 422 `Validation
  failed: File file size must be less than 90 MB`; video over 600 s, audio over 20 minutes and a file past the
  envelope at every rendition from its duration's down are refused with 422 `Validation failed: File is too long or too
  large to process` (v1 at once, v2 on the GET that finds it failed). v1 waits for the result up to `V1_TIME_MS` from
  the request's arrival (a constant of the release, 8 minutes, [media-processor.md](media-processor.md)) and then
  answers 503 `Media processing took too long. Try a shorter file.`, the upload cancelled unless it finished first or
  the cancellation was not received (the give-up, or S10's reply lost or failed): a completion after the 503 stays
  unattached and the sweep removes it after its grace; Mastodon's v1 waits as long as the processing takes. When the
  slot's request finds the processor inactive (its probe failed after the reservation), a v1 request goes on as an
  image, with the image path's waits: after the 503 it may still deduct three units from the month's Images allowances,
  whether or not the file is an image, and an image completing then is unattached and swept the same way. v2 answers 202
  with the masked entity (`url` and `meta` null), as Mastodon does for a video; when the route's own repeat of its queue
  call (after a reply lost in the RPC) finds the upload already queued, it answers 202 with what the owner's GET shows
  then, and the masked entity when that read fails or takes longer than 30 s (`STORE_CALL_MS`), the owner's next GET
  showing the result; a new POST is a new upload, charged on its own. Both answer 503 `Media processing is busy. Try
  again in a moment.` while two video or audio uploads are already processing, and a failed processing is not tried
  again by the server (Mastodon retries the job). An audio file has no artwork (`preview_url` null) unless it has a
  thumbnail, where Mastodon extracts the cover. While the processor is not accepting uploads, video and audio are
  refused (422 `Validation failed: File content type is invalid`). So are they under a `Content-Type` outside the plain
  form every common client sends (`multipart/form-data`, then `;`-separated `name=token` or `name="quoted"` parameters
  with no backslash, and exactly one `boundary` of RFC 2046's characters): the request is read whole, as an image's,
  with the image path's limits and errors (a file over 16 MB is refused for its size before its type).
- A video or audio upload whose form has several errors may report another of them than Mastodon: a `thumbnail` sent
  before the `file` part is judged once the file is known to be video or audio, before any part after the file is read,
  so a description too long after the file is not the error reported, where Mastodon reports the description first. A
  `thumbnail` file after the file past 16 MB answers 422 `Validation failed: Thumbnail file size must be less than 16
  MB` before the description is judged. A `thumbnail` after the file within its size, a malformed query and the other
  orders answer as for an image. A video or audio upload takes one `thumbnail` part that is sent (a file, or text that
  is not empty): a second answers 422 `Validation failed: Thumbnail was sent more than once`, after the file a file part
  at its head and a text part once its first byte is read, where Rails reads the last. An empty text `thumbnail` is
  absent and is not counted, so the part sent beside it is the thumbnail even when the empty text comes last (a file is
  taken; text answers `Thumbnail content type is invalid`), where Rails reads that last part as none. Before an image
  `file`, the image path's answers hold: the last `thumbnail` counts, and one sent is `Thumbnail must be blank`. Parts
  before the `file` part are read up to 16 MB plus 64 KiB, or 17,956,864 bytes once a `thumbnail` file is among them,
  and past it answer 422 `Validation failed: File file size must be less than 16 MB`.
- A video's or audio file's custom `thumbnail` (on upload and on `PUT`/`PATCH /api/v1/media/:id`, as Mastodon takes it)
  is made by Images as an image upload is: JPEG, PNG, GIF, WebP or AVIF by its signature, served as PNG for a PNG and
  WebP for the rest, its preview at most 640 pixels an edge (Mastodon's is 230,400 pixels), at most 33,177,600 pixels,
  and 16,777,216 bytes accepted (Mastodon refuses that size, its limit being `less_than` 16 MB) with one byte more
  refused. It has no `meta.colors`, as no Kopje media has; Mastodon's web audio player then uses its default colours.
  A text `thumbnail` that is not empty (a data URI, which Mastodon accepts, or anything else) answers 422 `Validation
  failed: Thumbnail content type is invalid`. `PUT /api/v1/media/:id` with a thumbnail counts one attempt toward the 30
  uploads per 30 minutes, as an avatar or header does, where Mastodon throttles `POST` only; a `POST` with one counts
  one, as without. While the upload processes, its owner sees the thumbnail's `preview_url`, `meta.small` and
  `blurhash` (on v2's 202 and the GET's 206), where Mastodon masks only `url`; without a thumbnail the mask is the
  section above's. JSON `null`, or a `thumbnail` key sent without a value in the query or a form body, removes the
  thumbnail, as Mastodon clears it; then `meta.small` and `blurhash` are the upload's own (its still's, or absent and
  null for audio and a video without one), where Mastodon keeps the removed thumbnail's. A v2 audio upload with
  embedded cover art keeps its custom thumbnail once processed, where Mastodon's worker replaces it with the cover. On
  Cloudflare Free and Pro, a `POST` whose body passes the zone's request limit (100 MiB, 104,857,600 bytes) is refused
  by Cloudflare (413, not a Mastodon JSON body) before Kopje reads it, so a file near the 90 MiB limit leaves about
  10 MiB for its thumbnail and the form; a larger thumbnail goes by `PUT`.
- A local attachment's `Document` in its Note, whatever its type, writes `duration` to the millisecond (`PT29.964S`;
  a converted gifv's 1.234567 seconds is `PT1.235S`), and only for stored seconds from 1/48,000 to 1,200 (the
  verifier's range, `AUDIO_DURATION_LIMIT`), so an imported 1,200.5 is left out; Mastodon writes its stored seconds as
  they are (ffprobe's, to the microsecond). The API's `meta` presents the stored value for a local upload's video and
  audio within that range only.
- A local upload's `blurhash` (avatars and headers included; 4 × 4 components, alpha dropped) is computed, as
  Mastodon's BlurhashTranscoder computes one from the `small` style, from Images' raw RGBA output of Kopje's preview (at
  most 640 pixels an edge, where Mastodon's small style is 230,400 pixels), fitted within 100 pixels by area averaging
  where vips resamples, so it may differ from Mastodon's. When that RGBA output fails, is given up before the upload's
  deadline or is not of the preview's size, the upload is kept with `blurhash` null, where Mastodon fails the upload.
  An upload stored by an earlier release keeps null; the media rebuild computes one for each row it makes again, and
  keeps the stored one when the RGBA output fails. A Note's `Document` carries `blurhash` only when the attachment has
  one, where Mastodon writes null.
- A local status's Note gives an attachment's `width` and `height` only as whole numbers from 1 to 100,000, the values
  Kopje's receiver accepts. Mastodon writes each value of its `meta.original` that passes Rails' `present?` (an empty
  string, `false` and `nil` are left out). Only a converted or imported row holds another value (a fraction, or past
  100,000); its dimension is left out. `duration` is given as the bullet above says. Kopje's receiver reads back each
  `width`, `height` and `duration` the Note writes (below). Accepted, 2026-11-29.
- A remote attachment's `blurhash` is the value it was sent with when it is base83 with at most 5 by 5 components and
  the length they give, as Mastodon's `supported_blurhash?`; Kopje checks the whole string, where Mastodon's character
  check is line-anchored (`media_attachment_parser.rb:51-59`): it passes when any one line is base83, and
  `Blurhash.components` checks only the whole string's length (blurhash 0.1.8), so Mastodon can keep a value of the
  right length that holds a line break and other characters on its other lines. Mastodon reassigns it, none included, on
  each accepted explicit `Update` (an Update whose version is missing or not newer may refresh only a poll, which
  leaves it as it was); an attachment stored by an earlier release shows null until its next accepted explicit
  `Update`.
- A remote attachment's description is read as Mastodon 4.7 reads it (its `summary`, else its `name`, each a string,
  an array's first element or a language-tagged value, then a language map), except that one Mastodon cannot read (a
  numeric `@value` or language-map value) is none, where Mastodon fails the activity.
- A remote attachment's `url` is Kopje's cached copy of its file on the instance's own origin (`/media/r/…`) once the
  cron has fetched it, and its remote URL until then or when no copy can be made; `preview_url` is the cached copy of
  its icon, else for an image the still of its cached file (the file itself when it is still), else its remote icon,
  else `url` for an image or an unknown file, except for an attachment withheld by a domain block with `reject_media`
  (below). Mastodon shows its own copy and the `small` style it makes from every image, video and gifv; Kopje makes no
  `small` style. Where the operator turns remote stills on, a video or gifv cached after that, with no icon of its own
  (one that is not the file itself), shows a still frame Kopje made from its cached file, at most 640 pixels on its long
  edge, and, when the attachment has no blurhash, the still's; otherwise, and while its still is not made yet or cannot
  be made, it shows `/assets/video-poster.png`, a plain dark image. Mastodon makes a frame from every video and gifv it
  stores. An audio file without an icon shows `null`, as Mastodon's. An icon that is the file itself (its fragment
  aside) counts as none. A video's preview is never the video file, which a client would fetch whole as an image, and in
  a status or its history never `null`, which Mastodon for Android takes as an invalid attachment and drops; edit
  history applies the same to versions recorded before, and the public pages show such a video without a poster.
  `remote_url` and `preview_remote_url` stay the remote URLs, as in Mastodon.
- A remote attachment is cached only when it arrived within `MEDIA_CACHE_RETENTION_DAYS` (default 14; 0 keeps every
  one), and its copy is deleted once stored longer and not fetched again: the attachment then shows its remote URL.
  Mastodon 4.7.5's `media_cache_retention_period` is unset by default, so no attached remote file is deleted
  for its age (`vacuum/media_attachments_vacuum.rb:10-13,47-49`), and an attachment whose file it no longer holds is
  shown through its media proxy, which can download the file again on request
  (`media_attachment_serializer.rb:16-38`, `media_proxy_controller.rb:17-23,39-44,54-56`). The cache is bounded and
  disposable (MEDIA-7), and the remote URL is the fallback ([threat-model.md](threat-model.md), "Accepted risks").
  Accepted, 2026-11-29.
- Images (JPEG, PNG, GIF, WebP and AVIF) below 16 MiB, at most 16,777,216 pixels (`REMOTE_IMAGE_MATRIX_LIMIT`;
  Mastodon's figures: Profile credentials), are cached with their metadata stripped: an image between Kopje's limit and
  Mastodon's is stored there and keeps its remote URL here, and a GIF past 921,600 and up to 16,777,216 pixels is cached
  here where Mastodon refuses it. An animated image is cached with a still below 2 MiB when one can be made; its
  `preview_url` is its cached icon (above), else that still, else the cached file itself. Video and audio
  (MP4, M4A, WebM, MP3, FLAC and WAV) below 40 MiB with a declared length are cached as served; icons below 2 MiB. These
  keep the remote URL (Mastodon takes 16 MB images and 99 MB video): Ogg, HEIC and HEIF, QuickTime, Matroska other than
  WebM, an MP4 whose `moov` box is not within its first 1 MiB (not faststart), an image whose metadata rotates or
  mirrors it, an AVIF with Exif or XMP items or an image sequence, and anything past a cap
  (`src/platform/remote-media-bytes.ts`). The Worker decodes no remote image (NET-3), so it caches only what it can
  check and strip by its bytes. The cache's bytes are capped by `REMOTE_MEDIA_CACHE_BYTES` with the other remote media.
  Accepted, 2026-11-29.
- A remote attachment's dimensions, duration and focus come only from what its sender declared, never from the cached
  file (`mediaOf` in `src/federation/remote-status.ts`, `mediaMeta` in `src/domain/remote-statuses.ts`). On receipt
  Kopje stores in `meta.original` each accepted `width` and `height`, each a whole number from 1 to 100,000, and an
  accepted `duration`, whatever the type, in the fixed-length subset of XSD `duration` (days, hours, minutes and seconds
  of up to 9 digits each, the seconds with up to 9 fraction digits; no years, months or weeks, no sign and no exponent,
  so the `PT1.0e-05S` Mastodon's serializer writes for stored seconds below 1e-4 is read as none), as seconds; it stores
  the `focalPoint` apart, and a received row's `meta` is null when none of the three is accepted and never holds
  `small`, a frame rate or a bitrate. Each accepted explicit `Update` writes the three anew for the attachments it
  matches (nothing is merged), except that one with no accepted `focalPoint` keeps the stored focus; a change to them
  alone records no edit, as Mastodon's `significantly_changes?`. For a remote attachment without a file token, the API
  shows a video's, gifv's or audio file's edges up to 100,000 and a valid stored duration on any type, where a local
  upload's follow the verifier (above); an image's or unknown file's pair of positive numbers, as a converted row may
  hold, is shown as before. The edges are shown only as a pair, with `size` and `aspect`: a lone declared edge is stored
  but not shown (a later `Update` shows a pair only when it declares both edges), since Mastodon's web client offers
  zoom from one edge and computes its scale from both (`media_modal.tsx:187-223`, `zoomable_image.tsx:23-45`), which
  collapses the image with the other missing. When it presents an attachment row, the API returns `meta: null` if it has
  no original fact, `small` or focus to show, and omits `meta.colors` (an edit history shows a restored snapshot's
  `meta` as stored). A remote attachment with a file token, which only an import makes, is checked by the local rules
  and keeps its remote URLs, and an `Update` leaves that row in place. Metadata restored from a dump is presented by
  these rules as stored (including a stored `small`, frame rate or bitrate), so the facts shown may differ from the
  latest Document its sender declared (a dump is the Store's own state, restored as such); an accepted explicit `Update`
  writes the tokenless rows it matches anew, removes the tokenless rows it does not, and leaves tokened rows in place.
  Mastodon 4.7.5 ignores the declared dimensions and duration and reads them from the files it downloads
  (`media_attachment.rb:263-271,384-427`, `activity/create.rb:312-332`): a new attachment starts with the declared
  focus, if any, processing the original adds its measured facts, and processing a thumbnail can add `small` and
  `colors` on its own, and it never shows a duration on an image or an unknown file. The Worker decodes no remote file
  (NET-3). An `original` that holds only a duration, without edges, `size` or `aspect`, is a shape Mastodon's API never
  gives; Mastodon's web client chooses the player by `type`, not by a duration (its audio player uses its default
  colours without `meta.colors`, as with a null `meta`), and other clients may read it otherwise. Accepted, 2026-11-30.
- A domain block with `reject_media` caches nothing of the accounts it rules (their profile images and attachments)
  or of the emoji named for its domains. Its rule is the longest matching block, so a nearer block without
  `reject_media` keeps its subdomains cached and shown, also when the parent gains the flag after it; Mastodon's
  `ClearDomainMediaService` deletes the copies of every subdomain once, and the nearest rule decides only the later
  downloads. The copies already cached are deleted when the cron's validity walk reaches them (500 slots a round).
  As Mastodon presents media it never downloaded, each attachment of an account the rule names is `unknown`, with
  `url` and `preview_url` on the instance's `/media_proxy/<id>/original` and `/small`, which answer 404 and fetch
  nothing, and `remote_url` and `preview_remote_url` kept; Mastodon gives every such attachment `unknown` only when it
  was received under the rule. The rule is read live with each answer, so it holds from the block's commit, cached
  copies included, and ends when the flag is turned off or the block deleted, except for answers already cached:
  15 s, served stale 30 s more and up to 86,400 s on an error, for the anonymous API; 300 s for the instance API;
  60 s for the public pages; 180 s for the embed.
- Edit history shows each version's attachments as recorded then, its URLs and `blurhash` included, never a cached copy,
  and withheld as above under a block with `reject_media`; Mastodon shows the current attachment's for every version
  (`status_edit.rb:27-31,85-96`). A version is the JSON recorded with the edit, and a cached file belongs to a current
  attachment row only; the remote URLs are an accepted risk ([threat-model.md](threat-model.md), "Accepted risks",
  "every attachment of the edit history"). Accepted, 2026-11-29. A
  version recorded by an earlier release, or converted from an earlier installation, shows `remote_url`,
  `preview_remote_url` and `blurhash` null, except that a withheld converted entry names its stored file as its
  `remote_url` unless that file is on the instance (`snapshotMedia` in `src/domain/statuses.ts`); the current
  attachments of a converted remote status derive their remote URLs.
- A `focus` that is not blank is read as two numbers, each by JavaScript's `parseFloat` and clamped to −1 to 1, one
  missing or unreadable as 0 (`parseFocus` in `src/domain/media-focus.ts`), so a value that is no number (U+FEFF, an
  emoji) is `{x: 0, y: 0}`. Mastodon reads each by Ruby's `to_f`, unclamped, and a missing second as nil
  (`MediaAttachment#focus=`), so its `y` is then `null`. Accepted, 2026-11-18.
- A remote attachment's `focalPoint` that is a string is read as an upload's `focus`; one that is a list that is not
  empty, by its first two entries, a number as given, `null` as 0 and a string by `parseFloat`, a missing second as 0,
  each clamped to −1 to 1 (`focusOf` in `src/federation/remote-status.ts`). A coordinate past the double range (`1e400`,
  a number or a string) is 0, where Mastodon stores `null`, and `parseFloat` stops where Ruby's `to_f` reads on
  (`"0.1_5"` is 0.1, 0.15 on Mastodon). Mastodon casts every entry by Ruby's `to_f`, unclamped, and fails the whole
  activity on one it cannot cast (a boolean, an object or a list, in any position) and on a `focalPoint` that is neither
  blank, a list nor a string in an activity that is not LD-signed (`true`, a number, an object with members). Kopje
  reads no entry past the second, and reads such a `focalPoint` as none, so the post arrives without a focus and an
  `Update` keeps the one shown. An LD-signed activity's `focalPoint`, where its contexts define the term (otherwise
  neither reads it; "Inbound HTTP signatures" below), is read in the shape it was sent, where Mastodon compacts it under
  its `@list` term, which makes a string or a number a list of one (`"0.5,-0.25"` and `0.5` are then
  `{x: 0.5, y: null}`, none on Kopje for `0.5`) and drops a list's nulls (`[null, 0.5]` is then `{x: 0.5, y: null}`).
  Accepted, 2026-11-18.

### Filters

(a status's `filtered`, Mastodon's `CustomFilter#to_regex` over `Status#searchable_text`)

- Keywords are matched on at most 10,000 UTF-16 code units of each status's searchable text, and the statuses of one
  answer, its quoted statuses included, share 400,000: short texts are matched whole and long ones up to one level, so
  a keyword deep in a long status of a very large answer may be missed where Mastodon matches it. Filter statuses
  always match. So a status's text past 10,000 code units (its media descriptions come last) is never matched,
  whatever the answer's size, and an answer of up to 40 statuses, its quoted statuses and boosted originals counted,
  is otherwise matched whole (`MAX_FILTER_TEXT` and `MAX_FILTER_REQUEST_TEXT` in `src/domain/filters.ts`). The caps
  bound a request's matching (RES-1, RES-7; VIS-18). Accepted, 2026-11-29.
- An account holds at most 50 filters, a filter 20 keywords and 200 statuses (`MAX_FILTERS`, `MAX_FILTER_KEYWORDS` and
  `MAX_FILTER_STATUSES` in `src/domain/filters.ts`); one more answers 422 (`Validation failed: You have reached the
  maximum number of filters`, `... of keywords for this filter`, `... of statuses for this filter`). Mastodon 4.7.5
  bounds only a title's 256 characters and a keyword's 512 (`custom_filter.rb:33,46`,
  `custom_filter_keyword.rb:20-22`). The caps bound the matching every presentation does (RES-1, RES-7). Accepted,
  2026-11-29.
- The level is computed from the length Kopje stores when it writes a status. A status stored before that measure
  (an upgrade, a cutover, an import) or whose text an import holds as another type counts at an upper bound of its
  text (its bytes, markup and entities included, or 10,000), so an answer of such statuses may be cut, and a keyword
  missed, though its text would fit.
- A remote status's lines end at every `<br>` element of its sanitized HTML, whatever its spelling or attributes
  (`<br/>`, `<br class="x">`, `<br lang="en">`), where Mastodon's `PlainTextFormatter` breaks only at `<br>`, `<br />`
  and `</p>` as the raw HTML writes them (any case) and matches a keyword across the others.
- A keyword's `whole_word` sent as an empty string or as JSON null is read as not sent, so a new keyword whole-word and
  an existing one as stored, by `POST /api/v1/filters`, `PUT /api/v1/filters/:id`, `POST /api/v2/filters` and
  `PUT /api/v2/filters/:id` (`keywords_attributes`), `POST /api/v2/filters/:filter_id/keywords` and
  `PUT /api/v2/filters/keywords/:id`. Mastodon casts it to nil, which its `NOT NULL` column refuses, and answers 500
  (`ActiveRecord::NotNullViolation`). Whitespace alone is true in both, as the cast reads it. Accepted, 2026-11-17.

### Posting

(`POST` and `PUT /api/v1/statuses`)

- A form's empty `media_ids[]=` reads as no media, the same as JSON `[]` (which removes an edit's media); Mastodon
  answers 422 `Media 0 not found or already attached to another post` for the form's.
- A post, a scheduled post or an edit that changes the content answers 422 with Mastodon's length message (`Validation
  failed: Text character limit of 500 exceeded`) when an activity it would send passes `DELIVERY_BYTES`, 64 KiB under
  the 1 MiB that Mastodon's and Kopje's inboxes accept (RES-3 in [threat-model.md](threat-model.md) gives what is
  counted and the reserve for a personal copy). Mastodon sends it, and an inbox answers 413 when it passes that inbox's
  limit, which Mastodon gives up as permanent. A scheduled post is not judged again after it is scheduled, and its
  publication is never refused for its size: it is published and its delivery logged
  (`kopje.delivery.oversized_activity`; RES-3 gives the publication's other failures). Refusing keeps a post that a 1
  MiB inbox may refuse from being posted unseen. Accepted, 2026-11-30.
- Media a scheduled status holds cannot be attached by another post (422, not found). Mastodon 4.7.5's `POST`
  attaches it (`post_status_service.rb:205` reads only `status_id`), and the scheduled post is then lost when it is
  published; its `PUT` leaves such media out, as Kopje does (`update_status_service.rb:74`). Refusing keeps the
  scheduled post whole. Accepted, 2026-11-29.
- `GET /api/v1/scheduled_statuses` answers within 8 MiB: a page cut there holds fewer scheduled statuses and its
  `Link` continues after the last one shown. A page that leaves out scheduled statuses whose parameters cannot be read
  (below) holds fewer, or none, and its `Link` is that of the scheduled statuses it read, those included: `next` from
  the oldest whenever it read its `limit`, so a walk reaches every other one. A scheduled status shows at most 4 of the
  media it holds (Mastodon holds no more).
- An imported scheduled status whose `scheduled_at` is not a time shows `scheduled_at: null`. One whose parameters
  JSON cannot read (a NUL in them, or bytes stored as a BLOB), which only a restore made before imports refused them
  holds, is left out of the list, not found when shown or updated, deleted as any other, and dropped when due with no
  failure recorded. Mastodon cannot store such rows.
- A post, an edit or a scheduled post whose media are a new set answers Mastodon's `not_ready` for a video or audio
  upload still processing or failed, and refuses a video or audio file beside other media, as Mastodon does. An edit
  that keeps the set its status shows (in any order), and the publication of a scheduled status already held, keep the
  outcome they had before these rules: a status the cutover converted with a video among images is edited and published
  as before, where Mastodon refuses the edit. A redraft of such a status (a new post naming the media its deletion
  detached) is a new set and is refused as Mastodon refuses it; for 24 hours after the deletion (the grace period of
  detached media) the owner can still post the video alone and the images together. An image reservation that never
  completed, and a video or audio upload whose request is still sending it, are not found (Mastodon's processing has no
  such state).
- A `scheduled_at` of white space alone (a space, U+0085, U+FEFF) answers 422 `Record invalid`, an empty one reads
  as absent. Mastodon's `String#to_datetime` (`PostStatusService`) reads a value blank to Rails (a space, U+0085) as
  absent, so the status is posted at once, and refuses U+FEFF. Accepted, 2026-11-18.
- A scheduled post that fails the validation of the status it would publish (its text length or blankness, its
  visibility, its poll) answers the 422 an immediate post answers, such as `Validation failed: Choices can't be blank,
  Choices must have more than one item`. Mastodon 4.7.5 validates a draft status in
  `PostStatusService#schedule_status!` and raises `ActiveRecord::RecordInvalid` without a record
  (`post_status_service.rb:146-166`), which answers 422 `{"error":"Record invalid"}` (`api/error_handling.rb:7-9`).
  Its media checks and its safeguard against a direct post quoting an account it does not mention
  (`post_status_service.rb:112-120,197-212`) answer their own detailed 422 for a scheduled post too, as Kopje's do;
  for a scheduled post Mastodon runs that safeguard on the draft before it processes the text's mentions, where Kopje
  resolves the mentions first. The detailed message tells the client what to correct. Accepted, 2026-11-30.
- An edit that sends a poll without `options[]` (only `expires_in`, `multiple` or `hide_totals`, or a scalar
  `options` beside one of them) answers 422 `Validation failed: Choices can't be blank, …` and keeps the status and
  its poll as they were. Mastodon 4.7.5, once the edit reaches its poll handling (it may refuse the media first),
  assigns the poll nil choices, and `Poll#reset_votes!` builds the zeroed tallies with `options.map { 0 }`
  (`update_status_service.rb:89-100`, `poll.rb:86-87`), which raises on nil and answers 500, the edit rolled back. A
  structured refusal states the same outcome. Accepted, 2026-11-30.
- Both check the number of media first (`composition` in `src/mastodon/statuses.ts`; Mastodon's `POST` after reading
  `scheduled_at` and the visibility, `post_status_service.rb:82-92`). Kopje then checks the text length (a blank text's
  length after its warning becomes the text, in the Store; on an edit after the media ids, as Mastodon), the poll,
  `scheduled_at` and the visibility before it looks the media ids up and checks `allowed_mentions`; Mastodon 4.7.5 looks
  the media ids up next (`post_status_service.rb:197-212`, `update_status_service.rb:69-83`) and checks the text and the
  poll as it saves the status (an edit saves its poll before its text, `update_status_service.rb:26-32`). A request with
  several of these errors may be answered another of them.
- A scheduled post whose text is blank and whose content warning is not, and which quotes nothing, is scheduled with the
  warning as its text, no warning and `sensitive` true, as an immediate post is written, and is published so. Mastodon
  keeps the blank text and drops the warning from the stored parameters (`PostStatusService#scheduled_options`), so its
  publication fails without media and posts the blank text without the warning with media.
- `allowed_mentions[]` is compared with the mentions Kopje writes, after unknown addresses are resolved (below):
  accounts not blocked by the author and not suspended. `unexpected_accounts` lists the accounts that fit the 8 MiB
  answer, in mention order. A scheduled post's parameters, the list included, must fit 128 KiB of JSON (`Record
  invalid`); the list is checked when the post is published, and a post it refuses is dropped, as in Mastodon. Numbers
  sent in a JSON list are kept as strings in `params.allowed_mentions` (Mastodon keeps the JSON types).
- A post, a scheduled post or an edit resolves the unknown `@user@host` addresses of its text before it is written
  (`src/domain/mention-addresses.ts`), as `ProcessMentionsService` resolves them, with these differences:
  - At most `MENTION_ADDRESSES_PER_POST` unknown addresses a request are resolved, the first in text order; the
    others stay text. Mastodon has no cap. Accepted, 2026-11-27.
  - Only an address's own account is mentioned: one whose address WebFinger confirms is the address typed. An alias, a
    split-domain account's server host (`user@web.example` for an account whose address is `user@example`) or an old
    domain stays text, though the requests are made; typing the account's address mentions it. Mastodon follows the
    WebFinger subject and mentions that account, and search with `resolve=true` answers it in both. A client that
    lists the searched account in `allowed_mentions` gets the alias as text. Accepted, 2026-11-27.
  - An address on a domain the author blocks is not fetched and takes none of those places; Mastodon fetches it and
    then drops the mention. The text is the same.
  - A scheduled post's addresses are resolved when it is scheduled, and its publication finds the accounts stored then,
    fetching nothing; Mastodon resolves at publication. So publication mentions whatever usable account holds an address
    then (one stored meanwhile included, and not one deleted, suspended or blocked since), and an address no account
    holds then stays text, also one that did not resolve when the post was scheduled (its server down, the account made
    later, a domain blocked then); the remote server sees the requests when the post is scheduled, also for a post
    later deleted; and a post scheduled before this release publishes with the accounts already stored. Accepted,
    2026-11-27.
  - An actor that answers 410 during this resolution leaves its address as text and deletes nothing; Mastodon queues
    the deletion of a stored actor that answers 410. Such an actor stays until its own paths remove it (an inbox
    `Delete`, a refresh, a delivery's 410). Accepted, 2026-11-27.
  - An edit that changes nothing, a post a concurrent request made a key repeat, and a post or an edit then refused may
    have made the requests and store no account (an edit is judged unchanged where it is written). A post refused after
    resolution (unexpected mentions, the direct quote check, a refused schedule) keeps the accounts it stored, as
    Mastodon keeps them.
- An `Idempotency-Key` lasts one hour after the status or scheduled status it made; a scheduled post published within
  that hour keeps it until one hour after its publication. A repeated key answers the scheduled status it made
  (Mastodon answers 404 for an immediate repeat), and a key whose status was deleted posts anew (Mastodon answers 404
  within the hour), as does one whose scheduled status's parameters cannot be read (above), which gives the key up to
  the new post.
- Kopje removes an app no user has authorized only when a registration finds 500 such apps stored and evicts it (a Store
  restored with more loses at most 500 a registration, which answers 429 until fewer than 500 remain: threat-model.md
  RES-6). Mastodon removes an app only when its owner deletes it and bounds registration by its throttle alone
  (`rack_attack.rb:112-114`). An app a user authorized is never removed, so the statuses posted through it keep showing
  it. A status or scheduled status whose app is gone all the same (one a dump or a legacy import names) shows
  `application: null`, and such a scheduled status is published; Mastodon drops it.
- An edit whose only change is `quote_approval_policy` stores the policy, sends an `Update`, notifies as an edit does
  and sends `status.update`, but records no history entry and leaves `edited_at` as it was: the policy is not part of a
  status's versions, as with `PUT /api/v1/statuses/:id/interaction_policy`. Mastodon counts such a change as an edit
  (`app/services/update_status_service.rb:121`, `:124`, `:174-176` in v4.7.5), so it snapshots a version (`:31`,
  `:170-172`) and sets `edited_at` (`:126`). Accepted, 2026-11-15.

### Streaming

(`status.update` and `delete`; Mastodon's `FanOutOnWriteService`, `RemoveStatusService` and
`BatchedRemoveStatusService`; VIS-26 in [threat-model.md](threat-model.md))

- A quote's state change sends `status.update` for the quoting status whatever made it. Kopje verifies a received quote
  after storing the status, so its decision streams the state a Mastodon client got in the status's first event:
  Mastodon decides inline before its own fan-out (`app/lib/activitypub/activity/create.rb:81-93` in v4.7.5) and sends
  no event for it. A rejection of a local account's quote request (`activity/reject.rb:37`, "TODO: broadcast an
  update?") and a revocation's rejection of the other quotes naming the revoked stamp stream too, where Mastodon sends
  nothing; a reset of an accepted quote by an `Update` and the round's decision are two events where Mastodon sends
  one. A repeated `QuoteRequest` of a quote already accepted sends none, where Mastodon broadcasts again
  (`activity/quote_request.rb:41`). Each event reaches only the listeners REST would show the status to (R33).
  Accepted, 2026-11-16.
- A status deletion streams `delete` for at most 40 boosts of that status per listening viewer on `user` and list
  streams (those by the viewer and the accounts it follows; `CAPTURE_LIMITS.boosts`, R32 in
  [visibility.md](visibility.md)). Mastodon v4.7.5 processes eligible reblogs of a deleted status without a cap
  (`app/services/remove_status_service.rb:109-117`, excluding reblogs discarded separately), and for each reblog
  publishes a `delete` event to a home or list stream only when `remove_from_feed` removes it from that feed (which
  returns false when an aggregated reblog is not in the feed; `app/lib/feed_manager.rb:85-95,112-122,585-592`).
  Accepted, 2026-10-16.
- Purging a deleted account sends no streaming `delete` event (R32 in [visibility.md](visibility.md)). Mastodon v4.7.5's
  `DeleteAccountService#purge_statuses!` (`app/services/delete_account_service.rb:165-171`) keeps statuses referenced by
  unresolved reports out of the batch (marking them `deleted_at` instead) and passes the rest to
  `BatchedRemoveStatusService` (`app/services/batched_remove_status_service.rb:35-102`), which removes those statuses
  and their reblogs and, unless `skip_side_effects` is set, publishes `delete` events on home and list streams when
  `remove_from_feed` removes each from that feed, and on public and hashtag streams for public statuses passed to the
  batch from the last two weeks. Accepted, 2026-10-16.

### Pinned statuses

(`StatusPin`, the actor's `featured` collection)

- Migration `0089_pin_cap` deleted each account's pins past its limit (5 for a local account, 20 for a remote one; a
  converted or restored Store could hold more), keeping the newest in pin order, and sent no `Remove`. A remote server
  that cached a deleted pin of a local account keeps it in that account's featured statuses until it reads the
  `featured` collection again; Mastodon's `FetchFeaturedCollectionService` then removes the pins the collection no
  longer lists, at a time Kopje does not choose. Mastodon itself never holds more than `StatusPinValidator::PIN_LIMIT`
  pins of a local account. Accepted, 2026-11-11.
- A remote account keeps at most 20 pins, where Mastodon sets no number; the sync's window and the cap on `Add`, with
  their reason, are under Remote collections (above).

### Removing a favourite or bookmark

(`POST /api/v1/statuses/:id/unfavourite` and `/unbookmark`)

- The viewer's favourite or bookmark is removed (a favourite with its `Undo(Like)` and notification) even when they can
  no longer see the status, and the answer is then 404, as for any status hidden from them (VIS-1 in
  `docs/threat-model.md`). Mastodon takes an existing favourite or bookmark without its `show?` check and answers 200
  with the status while it is kept: after its author blocked the viewer, after a private status's follower access was
  lost, and while its author is suspended, being purged or covered by a suspending domain block. Kopje keeps the 404 so
  that a block, a lost follow or a removal shows the viewer nothing they could no longer read. A deleted status answers
  404 in both. Without a favourite or bookmark the answer follows VIS-1: an author who blocks the viewer hides every
  visibility, where Mastodon's `show?` still shows a private, direct or limited status to a mentioned viewer. Accepted,
  2026-10-27.

### Inbound HTTP signatures

(Mastodon's `SignedRequest`, `app/lib/signed_request.rb`; ID-1 in `docs/threat-model.md`)

- A request whose `Signature-Input` names several signatures is judged by the first of them, of at most three, that
  verifies; Mastodon refuses a request whose `Signature-Input` names more than one signature, before verifying any
  (`signed_request.rb:150-153`). The signature Kopje selects meets Mastodon's required parameters and covered
  components: a `created` parameter, and `@method`, `@target-uri` and, for a POST, `content-digest` among its
  components, each without parameters (`signed_request.rb:182-184`). Accepted, 2026-11-15.
- A `Multikey` an actor lists by reference in `assertionMethod` is not fetched, so a signature by it does not verify;
  Mastodon 4.7 fetches it (`process_account_service.rb:434-444`). No sender in the sources lists one so, and fetching
  it would cost a fetch per key (RES-6). Reading an actor fetches no key it lists by reference; a legacy key a
  signature names is still resolved from its own document and confirmed against its owner's listing, and a key
  document typed `Multikey` alone is not read for an HTTP signature, as Fedify's key lookup asks for a legacy key.
  Accepted, 2026-11-15.
- An ML-DSA-44 key is not read, where Mastodon 4.7 stores one for proofs (`multibase.rb:62-66`): Fedify 2.4.5 cannot
  import it. The actor stays usable (ID-1). Accepted, 2026-11-15.
- An Ed25519 key in a legacy `publicKey`, or in a key document of its own its actor lists, verifies an RFC 9421
  signature, where Mastodon reads every legacy key as RSA (`process_account_service.rb:396`, `:414`). Its owner is
  judged by the rule of every key, so no actor gains anything over its own keys. Accepted, 2026-11-15.
- An entry of `publicKey` or `assertionMethod` that is itself an array is skipped and the actor stays usable, where
  Mastodon 4.7 takes it for a key id and fails to process the document (`json_ld_helper.rb:96` raises on an array).
  Neither reads a key from it. Accepted, 2026-11-15.

### Reading inbound activities

(Mastodon's `ActivityPub::ProcessActivityService#call`, `process_activity_service.rb:20-38` and `:66-72`; ID-1, VIS-1
and RES-2 in [threat-model.md](threat-model.md))

- An activity that carries a Linked Data signature (a `signature` object) is read as received, as every other activity
  is. Mastodon 4.7 reads it as its compaction under `full_context` (`JsonLdHelper#compact`), unless its JSON-LD limits
  (1,000 values; no `@graph`, `@included` or `@reverse`) or the compaction refuse it, patched toward the body as
  received (`JsonLdHelper#patch_for_forwarding!`): under each key the two share, a one-element array the compaction made
  a single value is an array again, and `as:Public` is the public collection's IRI again (without its signature where
  the patch leaves a member otherwise, `safe_for_forwarding?`). Checked against Mastodon 4.7.7's own pipeline and
  readers: what Mastodon 4.6.11, 4.7.5, 4.7.7 and 5.0.0 LD-sign (Create and Update of a Note and a Question, Delete of a
  Note, Announce and its Undo, `Update(Person)`, Delete of an account, Add and Remove of a featured hashtag, Move,
  QuoteRequest, FeatureRequest, and the Delete of a quote's and of a collection item's stamp) and Fedify 2.4.5's Create
  of a Note and of a Question, `Update(Person)`, Follow, Like, Announce, Undo, Delete, Accept, Block and EmojiReact,
  with and without an FEP-8b32 proof, Kopje reads as Mastodon 4.7.7 reads them. Mastodon 4.7.7's reading of each is the
  body as received but for Fedify's `votersCount` and `EmojiReact` without a proof, names Fedify's context defines
  otherwise than `full_context`, which neither reads (below), and the `featuredCollections` of Mastodon 4.6.11's and
  4.7.5's `Update(Person)` (below); a Fedify activity with a proof Mastodon 4.7.7 reads as received, and so does Kopje,
  which reads an `EmojiReact` as a favourite, as it does unsigned, where Mastodon 4.7.7 has no reader for
  one. The fixtures and their capture scripts are in `test/fixtures/ld-signed/` (`test/inbox-signed-forms.test.ts`). The
  activity's `type` and its embedded object's (an `Undo`'s, a `Reject`'s or an `Accept`'s) given as an absolute IRI
  (a compact one such as `as:Follow` is ignored, below) are read as the name the compaction gives them, as Mastodon
  reads them, only in a body of a closed shape whose compaction Kopje can show succeeds: under the ActivityStreams
  context, alone or with security/v1's,
  and without a proof; at most 1,000 values as received, and at most 1,000 once compacted, counting `full_context` for
  its context, its signature once as received, and three for each other value; every `id`, and every value of an
  IRI-typed property but a null or an object, an http(s) IRI as written or over a prefix of the body's context; every
  type such an IRI or a name other than `id` and `type` (which expand to keywords); every value of a language map
  property itself a map of language tags to strings or nulls; and no array directly in another. Every other body's types
  are read as given. Where Mastodon's limits or its JSON-LD processing refuse the body, it reads the body as received
  too (each refusal is captured: too many values as received or once compacted, a `@graph` key, a data-integrity proof
  that keeps something once JSON-LD expands it, an `id` or a type that is null or not a string, a type or an IRI over a
  prefix only `full_context` defines, a proof's member JSON-LD refuses, a language map member that is not a string, an
  object with a null `id` or type in an array given to a language map property, which JSON-LD reads as a node). Where
  Mastodon compacts it all the same (an inline context, an array in an array, a proof, a blank node, a relative or
  non-http(s) IRI (one whose http(s) scheme is upper-case or not followed by `//` included), a number or a boolean where
  an IRI is expected (`cc: true`), a type naming `id` or `type`, a language map given as an array or of another shape, a
  body whose compaction stays within the limit where the count of three per value passes it), such an activity applies
  less than Mastodon's: a retraction so typed is missed (an `Undo` of a block leaves the block). A
  retraction, a `Reject`, `Undo`, `Block` or `Delete` by the name its type is read as, is read as the compaction names
  it in some of these too, each where Mastodon's library compacts it (`test/fixtures/ld-signed/forms.json`) and
  jsonld.js compacts it alike: under an inline context of definitions Mastodon or Fedify write (below), each value of a
  name it types `@id` held to the rule for an IRI-typed property's (one over a prefix only `full_context` defines makes
  Mastodon's library raise; a datatype given as a compact IRI, `xsd:boolean`, it refuses and jsonld.js takes); with an
  array directly in another, which JSON-LD flattens (an `actor` so given is read as its one element, as the compaction
  writes it), but under a name with a `@list` container (a list of lists); with a proof whose keys are plain names,
  which the ActivityStreams and security contexts leave undefined (its nodes held to the rules above, not a
  data-integrity proof's `@graph`); with a number or a boolean where an IRI is expected (`cc: true`), which the
  compaction writes under the property's IRI, but as its `object` or `actor` (an `actor: 5` Mastodon applies for the
  request's signer, and Kopje refuses); with an `id`, or a value where an IRI is expected, that is a blank node, a
  relative reference or an IRI of another scheme (`urn:…`, `HTTPS://…`), which the compaction, having no base, writes as
  given, but one shaped like a keyword (`@foo`, dropped), a blank node with no label or one holding `_:` (labelled
  anew), one over a prefix only `full_context` defines (`as://…`, which raises), and one jsonld.js writes otherwise
  (empty, holding whitespace, or with a `.` or `..` segment before its first `?` or `#`, one either ends too, where a
  query or a fragment is kept as given), or with `//` other than right after a scheme that is no name of `full_context`
  (`//…`, `a//b`, `tag://…`); an activity's or its undone object's `id`
  that is not on its actor's origin is then refused all the same (ID-6), where Mastodon's `Undo` of a block reads
  neither; with a type naming `id` or `type`, which JSON-LD expands to the keyword and the compaction
  writes as that alias again; with a string or an array of strings under a language map property, which JSON-LD reads
  as values of the property (`content` for `contentMap`), or a map whose lower-case tag holds an array of strings, but
  a number or a node there, an array in such an array (which jsonld.js refuses), or an upper-case tag holding one
  (which jsonld.js lower-cases); and with more values than three for each allows, where its compaction stays within
  1,000 as counted by what it writes under each name (a value under a name that means the same on both sides, with no
  container, its own count; any other three), at most the values Mastodon's library and jsonld.js write. Kopje reads a
  name, as a member or as a type, only where the compaction writes it so, as Mastodon's readers read it, whatever the
  body's shape: a member's name where it means in the body's contexts what it means in `full_context`, or
  neither defines it (in a typed node, as the type's own context makes it mean on each side: the data-integrity
  contexts' `DataIntegrityProof`, the Multikey and CID contexts' `Multikey`); a type's where the IRI the body's contexts
  give it is the one `full_context` names so. A name `full_context` defines that the body's contexts leave undefined
  (under the ActivityStreams and security contexts alone: `QuoteRequest`, `Hashtag`, `Emoji`, `PropertyValue`,
  `sensitive`, `quote`, `atomUri`, `conversation`, `votersCount`, `focalPoint`, `blurhash`, an interaction policy,
  `manuallyApprovesFollowers`, `discoverable`, `featured`, …) the compaction writes as a blank node's name
  (`_:QuoteRequest`), and a member's name they define otherwise (a `quote` not typed `@id`, Misskey's `quoteUrl` as
  `as:quoteUrl`, which `full_context` leaves undefined) as its IRI. So neither applies such a `QuoteRequest`, a `Delete`
  naming its status by such an `atomUri`, or an `Add` of such a `Hashtag`, nor reads such a status's sensitivity,
  hashtags, emojis, quote, conversation, poll voters or media focus and blurhash, or such an actor's fields, emojis or
  settings, and a `QuoteRequest` cannot approve a quote neither reads; each is captured beside the same body with the
  name defined, which both apply. Of a name read so, the compaction writes under it only the values its type takes, and
  any other under its IRI, which neither reads: a boolean or a number where the name is typed `@id` (a `quote` given as
  `true` leaves the Note's other quote a legacy one, an `automaticApproval` of `true` states no policy), an object where
  it is typed with a datatype (a poll's `closed` given as an object leaves it open), a language map but a map that holds
  a text (written under `content` for `contentMap`), a list holding any such value, and `expiration` whatever its value
  (written `expires`). An `Accept` of our quote request is matched by its id whatever its type, as in Mastodon. Kopje
  reads less than Mastodon where a name its context defines otherwise is given a value the compaction still writes under
  the name (an object with an `id`, or an IRI where the context types the name `@id` and `full_context` does not), but
  for `sensitive`: where the context defines it otherwise, Kopje reads it as true wherever Mastodon may mark the status
  (an IRI or a value of a datatype, which the compaction writes as an object, a list, written as a `@list` object, an
  array, an empty one too, and a float `0` (`0.0`), each of which Mastodon takes as true; not a lone `false` where it is
  typed `@id`), and it marks the status where Mastodon does not in three cases: where the context types it `@id` and
  gives it an integer `0`, which Kopje's JSON does not tell from a float one; where Mastodon's JSON-LD library refuses
  that definition (a datatype given as a compact IRI over a prefix of the ActivityStreams context, `xsd:boolean`) and
  Mastodon reads as received a value its sensitive column takes as false (`false`, `0`, `"false"`, `"0"`), and where the
  context types it `@id` and gives it two equal values (`[false, false]`), which Mastodon's compaction makes one, so
  that its patch stops and leaves `false`. It reads less too where Mastodon gives up the compaction of a body Kopje
  cannot show it gives up: it reads as received a body Mastodon's JSON-LD limits refuse as received, and one whose
  top-level proof, a `@graph` in the data-integrity contexts, keeps something once expanded, as jsonld.js expands it
  with the preloaded contexts (a proof of a null value, of `@language` alone or beside members that expand to nothing,
  or of an empty `@set` keeps nothing, and Mastodon reads the compaction; jsonld.js leaves an empty node of a `@set` of
  nothing, which Kopje reads as Mastodon's library does, as nothing). It reads as named one whose expansion raises (a
  keyword in a proof given a value of the wrong shape, a datatype given as such a compact IRI), one whose proof holds a
  key that starts with `@` but those a node holds (a keyword of contexts or frames such as `@version`, `@vocab` or
  `@none`, which Mastodon's library drops and jsonld.js keeps, or a string shaped like one), or a key a line of which
  is shaped like one (`"x\n@abc"` defined in the body's context, which Mastodon's library drops, as it tests each line),
  one whose proof Mastodon's
  library keeps where jsonld.js drops it (an empty type list, a `@set` under `@nest`, a language map holding an array in
  an array), one whose proof names a context a body may not, or an inline one the rules refuse (a keyword alias), one
  whose body and proof give more than 32 contexts, types and values under keys whose definition carries a context (each
  node of a language map's array counted), and one with a proof elsewhere than at the top. Otherwise
  the readings differ only for forms none of these writes, and Kopje reads each as written: a status's or a mention's
  `type` given as
  an IRI is read as given, so such a status is refused and such a mention read as absent, where Mastodon reads the type
  the compaction gives it. A one-element array both read as received, and each reader then reads it as it reads the same
  body unsigned, but in a retraction (below): an `actor` given so is refused, where Mastodon applies the activity for
  the request's signer; a text given so is read as empty, where Mastodon
  stores the array's JSON; an `inReplyTo` given so is read as absent, where Mastodon's job raises and stores nothing; an
  `object`, `target` or `instrument` given so is refused, and an `Undo`'s or a `Reject`'s read as absent, where
  Mastodon's job raises too; a single poll option is a poll in both. The patch cannot put back an array the compaction
  shortened (a `null` it left out): an embedded actor's `inbox: [null]` is read, where Mastodon's `[]` drops the update.
  And it stops there, so the members after it in the same object keep the compaction's single values: an `object` given
  as a one-element array after `to: [null]` is refused, where Mastodon applies the activity, but in a retraction. A
  retraction, a `Reject`, `Undo`, `Block` or `Delete` by the name its type is read as, is read in these forms as the
  compaction writes them, where Kopje shows the compaction succeeds (the closed shape above;
  `test/fixtures/ld-signed/retractions.json` holds what Mastodon's own service hands its handler from each), each value
  only where Kopje shows the compaction writes it as given, an http(s) IRI under no namespace of `full_context`'s
  prefixes: its `actor` given as a one-element array of such an IRI or of a node whose `id` is one is read as that
  element, as Mastodon tells a relay by it and applies the activity for its signer; and the member the patch stops at,
  and, in each object the patch stops in, each member after it (its `object`, an embedded activity's `actor` or
  `object`), given as an array under a name typed `@id` with no container whose values, the arrays in it flattened and
  its `null`s dropped, are such IRIs or nodes whose `id`, if they have one, is one, is read as the compaction writes it,
  those values, one as itself (`object: [null, a]` or `[[], a]` as `a`, `to: [null]` as `[]`), and so through the
  objects in it; a `type` given there as an array of one is read as that type, as the compaction writes the name of its
  IRI. Kopje tells where the patch stops only at an array under a name typed `@id` with no container whose values, the
  arrays in it flattened, are `null`s and http(s) IRIs: it stops where they are fewer or more than its elements, as
  JSON-LD's expansion flattens an array in another and drops a `null` (`to: [null]`, `cc: [a, a, null]`,
  `object: [[a], []]`, `to: [[a, b]]`, `to: [[]]`; an array of equal values is not shortened and stops neither), and not
  where they are as many, nor at an array of such IRIs and nodes. A member Kopje's readers read (the `id`, `type`,
  `actor` or `object` of the activity, and so of each node it gives as one of them) that Kopje does not read as Mastodon
  does makes the activity refused, where Kopje, reading it as received, would end what an `Undo` names by its id: after
  the stop, one the compaction writes otherwise than as given (an IRI under such a namespace, which it writes as a
  compact IRI, `as:Public`; one of another scheme, `tag:`; a node so identified); and after any other array, whose stop
  Kopje does not tell (one holding a value the name does not take, `to: [5, a]`, or an IRI of another scheme beside a
  `null`), or in an object holding a key shaped like an array index, whose order JavaScript does not keep, one the
  patch would put back otherwise than the compaction writes it (an array, the public collection). Where Mastodon applies
  such an `Undo` or a `Reject`, Kopje reads less. Any other member there, which no reader reads, is read as
  received. A `Delete` typed by its plain name whose `object` is an array is read as received, and its array refused,
  as Mastodon applies nothing: its inbox reads the `object` of a `Delete` or an `Update` so typed whose actor is present
  before anything else (`inboxes_controller.rb` `unknown_affected_account?`, `value_or_id`), which raises on an array,
  and answers 500 each time it is sent again; one typed as an IRI, which that check passes, and an `Undo` or a `Reject`
  given so are applied by both. Such an `actor` of two values is refused, as Mastodon's job raises; one of a `null`
  beside the signer is read as the signer's, as the patch stops at it; and one of `null` alone, which Mastodon's
  compaction writes as `[]` and so applies for the signer, is refused too (Kopje reads less), as is one of an IRI Kopje
  does not show the compaction writes as given (in a scheme of mixed case, or a namespace's own IRI), which Mastodon
  reads as another actor than the signer. An `Undo` of a `Follow`, a `Block` or a `Like` whose undone activity's
  `object` the patch gives back as an array (given as one, or as an array in another, which the compaction flattens) is
  refused, as Mastodon's handler raises on it (`undo.rb` `target_uri`); where the patch stops at it or before it,
  Mastodon reads the compaction's single value and applies it where it names an account, as Kopje does where it reads
  the stop and that value as given. An `Undo` whose undone activity's type is an array of types is refused too, as
  `undo.rb` takes no array as a type; an empty one both read as none in the compaction. An `Undo` Kopje does apply,
  read so or as received (Mastodon's own fallback included), ends what an unsigned one does.
  Each ends what its signer did or holds, or lifts its own block, so reading it so grants nothing its signer could not
  send directly; every other type keeps the reading as received.
  Compacting would add JSON-LD processing to every signed activity before its HTTP signature is verified, and its
  readers would read a form other than the one the author proof verifies. This is weighed again when a sender is seen
  writing one of these forms, or when the fixtures re-captured at a release of any supported series no longer read the
  same.
  Accepted, 2026-11-16.
- An activity that carries a Linked Data signature is read only where nothing Kopje reads from it has another meaning in
  Mastodon's reading, and is otherwise ignored (answered 202): its contexts must give each ActivityStreams term and each
  property Mastodon's `full_context` defines that context's meaning, give no other property one of those meanings or a
  keyword's, and set no keyword (`@base`, `@vocab`, `@language`, …); its context URLs must be ones Kopje preloads and
  that keep those meanings (not `http://schema.org/`, nor `https://w3id.org/identity/v1` after the ActivityStreams
  context); and its properties must be plain names (no `@id`, `@type`, `@value` or nested `@context`, no compact or
  absolute IRI as a key), but in a retraction (below). Mastodon reads such an activity by its JSON-LD meaning, which the
  patch does not undo and which can address it to others than its literal `to`, `cc` and mentions, or give its type or
  object a second value so that Mastodon applies nothing; reading it as written could show it to viewers Mastodon would
  not, or apply what Mastodon would not. In a retraction (above), a node reference given as `{"@id": …}` alone, under a
  name both contexts type `@id` with no container (its `object`, `actor`, `target`, `to`, …), is read as its IRI where
  Kopje shows the compaction succeeds with it so and writes it so (an http(s) IRI under no namespace of a prefix of
  `full_context`), as Mastodon's compaction writes it and its handler reads it. Elsewhere such a retraction is ignored
  and leaves in place the follow, the block or the status Mastodon's ends: the reference beside another key
  (its `type`: a `Delete`'s status stays; an `Undo` of a `Follow`, a `Block` or a `Like` so given ends nothing in
  Mastodon either, as its handler seeks what to end by the undone activity's own `object`, which such a reference
  lacks), under a name not typed `@id` (`content`), of an IRI the compaction writes as a compact IRI (`as:Public`), or
  in a body Kopje does not show Mastodon compacts (the closed shape above, its values counted as received); where
  Mastodon gives the compaction up, it reads such a reference as no IRI and applies nothing either.
  This keeps the meaning of what Kopje reads; it does not make the two readings equal, and the shapes and values above
  still differ. It is ignored too where a node's `type` and `@type` together give two types or more one of which is not
  a string or is shaped like a keyword on any line (`[null, "Tombstone"]`, `["Tombstone", "@foo"]`, `"x\n@abc"`), or a
  type beside `@set`: Mastodon's JSON-LD library sorts such types and raises, or keeps such a node and raises, so that
  its job applies nothing. Kopje ignores as well an array of such values alone (`[null, null]`), or one under `@nest`,
  a language map or a `@value`, and a `@set` with a value, which Mastodon's library refuses, and one in a body past
  Mastodon's JSON-LD limits, each of which Mastodon reads as received, and so reads less there. Accepted, 2026-11-16.
- An LD-signed activity is ignored as well (answered 202) where it holds anything Mastodon (3.5 to 5.0) and Fedify
  2.4.5 do not write (Kopje's own LD-signed deletions are Fedify's): a key with a control character or a line break; a
  key that starts with `@` but is no JSON-LD 1.1 keyword; a context URL named twice in one `@context`; an inline
  definition in its `@context` other than one Mastodon (4.4 to 5.0: `full_context` and its serializers' contexts;
  3.5.0 to 4.2.29 also the olm extension every actor's context carries) or Fedify 2.4.5 (`@fedify/vocab`) writes for
  that name, compared exactly; a type other than a plain term (ASCII letters, digits, `_` and `-`, not starting with a
  digit or `-`) or an absolute IRI with no space or control character; or a proof other than an object, or an array of
  at most four, of a `@context` that names ActivityStreams and of names given strings (FEP-8b32 as Fedify writes it, one
  proof for each key it signs with). Each form where Ruby's json-ld and jsonld.js part lies outside what those senders
  write, so none is read. Where Mastodon applies something of such an activity, Kopje applies nothing: one typed, or
  with its object typed, as a compact IRI (`as:Like`, `as:Undo`, `as:Block`, `as:Reject`, `as:Follow`, `as:Delete`,
  `as:Accept`, `as:Note`, `as:Mention`), so such a retraction leaves the follow, the block or the status Mastodon's
  ends; one whose context holds a definition another sender writes (Misskey's, whose `featured` is untyped and which
  defines `Key`, `freeText`, `vcard` and its own `_misskey_*` names, so that Misskey's LD-signed relay deliveries are
  ignored; an inline name of the sender's own given a key; a prefix named `https`); a status whose context defines
  `sensitive` otherwise (typed `@id` or as a boolean), which is not stored; one whose data-integrity proof names a
  context without ActivityStreams; and one naming a context URL twice or carrying more than four proofs. Every body
  Mastodon 4.6.11, 4.7.5, 4.7.7 and 5.0.0 and Fedify 2.4.5 send in the captures passes, and so does each release's
  actor context from 3.5.0 to 4.3.23 (`test/fixtures/ld-signed/context-maps.json`). Accepted, 2026-11-17.
- Kopje reads an LD-signed activity as Mastodon 4.7 does, with `patch_for_forwarding!` (above). Mastodon 5.0 removed the
  patch (`app/helpers/json_ld_helper.rb`, `app/services/activitypub/process_activity_service.rb` at v5.0.0), so that its
  handlers read the compaction itself, a one-element array as its element. In these forms, each given as a one-element
  array, Mastodon 5.0 applies an LD-signed activity at its inbox where Kopje refuses it: the activity's `type`; the
  `object` of a `Follow`, `Block`, `Like`, `Announce`, `Add`, `Remove`, `QuoteRequest`, `Undo` or `Reject`; an `Add`'s
  or `Remove`'s `target` or a `QuoteRequest`'s `instrument`; or the `object` or `type` of the `Block` an `Undo` names.
  Of a status, Mastodon 5.0 stores such a `content`, `summary` or `name` as its text, where Kopje stores none, and such
  an `inReplyTo` as the reply's parent, where Kopje stores the reply without one. Mastodon 5.0 reads such a `Move`
  target and fetches it (`app/lib/activitypub/activity/move.rb`), where Kopje reads none. A `Delete` typed by that plain
  name on the wire (not `as:Delete` or its IRI) whose `object` is such an array, Mastodon 5.0's job would apply, but its
  inbox raises on the body before it queues the job (`app/controllers/activitypub/inboxes_controller.rb`,
  `unknown_affected_account?`), so that it applies nothing, as Kopje does. The reverse for a `Question` whose `oneOf` is
  one option: Kopje stores the poll, where Mastodon 5.0's job raises. The captured payloads of Mastodon 4.6.11, 4.7.5,
  4.7.7 and 5.0.0 and of Fedify 2.4.5 and 2.4.6 include none of these forms (`test/fixtures/ld-signed/`, each body read
  by Mastodon 5.0.0 beside 4.7.7's reading; `test/inbox-signed-forms.test.ts`). Accepted, 2026-12-06.
- An `Update(Person)` that carries a Linked Data signature and whose context leaves `featuredCollections` undefined
  (Mastodon before 4.6.12 and 4.7.6 names the member in an actor's document with no definition) is read as Mastodon
  4.7.7 reads it: the compaction writes the member as a blank node's name, which neither reads (mastodon#41728).
  Mastodon then clears the account's collections URL until it next stores a document that names one, and meanwhile
  ignores the owner's `Add` and `Remove` of a collection that target its featured collections; such a sender sends this
  body at every profile edit. Kopje keeps the collections URL: the one the actor's document names when the same request
  fetched it for its key (none, when it names none), else the stored one. The received URL is never stored, and a
  received value that names no collection (null, a number, a relative reference) clears the URL, as the member's
  absence does (`keepingCollections` in `src/federation/inbound.ts`, `upsertEmbeddedActor` in
  `src/domain/remote-actors.ts`; `test/inbox-actor-collections-url.test.ts`). A body whose compaction passes
  Mastodon's JSON-LD limits, `full_context` holding more values than the sender's context, Mastodon reads as received,
  its `featuredCollections` included, and so does Kopje (`compactedPastLimits` in `src/federation/ld-signed-body.ts`
  counts that compaction for this body). Kopje compacts only an actor's `Update` of itself that names a collection so,
  before any signature is verified, and only within the 32 contexts a proof's expansion is held to
  (`PROOF_CONTEXT_LIMIT`, RES-6); a body past them, or one whose compaction raises, it reads as named and keeps the
  collections URL it has, where Mastodon may read the body as received: Kopje then reads less, and never the received
  URL. The owner's `Add` and `Remove` of a
  collection still apply, so a collection it removes does not stay on a local member's account, where a later read of
  the owner's collections keeps a collection that holds a local member's row. Accepted, 2026-12-05.
- A remote status's `url` is the first `Link` of its `url` whose `mediaType` is `text/html`, else its first value (a
  string, or a Link's `href`; `urlOf` in `src/federation/remote-status.ts`). Mastodon's `url_to_href`
  (`json_ld_helper.rb:46-61`) takes the first value of a list that begins with a string, and otherwise the first Link
  whose `mimeType` (not `mediaType`) is absent or `text/html`, or none, so it may take another Link, or none, where
  Kopje takes the first. A remote account's profile URL follows Mastodon's rule (above). Accepted, 2026-11-18.
- A remote status's `sensitive` is read as Mastodon assigns `@status_parser.sensitive || false` to its boolean column
  (`create.rb:115`, `process_status_update_service.rb:184`; ActiveModel's `Boolean` cast): absent, null, `false`, `0`
  and the strings `"0"`, `"f"`, `"F"`, `"false"`, `"FALSE"`, `"off"` and `"OFF"` leave it unmarked, and any other value
  marks it (`"False"`, `[]`, `[false]`, an object). `""` casts to nil, which the column's `NOT NULL` refuses where
  Mastodon assigns it, and Kopje refuses the same: a `Create` of a status not yet stored, or an `Update` that creates
  one, stores nothing (`Status.create!` raises), and an `Update` with a newer `updated` (Mastodon's explicit update)
  changes nothing of the status (its transaction rolls back). An `Update` that names no newer version (the implicit
  update, which assigns no `sensitive`) still applies what Kopje's implicit update applies, its poll's counts, voters
  and end, its quote, its quote policy and its untrusted counts, and a `Create` of a status already stored, or of a
  vote, assigns none and is applied as without it. Which `Update` is newer differs at one boundary, where Mastodon
  refuses an `Update` with `""` that Kopje applies as implicit (both "Retractions and edits of remote statuses", below).
  In a body read as received, a JSON number with a fraction or an exponent that equals zero (`0.0`, `0e0`) is read as
  not sensitive, where Mastodon's Float marks the status: `JSON.parse` does not tell it from `0` (an LD-signed body
  whose context types `sensitive` `@id` marks any number instead, above). Accepted, 2026-11-17.
- A JSON text from a remote server whose string token, a key or a value, holds an unpaired surrogate escape is refused
  as JSON that does not parse, wherever the token sits, a member a later duplicate key replaces included
  (`jsonTextMalformed` in `src/platform/json-bounds.ts`): an inbound activity (nothing is applied, on spool replay and
  in the cutover rollback's drain too), a fetched document, WebFinger answer or JSON-LD context (a body that is not
  JSON, before its key entries are read), an oEmbed document (the card falls back to the page's OpenGraph) and a page's
  JSON-LD script (skipped, the next one read). Mastodon 4.7.5's parser (json 2.21.2) raises on a high surrogate escape
  no low one follows, so every path refuses that alike; it keeps a lone low surrogate escape (`\udc00`) as invalid
  UTF-8, and what follows depends on the path (`test/fixtures/json-surrogates/` holds the parser's verdicts):
  - An inbox body: Rails reads an ActivityStreams body as request parameters before the action runs, and answers 400 to
    one holding a lone low surrogate in a value and 500 to one holding it only in a key (the next entry), so it applies
    nothing either. Only a lone low surrogate in a member a later duplicate key replaces passes (its parameters and
    `ProcessActivityService`, `process_activity_service.rb:9`, both keep the later value), and Mastodon applies that
    activity where Kopje applies nothing.
  - A fetched document (`body_to_json`, `json_ld_helper.rb:366-374`): Mastodon reads it and fails where it stores the
    value, as PostgreSQL refuses invalid UTF-8 (an actor's name or summary, a key's PEM at
    `process_account_service.rb:265`, a status's content: no account or status is stored); an actor or a status holding
    one only in a member Mastodon does not store is stored, where Kopje refuses the document.
  - A JSON-LD context: Mastodon's JSON-LD library (json-ld 3.3.2) fails on one in a term definition (`context.rb:666`),
    as Kopje does, and reads one outside `@context`, which Kopje refuses.
  - A WebFinger answer (`webfinger.rb:15`): Mastodon resolves an address whose answer holds one in a member it does not
    read (`aliases`), which Kopje does not resolve.
  - An oEmbed document (`fetch_oembed_service.rb:96`): Mastodon makes its card from one holding it in a member it does
    not store, and makes no card from one holding it in a member it stores (the card's save fails in PostgreSQL, which
    `fetch_link_card_service.rb:32` does not rescue); Kopje makes the card from the page's OpenGraph in both.
  - A page's JSON-LD script (`link_details_extractor.rb:108`): Mastodon takes its title from one holding it in a member
    it does not read, and makes no card from one holding it in the headline (`link_details_extractor.rb:164` raises);
    Kopje reads the next script or the page's other data in both.

  Neither fetches a remote NodeInfo document. Accepted, 2026-11-17.

- An inbox body that does not parse as JSON (`JSON.parse` refuses it, or a string token holds an unpaired surrogate) is
  answered 202 once its signature is checked (401 without a valid one), and nothing is applied (`parseActivity`,
  `invalid-json`). Mastodon reads an ActivityStreams body as request parameters before the action runs
  (`config/initializers/mime_types.rb:3` makes `application/activity+json` and `application/ld+json` JSON; actionpack
  8.1.3.1 reads them in `ParamsWrapper#_wrapper_enabled?`, `params_wrapper.rb:294`, then in `verify_authenticity_token`)
  and answers such a body before any signature is checked: 400 (`ActionDispatch::Http::Parameters::ParseError`,
  `parameters.rb:98`, or, for invalid UTF-8 in a value, `ActionController::BadRequest`, `request/utils.rb:41` and
  `request.rb:438`), or 500 when the invalid UTF-8 sits only in a key (the parameter filter raises on it,
  `parameter_filter.rb:140`, from `params_wrapper.rb:302`). A Mastodon sender drops a delivery answered 400 as one
  answered 202 (`json_ld_helper.rb:380-382`, unsalvageable) and retries one answered 500. Accepted, 2026-11-17.
- Bytes that are not UTF-8 in a JSON text from a remote server (a surrogate's bytes, an overlong form, a lone
  continuation byte, a truncated sequence) make an inbound activity and a JSON-LD context JSON that does not parse,
  decoded strictly (on spool replay and in the cutover rollback's drain too; the signature is verified over the bytes as
  received), where Mastodon refuses them; elsewhere Kopje decodes as Mastodon reads them or as before:
  - An inbox body: Mastodon answers 400 to one holding them in a value and 500 to one holding them only in a key, as
    for a lone low surrogate escape (the previous entry); Kopje answers 202 and applies nothing. One whose invalid
    bytes sit only in a member a later duplicate key replaces passes Mastodon's parsing (an unsigned one reaches its
    401, as the control does; whether it applies a signed one is not verified), where Kopje refuses it.
  - A JSON-LD context: Mastodon's loader refuses one served without a charset wherever they sit (`truncated_body`,
    `request.rb:270-291`, keeps such a body binary, and MultiJson's `json_gem` adapter, `json_gem.rb:42-45`, refuses
    binary input that is not UTF-8) and one served as UTF-8 holding them in a term definition (json-ld 3.3.2,
    `context.rb:666`), but reads one served as UTF-8 holding them outside `@context`, which Kopje refuses.
  - A fetched document or WebFinger answer: Kopje reads each such sequence as U+FFFD. Mastodon keeps the bytes
    (`body_to_json` and `webfinger.rb:15` parse them as they are), so it stores an actor or a status holding them only
    in a member it does not store and nothing where PostgreSQL would store them (a name, a summary, a status's content),
    which Kopje stores with U+FFFD, and both resolve an address whose answer holds them in `aliases`.
  - An oEmbed document: Kopje refuses it (the card falls back to the page's OpenGraph), where Mastodon reads it
    (`fetch_oembed_service.rb:96`) and makes its card unless a member it stores holds them.
  - A page's JSON-LD script: both read each such sequence as U+FFFD, one for each maximal sequence (WHATWG decoding:
    Mastodon's HTML5 parser, `link_details_extractor.rb:300`; Kopje's HTML rewriter).

  Accepted, 2026-11-17.

- An actor whose personal `inbox` is not blank but names no usable URL (its string, the first element of an array or an
  object's `id` is no http(s) URL with a host by Kopje's URL parser) is stored without a personal inbox
  (`projectedInbox`, `src/federation/remote-actor.ts:213-226`), as Mastodon 4.7.7 stores `''` for one its Addressable
  parser refuses (`valid_collection_uri`, `process_account_service.rb:223,235-245` at v4.7.7). The parsers differ at
  the edges: Addressable 2.9.2 (4.7.7) keeps a port above 65,535, which Kopje's parser and Addressable 2.10.0 (5.0)
  refuse, and Addressable 2.10.0 keeps some Kopje refuses (`https://999.999.999.999/inbox`). When its own
  parser gives `''`, Mastodon 5.0 refuses to create the account, or to change a
  stored one's inbox to `''` (`validates :inbox_url, presence: true`, `app/models/account.rb:135`). Kopje delivers to
  such an actor through its `sharedInbox` when that is usable (`src/domain/deliveries.ts:469-477`), and nothing
  addressed to its personal inbox alone. A blank or absent `inbox` is refused by both (`blankInbox`,
  `src/federation/remote-actor.ts:603-608`; `process_account_service.rb:24`). Kopje keeps 4.7.7's reading of remote
  actors, a supported series, so an actor 4.7 servers know stays known. Accepted, 2026-12-06.

### Delivery recipients

(a local account's followers and poll voters, and the audience a staged `Update` or `Remove` reaches; Mastodon's
`Account.inboxes`, `app/models/account.rb:490-493`; NET-2 and RES-2 in `docs/threat-model.md`)

- A follower or voter is reached at its shared inbox, else its personal inbox, only when that one value is text of 1
  to 4,096 UTF-8 bytes without NUL (`reachInboxSql` in `src/domain/audience.ts`, the rule a block's collection
  `Remove`s stage followers by); a shared inbox outside it is not replaced by the personal inbox. Kopje stores an
  inbox of at most 2,048 bytes from an actor document, so only an import or a restored dump holds one outside the
  rule, and such a follower or voter gets no new activity Kopje sends to followers or voters at once
  (`recipientsFor`), in a staged retraction, through a collection's reach or through a moderation reach (below); an
  addressed account still reads the inbox whole. A retraction staged in steps (a local status's `Delete`, a job's
  `Undo` of a boost, a forward) reads followers and voters by the same rule, so its targets are the ones the same
  retraction read at once would have; an inbox that received what it withdraws is still reached through its receipt.
  Mastodon delivers to `preferred_inbox_url` whatever its length (PostgreSQL holds no NUL). Delivery targets recorded
  and a retraction's targets staged before the upgrade keep their inboxes; a moderation job's staged rows do not
  (below). Accepted, 2026-11-17.
- A local account's suspension and unsuspension `Update` (Mastodon's `AccountReachFinder`,
  `app/lib/account_reach_finder.rb`: its followers, reporters and recently mentioned, followed and requested accounts)
  reads each account's inbox by the same rule as its audience is staged, and the job's staged rows by it too, so rows an
  import or an earlier release staged outside it are dropped unsent. An account whose inbox is outside the rule, which
  only an import or a restored dump holds, is sent neither that `Update` nor a block's collection `Remove`, where
  Mastodon's reach finder and `Account.inboxes` take its inbox whatever its length. Such an inbox takes no place in a
  capped source (the recently mentioned, followed and requested accounts, 2,000 inboxes each): the next account's inbox
  is reached instead, so the source still reaches as many inboxes as Mastodon's, which refuses none. Accepted,
  2026-11-17.

### Delivery bodies

(Mastodon's `ActivityPub::DeliveryWorker`; RES-3, VIS-4 and NET-2 in `docs/threat-model.md`)

- Kopje POSTs a `Create` or `Update` of a local `Note` or `Question` with the object inline, as Mastodon does. When an
  inbox answers 413 to one that is public or unlisted, Kopje POSTs the same copy once more in the same attempt
  with the object given by its id (`/ap/o/<id>`), which the receiver fetches; Mastodon gives the delivery up. An
  attempt sends at most three POSTs: the reference form takes the signature scheme that got the 413 and, after a
  draft-cavage reference answered 400 or 401, its RFC 9421 retry. The receiver reads the Note as it is when it fetches
  it, an edit or a deletion made since included. Misskey 2026.11.0 refuses an inbox body over 64 KiB with 413 and
  fetches an object given by id (`ActivityPubServerService.ts`, `ApInboxService.ts`). Accepted limits:
  - followers-only, direct and limited posts are still given up with 413, since `/ap/o/<id>` serves none of them;
  - Misskey without signed fetches (`signToActivityPubGet` off) reads at most 256 KiB of the Note;
  - Misskey keeps a Note whose `Delete` arrives between its fetch and its store of the Note;
  - Misskey ignores an `Update` of a Note, inline or by reference (pre-existing), and applies one of a `Question`.

  Deliveries given up with 413 before the upgrade are sent again only by the operator
  (`kopje-admin deliveries retry`). Accepted, 2026-11-30.

### Outbound HTTP signatures

(Mastodon's `Request#perform`, `app/lib/request.rb`; NET-1 in `docs/threat-model.md`)

- A signed fetch answered 400 or 401 is sent once more with an RFC 9421 signature hop by hop: the redirect hop so
  answered is sent again, and the next hop starts with draft-cavage. Mastodon 4.7 sends the whole request with
  draft-cavage, its client following redirects, and on a final 400 or 401 sends it again from the first URL with
  RFC 9421 (`request.rb:132-146`, `:189`, `:207`). So a redirect chain whose two hops both need RFC 9421 takes four
  requests where Mastodon takes three. Kopje follows redirects in its own loader, which checks each hop (origin, host,
  domain policy, fetch budget) before requesting it; retrying the hop that answered keeps every request one that loop
  has checked. Deliveries follow no redirect, so they retry as Mastodon does. Accepted, 2026-11-15.

### Unavailable delivery hosts

(Mastodon's `DeliveryFailureTracker` and `UnavailableDomain`; RES-5 in `docs/threat-model.md`)

- A host is marked unavailable on the 7th distinct UTC day its deliveries failed since its last success, as Mastodon's
  tracker marks it, but only a failure the host caused counts: an answer that the name has no IP address (an empty
  answer or one of non-IP rows, `ENOTFOUND`, `ENODATA`) or only non-public ones, a POST's answer neither 2xx nor
  permanent, a fetch's network error, or a timeout that ran the POST's whole time. Mastodon counts every failure of
  its job, its own resolver's (`Resolv` reads NXDOMAIN, SERVFAIL and a timeout alike as no address) and signer's
  included; Kopje counts no other lookup failure, no signing-key or signature failure, no timeout the lease's deadline
  cut and no exhausted budget. A permanent answer (4xx but 401, 408 and 429, and 501) neither counts nor clears, as in
  Mastodon. A host is the inbox's host in lowercase punycode without its trailing dots.
- A delivery that succeeds, an activity the Store receives from an actor whose stored inbox is on the host, and the
  operator's restart clear it, an operator's stop included. Mastodon 4.7.5 resets the host of the verified signer's
  inbox for every POST to its inbox, an activity it then ignores included (`inboxes_controller.rb:77`,
  `delivery_failure_tracker.rb:21-24` and `:48`, destroying the domain's `UnavailableDomain`), and stores an actor's
  inbox on any host (`process_account_service.rb:235-245`). Kopje keeps both, so in either an actor whose document
  names an inbox on a host it does not control clears that host, a stop included, with any activity it sends; the
  host is then tried again (RES-5's accepted gap). Accepted, 2026-11-17.
- While a host is unavailable, its deliveries but `Follow`s (Mastodon's `bypass_availability`) are written and kept
  given up `host unavailable`, where Mastodon skips the work and writes nothing: a new target is written given up and
  not counted toward the backlog, a due row is given up at its claim, a failed attempt is given up instead of retried
  (its shared-inbox fallback not tried), and the host's queued and pending rows are given up 100 a step, each delivery
  round. The operator may retry them (`kopje-admin deliveries retry`), and they are sent once the host is available.
  A lease taken before the mark is sent once, as Mastodon's started job, and its failure given up. The drain covers
  the lanes Kopje writes (an https origin of at most 268 bytes); a row on another lane is given up when its claim
  comes.
- A failing host that is not unavailable is forgotten 30 days after its last counted day. At most 10,000 hosts are
  kept: past it a new host's failures are not counted, and a stop of a new host takes the place of the available host
  of the oldest counted day, or is refused when every kept host is unavailable. Mastodon keeps any number.
- The operator lists, stops and restarts hosts with `kopje-admin hosts` (`/admin/hosts`), as Mastodon's admin "stop
  delivery" and "restart delivery" of an instance. Kopje has no bulk import, so Mastodon's skip of unavailable domains
  when an import resolves accounts has no counterpart.

### Retractions and edits of remote statuses

(Mastodon's `ActivityPub::Activity::Delete`, `Create`, `Update` and `Undo`; ID-7 in `docs/threat-model.md`)

- A retraction lasts 30 days, so a `Create` replayed after that is accepted again. Mastodon's `Tombstone` has no expiry
  (written by `delete.rb`, read by `create.rb:18`, which an `Update` of a status Mastodon does not hold reaches through
  `Create#perform`, `update.rb:39`) and is cleared when the account's keys all change (`process_account_service.rb`).
  Permanent tombstones, the wildcard ones included, would grow without bound.
- An `Undo` that arrives before its `Like`, `Announce`, `Follow` or `Block` is kept 30 days too, so the late activity
  is ignored here. Mastodon remembers such an `Undo` for 6 hours (`delete_later!`, `activity.rb:102-104`;
  `undo.rb:28,79,99,112,124`) and applies the activity when it arrives after them. A late `Block` changes nothing
  here, where Mastodon, even within the 6 hours, still ends the follows between the two accounts and rejects a pending
  request before it consults that record (`block.rb:14-18`). The retraction's one lifetime keeps
  an undone activity from coming back (ID-7). Accepted, 2026-11-29.
- A `Delete` of an object Kopje does not hold is recorded for its sender only. In Mastodon, which checks only that the
  object's host is the sender's (`delete.rb`), another actor's `Delete` leaves a `Tombstone` that also blocks the
  author's later `Create`.
- An `Update` replaces the content only when its `updated` is newer than the stored version (the last accepted
  `updated`, else `edited_at`, else `published`); one whose version is equal, or missing for a status never edited,
  still refreshes the poll and the quote policy, records a changed stamp of the same remote quoted status (not for an
  accepted self-quote) and verifies that quote again (Mastodon's counterpart is `handle_implicit_update!`); one
  missing for an edited status changes nothing, as in Mastodon (`process_status_update_service.rb:32-34`). Mastodon
  takes any `Update` naming an `updated` as an explicit
  edit of a status it holds without `edited_at` (`:30`; a `Create` stores none when `updated` is missing or equals
  `published`, `create.rb:112`), where Kopje takes one equal to the stored version (that `published`) as the implicit
  update and changes nothing for an earlier one. So such an equal `Update` with `sensitive: ""` refreshes the poll, the
  quote, the quote policy and the untrusted counts here, where Mastodon's `NOT NULL` refuses the whole `Update`; with
  any other `sensitive` Mastodon applies its content, which Kopje leaves. Mastodon moves `edited_at` only on a
  significant edit (`process_status_update_service.rb`), so after a newer metadata-only `Update` it applies an older
  content `Update`: an author editing A, then B, then A again, whose final A arrives before B, ends at B there.
  Mastodon's behaviour is an ordering bug. A tag-only `Update` is such a metadata-only one: it replaces the post's
  collection tags and moves the stored version, so a replayed `Update` of that version naming other collections, or
  an older one arriving after it, changes no tag, where Mastodon, whose `edited_at` the tag-only `Update` did not move,
  replaces them again.
- A remote status's `favourites_count` and `reblogs_count` are, as in Mastodon, the untrusted counts its server gives
  as `likes.totalItems` and `shares.totalItems`, read as Mastodon stores them (an object's `totalItems`, cast and
  clamped to 0 to 100,000,000, on a `Create` and on every `Update`, a refetch and a poll's refresh included; `""`
  clears one, and a missing or null one keeps it), and moved with each favourite and boost Kopje stores of the status
  (`status.rb:324-341`); without one, the favourites and boosts Kopje stores of it. Kopje moves an untrusted count by
  how far the status's own count moves when it is counted again, where Mastodon adds or takes one for each favourite
  or boost; the two differ only where the own count was stale, which Kopje corrects at that count. An own count an
  import stored as text moves it by nothing. A status stored before migration `0114_untrusted_counts`, or carried over
  by the cutover, has none until its server's next `Update` of it or a refetch. A `totalItems` written as a JSON
  integer too large for a double (past about 1.8e308) is read as no count, clearing a stored one, where Mastodon reads
  the exact integer and clamps it to 100,000,000, or 0 when negative: `JSON.parse` gives an infinity, which Kopje reads
  as it reads a number with an exponent past that range (`1e400`), no count in both. Accepted, 2026-11-17.
- The answer to `POST /api/v1/statuses/:id/unfavourite` and `/unreblog` of a remote status with an untrusted count
  shows its `favourites_count` and `reblogs_count` after the change, as a read afterwards does. Mastodon's answer shows
  the untrusted count before it: its serializer prefers that count over the one the controller hands it
  (`status_serializer.rb:95-101`), and the count moves only in the later `UnfavouriteWorker` or `RemovalWorker`.
  Accepted, 2026-11-18.
- A status Kopje fetches again that it stores (search, `/authorize_interaction`, a pin sync, a replies walk, its root
  included) is applied as its author's `Update`, as `FetchRemoteStatusService` turns a stored status's `Create` into an
  `Update` (`fetch_remote_status_service.rb:48`). A pin sync fetches every status its account lists on its origin and
  applies only the account's own, as Mastodon's `expected_actor_uri`. A status fetched because it was not stored (a
  boost's original, a quoted status, an `Add`, a quote request's instrument) that a delivery stored before the fetch
  completed keeps the stored version; Mastodon applies the fetched one.
- A public or unlisted status stored under the URI a pin sync or a replies walk (not its root, whose body Mastodon hands
  to `FetchReplyWorker`) fetches is removed when that URI answers 404 without a redirect, as Mastodon's `fetch_status`
  (`fetch_remote_status_service.rb:86-98`); no retraction is recorded, as Mastodon keeps no tombstone, so a later
  `Create` of it is stored again. A 410, a redirected 404 and a private status's 404 remove nothing; search removes
  nothing (`resolve_url_service.rb:38-61`). Kopje's removal runs in its job's batches after the status is hidden, where
  Mastodon's `RemoveStatusService` deletes the row at once: an `Update` that arrives in between applies to the hidden
  row and goes with it, where Mastodon's would create the status again if it is recent.
- An `Update` whose `updated` is more than five minutes ahead of the Worker's clock when the delivery is processed (on
  replay, the replay's time) is ignored (`src/domain/remote-statuses.ts`); Mastodon has no such check. Mastodon stores
  a significant edit's future `edited_at` and then refuses the author's later edits dated before it
  (`process_status_update_service.rb:28,443-445`); the five minutes bound that window here. The ignored delivery is
  answered 202, which Mastodon's delivery worker takes as delivered. Accepted, 2026-11-14.
- Kopje reads `atomUri` only as an http(s) URI. An OStatus-era `tag:` identity, which Mastodon gave statuses before
  ActivityPub (`OStatus::TagManager`, `app/lib/ostatus/tag_manager.rb:22`) and which a cutover may keep as a stored
  status's uri, is ignored, so an activity naming such a status only by it matches nothing; no Mastodon writes a new
  one. A quote naming a status Kopje knows only under a differing `atomUri` is not linked to it: the quote is linked by
  the URI it names (VIS-28), as Mastodon names any quoted status by its URI.
- An `Undo` (Mastodon's `ActivityPub::Activity::Undo`) differs from Mastodon's where it ends what the sender holds: one
  given without a type that names a favourite's tracked `Like` by its id ends it, as a typed one does, where Mastodon's
  reference (`handle_reference`) seeks no favourite (`try_undo_like`), so the unfavourites and unreactions Akkoma sends
  so end nothing there; a typed `Undo` of a `Like` under an id the favourite does not track keeps it while another
  tracked id is outstanding (each reaction is counted), where Mastodon ends the sender's favourite of the status
  whatever the id; and a typed `Undo` of a `Like` naming a remote status ends the sender's favourite of it that the
  cutover carried over, where Mastodon seeks only a local account's status, as it is the sender's own favourite and the
  sender asked to end it. Kopje also requires what Mastodon's typed `Undo` does not read: the undone activity's id, as
  a string on the sender's origin (each sender checked, Mastodon, Misskey, GoToSocial and Akkoma, embeds one), and,
  where it names an actor, the sender. A reference given as a string is read as one whatever it holds, where Mastodon
  reads its type with Ruby's `String#[]`, so that one whose IRI contains `type` ends nothing there. Accepted,
  2026-11-18.
- An `Undo` of an `Accept` turns a local account's follow back into a request also when the account follows as many
  accounts as its follow limit allows. Mastodon's `revoke_request!` creates the request before it destroys the follow
  (`follow.rb`), so there its follow limit (`FollowLimitValidator`, which `FollowRequest` applies on create) refuses the
  request, the `Undo` fails, and the follow stays accepted; Kopje changes the existing follow, to which no limit
  applies. Accepted, 2026-11-18.

### Quote approvals

(a local account's quote of a remote status; Mastodon's `ActivityPub::Activity::Accept`; VIS-28 in
`docs/threat-model.md`)

- A Mastodon author may revoke a local account's quote while it is still pending there, which sends the stamp's
  `Delete` (`revoke_quote_service.rb:42` in v4.7.5), and their server then accepts the quote's first `QuoteRequest`
  under that same stamp (`quote_request.rb:31-32` accepts a quote in any state). When the `Delete` reaches Kopje first,
  Kopje records the stamp as retracted and refuses an `Accept` naming it while the retraction lasts (30 days, ID-7), so
  it keeps the quote pending while the quoted server holds it accepted and serves its stamp; a Mastodon quoter applies
  that `Accept` (`accept.rb:49` checks no retraction). No quote held the stamp, so nothing records it as revoked for
  good: an `Accept` that arrives after the retraction expires applies, as in Mastodon. The refusal keeps a forged or
  replayed `Accept` naming a retracted stamp from taking effect while the retraction lasts. Accepted, 2026-11-11.
- An `Accept` whose `result` is longer than 4,096 bytes (`ACTIVITY_ID_LIMIT`) is ignored, and the quote stays pending;
  Mastodon stores any. Every later Note of the quoting status carries the stamp, which would carry its activities
  toward the bound inboxes accept (RES-3). Accepted, 2026-11-30.

### Inbound Follow and Block ids

(Mastodon's `ActivityPub::Activity::Follow` and `ActivityPub::Activity::Block`; ID-7 and RES-2 in
[threat-model.md](threat-model.md))

- An inbound `Follow` or `Block` whose id is longer than 4,096 JSON-escaped UTF-8 bytes (`ACTIVITY_ID_LIMIT`) is
  ignored: no follow, request, block, answer or retraction is recorded, and a `Block` ends no follow. Mastodon stores
  any length (`follow.rb:14, 26, 31`; `block.rb:10, 20`). Kopje stores the id, names it in its answers and records it
  as retracted (ID-7). The ids Mastodon and Misskey generate are far shorter. Accepted, 2026-12-03.

### Quote verification

(a received quote and its stamp; Mastodon's `ActivityPub::VerifyQuoteService` and `ProcessStatusUpdateService`; VIS-28
in [threat-model.md](threat-model.md))

- Kopje verifies a quote in job rounds after the status or its `Update` is stored, not inline, so the notifications of
  a verification Mastodon would broadcast (a same-version `Update`'s, a retried one's) come at the round's decision,
  within minutes of the activity. Accepted, 2026-11-16.
- An `Update` naming the same stamp does not verify a rejected or revoked quote again; Mastodon fetches the stamp, which
  a Mastodon server answers 404 once it has rejected or revoked the quote (`quote_authorizations_controller.rb:23-28`),
  and a revoked stamp never accepts a quote in Kopje (VIS-28). Accepted, 2026-11-16.
- An accepted quote whose stamp, fetched again, no longer names it is revoked; Mastodon keeps it accepted
  (`verify_quote_service.rb:23-24`, `:32`). A stamp that no longer proves the approval does not keep it. Accepted,
  2026-11-16.
- A rejected or revoked quote that an `Update` gives another stamp is pending until its round decides; Mastodon keeps
  it rejected or revoked meanwhile, and broadcasts only if the stamp accepts it, where Kopje's round also notifies when
  it rejects the quote again. Accepted, 2026-11-16.
- An accepted self-quote (the quoting status's author is the quoted one) keeps its state whatever stamp an `Update`
  names, and Kopje never fetches its stamp. Mastodon 4.7.5 fetches it (`fast_track_approval!` answers false after
  accepting, `verify_quote_service.rb:40-51`), revokes the quote when the stamp answers 404, and resets it when a
  verified stamp changes. A self-quote needs no approval (FEP-044f, and Mastodon's own comment at `:43`). Accepted,
  2026-11-16.
- A status that arrives again (an `Update`, a boost, a delivered `Create`) while its quote's verification is in flight,
  or waits to retry after a failure that may pass, is answered by that verification, not by a fetch of its own, and
  the wait runs out as it was; Mastodon verifies the quote at each `Update` (`process_status_update_service.rb:60`,
  `:348`) and has no deferred work to interrupt. Kopje's notification of that verification's move follows the first of
  those `Update`s (or the first after a failure that may pass), as Mastodon's first verification is the one that
  moves the state. When the stamp's answer changes between them, Mastodon notifies once more or once less: a stamp gone
  after a same-version `Update` and before a significant newer one is notified once by Mastodon (the edit) and twice
  by Kopje (the edit and the decision); gone after a significant newer `Update` and before a same-version one, twice by
  Mastodon and once by Kopje (the edit). Accepted, 2026-11-16.
- When a remote post that quotes a local post with an approval is edited to quote another post, Kopje retires the
  approval (it never verifies again) but sends no `Delete` of it, where Mastodon 4.7.5 sends one to the servers both
  posts reach (`RevokeQuoteService`, run by `ProcessStatusUpdateService#update_quote!`,
  `process_status_update_service.rb:362`). Neither Mastodon nor Kopje edits a quote's target, and servers that receive
  the edit drop the old quote themselves. When software that sends such an edit appears, Kopje sends the `Delete` as
  Mastodon does. Accepted, 2026-11-16.

### Forwarded deletes

(a remote author's `Delete` of a status that local accounts boosted or quoted; Mastodon's `ActivityPub::Forwarder`,
`app/lib/activitypub/forwarder.rb`, run by `Activity::Delete#delete_status`)

- Kopje forwards only once the author's own proof verifies, an RsaSignature2017 Linked Data Signature or an FEP-8b32
  proof; Mastodon's `forwardable?` checks only that a `signature` is present, so it forwards an unverified LD signature
  and never an FEP-8b32 proof alone.
- The body goes as received, serialized once in the Store (`JSON.stringify`), the same bytes to every inbox (a relayed
  dual-signed Fedify `Delete` without its `signature`, below); Mastodon sends its processed document
  (`JSON.generate(@json)`, compacted JSON-LD after `patch_for_forwarding!`). A status's
  `Delete` whose signature Mastodon drops as unsafe to forward is not forwarded at all, as `forwardable?` needs one
  (`forwarder.rb:10-12`, `delete.rb:51`); only a stamp's `Delete` goes on without it (`delete.rb:61`).
- Each local booster or quoter forwards it to its own reach, signed with its own key: its followers' inboxes (shared,
  else personal) and the inboxes that received its boost or quoting status, or may still (receipts, earlier rows in any
  state). Mastodon signs once, for everyone, with the replied-to local account's key when there is one, else the first
  sharer's (reboosters before quoters), sends to the followers of every local booster and quoter and of the replied-to
  account, less the author's own inbox, and reads no receipts; both leave out the inboxes of a host marked unavailable
  (Kopje writes their rows given up, "Unavailable delivery hosts"). So a server may get one POST per local booster or
  quoter, and the deleting author's server may get it back. Each owner's forward is its own delivery in its own lanes,
  so no server learns of another owner's boost or quote from it (NET-2, VIS-3 in [threat-model.md](threat-model.md)).
  Accepted, 2026-11-29.
- A quote in any state forwards, as in Mastodon (`forwarder.rb:30-32` reads every quote), but a direct or limited
  quoting status forwards only to the inboxes it was delivered to (its receipts), never its author's followers, who
  may not see it, nor an inbox whose delivery of it is still in flight or never succeeded; Mastodon sends a direct
  quote's forward to its quoter's followers.
- A quoting status whose removal has begun (withdrawn) forwards nothing, a reported or preserved one included, which
  Mastodon keeps discarded with its quote and forwards through (`remove_status_service.rb:53`, `:162-164`).
- At most 16 owners forward (the boosters first by account id, then the owners of the quotes read by account id),
  through at most 64 quoting statuses across all owners (the first by status id, one owner may hold them all; a policy
  cap, logged when passed), and nothing is forwarded for a body over 65,536 bytes as serialized or holding a number
  JSON cannot carry; Mastodon has no such caps. The caps bound the owners, references and body bytes one inbound
  `Delete` may record (RES-4, RES-6; `MAX_FORWARD_OWNERS` in `src/domain/inbox.ts`). Accepted, 2026-11-29.
- A boost forwards only when it is kept and neither direct nor limited (a converted direct boost is one Kopje kept from
  legacy data; Mastodon's kept scope counts it, and sends to the booster's followers), since its booster's followers
  may not see it. Accepted, 2026-11-29.
- Kopje forwards no reply's `Create` or `Delete` to the followers of the local account it replies to, and no remote
  status's `Update` through local boosts or quotes. Mastodon forwards the first (`forward_for_reply`,
  `activity/create.rb:84,491-495`; its `Forwarder` adds the replied-to account's followers to a `Delete`'s,
  `forwarder.rb:46-62`) and the second (`forward_activity!`, `process_status_update_service.rb:70,473-475`).
  Forwarding these needs an author's proof over any body, and ID-1 admits only the closed `Delete` profiles. So a
  server that holds a status only through a local boost or quote keeps its old text after an edit, and one that
  follows only the replied-to local account never receives the reply: a local Note lists no `replies` to fetch it from
  (`noteOf` in `src/domain/activities.ts`). Accepted, 2026-11-14.
- A status's `Delete` another server relays (its HTTP signer is not its actor) is applied, and forwarded, as the
  author's own only when it carries the author's proof, verified (an RsaSignature2017 signature or an FEP-8b32 proof),
  and only to a public or unlisted original Kopje holds as that author's, on the author's origin (ID-1). Mastodon
  verifies a relayed `Delete`'s RsaSignature2017 signature by its author (4.5's `process_collection_service.rb`
  `verify_account!`, 4.7's `process_activity_service.rb` `actor_from_verified_ld_signature`; a past `expires` does not
  verify) and applies it as the author's own (`activity/delete.rb` `delete_status`) to a status of any
  visibility or a boost, and a relayed `Delete` of the author's account as the account's deletion (`delete_person`);
  it forwards one only for a distributable (public or unlisted) status (`forwarder.rb` `forwardable?`). Its inbox
  answers 202 before processing, and drops a relay whose signature does not verify; Kopje answers such a relay 202
  too, applying nothing. Kopje changes no status for a relay without a proof, nor for a private, direct or limited
  status or a boost. Mastodon also applies, as its author's, a relayed `Delete` of an actor and a relay of another type
  whose signature verifies (a reply to one of its accounts forwarded as `Create`, `create.rb` `forward_for_reply`; an
  edit forwarded as `Update`, `process_status_update_service.rb` `forward_activity!`); Kopje applies none of them: once
  the relaying server owns its HTTP signature's key, such a relay is answered 202 and dropped, logged, and a signer
  that does not own its key is answered 401.
- An author's proof on a `Delete`, relayed or the author's own, is considered only on a body in one of the sender
  profiles (`PROFILES` in `src/federation/author-proof.ts`; ID-1 in [threat-model.md](threat-model.md) defines them):
  Mastodon's status `Delete` (`DeleteSerializer`, `DeleteNoteSerializer` from 4.6) and stamp `Delete`
  (`DeleteQuoteAuthorizationSerializer`, as 4.5.10 to 4.7 write it), each with the `@context` Mastodon writes and the
  keys its serializer and `LinkedDataSignature#sign!` write (`expires` from 4.7.0, judged at the time the request
  reached the inbox); Kopje's own; Mastodon's and Kopje's status and stamp `Delete` as a Mastodon 4.4 to 5.0 forwards it
  (a stamp's by `Activity::Delete#revoke_quote`, through the local sharers of the quoting status, with no `forwardable?`
  check; a Mastodon before 4.5.10 drops Mastodon's stamp signature, its `full_context` lacking the stamp's terms),
  compacted under its `full_context` (`app/helpers/context_helper.rb`; 5.0 forwards one its author sent it as received,
  and one it received from another server with a verified LD signature compacted without `patch_for_forwarding!`; one
  whose FEP-8b32 proof verifies it forwards as received, less a `signature` that did not verify, which applies only in
  a form below); and a `Delete` Fedify 2.4.5 or 2.4.6 signs with an FEP-8b32 proof (`eddsa-jcs-2022`, without
  `expires`), its object an IRI or the Tombstone Fedify embeds, alone or followed by the RsaSignature2017 Fedify's
  `sendActivity` adds for a sender with an RSA key (below). Mastodon verifies a signature whatever the body's context
  and keys, refusing only JSON-LD features it does not support and, from 4.7.7, an ambiguous structure or a
  body its safe RDF canonicalization refuses, such as one with a key left undefined
  (`app/lib/activitypub/linked_data_signature.rb:12-34` at v4.7.7; `app/helpers/json_ld_helper.rb`
  `unsupported_jsonld_features?`, `ambiguous_jsonld_structure?`, `canonicalize`). So a relayed `Delete` from Misskey,
  or forwarded by a Mastodon whose `full_context`
  holds a named context, term or definition outside 4.4 to 5.0, is dropped with 202, as Mastodon drops one whose
  signature does not verify, and an author's own `Delete` in such a form applies but is not forwarded. Adding a profile
  is a change of its own. Accepted, 2026-11-13. Mastodon 4.7 also verifies an `mldsa44-jcs-2024` proof and a proof with
  `expires`, judged at receipt (`object_integrity_proof.rb:7`, `:19`). Kopje answers either as a proof that does not
  verify: no sender of a profile writes them, its verifier (Fedify 2.4.5) does not include the ML-DSA-44 suite although
  the runtime could verify it, and it judges `expires` at its own clock. Accepted, 2026-11-15.
- A `Delete` Fedify signs with both an FEP-8b32 proof and an LD signature is proven by its proof alone, verified over
  the body without `signature`, as Mastodon 5.0 does (`process_activity_service.rb:114`): its signature is only matched
  to the shape Fedify writes and is never verified, nor its `creator` compared with the actor. Relayed, Kopje forwards
  it without `signature`, which the proof does not cover and the relaying server could have altered, as Mastodon 5.0
  forwards a relay whose LD signature fails and whose proof verifies (`:54-59,66-72`); the author's own goes as
  received, `signature` included, as 5.0 forwards an author's own `Delete` (`:73-74`). A Mastodon 4.6 receiver applies
  neither onward form: it has no FEP-8b32 verifier, and its LD signature check refuses the body's `data-integrity/v1`
  proof as an unsupported JSON-LD feature, so it could not verify the body with `signature` intact either; 4.7 and 5.0
  receivers verify the proof over the body without `signature`. Accepted, 2026-12-06.
- An author's own stamp `Delete` (its `QuoteAuthorization` embedded) in a forwarded `@context` that leaves
  `interactingObject` undefined revokes the local quote and sends its `Update` without the stamp, but forwards no
  `Delete`, since it is not proven (`leavesKeyUndefined`, `revokeLocalStamp` in `src/domain/quotes.ts`). Mastodon
  4.7.7 forwards it with its signature removed, which its compaction leaves unsafe to forward
  (`process_activity_service.rb:64-76`, `activity/delete.rb:57-65` at v4.7.7). The reviewed Mastodon serializers
  define `interactingObject` from 4.5.10 (`context_helper.rb` `quote_authorizations`), as do the bodies of the three
  sender versions captured in `test/fixtures/ld-signed/`. Kopje forwards only a proven `Delete`. Accepted, 2026-12-06.
- The local boosts still get their `Undo(Announce)`, after the forwarded `Delete` in each lane; Mastodon's
  `RemoveStatusService` sends none for them.

### Relayed activities

(an activity whose HTTP signer is not its actor; ID-1 in [threat-model.md](threat-model.md))

- Of the activities another server relays, Kopje applies only a status's or a stamp's `Delete` that carries its author's
  proof (Forwarded deletes, above), and a stamp's `Delete` without one only as a reason to verify the quote naming it
  again, which Mastodon drops; any other changes nothing, answered 202 and dropped once the relaying server owns its
  key, and 401 when it does not. Mastodon applies a relayed activity of any type whose RsaSignature2017 signature by its
  actor verifies (`ActivityPub::ProcessActivityService`; before 4.7, `ProcessCollectionService#verify_account!`), and
  from 4.7.0 one whose FEP-8b32 proof by its actor verifies (`process_activity_service.rb:42-75`). An inbound activity
  acts only for its signer, and Kopje weighs an author's proof only on a body it has a profile for
  (`src/federation/author-proof.ts`). Accepted, 2026-11-15.

### Deletes of local statuses

(`DELETE /api/v1/statuses/:id`; Mastodon's `RemoveStatusService` and `ActivityPub::DeleteSerializer`; VIS-3 in
`docs/threat-model.md`)

The `Delete` of a public or unlisted status is LD-signed (RsaSignature2017) by its author and addressed to Public
alone, as Mastodon signs it (`always_sign`, `Status#sign?`) and addresses it; its context defines `atomUri`, so a
Mastodon booster or quoter keeps the signature when it forwards it (`safe_for_forwarding?`).

- The `Delete` of a private, direct or limited status is unsigned, as in Mastodon, but addressed as the status was:
  a private one `to` its author's followers with its named mentions in `cc`, a direct or limited one `to` its named
  mentions with no `cc`; Mastodon's `DeleteSerializer` addresses every `Delete` to Public. A receiver applies either by
  its object. Accepted, 2026-11-13.
- When the author's key cannot sign the `Delete` (no key, it does not unwrap, or signing fails), the DELETE answers
  503 and nothing changes: the status stays, so a later DELETE can send a proven `Delete`. Mastodon removes the status
  in the request and signs in its job, which raises and is retried. Accepted, 2026-11-13.
- An imported public or unlisted status whose uri or author's actor id can never be signed (not an http or https URL
  in the spelling URL serializing gives it, with no fragment, nor an absolute IRI to jsonld) is deleted with its
  `Delete` unsigned and addressed as the status was, and the reason is logged (`kopje.delivery.delete_unsigned`);
  Mastodon's ids are always its own URLs. Accepted, 2026-11-13.
- The `Undo(Announce)` of a public or unlisted boost is unsigned; Mastodon signs it through the same path. Mastodon
  forwards no `Undo`: it forwards only a `Delete`, a reply's `Create` and an `Update` (`activity/delete.rb:51,61`,
  `activity/create.rb:491-495`, `process_status_update_service.rb:473-475`). Accepted, 2026-11-13.
- The signed body goes unchanged to every target, a silent recipient's own copy included, and an inbox that is a
  target of the neutral copy and of one or more personal copies gets the same bytes once for each; Mastodon delivers
  one copy per inbox. Each is applied once. Accepted, 2026-11-13.

### Outboxes

(`/ap/users/:username/outbox` and the instance actor's `/actor/outbox`; Mastodon's `ActivityPub::OutboxesController`,
which serves the instance actor's for `Account.representative`, empty)

- Pages are linked by `cursor`, the first as `?cursor=first`; Mastodon's by `page=true` with `max_id` or `min_id`. The
  collection has no `last` and a page no `prev`.
- A page that lists nothing has no `orderedItems`; Mastodon's has `[]`.
- A request whose `Accept` prefers HTML or names no JSON type answers 406; Mastodon serves the collection whatever the
  `Accept`.
- No `Cache-Control` is sent; Mastodon lets the collection be cached for three minutes and a page for one.
- A page lists the same public and unlisted statuses to every reader, signed or not (`getOutbox` in
  `src/domain/local-notes.ts`; VIS-4, [visibility.md](visibility.md) R4). Mastodon 4.7.5 reads a page through
  `AccountStatusesFilter` for the signer (`outboxes_controller.rb:56-65`): it also lists private statuses to a signed
  follower and statuses that mention the signer, and nothing to a signer the account blocks, who here reads what an
  anonymous fetch reads (`account_statuses_filter.rb:34-59,123-125`). Kopje serves no status to a fetching remote
  account as a viewer, so no page depends on who signs. Accepted, 2026-11-29.

### Notifications

(every notification type; R15 in [visibility.md](visibility.md))

- Kopje writes, lists and pushes no notification of any type from an account that blocks its recipient (`shownSql` in
  `src/domain/audience.ts`). Mastodon's `NotifyService::DropCondition#drop?` checks the direct block only in the
  recipient's direction (`notify_service.rb:114`). An account that blocks the viewer hides everything of
  itself from them (VIS-1 in [threat-model.md](threat-model.md); R15). Accepted, 2026-11-29.

### Accepted follow requests

(`POST /api/v1/follow_requests/:id/authorize`, the unlock of an account, and a remote `Accept` of a local account's
`Follow`)

The follow takes the acceptance as its time, as the `Follow` Mastodon creates then (`follow_request.rb:33-45`).

- An accepted request keeps its request's place among the account's follows, ordered by id: in
  `GET /api/v1/accounts/:id/followers` and `/following`, the public follow lists, the ActivityPub `followers` and
  `following` collections, and the newest accepted follows `GET /api/v2/suggestions` reads. Mastodon creates a new
  `Follow` with a new id, so it sorts as the newest. Kopje keeps the request's row, since a new one would end what the
  row's deletion ends (the follower's list membership and endorsement, and the handshake replays of the pair) and move
  the page cursors past it. Accepted, 2026-11-30.

### Follow requests from an account that blocks the local one

(`/api/v1/follow_requests`; the request an inbound `Block` keeps, or a `Follow` that arrives after its sender's `Block`)

The request is kept, listed, and may be authorized or rejected, as in Mastodon.

- No notification of the request is shown while its sender blocks the account (Notifications, above): the kept
  request's `follow_request` notification is hidden and a later `Follow` writes none, and authorizing such a request
  writes no `follow` either, where Mastodon's controller queues one (`follow_requests_controller.rb:16`). Accepted,
  2026-11-29.

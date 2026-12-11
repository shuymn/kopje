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
  - Clients switch on by them profile editing through `/api/v1/profile` (the official apps from 8, Tuba's display
    settings from 11); at 10 they list any account's collections (a remote account's read from its server), open them
    and let a member revoke its item; at 12 the official iOS app offers a home filter menu, which sends
    `exclude_replies`, `exclude_reblogs` and `exclude_quotes`. No other client surveyed (the official Android app, Ice
    Cubes, Phanpy, Tusky, Elk) switches anything on at 12; Ivory is closed source.
- **Streaming.** Kopje serves the streaming API of the reference release over WebSocket only (MD-8), with bounds on the
  subscriptions a socket and an account hold, past which a subscription is refused (`src/stream-hub.ts`; DATA-5, VIS-26,
  RES-6, RES-7). Accepted, 2026-11-15, and at 254 KiB, 2026-11-17.
  - An event whose payload, as the streaming API encodes it, passes 254 KiB (`STREAM_LIMITS.payloadBytes`) is not sent
    (RES-6) and is logged (`kopje.stream.payload-skipped`); Mastodon sends every event. The next REST read shows what it
    carried.
  - A media description's character takes 1 to 4 bytes of the payload, 4 past U+FFFF and for `"` and `\`, 7 for a
    control character written `\u00XX` and 3 for a tab, newline, carriage return, backspace or form feed; formatted text
    grows (a link is written twice). Posts with long descriptions or many long links, a status near its stored bounds
    (a remote status, or content filled by mentions), a moderation warning whose account is at its limits, and an
    announcement near its derived maximum (498,046) are skipped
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
  - Clients reconnect (masto.js 7.12 after 1 s). Mastodon's web client (`@gamestdio/websocket` 0.3.2) waits
    `floor(random × 2^n × 100)` ms after the nth close in the page's life, a count no successful open resets (a median
    of 13.65 minutes at the 14th), meanwhile polling home and notifications every 20 to 40 s. Until reloaded it keeps
    showing what was edited or deleted while it was away (or in the event that closed it); it refetches only home,
    local, federated and lists on reconnect, so hashtag and direct columns miss what passed until reloaded.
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
    4.7.5's 400 for a missing `keys` or object and 422 for an invalid date, for `interactions` (no daily count survives
    an undo), `tag_accounts`, `tag_uses` and `tag_servers` (a hashtag's API id names no stored row) and
    `instance_statuses` (Kopje keeps no count of a server's statuses, and a walk capped at `MEASURE_ROWS` cannot count a
    busy server's). Accepted, 2026-10-22; the reasons of the hashtag keys and `instance_statuses`, 2026-11-29.
  - Silencing and memorializing are not built, reopened when an operator needs a temporary restriction; `silence`
    answers 422 (why: Admin account actions, below). Moderation that severs relationships writes no
    `severed_relationships` notification (why: Remote suspension, below). So an Account's `limited` and `memorial` and a
    notification's `event` are never sent. Accepted, 2026-11-15.
- **MD-3: Features Kopje does not offer answer as Mastodon with the feature off.** Kopje has no donation campaign
  setting, so `GET /api/v1/donation_campaigns` answers 204 to a signed-in user, and no mailer, so `POST
  /api/v1/accounts/:account_id/email_subscriptions` answers 404 (`Record not found` for an id that names no local
  account, an empty body otherwise) and Account has no `email_subscriptions`. Accepted, 2026-11-15; the reasons,
  2026-11-29.
- **MD-4: Announcements differ in what they embed and when they change.**
  - `statuses` is always `[]`: Mastodon embeds the statuses the text links, each up to a whole quote, unpaged; the links
    stay in `content`. An unpaged list of whole statuses would be a collection with no bound (RES-3). Accepted,
    2026-10-20; the reason, 2026-11-29.
  - At most 16 mentions (of available accounts, among the first 64 references, resolved when read as Mastodon's
    `Announcement#mentions` does) and 16 hashtags are listed, while `content` links every hashtag (unless it is shown
    escaped, below); Mastodon lists every one (`announcement.rb:62-78`). The caps keep an announcement within the answer
    bounds (RES-3). Accepted, 2026-10-20; the reason, 2026-11-29.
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
    accepted risk there. At most 100 hashtags a post and 8,000 in all are read. The next round excludes deleted posts
    and unavailable authors; status lists apply R41 on every read.
  - A link counts the window's public originals with a public card and their public boosts (at most 4,000, 100 a post);
    boosts of older posts are not counted. A link's `history` counts at most 200 posts and 200 boosts, so it may
    undercount.
  - At most 200 allowed hashtags, posts and links are listed, with 50 of each not allowed kept for review (unreviewed
    before rejected), and 3 posts per author; an offset of 200 or more answers `[]`. A hashtag whose stored name is not
    normalized (an imported one) never trends. Reviews are the Access admin's, take effect at once and send no e-mail.
    While trends are off, public lists are empty and the next round clears stored trends, where Mastodon clears nothing.
    `limit=0` answers `[]` without a Link, and a page cut by its byte budget continues after its last post.
  - Posts and links are ordered by the `Accept-Language` language among ISO 639-1 codes alone (no user locale, chosen
    languages or `lang`), and by `en` when the header names none, since the instance's language is the web UI's
    (`languages`: Instance and apps, below); Mastodon falls back to the operator's `DEFAULT_LOCALE`
    (`localized.rb:10-21`, `config/initializers/i18n.rb:104-108`).
  - A link is its card's URL after redirects: no canonical URL is read, because a page's claim of its URL is unverified,
    and on Mastodon a page can take another page of its host's card by naming it (`link_details_extractor.rb:183-185`,
    `fetch_link_card_service.rb:160`); URLs that differ only in tracking parameters are separate links. Accepted,
    2026-11-14. A link trends while one of its 8 newest public cards is appropriate for trends (Mastodon's
    `PreviewCard#appropriate_for_trends?`, with a stored image). A card with no stored final URL (one fetched before
    Kopje stored final URLs, or whose final URL the stored URL rule refuses) never trends, and a link none of whose
    cards presents as text is not listed.
  - A link's review is its own, else that of the longest reviewed suffix of its domain of two labels or more; Mastodon
    takes the longest stored publisher row, reviewed or not (`preview_card_provider.rb:38-40`, `trends/links.rb:81-85`),
    so an unreviewed subdomain hides its parent's approval there.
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
  of text, past which it answers 413 (a form whose parameter shapes conflict answers 400 first), where Mastodon takes
  one under 8 MB. A multipart body may be 17,858,560 bytes; a form's text and the query share the 1 MiB, and a JSON body
  has its own.
- Mastodon refuses an image past 33,177,600 pixels, and a GIF past 921,600, for profile images, card images, custom
  emoji and media alike (`attachmentable.rb:8-9,52-63`); the other sections compare Kopje's pixel limits with these
  figures. A profile image past 33,177,600 pixels answers 422 here, an error of `avatar` or `header`, where Mastodon
  keeps the account unchanged and answers 200 (`update_account_service.rb:18-21`). A separate limit for a GIF is not
  built, so Kopje takes a GIF between the two figures that Mastodon refuses, under the 8 MB every profile image has;
  reopened when such GIFs are seen to fail in Cloudflare Images.
- An avatar is cropped to 400×400 around its centre and a smaller one enlarged, a GIF too, where Mastodon's GIF path
  never enlarges (a 600×300 GIF is 200×200 there). A header past 750,000 pixels is scaled down into Mastodon's box, up
  to a pixel of rounding. Every image keeps within 3,840 px on its long edge, which Mastodon's box does not (8000×50 is
  3840×24 here): the edge all local images share, chosen for now and reopened when a long, thin header is reported
  shrunk.
- An uploaded animated header's `header_static` is a still of at most 640 px on the long edge, where Mastodon's is the
  GIF's own size, and only for a GIF; an animated avatar's `avatar_static` is a 400×400 still, as Mastodon's. An image
  uploaded before stills were made keeps both equal to the image until it is replaced or `kopje-admin media-rebuild`
  makes its still.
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
- An unknown `source[privacy]`, `source[quote_policy]` or `source[language]` is refused with 422 (an error of `privacy`,
  `quote_policy` or `language`, after the account's own) and nothing is saved; Mastodon saves the account's other
  changes and answers 500. Accepted, 2026-11-16.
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
  new copy. The window ends once a new copy is kept, and nothing a peer or user sees is lost. Accepted, 2026-11-28.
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
  round. A suspension drops a pending check; a request already under way may still be sent and records nothing.
- A value is checked only when it is printable ASCII of at most 255 bytes, `https` with no userinfo on the default port,
  a host of lowercase letter, digit, `_` and `-` labels, and a path with no `%` and no dot segment; Mastodon's
  `verifiable?` accepts more (`test/field-verification.test.ts` lists it). Literal IPs, local and single-label names,
  and hosts the domain policy refuses are never contacted. Redirects and the HEAD probe of the first rel=me use the
  default port only.
- The page is read through the web-page sink (NET-3), whose rules field verification and link previews share: at most 3
  redirects within 10 seconds in all, where Mastodon gives each response 30 seconds (`request.rb:15,86`); only a 200
  HTML page whose Content-Encoding is absent, `identity`, `gzip` or `br`, its first 1 MiB after decoding (Mastodon reads
  to the end of the chunk that crosses 1 MiB; `src/platform/html-charset.ts`).
- A rel=me after markup the scanner does not follow (`src/platform/html-scan.ts` states the rules) is not found, so such
  a page does not verify where Mastodon's does, and only the first 32 rel=me elements are compared
  (`SCAN_LIMITS.relMe`), where Mastodon compares every one (`verify_link_service.rb:29-31`). The scan's caps bound what
  a page costs to read (RES-2).
- The first rel=me can still verify the page by redirecting to the link back, but is not HEADed when its href is
  relative or passes 2,048 characters, or when a rel=me came after a `<table>` start tag, where a link misplaced in the
  table can come first in Mastodon's reading.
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
  username alone or with the instance's domain (in any ASCII case, with one trailing `/`); another spelling of the
  instance (Unicode, a port, an alias domain) names no account, where Mastodon's WebFinger lookup may resolve it.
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
  another scheme or the instance's own; anchors inside the elements the sanitizer drops whole are not seen. Mastodon
  reads every anchor (`fetch_link_card_service.rb:79-106`); the 16 bound what a capture keeps (`CARD_CANDIDATES`). A
  local status's link is the first `http(s)` link of its text that is not the instance's.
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
  Accepted, 2026-11-29. A fetch that never finished is retried once, then dropped.
- Pages are read through the web-page sink (its rules: Profile credentials, above) with `Accept-Language: en, *;q=0.5`,
  where Mastodon sends its configured default locale (`fetch_link_card_service.rb:48-55`): English is Kopje's only
  interface language and the one its instance `languages` lists (`src/mastodon/instance.ts`), so the header is what a
  Mastodon whose default locale is `en` sends. A setting for another default locale is not built, reopened when an
  operator wants previews in the instance's own language.
- Mastodon reads `text/html` only (`fetch_link_card_service.rb:48-55`); Kopje also reads `application/xhtml+xml`. A page
  that is not UTF-8 and declares no charset can show a garbled title here, where Mastodon's charset detector guesses it
  (`link_details_extractor.rb:286-306`). The scan keeps at most 128 metas and 4 JSON-LD scripts of 32,768 characters
  each, values of at most 2,048 characters, and the first `<title>` anywhere, where Mastodon reads head's. No canonical
  URL is read (MD-5).
- oEmbed is tried before OpenGraph, as in Mastodon, in at most two GET chains a claim: a page then the endpoint it
  declares, or a host's cached endpoint then the page for OpenGraph only. Kopje fetches no further endpoint after a
  cached one fails, where Mastodon fetches it again; a card from a cached endpoint is kept without fetching the page,
  where Mastodon's failed page fetch throws that result away.
- Discovery reads JSON endpoints only (no XML) among the page's first 64 `<link>` elements; an `http` endpoint is
  upgraded to `https` as Mastodon does, and one with another scheme, a port, an IP literal or a local name is not tried,
  where Mastodon tries it. An answer is read whole within 64 KiB (Mastodon: 1 MiB; a longer one is no card), 10,000
  values and 32 levels (past them, OpenGraph), by JavaScript's `JSON.parse`, so a `version` of `1` passes as `1.0`. The
  User-Agent is the cards' own, with " Bot".
- The oEmbed endpoint cache holds at most 2,048 hosts (a new host past them is not cached), each for 24 hours from when
  the page declared it; a failed cached endpoint does not renew it.
- An oEmbed `type` that is blank to Rails, or a non-string or blank `title`, falls back to OpenGraph
  (`fetch_oembed_service.rb:102-104`), and any other `type` that is not a string is no card, where Mastodon reads the
  integers 0 to 3 as types (`preview_card.rb:57`) and saves some blank-titled cards
  (`fetch_link_card_service.rb:120-149`). A `twitter:player` page with a blank title is no card, where Mastodon saves
  one with its html. A non-string `author_name` or `provider_name` is `''`, where Rails casts it.
- `width` and `height` are a JSON integer or a string of one to five digits within 0 to 65,535, else 0, where Rails
  casts more forms and stores larger values, failing the job only past its 4-byte columns (`db/schema.rb`,
  `preview_cards`).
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
  for a GIF (Mastodon's figures: Profile credentials, above), within 65,535 pixels on each edge of its output, and
  re-encoded by Images to a still WebP without metadata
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
  raises, and named references are read by the HTML5 table.
- The texts are cut to Kopje's own bounds, where Mastodon bounds only the url: a title of 512 JSON-escaped UTF-8 bytes,
  a description of 1,024, an author or provider name of 512 and `image_description` of 256
  (`CARD_IMAGE_DESCRIPTION_JSON_BYTES`), and an author or provider URL that is not an absolute `http(s)` URL within
  1,024 bytes is `''`, where Mastodon stores a JSON-LD author `url` as written
  (`link_details_extractor.rb:69-71,199-201`). The bounds keep a status with its card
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
- A local account converted at the cutover may hold a route username, 1 to 255 of `A-Z a-z 0-9 . _ ~ -` (not `.` or
  `..`), such as `a.b`, `-a` or `a~b`, where Mastodon's local usernames are `[a-z0-9_]` and at most 30 characters
  (`account.rb:86,138`, v5.0.0). Its actor, collections, pins and profile page are served and its links name it whole;
  other places that find an account by its username keep their own rules, so account lookup by handle, for one,
  resolves no handle for `-a` or `a~b` (threat model ID-5).
- An account whose handle another account has taken (stored username `! <id>`, as Mastodon's `invalidate_username!`
  writes it) shows `invalid_handle`, its id as `username` and `<id>@handle.invalid` as `acct`, as Mastodon 4.7 does, and
  lookup finds it by that placeholder only; Mastodon's lookup also matches the stored username
  (`finder_concern.rb:27-35`). A search with `resolve=true` of the placeholder answers as without `resolve`, where
  Mastodon's `ResolveAccountService` answers the account (`resolve_account_service.rb:31-34`), and its featured
  hashtags' URLs name it by the placeholder, where Mastodon's name its stored username.
- A remote account's handle is its actor's `webfinger` (FEP-2c59), else its `preferredUsername` at its host, once
  WebFinger confirms it, as Mastodon 4.7's `ProcessAccountService#check_webfinger!` does (NET-4). Where Mastodon drops a
  document whose new handle it cannot confirm, Kopje keeps the stored handle and stores the rest, as Mastodon's key-only
  refresh does (`process_account_service.rb:49-51`), so an unconfirmed rename never blocks a key rotation.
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
  on which Mastodon fails, is read as its first value or `id`, and a relative, empty, non-http or malformed value, or
  the actor's own id, names none. The value is looked up as the URL parser normalizes it (scheme and host lowercased),
  where Mastodon looks up the spelling given, and a local account is named by its actor id only, where Mastodon
  recognizes its routes. A move stored by an earlier release is recomputed only when the account's document is next
  stored. Accepted, 2026-11-28.
- A `movedTo` naming an unknown account is resolved one hop later by the account's background collection sync
  (`src/federation/collections.ts`), where Mastodon fetches it while processing the account
  (`process_account_service.rb:516-519`): until then `moved` is absent. Only an `https:` id on a public host, with no
  fragment and not on this instance, is fetched, signed as the instance actor, without redirects, and taken only when
  its `id` matches exactly (`json_ld_helper.rb:242-252`), it names no `movedTo` of its own
  (`fetch_remote_actor_service.rb:33`) and WebFinger confirms its handle. A destination that cannot be fetched for now
  is retried until the read is given up; one refused or gone leaves `moved` absent until the source's document is stored
  again, and an account stored by an earlier release resolves its destination only when its document is next stored. The
  sync's read claims bound the requests one document leads to (RES-6). Accepted, 2026-11-28.
- Mastodon processes an accepted `Move` once per source account for 7 days (`move.rb:38`), Kopje once per activity id
  while its job is kept (30 days), so a replay never moves a follow made after it. Accepted, 2026-10-21.
- Mastodon's refresh on a signature can fetch an actor in a key-only mode that leaves `movedTo` as it was
  (`signature_verification.rb:133-142`, `process_account_service.rb:217,289-293`); Kopje has no key-only refresh, so
  every store sets or clears it. A stored move moves no follower: followers move only on a verified `Move` whose target
  lists the source (ID-4). Accepted, 2026-10-21.
- A local account cannot move away: Kopje sends no `Move` and a local account's aliases cannot be set, so a `Move` to it
  is ignored unless a converted row lists the source (ID-4). Mastodon offers both only on web settings pages
  (`config/routes/settings.rb:64-72`), with no API route a client could call, and Kopje's settings page has neither:
  moving and aliases are not built, reopened when a user needs to move an account to or away from a Kopje instance.
  Accepted, 2026-11-14.
- An account that has moved cannot be followed: the follow API answers 403 `This action is not allowed`, also to change
  an existing follow's options, as Mastodon's `FollowService` does (`follow_service.rb:23-24,57`). A move counts when
  `moved` shows its target. `/authorize_interaction` shows the follow refused, and a follow request held for an account
  that has moved since is not sent while the move lasts. A `Move` whose target has itself moved leaves each follower on
  the source, as Mastodon's `UnfollowFollowWorker` does.
- Lists leave out moved accounts as Mastodon's do. Account search and the link timeline count a move when `moved` shows
  its target; the profile directory leaves out any account whose `moved_to_account_id` is set, as Mastodon's
  `Account.discoverable` does, since only that term can be indexed (migration `0126_directory_unmoved`). The readings
  differ only for an imported row naming no account or a target whose domain passes 253 bytes, neither of which shows
  `moved`. Neither reading counts a move being resolved: the account is listed and shows no `moved` until it settles.
  Accepted, 2026-11-29.
- While an account's move is being resolved, following it answers 503 `Remote data could not be fetched`, also to change
  an existing follow's options, after the 404 of an unavailable account and the 403 of a refused one, and writes
  nothing; `/authorize_interaction` shows the account as still being checked, and a held follow request is not sent;
  Mastodon fetches the destination inline and answers 200 or 403, its 503 with this body being a failed fetch
  (`error_handling.rb:22-24`). Once the move resolves, following answers 403; once it settles with nothing (gone,
  refused, or given up after `MAX_SYNC_ATTEMPTS`), the follow is judged as for any account. A peer that keeps restoring
  an unresolved destination keeps the account in this state.
- A verified `Move` whose target's own move is being resolved moves no follower; the source's move is set and blocks and
  mutes are carried. Mastodon, finding the target's destination gone or moved, moves the followers to the target
  (`move_worker.rb`, `follow_service.rb:18`), where Kopje keeps them on the source.
- A remote actor's document is stored only while the revision read before its fetch holds (ID-1), where Mastodon stores
  whatever it processes last (`process_account_service.rb:95-103`). So an `Update(Person)` or `Move` that raced another
  store answers 503 having written nothing, and a retry is judged afresh; any other activity, a stale-author refresh and
  a search resolution use the stored account.
- An `Update(Person)` applies the embedded actor's profile, handle and `movedTo`, as Mastodon does (`update.rb:23-27`),
  but not its keys or inboxes, which Mastodon also takes (`process_account_service.rb:222-232`, `:264-270`): they change
  only at Kopje's next fetch of the actor's document, which nothing schedules: an activity signed by a key Kopje does
  not hold fresh (unknown, failing, or last fetched 24 hours ago or more), an `Update(Person)` that embeds no actor
  (fetched whatever its key), a stale-author refresh, a search, or a collection sync's refresh. Reason: a holder of a
  still-trusted key could otherwise renew its trust and move the actor's deliveries without a fetch (ID-1). An LD-signed
  update whose embedded `inbox` is `[null]` is read, where Mastodon drops it. Accepted, 2026-11-16.
- The account `moved` nests is a bounded projection, with `note` and image descriptions `''`, `fields` `[]`, the display
  name cut at 100 code points URLs and `uri` past 512 bytes unset and only the emojis its display name references within
  2,048 bytes of JSON, where Mastodon nests the full account (`account_serializer.rb:14`); a client that caches nested
  accounts by id, such as Mastodon's web client (`actions/importer/index.js:39-40`), shows the target with an empty bio
  until it fetches it again. The projection keeps a nested account within RES-3's budgets (`MOVED_ACCOUNT_MAXIMA`).
  Accepted, 2026-11-29.
- A remote account's `followers_count`, `following_count` and `statuses_count` are its collections' `totalItems`, as
  Mastodon sets them (`process_account_service.rb:289-291`), read by the background collection sync, so an account shows
  0 until its first sync; Mastodon also moves them by its own deliveries (`status.rb:480-493`, `follow.rb:62-70`). A
  collection on another origin than the actor's is not read (Remote collections, below; RES-6), where Mastodon fetches
  any host's (`process_account_service.rb:502-514`), and a following or followers collection there or past
  `NETWORK_CAPS` hides the network (`hide_collections` `true`). A count is a JSON number's integer part, a negative one
  0, and one past 2^53−1 is not taken, where Mastodon's `bigint` takes up to 2^63−1.
- An account stored by an earlier release shows 0 until its document is stored again. A collection that fails for now (a
  timeout, a 5xx, the round's budget) is read again in a later round, where Mastodon keeps the count.
- Mastodon queues a refresh of an account a `Create` or `Update` arrives from when its last full refresh is a week old
  or its handle is invalidated (`account.rb:69-70,288-310`; `create.rb:8`, `update.rb:8`); Kopje has no such background
  refresh, as it has no week-old sender to refresh: an activity of any type signed by a key last fetched 24 hours ago or
  more fetches the sender's document within the request and stores it (ID-1; `KEY_REFRESH_MS`, `src/domain/inbox.ts`),
  for a suspended account only its routing. An invalidated handle asks for its own refetch when it is invalidated
  (above), not at the account's next `Create` or `Update`.
- Mastodon signs the count fetches as `Account.representative` (`json_ld_helper.rb:273-278`); Kopje signs them as its
  other collection fetches, by a local follower's key, else the instance actor's (DATA-7).
- Before storing a status by another account than the sender (a boost's original, a quoted status), Kopje refetches that
  account when its document is a day old, as Mastodon's `account_from_uri` does
  (`fetch_remote_status_service.rb:67-71`). An account the instance suspended or a domain block covers is not refetched
  (R38), and its status is refused as in Mastodon (`:44`).
- Where a failure other than a 404 or 410 would make Mastodon store nothing or retry, Kopje stores the status under the
  stored account and stamps it fetched, which spaces the refetches of an author that cannot be fetched to one a day (at
  once for an invalidated handle); a fetch never attempted for the request's budget or deadline counts the same. So a
  transient failure does not cost the status and the stored key's trust is not extended (ID-1). A 404 or 410 that
  arrives after another request's failed refetch of the same account is not applied. Accepted, 2026-11-29. The pinned
  statuses a collection sync fetches use the stored account, where Mastodon checks the account when it fetches them.
- `source.follow_requests_count` counts, among the account's newest 120 pending follow requests, those of available
  accounts (R1), at most 40, where Mastodon 4.7.5 counts up to 40 among all requests of accounts not suspended or
  pending deletion (`credential_account_serializer.rb:17`, `account/suspensions.rb:7-9`). Kopje's count can be lower
  when more than 80 of the newest 120 are unavailable, and it leaves out a requester a `suspend` block covers or whose
  deletion has started from that moment, where Mastodon counts it until the suspension or purge reaches it. Counting all
  would let suspended requesters grow every `verify_credentials` read without bound (RES-7). Accepted, 2026-11-15.
- A remote account's `avatar` and `header` are Kopje's cached copy on the instance's origin (`/media/r/…`) once the cron
  has fetched it, else the remote URL (for good when the cache refuses the image), where Mastodon shows its own copy or
  `missing.png`; while the remote URL is shown, the remote host sees the viewer's address (an accepted risk in
  [threat-model.md](threat-model.md)). A copy is the remote file's bytes with metadata stripped, never converted, since
  the cache keeps only bytes it verified (MEDIA-6): only JPEG, PNG, GIF and WebP from https URLs below 2 MiB (Mastodon
  takes 8 MB) and within 16,777,216 pixels, with no rotation or mirroring in their metadata. Accepted, 2026-11-29.
- `avatar_static` and `header_static` are a still made from the cached file (an animated GIF's or WebP's first frame, an
  APNG's default image) within 2 MiB, else the cached file itself, where Mastodon makes one for a GIF or an image it
  converts; without a cached copy they equal the remote URLs. Accepted, 2026-11-29.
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
  Mastodon fetches it. A description Mastodon fails the document on (a numeric `@value`) is none. Accepted, 2026-11-15.
- A remote actor or key document is read as Mastodon 4.7.5 reads it, each member by its literal spelling without
  applying its JSON-LD context (`actorProjection` in `src/federation/remote-actor.ts`), except that key material past
  `KEY_PEM_CHARS` or `KEY_MULTIBASE_CHARS` and a legacy PEM Fedify cannot import are left out, a name, bio or username
  given as an array is read as its first, an actor or key type also matches its prefixed and full IRI spellings
  (`as:Person`), and a relative key id, owner, controller or alias, which can match nothing, is left out. Accepted,
  2026-12-03.
- A remote actor's `manuallyApprovesFollowers`, `discoverable` and `indexable` are read as Mastodon 4.7.5 casts them
  (`process_account_service.rb:252-256`; `test/fixtures/actor-booleans.json`), except that an empty string leaves the
  stored `locked` and `indexable`, stores no `discoverable` and stores the rest, where Mastodon's `NOT NULL` columns
  refuse the save, and a float zero is false, as `JSON.parse` does not tell it from `0`. An account stored by an earlier
  release keeps the flags it was read with until its document is stored again. Accepted, 2026-11-17.
- A remote account's profile URL is chosen from its actor's `url` as Mastodon 4.7.5 chooses it
  (`process_account_service.rb:454-465`, `json_ld_helper.rb:46-61`), else the actor id is shown, but hosts are compared
  as the URL parser reads them, where Mastodon compares the raw host ASCII case-insensitively and so keeps fewer (a
  percent escape, Unicode against punycode); a URL the parser cannot read or past 2,048 bytes is none, where Mastodon
  stores it, and a kept URL is stored as the parser serializes it. Where Mastodon raises and stores no account Kopje
  stores it without a profile URL, or with the URL parser's reading of one Addressable cannot parse
  (`test/fixtures/profile-url/urls.json`). Accepted, 2026-11-17.
- An imported profile URL that is not http(s) (Mastodon's `url_for` gives none) or passes 2,048 bytes (Mastodon gives
  it) is replaced by the actor id in the account, mentions, announcements, notification fallbacks and the link-card
  mention test. An imported actor id that is not http(s) or passes 2,048 bytes shows the `/@username` page, where
  Mastodon shows the id. Accepted, 2026-11-17.
- A new remote account's `created_at` is its actor's `published` as Mastodon casts it (`process_account_service.rb:231`)
  on the forms `railsTime` in `src/federation/json-shapes.ts` reads, its fraction cut to milliseconds where Mastodon
  keeps microseconds, else (a value past 128 characters included) the Store's time, where Mastodon reads more forms
  (`test/fixtures/rails-time.json`) or fails the actor (`process_account_service.rb:77,219`). Accepted, 2026-11-17. A
  known account's `created_at` stays the first stored and is never later than the time it was stored, where Mastodon
  assigns `published` on every update, a future time included, so an update whose `published` Mastodon cannot cast is
  applied here, where Mastodon drops the update.
- A remote account's `show_featured`, `show_media` and `show_media_replies` change only when the actor's `showFeatured`,
  `showMedia` or `showRepliesInMedia` is a JSON boolean (`process_account_service.rb:258-260`); Mastodon casts other
  values as form values and fails the document on `null` or `""`.
- Remote accounts' fields are verified in the same 5-minute round after local accounts, one account a round in all, not
  after Mastodon's random delay at every full processing (`process_account_service.rb:92-97,336-338`,
  `account/field.rb:35-55`). Only the first 4 link fields of the 16 shown are tracked (Mastodon checks up to 50), and
  only a `PropertyValue` whose value (at most 2,047 bytes) is one lowercase `<a>` with double-quoted attributes, text or
  text-only `<span>`s and no character reference but `&amp;`, whose href (at most 1,016 bytes of printable ASCII) equals
  its text and passes the local rule (Profile credentials) is a candidate (`test/field-verification.test.ts` lists what
  Mastodon accepts beyond this). A remote check still pending after a day (`REMOTE_LINK_EXPIRE_MS`) expires, its links
  unverified until the account's next store.
- A remote verified time stays while the href and the link back stay (so a revoked rel=me goes unnoticed until the href
  or the profile URL changes), where Mastodon checks again at every full processing; an unverified link is checked again
  at most once a day. Checking at every store would arm more checks than one a round serves, and Mastodon keeps a local
  account's time the same way (`account.rb:399-411`). Mastodon's `only_key` refresh replaces the fields, dropping their
  times, and schedules no check; Kopje has no such refresh.
- An individually suspended account's document, unless a `suspend` block covers it, updates only its inbox and shared
  inbox, so moderation's `Reject`s reach a current inbox (R38); Mastodon updates more and lifts a remote suspension
  (`process_account_service.rb:213-233,296-305`). Neither updates the fields meanwhile. Accepted, 2026-11-29.
- The link back is the stored profile URL as the URL parser serializes it (so `https://actor.example` matches a backlink
  to `https://actor.example/`) when it is on the actor id's host (else the actor id), compared with rel=me hrefs
  lowercasing ASCII only, where Mastodon compares the raw string with Unicode `downcase`; so Kopje's verified set is not
  a strict subset of Mastodon's.
- A verified remote value shows the shortened link Kopje writes for local text: 30 characters shown, where Mastodon
  shows 31 when the hidden rest would be one character, with `rel="nofollow noopener noreferrer"` and no
  `translate="no"`.

### Remote collections

(an account's featured statuses and hashtags, and the collections its counts come from; Mastodon's
`JsonLdHelper#collection_items`; RES-6 in [threat-model.md](threat-model.md))

- Kopje reads an account's collections only on its actor's origin, within one request's fetch budget per round
  (`src/federation/collections.ts`): the featured collection's first page, pinning its first 20 items, at most 3 pages
  of `featuredTags`, and one document each of the following, followers and outbox collections for their counts. Mastodon
  4.7.5 reads the whole featured first page, and featured hashtags up to 10 or 10 pages, both on the actor's host only.
  Accepted, 2026-11-15.

- A pinned status a sync stores, or finds stored, has its quote verified only when the status reaches Kopje another way
  (a delivery, a boost, an `Add`, a search), until then its quote staying pending, so that reading an account's
  collections leads to no other account (RES-6); Mastodon 4.7.5 verifies it as any quote
  (`fetch_featured_collection_service.rb:34`, `create.rb:417-419`), bounding what follows only per request
  (`DISCOVERIES_PER_REQUEST`, 1,000 accounts and 1,000 statuses). Accepted, 2026-11-15.

- An actor's collection URI is the one Mastodon 4.7.5's `valid_collection_uri` stores
  (`process_account_service.rb:235-245`), except for a value holding a NUL, a lone surrogate or U+FFFD, or a line feed
  in its authority or decoded port, which the Store's JSON functions and Ruby's line-anchored expressions read
  differently. No addressing names such a collection, so a status addressed to it is direct where Mastodon may make it
  private. In `canQuote` and `canFeature`, entries are read in Mastodon's order (`status_parser.rb:179-196`,
  `interaction_policy_parser.rb:22-40`), and past such a collection a string adds only the public flag (the author
  itself still makes an otherwise empty `canFeature` half `disabled`; a non-string still adds `unsupported_policy`), so
  no one may quote, feature or ask where Mastodon refuses. Accepted, 2026-11-16.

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
  repaired by a later delivery: each server keeps delivering by its own follow records. Mastodon 4.7.5 itself does not
  send it from 25,000 followers (`app/workers/activitypub/distribution_worker.rb:7,39`). This is not built, and is
  reopened when a follow is reported out of step between servers. Accepted, 2026-11-15.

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
  a restart running again with `result_count` 0, then a new one, where Mastodon's repeats. Accepted, 2026-11-16.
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
  since Kopje keeps no status's update time, and at most `REPLY_SCAN_ROWS` a refresh, continuing at the next (Mastodon
  examines all each time); what a refresh had no room for waits for the next ones, and replies more than 199 links below
  the post are left to a nearer reply's refresh (Mastodon: 1,000, `fetch_all_replies_worker.rb:15-17,33-44`). Accepted,
  2026-11-16.

### Annual reports

(`/api/v1/annual_reports`, `wrapstodon` of `/api/v2/instance`; MD-9)

The campaign runs December 10 to 31 (UTC), as Mastodon's (`annual_report.rb:19-24`), and is switched off with
`kopje-admin instance wrapstodon=false` (Mastodon's admin setting, on by default).

- `generate` makes the report within the request and answers 200 `{}`, and `state` never answers `generating`, where
  Mastodon answers 202 with `Mastodon-Async-Refresh` and makes it in a job: the caps below keep both calls within one
  request's work (RES-7 in [threat-model.md](threat-model.md), `BUDGET_MS`). Accepted, 2026-11-15.
- An account past `REPORT_YEAR_STATUSES` (boosts and withdrawn statuses included), `REPORT_HASHTAG_USES`,
  `REPORT_HASHTAG_BYTES` or `REPORT_FOLLOWERS` gets no report (`state` answers `ineligible`) and
  `kopje.annual_reports.capped` is logged; Mastodon reads any number. Tracked by #1601.
- The year is the UTC year exactly; Mastodon's bounds fall at random within its first and last second. Accepted,
  2026-11-15.
- The top status is among public or unlisted originals with a reply, boost or favourite, ties to the oldest, where
  Mastodon takes any with a stats row and leaves ties unordered; the top hashtag is counted by normalized name, ties by
  name, passing over a name past the hashtag bound (an imported one) among the `REPORT_TAG_CANDIDATES` most used, and
  showing none when all are. Accepted, 2026-11-15.
- A follow accepted before Kopje 0.10.0, or converted from legacy wildebeest, counts in the year of its request, since
  no acceptance time was stored; Mastodon counts the year it was accepted. Accepted, 2026-11-15.
- `index` lists at most `REPORTS_LISTED` (40) pending reports, newest year first, with their top statuses within the
  answer budget; Mastodon lists all, unordered. Accepted, 2026-11-15.
- An admin cannot make a report for an account, where Mastodon's operator can from the Rails console
  (`AnnualReport#generate`, `annual_report.rb:56-66`, which does not check the campaign): Kopje has no console and no
  `kopje-admin` command for it. Not built, reopened when an operator needs a report made outside the campaign or for
  another account. Accepted, 2026-11-15.

### Collections

(`/api/v1/collections`, `/api/v1/accounts/:id/collections` and `/in_collections`; R45 in [visibility.md](visibility.md))

- An unavailable member is left out of `items` and `accounts`, where Mastodon shows it (R1). Accepted, 2026-11-16.
- `GET /api/v1/collections/:id` of an unavailable owner's collection answers 404 `Record not found`, where Mastodon
  4.7.7 answers 403 `This action is not allowed` (`collection_policy.rb:9`; `concerns/api/error_handling.rb:31-33`):
  Kopje finds such a collection nowhere (R1), and a client shows it on neither answer. Accepted, 2026-12-05.
- A suspend domain block makes owners unavailable by stored domain or actor host from its commit (R38), where Mastodon
  4.7.7 suspends the domain's and subdomains' accounts by stored domain, in a job; each answer here follows its server's
  availability. Accepted, 2026-12-05.
- A local member's `FeatureAuthorization` is served while the owner is unavailable, where Mastodon 4.7.7 answers 404
  (`feature_authorizations_controller.rb:22-29`): it states only the member's consent, and a 404 makes a Mastodon
  verifier end the membership. Accepted, 2026-12-05.
- A request signed by an account a local collection's owner domain-blocks, by stored domain or actor host, gets 404 for
  the collection's documents (`featured_collections`, the `FeaturedCollection`, a `FeaturedItem` and a local member's
  `FeatureAuthorization` of its items; on that last 404 a Mastodon verifier marks its copy rejected,
  `verify_featured_item_service.rb:6-12`), where Mastodon 4.7.7 matches the stored domain alone
  (`account/interactions.rb:158-169`), so an account confirmed on another domain does not escape a block of its actor's
  server. Unsigned requests are unchanged. Accepted, 2026-12-06.
- A local member's `FeatureAuthorization` answers 404 to a request signed by an account the member blocks or
  domain-blocks, where Mastodon 4.7.7 checks only the owner, so the member's block holds; a Mastodon verifier then marks
  the item rejected (`verify_featured_item_service.rb:6-12`). Unsigned requests are unchanged. Accepted, 2026-12-06.
- `/api/v2/search` resolving an unavailable owner's remote collection omits it, where Mastodon 4.7.7 answers 403 to the
  whole search (`resolve_url_service.rb:31-34`). Accepted, 2026-12-05.
- The `Link` headers of `GET /api/v1/accounts/:id/collections` continue while a page is full, step by its limit and
  never go negative, where Mastodon's `next` stops after the first page, its links step by at most 80, and its `prev`
  can be negative. Accepted, 2026-11-16.
- `GET /api/v1/accounts/:id/in_collections` lists newest first (Mastodon: no order) by a bounded window, so a page may
  be short or empty before later memberships; its `Link` headers carry `max_id`/`min_id`, and an `offset` past 400 gets
  an empty page. Accepted, 2026-11-16.
- Creating a collection with more than 25 distinct `account_ids[]` answers the too-many error before looking them up,
  where Mastodon first answers 404 or 403 for an unknown or refused one. Accepted, 2026-11-16.
- An 11th collection answers 422 "Collections are too many, no more than 10 are allowed", where Mastodon's text is a
  missing translation. Accepted, 2026-11-16.
- An `Accept` of a feature request changes only a pending membership, where Mastodon accepts whatever the state, and a
  member's `Delete` arriving before the `Accept` is kept 30 days and ends the membership as revoked, where Mastodon
  ignores it (ID-7); an `Accept` after the deletion of another authorization is shown only once its own authorization
  is checked. Kopje's `FeatureRequest` names the owner as `actor` (Mastodon's names none), and removing a pending
  remote member sends no `Remove`, where Mastodon sends one no server holds an item for. Accepted, 2026-11-18.
- A post tags only collections Kopje stores, at most 4, each kept by its first 100 posts, a collection already tagged by
  100 posts keeping its place among the 4, untagged (Mastodon fetches what it lacks and has no number):
  - an unstored remote collection is not fetched, and a remote post's embedded collection is not stored, so the tag
    shows only after an edit once Kopje stores it, and so does a post whose collection was deleted and stored again (an
    unchanged refetch leaves the tags as they are, a refetch of a newer version applies them); a remote collection's
    tags go when a complete read stops listing it, where Mastodon waits for a `Remove`;
  - a link tags a remote collection only when it is the stored `url` as spelled, on the origin of its id and owner, and
    no other stored collection of that origin gives the same `url`, so a server spelling its `url` otherwise is not
    tagged; a link tags a local collection by id, page or route under its owner, where Mastodon's route takes the id
    alone;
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
- A collection update a member's mute keeps from notifying leaves the earlier `collection_update` in place, as an edit's
  `update` is kept: after an unmute the earlier one shows again, where Mastodon's `LocalNotificationWorker` deletes it
  first. Accepted, 2026-11-16.
- A collection's ActivityPub documents omit an unavailable member, whose `FeaturedItem` answers 404, and a suspension
  sends no `Update`; Mastodon lists every accepted item. Accepted, 2026-11-16.
- `featured_collections` reads a `page` Mastodon fails on: a number whose offset passes PostgreSQL's bigint
  (from 1844674407370955163) is the empty page past the last, `page[]` or `page[key]` is the root, and bad UTF-8 is
  replaced, where Mastodon answers 500, 500 and 400. Accepted, 2026-11-16.
- A collection's ActivityPub path chooses its format as Rails does for Mastodon's `CollectionsController`, but where
  Mastodon serves the page's HTML at that path, Kopje moves to the page a request Rails reads as HTML, and one whose
  first type is neither HTML nor JSON (`*/*`) while HTML comes before JSON, and sorts a `q` Ruby reads as infinite
  first, where Mastodon answers 500. Accepted, 2026-11-16. A query past Rack's limits is 400 where Mastodon answers 500,
  a `format` in a GET body is not read, and a trailing or doubled `/`, which Rails routes, or an extension Rails routes
  nowhere, where Mastodon still answers 400 to a query Rack refuses and 406 to an `Accept` or `Content-Type` Rails
  cannot read, is 404. Accepted, 2026-11-17.
- A deleted collection's `Remove` also reaches its members, where Mastodon's per-member delivery does not, and Kopje's
  collection `Add` and `Remove` carry an `id` and `to`. Accepted, 2026-11-16.
- A member's revocation in a local collection, by its route or a block, is sent as the owner's `Remove` of the item,
  where Mastodon sends the member's `Delete` of its `FeatureAuthorization`, so that the member leaves the copies other
  servers hold: a Mastodon server holding a copy applies the `Remove` (`activity/remove.rb:50-51`) but looks such a
  `Delete` up only among its own collections' items (`activity/delete.rb:77`, `collection_item.rb:47`, v5.0.0) and keeps
  the member. Accepted, 2026-11-16.
- A collection's page (`/collections/:id`) is served for a local collection only, since a remote one's `url` is its own
  server's. The profile pages do not list collections, where Mastodon's web client does: not built, reopened when an
  operator wants it. Accepted, 2026-11-16.
- A remote account's collections are read from at most 2 pages of 512 KiB, 10 collections of 25 members (Mastodon: 10
  pages, 50, 150), stopping at a larger page or a redirect and skipping what is not embedded (Mastodon fetches it). One
  a complete read no longer lists is deleted unless a local account is a member, so Kopje holds at most 50 and refuses a
  feature request past them; Mastodon waits for a `Remove`. An unknown member is not fetched and stays unshown until
  Kopje learns of the account. Accepted, 2026-11-18.
- A remote collection whose `totalItems` is not a whole number from 0 to 2^31 − 1 is not stored, its language is kept
  only as an ISO 639-1 code, else none, and a member's `created_at` is its `published` only when no later than its
  arrival with a year from 0 to 9999, else the time Kopje received the item; Mastodon 4.7.5 refuses only a `totalItems`
  that is not a number (a fraction is cut, a numeric string read as its number) and stores any language key and any time
  it can read. Accepted, 2026-11-17.
- A member's authorization is checked once per value, in rounds, five attempts and `OWNER_CHECKS_PER_DAY` per owner,
  where Mastodon checks on every processing; one over 64 KiB, redirected, unmatched or given up on stays unshown until
  the owner changes it, and a 501 is retried where Mastodon rejects. A member who withdrew is shown while the owner
  lists it, until its `Delete` or the owner's `Remove`. Accepted, 2026-11-17.
- A member's `Delete` of its current authorization, relayed or not, revokes its membership of a remote collection too,
  where Mastodon applies it to local collections only, and is kept 30 days against a later listing of it. Accepted,
  2026-11-17.
- A local member in a remote collection:
  - its revocation goes to the owner and the member's followers (Mastodon: the collection's reach); one by a block, and
    the `Delete` answering a listing, go to the owner's personal inbox alone without an LD signature, as Mastodon
    applies them from the HTTP signer (`delete.rb:6`, `:68-81`) and LD-signs one only in `RevokeCollectionItemService`;
  - a `FeatureRequest` without an actor is the signer's only when the key id is the signer's actor id;
  - a request for a member already in it is answered, naming that request, with an `Accept` carrying its authorization
    while the membership stands, whatever the policy, or a `Reject` once revoked, where Mastodon answers only a refusal
    (`feature_request.rb:14-18`); one past 25 local members is refused.

  Accepted, 2026-11-18.

- A local membership of a remote collection is shown to the member at once and to others once the owner lists it; a
  `Remove` or a read that omits it hides it without ending it, its authorization still served. Mastodon shows it at once
  and deletes it on either. A lost or delayed activity, or an `Add` naming an item URI the owner removed before, stands
  with no time bound until a read covers the item, and past 10 collections or 25 entries a read keeps what was last
  observed (R45). A listing of an authorization Kopje no longer serves is answered with the member's `Delete`, where
  Mastodon sends nothing. After 24 hours, or past 50 retired authorizations, that `Delete` is an ordinary delivery a
  full backlog refuses; if none arrives and the item lies past what a read covers, the owner keeps showing the member
  until it removes or re-adds it. Accepted, 2026-11-18.

- A remote `FeaturedCollection` tag or Flag object with an explicit default port names the local collection, as URL
  parsing drops the port, where Mastodon's `local_uri?` keeps it and names nothing
  (`activitypub/tag_manager.rb:240-247`). Reason: one parser for every URL. Accepted, 2026-12-01.
- One that Addressable cannot read (`https:///…`, backslashes, a leading space) is read by URL parsing, where Mastodon
  names nothing or drops the whole activity. Kopje always stores the Note or files the report, and names the collection
  only when the text, without a leading space, begins `http://` or `https://` (any case). Reason: as above, and one
  malformed id does not cost the activity. Accepted, 2026-12-01.

### Hosts

(Mastodon's `config.hosts`, `config/initializers/1_hosts.rb`; threat model WEB-6)

- Mastodon (Rails 8.0.4.1 `HostAuthorization`) answers an empty 403 on a host other than its configured ones, judging
  `Host` and the last `X-Forwarded-Host`, case-insensitively and with any port. Kopje judges the request URL's host, the
  domain only (no alternate domains), port 443 only, from setup on: a GET or HEAD elsewhere is redirected (301) to the
  same path and query on the domain, any other method answers 421, and streaming is covered, where Mastodon's streaming
  server is not. Mastodon exempts only `/health`; WEB-6 lists the routes Kopje answers on any host and the answers that
  precede the check.

### API answer headers

(the security headers, `Deprecation`, `Cache-Control` and `Vary` of the Mastodon API; threat model WEB-5, WEB-7)

- No `X-RateLimit-*`: Kopje limits no API requests per token, user or address (Mastodon: 300 every 5 minutes per token
  and per address, 1,500 per user, and per-action limits on posting, following and reporting), so it has none to report,
  and its 429s (app registration, `/login`) carry none either. Accepted, 2026-11-16.
- No `X-XSS-Protection`, `Server`, `X-Request-Id` or `X-Runtime`: the first is a legacy header current browsers ignore,
  the others report a server's internals. Accepted, 2026-11-16.
- No `Strict-Transport-Security` from the Worker: HSTS is the operator's Cloudflare zone setting, so a deployment sends
  it only when the operator turns it on, where Mastodon's `force_ssl` adds `max-age=63072000; includeSubDomains` to
  every HTTPS answer. Accepted, 2026-11-16.
- OAuth's token endpoints, WebFinger, NodeInfo and ActivityPub documents carry `nosniff`, not Rails' `X-Frame-Options`
  and `Referrer-Policy`. Accepted, 2026-11-16.
- An unrouted path under `/api/` carries the API's `default-src 'none'`, not Mastodon's app-wide policy
  (`config/routes.rb` `*unmatched_route`, `config/initializers/content_security_policy.rb`). Accepted, 2026-11-16.
- `Vary` names what the route declares, not Mastodon's `Origin` on every answer (rack-cors) and `Accept` where its
  controller declares an empty `vary_by`: Kopje's CORS answer is `*` and an API answer is JSON whatever `Accept` says.
  Accepted, 2026-11-16.
- No `ETag` and no 304, where Mastodon tags every 200 or 201 that has a body and answers a matching `If-None-Match` 304
  (Rack's `ETag` and `ConditionalGet`): a full 200 answers any conditional request correctly, and matching would hash
  every body for a saving only on repeated identical reads. Accepted, 2026-11-16.
- An error answer is never public (WEB-7), where Mastodon's terms of service 404 is, for 5 minutes. Accepted,
  2026-11-16.
- The nine instance reads that read the token are public for 5 minutes only without `Authorization`, with
  `Vary: Authorization` (WEB-7); Mastodon makes them public for everyone, so a cache may serve one caller another's
  answer. Accepted, 2026-11-16.
- OAuth's tokens, token info and introspection keep Doorkeeper's `no-store`, adding `Pragma: no-cache` to errors too,
  and a revocation's `{}` and the server metadata carry none, where Mastodon adds `max-age=0, private, must-revalidate`
  and an ETag, and `no-cache` to a revocation's error. Accepted, 2026-11-16.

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
  links lead to its posts, where Mastodon 4.7.5 answers 404 (`tags_controller.rb:41`, `tag.rb:51`). Accepted,
  2026-12-01.
- `/tags/:name` lists local public statuses only (VIS-4), where Mastodon's web app lists remote ones too at its default
  `remote_topic_feed_access`, `public` (`config/settings.yml:17-18`): remote posts are left to their servers' pages.
  Accepted, 2026-11-29.
- Kopje serves no RSS (Mastodon 4.7.5: `/@user.rss`, `/@user/tagged/:tag.rss`, `/tags/:name.rss`,
  `accounts_controller.rb:25-31`, `tags_controller.rb:26-28`): not built, tracked by #1998. Accepted, 2026-11-14.
- `/@user/:id` shows the ancestors an anonymous visitor may see, of the 40 nearest, and the direct replies, oldest
  first, 20 a page, the ancestors within half of what `WEB_PAGE_BYTES` leaves after the list's first item, the farthest
  left out, which keeps the page within the isolate's memory; a reply's own replies are on its page. Mastodon's web app
  shows an anonymous visitor a tree of up to 40 ancestors and 60 descendants, 20 levels deep
  (`statuses/contexts_controller.rb:17-19,28-32`). Accepted, 2026-11-29.
- `/@user/:id/reblogs`, `/favourites` and `/quotes`, and `/@user/featured` (at most ten hashtags, the first by id; an
  imported one whose key is `.` or `..` is passed over before the ten are taken, since a URL parser reads its `url` as a
  dot segment), are pages of what the API lists an anonymous client; Mastodon serves its single-page app there. Pages
  hold 40 accounts or 20 quotes, newest first. The quotes page needs no token, where Mastodon's quotes endpoint asks for
  one; an app token without a user reads the same anonymous scope.
- `/@user/tagged/:tag` answers 404 past 1,000 UTF-16 code units, where Mastodon serves any segment
  (`config/routes.rb:167`): the page renders the segment in its heading and links. Accepted, 2026-12-01.
- `/@user/tagged/:tag` with a segment Rails reads as blank lists no posts, where Mastodon lists every post
  (`account_statuses_filter.rb:155-157`): the heading would name a hashtag the posts do not carry. Accepted, 2026-12-01.

### Instance and apps

(`/api/v1/apps`, `/api/v{1,2}/instance`, `/api/v1/peers/search`, `/api/v1/preferences`)

- An application's `id` is its `client_id`, Kopje's only stable key of one and a public identifier (RFC 6749 §2.2).
- A registration's `scopes` that is empty once trimmed takes the default, `read`, where Mastodon does so only when
  absent (`Api::V1::AppsController#app_scopes_or_default`). Accepted, 2026-11-18.
- `active_month` and NodeInfo's `activeMonth` and `activeHalfyear` count available local accounts with a successful
  authenticated request, a signed-in `/settings` or their creation on one of the last 29 and 169 UTC days
  (`src/domain/instance-activity.ts`); a request made while a dump holds the Store may go unrecorded, and an account
  from an earlier version or the cutover counts from its next activity. Outside its limited federation mode, Mastodon
  4.7.5 counts logins over the same days, suspended users included.
- `stats.domain_count` counts remote account domains, refreshed by the cron and at most 10 minutes old (counted on
  request past that); Mastodon's also counts blocked and allowed domains without accounts
  (`db/views/instances_v01.sql`).
- `GET /api/v1/instance/activity` counts from migration `0072_activity_tracking` and counts nothing an import or cutover
  brings (a restore keeps its counts); its logins are days an account was active, and the setup's first login, where
  Mastodon records one at most every rolling 24 hours of a user's requests, at each sign-in and at the new user's
  preparation; they are exact but read from at most `ACTIVITY_LOGIN_ROWS` a week, where Mastodon's are a HyperLogLog
  estimate. The answer is kept for its UTC day (Mastodon: 24 hours), and week 0 is today only, where Mastodon's also
  names the six days after it; a day's statuses and registrations stop at 10^12 each.
- `thumbnail` is always Kopje's default image, with its fixed description on `/api/v2/instance`: an upload is not built,
  reopened when an operator asks for one.
- `icon` lists 48, 192 and 512 px, the three sizes Kopje ships (`INSTANCE_ICONS`), where Mastodon lists nine, 36 to 512
  px (`site_upload.rb:24`, `instance_serializer.rb:39-49`): the other six are not built, reopened when a client is found
  to need a size Kopje does not list.
- `languages` is `["en"]`, the web UI's language.
- The reading preferences are Mastodon's defaults: storing them is not built, reopened when a user asks for it.
- `contact_username` and `contact_email` can each be set or removed alone, so that an operator can name a contact
  account without publishing an email address; Mastodon's admin form requires both.
- With no privacy policy set, `GET /api/v1/instance/privacy_policy` answers 404 and `configuration.urls.privacy_policy`
  is null, where Mastodon serves its built-in template and always names the URL (`privacy_policy.rb:9-17`,
  `instance_serializer.rb:65`), which describes Mastodon's handling of data. Accepted, 2026-11-29.
- The operator's documents are HTML, sanitized alike for the API and the pages (HTML-3; [setup.md](setup.md)), with
  headings as h2 to h4 without attributes (h1 becomes h2, h5 and h6 become h4) and a link that is not an absolute
  http(s) URL left as text; Mastodon 4.7.5 renders them from Markdown with Redcarpet (`REST::PrivacyPolicySerializer`,
  `REST::TermsOfServiceSerializer`, `REST::ExtendedDescriptionSerializer`, without `safe_links_only`), keeping h1 to h6
  and relative links. Accepted, 2026-10-28.
- `GET /api/v1/peers/search` answers `[]` for a `q` IDNA cannot encode, where Mastodon 4.7.5 answers 500
  (`TagManager#normalize_domain`): such a `q` names no peer. Accepted, 2026-11-18.
- Every local status shows its app, as Mastodon at its default `show_application`; a name or website past the presented
  bounds (RES-3), a non-http(s) website or a name holding U+0000 shows as `null`.
- An app website holding a control character, whitespace or one of `"` `'` `<` `>` `\` `^` `` ` `` `{` `|` `}` is
  refused at registration (`Website is invalid`; surrounding whitespace is trimmed first) and shown `null`, since these
  split an HTML attribute or URL in common parsers; Mastodon's `UrlValidator` may accept some.
- An application carries `vapid_key`, which Mastodon 5.0 dropped there (mastodon#41859) but still presents elsewhere, so
  a client still reading it gets the instance's key. Accepted, 2026-12-06.
- An app website longer than 2,000 UTF-8 bytes is refused the same way, the bound a status's presentation reads (RES-3),
  where Mastodon 4.7.5 counts characters (`application_extension.rb:8`). Accepted, 2026-11-29.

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
  Mastodon skips the page for a confidential client holding a matching token of the user unless `force_login` is true
  (`oauth/authorizations_controller.rb:20-22`; Doorkeeper 5.9.9 `authorizations_controller.rb:39-47,85-99`) and for its
  web app (`config/initializers/doorkeeper.rb:175-177`). Accepted, 2026-11-29.
- `prompt` is not read, `prompt_values_supported` is empty and `registrations.oauth` is false: nobody signs up through
  an app (MD-1), and Cloudflare Access, not Kopje, signs the user in. Mastodon 5.0 shows a signed-in user a sign-out
  page for either value and sends a signed-out one to registration for `create`
  (`oauth/authorizations_controller.rb:38-61`), lists both in `prompt_values_supported`
  (`oauth_metadata_presenter.rb:72-74`) and gives `registrations.oauth` true (`instance_serializer.rb:145`). Accepted,
  2026-11-29.
- Every authorization answer goes in the query, whatever `response_mode`, as Mastodon's consent form answers, though
  Doorkeeper honours the mode of a decision posted directly or made without the page; `response_modes_supported` lists
  `query` only (Mastodon's all three: `app/presenters/oauth_metadata_presenter.rb`, Doorkeeper 5.8.2
  `lib/doorkeeper/grant_flow.rb`), a blank mode reads as `query`, and any other value answers
  `unsupported_response_mode`.
- `lang` has no effect: the consent page is English only, as Kopje's UI is for now, and is reopened when the UI is
  translated.
- A token is read from the `Authorization` header only, and introspection reads the body only, where Doorkeeper reads a
  query's value over the body's.
- `token/info` `resource_owner_id` is the account id, a string (Mastodon: the integer user id).
- A suspended account's token is invalid at `token/info` and inactive at introspection, where Mastodon shows it
  (Doorkeeper judges the token alone): Kopje's token check counts the owner's suspension, both endpoints answer only
  from that check and never say why a token is inactive, and the suspension deletes the account's tokens (AUTH-1, AUTH-3
  in [threat-model.md](threat-model.md)).
- Introspection ignores `token_type_hint`, since Kopje has no refresh tokens; Doorkeeper with `refresh_token` answers an
  access token inactive.
- Introspection by a bearer token answers 401 `invalid_token` for a revoked target of the same client, which Kopje
  deletes at once (AUTH-1), where Mastodon answers `active: false` until its daily vacuum, then the same 401
  (`vacuum/access_tokens_vacuum.rb:11-14`, `config/sidekiq.yml:31-34`; Doorkeeper 5.9.9
  `lib/doorkeeper/config.rb:450-459`); an authorization code as the caller is `invalid_token` too, where Doorkeeper
  answers 400.
- A failed client authentication answers 401 `invalid_client` with Kopje's text and `WWW-Authenticate: Basic` (RFC 6749
  §5.2), where Doorkeeper sends its locale's text and `Bearer` (`config/locales/doorkeeper.en.yml:85`; Doorkeeper 5.9.9
  `lib/doorkeeper/oauth/error_response.rb:51-57,71-77,97-99`). Accepted, 2026-11-29.
- `/oauth/revoke` follows RFC 7009: 401 `invalid_client` for a failed client authentication, 200 `{}` for another
  client's token without revoking it, 400 `invalid_request` for a missing `token`, where Doorkeeper 5.9.9 answers 403
  `unauthorized_client`, 403 `unauthorized_client` and 200 `{}`
  (`app/controllers/doorkeeper/tokens_controller.rb:5,18-33,67-77,100-110`). Accepted, 2026-11-29.

### Expired and revoked tokens on routes that need none

(`GET /api/v1/donation_campaigns`, `POST /api/v1/accounts/:account_id/email_subscriptions`; MD-3; AUTH-1 and AUTH-2 in
[threat-model.md](threat-model.md))

- An expired, revoked or old-epoch token of an available owner is answered as no token (donation campaigns' 422, e-mail
  subscriptions' 404), where Mastodon takes its owner through `Api::BaseController#current_user` and donation campaigns
  answers 204, the visible difference being only the status code of a feature-off answer: such a token is no credential
  on any route (AUTH-1). Accepted, 2026-11-15.
- A suspended owner's token answers 403 while its row exists, as Mastodon's `require_not_suspended!` does, except on the
  instance reads that read no token (AUTH-2). Kopje deletes the tokens shortly after the suspension, so the 403 ends
  then and the tokens stay no credential after an unsuspension, where Mastodon revokes nothing and its 403 lasts the
  whole suspension. Accepted, 2026-11-15.
- `POST /api/v1/apps` with a suspended owner's token answers 403 where the registration limiter would answer 429, as
  Kopje judges the owner on every anonymous route (AUTH-2) and Mastodon 4.7.5's Rack::Attack throttles first. A request
  there with any Bearer token costs one Store call even when the limiter refuses it. Accepted, 2026-11-15.

### Remote interaction

(`/authorize_interaction`, the subscribe template and the FEP-3b86 `Object` intent of WebFinger)

- Mastodon's GET signs the browser in, resolves `uri` and redirects to its web client. Kopje's GET fetches nothing and
  shows a form prefilled with `uri` (or `acct`); its POST sends a signed-out browser to sign in and back to the form,
  then looks the target up and shows it with a Follow button (for a status, its author's), and replies, favourites and
  boosts stay in clients ([web-pages.md](web-pages.md)).
- A status is shown only when an anonymous viewer may see it, as nothing the instance actor fetched is shown
  (`src/domain/interaction.ts`); Mastodon also hides a public status whose author blocks the signed-in account or its
  domain (`authorize_interactions_controller.rb:24-33`, `resolve_url_service.rb:9-11,29`, `status_policy.rb:4-14`).
  Accepted, 2026-11-29.
- `uri` is used only as an http(s) URL or an address of at most 2,048 bytes without whitespace or controls.
- Following or opening a post from the viewer's own server: Mastodon 4.7.5's web client asks that server's WebFinger
  from the browser for an intent (the action's FEP-3b86 intent, else `Object`, else the subscribe template, else
  `/authorize_interaction?uri={uri}`). Kopje's pages work without script ([web-pages.md](web-pages.md)), so a handoff
  page links to `https://<server>/authorize_interaction?uri=<uri>` and shows the handle or URL to paste, for a server
  whose template is another path. The server is accepted only as a bounded DNS name.
- The status page offers its embed code in a dialog with a copy button (Mastodon's web client: the post's menu,
  "Embed"); the code reads "View on Kopje" without Mastodon's logo, where Mastodon's reads "View on Mastodon"
  (`oembed_serializer.rb:74-85`): it names the software that serves it. Accepted, 2026-11-29.

### WebFinger

(`/.well-known/webfinger`; Mastodon's `WebfingerResource` and `WebfingerSerializer`)

- The instance actor answers for `/actor` and `acct:<domain>@<domain>`, its `preferredUsername` the domain where
  Mastodon's is `mastodon.internal`, and nothing else finds it. It is looked up after the local accounts, where Mastodon
  looks it up first, so an old local account named as the domain (refused now, ID-5) keeps that handle and the instance
  actor has none.
- There is no `Create` intent (Mastodon's `/share`), since posting happens in clients ([web-pages.md](web-pages.md));
  the `profile-page` link has no media type (Mastodon's: `text/html`), and the instance actor's is `/about` (Mastodon's:
  `/about/more?instance_actor=true`, which redirects there). Asked for a handle, the aliases are the actor id alone
  (Mastodon adds a local account's profile URL), a URI query's subject is that URI (Mastodon's: the handle), there is no
  `Cache-Control` (Mastodon: public for 3 days, 3 minutes for a 400, 404 or 410), and the links come in Fedify's order
  (`self`, `profile-page`, the avatar, the subscribe template, `Object`; Mastodon's: `profile-page`, `self`, subscribe,
  `Create`, `Object`, the avatar), which RFC 7033 leaves free across `rel`s.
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
  one, an exception to [engineering.md](engineering.md) ("Queries"). A moved account resolved by its own address is
  answered at offset 0 and again at its rank, where Mastodon answers it at offset 0 only. The exact address is
  `user@domain`, `@user@domain` or `acct:user@domain`, its domain normalized; a query with a second `@` or a space is
  none. Reason: without `resolve=true`, one ranked sequence skips no account. Accepted, 2026-11-29.
- `resolve=true` fetches nothing while the instance does not accept writes, answering from local data: Kopje could not
  store what it fetched. Accepted, 2026-11-29.
- Hashtags are found only within windows of the viewer's own activity and the instance's newest public originals
  (`HASHTAG_LIBRARY_LIMIT`, `HASHTAG_PUBLIC_WINDOW`), even by exact name, where Mastodon 4.7.5 searches every listable
  hashtag (`tag_search_service.rb:19-20`); the windows bound the reads (RES-7). Accepted, 2026-11-29.
- A `q` over 500 UTF-16 code units answers 400 `Search query is too long (maximum is 500 characters)`, and an `offset`
  past 10,000 empty lists (on `/api/v2/search` only with a `type`); Mastodon 4.7.5 bounds neither
  (`api/v2/search_controller.rb`). The bounds keep a request's work bounded (RES-1, RES-3, RES-7). Accepted, 2026-11-29.
- A URL lookup whose answer would be empty anyway (a `type` with an `offset` past 0, or a `type` other than `accounts`,
  `statuses` and `collections`) fetches nothing, where Mastodon 4.7.5 fetches and stores first
  (`search_service.rb:19-20`). A remote server would see a fetch whose result no answer shows. Accepted, 2026-11-16.
- A `limit` or `offset` given as an array or nested is not read (the search answers as without it, or 400 when the other
  one is negative), where Mastodon 4.7.5 answers 500. Accepted, 2026-11-17.
- A `q` given as an array or nested answers 400 `Missing parameter q` on both searches, where Mastodon 4.7.5 answers 500
  (`AccountSearchService#call`, `SearchService#call`), but 400 for an empty array at `/api/v2/search`. Accepted,
  2026-11-18.
- An account search matches each word of the normalized query as a substring, split at white space but U+0085
  (`src/domain/search-text.ts`), where Mastodon 4.7.5's PostgreSQL search (`Account::Search`) matches word starts split
  also at emoji; matching Mastodon's split would change which accounts existing queries find. Accepted, 2026-11-18.
- A `q` that normalizes to no hashtag name finds no hashtag, where Mastodon 4.7.5 without Elasticsearch finds every
  listable one (`Tag.matches_name`). A query of characters no hashtag can hold names no hashtag. Accepted, 2026-11-18.
- An absent or blank `q` at `/api/v2/search` answers 400 `Missing parameter q`, Mastodon's text being
  `param is missing or the value is empty or invalid: q`. Accepted, 2026-11-18.
- An empty `account_id=` is absent; Mastodon answers 404 with Elasticsearch
  (`StatusesSearchService#convert_deprecated_options!`) and searches no statuses without it. Accepted, 2026-11-18.
- A URL that answers HTML is followed to the document its `Link` header or `<link rel="alternate">` names, as Mastodon
  4.7.5's `FetchResourceService` does, with these differences (`src/federation/resolve.ts`):
  - Kopje joins `Link` fields, so it can take an alternate in a later field where Mastodon reads the first only; a value
    past 8,192 characters or 64 links is not read and the page's alternate is tried.
  - It takes no page alternate where HTMLRewriter cannot place a `<link>` as Nokogiri does (at or after a `<noscript>`,
    `<select>`, `<template>`, `<table>`, `<svg>` or `<math>` start tag, or on a page holding `<frameset>`), resolving
    nothing, never another document; an href or `rel` past 2,048 characters decoded or 8,192 as written resolves nothing
    (Mastodon decodes any length).
  - It charges the page, both alternates, the actor's fetch and its WebFinger confirmation to the request's 8 fetches
    and 2 MiB, so a new actor whose confirmation is refused is not stored (Mastodon has no request-wide budget).
  - It follows at most 5 same-origin redirects (Mastodon: 3, any origin), and does not try the page after a header
    alternate the domain policy (Mastodon applies it only after fetching) or the JSON bounds refuse.
- A URL that resolves nothing is answered from stored data as Mastodon's `process_url_from_db`, a fetch Kopje refuses
  counting as no answer; a boost is never answered, here or for a status page URL of this instance, where Mastodon
  4.7.5's lookup may find one by its `Announce` id and its status page route by its id.
- A URL of this instance is read as Mastodon's router reads its own, but `/@user@<this domain>` finds the local account
  (where Mastodon 4.7.5 finds none, `resolve_url_service.rb:116`), a status id is matched as written (Mastodon casts
  `0123` to 123), and a URL RFC 3986 does not admit finds nothing (Mastodon: 404).
- With `resolve=true`, a query beginning `http://` or `https://` in any case is a URL, where Mastodon's `url_query?`
  takes lower case only (`search_service.rb:70-72`), so Mastodon answers an upper-case one with a text search, where
  Kopje answers empty lists on a miss or a type mismatch. Reason: a pasted URL wants what it names. Accepted,
  2026-12-01.
- `https:///…` and `https://\…` are read as WHATWG URL parsing reads them, where Mastodon's Addressable fails and it
  answers from stored data, at most a stored account of that exact string (`resolve_url_service.rb:38-62`). Reason: one
  parser reads every URL. Accepted, 2026-12-01.

### Polls

(`GET /api/v1/polls/:id`)

- A remote poll is refreshed when Mastodon's `Poll#possibly_stale?` holds, but at most once a minute whatever the
  outcome, where Mastodon tries at every read until one applies, and a failed refresh answers the poll as stored
  (Mastodon: 503 after a connection error or timeout); nothing is fetched while the instance does not accept writes, and
  a refresh whose poll was written after its attempt began (a vote, another `Update`) applies nothing.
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
- A list counts at most the newest 20 public entries of a hashtag's 7 days (200 in trends, MD-5), newer public boosts
  and unavailable authors' statuses taking those places uncounted, where one hashtag's read and writes
  (`/api/v1/tags/:id`) count every one; the cap bounds a list's reads (RES-7, its accepted risk). Accepted, 2026-11-29.
- `featured_tags/suggestions` reads the newest 1,000 statuses of the year as Mastodon 4.7.5 does, but a status pending
  removal keeps its place. The year starts at the request's millisecond, Mastodon's at a random millisecond of that
  second.
- A name past 256 code points or 1,024 UTF-8 bytes cannot be followed or featured (422
  `Name is too long (maximum is 256 characters)`, even one the account already holds, an import's) and is not learned
  from a remote account, where Mastodon checks only its format; the hashtag lists omit stored names past the bound or
  malformed; v2 search omits only those past the bound and shows a malformed one decoded.
- A `Tag`'s `name` is the normalized name, where Mastodon 4.7.5's is the stored `display_name`
  (`tag_serializer.rb:19-21`, `tag.rb:80-82`): Kopje keeps no table of hashtags. Accepted, 2026-11-29.
- An account follows at most `MAX_FOLLOWED_TAGS` (100) hashtags (422
  `Validation failed: You have reached the maximum number of followed hashtags`), where Mastodon 4.7.5 bounds the rate
  only (`tag_follow.rb:23`); home reads each followed hashtag on every page (RES-7, VIS-20). Accepted, 2026-11-29.

### Admin account actions

(`POST /api/v1/admin/accounts/:account_id/action`)

- No email is sent: Kopje has no mailer. `send_email_notification`, cast as Rails casts it, decides only the
  `moderation_warning` notification.
- `text` is at most 10,000 UTF-8 bytes without NUL (422
  `Validation failed: Text must be at most 10,000 UTF-8 bytes with no NUL`); Mastodon has no bound, and a NUL is
  its 500.
- Any non-blank `warning_preset_id` answers 404, as an unknown one does in Mastodon: Kopje has no warning presets.
  Mastodon's are made in its web admin pages (`admin/warning_presets_controller.rb`), which Kopje does not have, and its
  API has no route to make one. Not built, reopened when an operator wants stored warning texts; until then the admin
  sends the warning in `text`.
- Whether the target is notified is judged in the action's transaction, where Mastodon judges it later in
  `LocalNotificationWorker`, so a target suspended in between is notified in Kopje, hidden while suspended, and not in
  Mastodon; one suspended at the action and unsuspended before that worker runs is notified in Mastodon, never in Kopje.
- A warning's `appeal` is always `null`: appeals are not built, reopened when an operator needs them.
- There is no `/disputes/strikes/:id` page, which Mastodon 4.7.5's web client links from the warning
  (`moderation_warning.tsx:76`): without appeals there is nothing to do there, and the notification holds the text.
  Accepted, 2026-11-29.
- `type` `disable`, `sensitive` and `silence` answer 422, where Mastodon performs them
  (`admin/account_action.rb:4-10,57-68`): the three are not built, reopened when an operator needs a temporary
  restriction, and until then answering 422 is safer than accepting an action without effect. Accepted, 2026-11-14.
- A warning's `status_ids` is `null` when a restored report's stored ids are malformed; the action succeeds.
- Kopje keeps a warning only where it notifies one; Mastodon also keeps a strike for `suspend`, for a remote target and
  with the notification off, of which its API shows at most a suspension's.

### Remote suspension and instance domain blocks

(`POST /api/v1/admin/accounts/:account_id/action` and `/unsuspend` for a remote account, `/api/v1/admin/domain_blocks`;
R38 in [visibility.md](visibility.md))

- A `suspend` block deletes no content, only cached files, so that it stays reversible: the accounts show again once it
  is lifted. Mastodon deletes the accounts' data (`block_domain_service.rb:44-49`). Accepted, 2026-11-14.
- A suspension purges nothing, so that it can be lifted at any time with the account's data, where Mastodon deletes a
  suspended account after 30 days (`account/suspensions.rb:36-41`, `account_deletion_request.rb:13`,
  `scheduler/suspended_user_cleanup_scheduler.rb:21-36`) or through `DELETE /api/v1/admin/accounts/:id` (MD-2). A
  suspended remote actor's own `Delete` still applies ([visibility.md](visibility.md)). Accepted, 2026-11-14.
- A child `noop` block exempts its subdomains from a parent's `suspend`, where Mastodon suspends the domain and all
  subdomains.
- Severing writes no `severed_relationships` notification, for an instance domain block or a user's own, where Mastodon
  4.7.5 writes one for each (`block_domain_service.rb:52-64`, `after_block_domain_from_account_service.rb:60-65`): Kopje
  stores no severance events, and at this scale the admin can tell the members. Accepted, 2026-11-14.
- Severity `silence`, Mastodon's default (`domain_block.rb:14,24`) and so a create without `severity` too, answers 422,
  after a conflicting block's or an unknown id's answer as in Mastodon. Silencing is not built, reopened when an
  operator needs it; until then refusing is safer than accepting a block without effect. Accepted, 2026-11-14.
- A block's domain past `MAX_BLOCK_LABELS` (8) labels or comment past `MAX_BLOCK_COMMENT` (1,000) characters answers 422
  (a comment after a conflicting block's or an unknown id's answer), bounding the rule's suffix walk and a page of
  blocks, where Mastodon 4.7.5 bounds only a domain (`domain_validator.rb:4-7,29`). Accepted, 2026-11-29.
- A host is ruled and claimed without its trailing dots, so an actor on `blocked.example..` claims a handle on
  `blocked.example` (the id, its inboxes and every other stored URL keep their dots), where Mastodon's Addressable drops
  one dot and keeps two or more, so the actor claims a handle on `blocked.example..` (`tag_manager.rb:17-23`,
  `process_account_service.rb:143`); both blocks cover it (`domain_block.rb:68-75`, `domain_normalizable.rb:21-24`), and
  Kopje keeps one key for every check. Accepted, 2026-11-17.
- A suspended actor's `Update` of a status is ignored, where Mastodon 4.7.5 applies it
  (`process_activity_service.rb:87-93`, `activity/update.rb:29-43`): the suspension holds its content as it was (R38).
  Accepted, 2026-11-29.
- Unsuspension refetches nothing, where Mastodon refetches the actor (`unsuspend_account_service.rb:23-37`): Kopje
  applies a suspended actor's `Delete` of itself, so no deletion is missed. Accepted, 2026-11-29.
- Only retractions reach an unavailable account (VIS-30); a `Follow`, `Accept` or `Reject` is held until it is available
  ([visibility.md](visibility.md), "Held handshakes"), at most `HELD_REJECTS_PER_ACCOUNT` `Reject`s, a bound set by
  storage and recheck load; past it a further `Reject` to an unavailable requester is dropped, the owner's own included.
  Mastodon sends them (`reject_follow_service.rb:15-17`, `delivery_worker.rb:25-36`).
- Unsuspending an account a `suspend` block covers keeps it unavailable under the block, and one held by the block alone
  answers 403; Mastodon clears the suspension. An individual suspension survives the unblock, where Mastodon's
  `UnblockDomainService` lifts one whose timestamp equals the block's `created_at`.

### Notification fallbacks

(`supported_types`, Mastodon 4.7.5's `NotificationFallbackConcern`)

- The summary of an `admin.report`, a `moderation_warning` and a collection notification links `Visit <domain>.` to the
  instance's front page, where Mastodon links its web app and a strike's dispute page: Kopje has neither. Accepted,
  2026-11-15.
- Only those four types carry one: Kopje writes no other type past Mastodon's baseline, and a restored row of another
  such type has none.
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
  lists every error (a blank endpoint answers both of its own, `Endpoint can't be blank, Endpoint is invalid`);
  undecodable keys answer `Key p256dh is invalid` or `Key auth is invalid` (Mastodon:
  `is not a valid Ed25519 or Curve25519 key`), and an endpoint that is not a public https URL (PUSH-2) is
  `Endpoint is invalid`, where Mastodon takes any http(s) URL. Accepted, 2026-11-18.
- An empty `data[policy]` is `all`, and an unknown one answers 422
  `Validation failed: Policy is not included in the list` before the subscription is looked up, where Mastodon stores an
  empty or unknown one and pushes nothing for it (`Web::PushSubscription#policy_allows_notification?`), and answers 404
  with no subscription. Accepted, 2026-11-18.

### Request parameters

- The query and a urlencoded or multipart body are read as Rack and Rails nest them, and a name nested as two kinds
  (`limit=1&limit[]=2`) answers 400, as on Mastodon. The differences:
  - A `Content-Type` sent empty is read as urlencoded, as a POST body without one is; Mastodon answers 406.
  - The 400 comes only on the routes that read their parameters, after the token where the route checks one; Mastodon
    answers it on every route before the token, as Rack::Attack reads every request's parameters. The account lookup,
    oEmbed, the peer search and Kopje's own pages read their query themselves (the first of a repeated name) and refuse
    nothing.
  - A query or urlencoded body of more than 4,096 fields or 4 MiB, and a multipart body of 4,096 parts or 128 file
    parts, answer 400 where Mastodon answers 500, and
    400 answers carry a JSON `error` (`Malformed request body`) where Mastodon's are an empty HTML page.
  - A multipart part with an empty filename is a text value, as workerd's parser reads it, and counts as a text part
    toward those limits, where Rack drops it and counts it as a file part.
  - A multipart text part that is not UTF-8 has its bad sequences replaced, where Rails answers 400. A part with an
    empty name answers 400, where Rack reads it under its filename or content type.
- An array parameter (`media_attributes`, `keywords_attributes`, `fields_attributes`) sent as a Hash with no index
  (`keywords_attributes[id]=1&keywords_attributes[keyword]=a`) holds no object, where Mastodon reads its values as the
  objects (500 for a value that is not one) or, for `keywords_attributes` holding an `id`, as the keyword to update. A
  JSON body's objects under indexes are read in index order, where Mastodon reads them in the order sent.
- Mastodon 4.7.5 reads text sent as a file parameter through Paperclip (kt-paperclip 8.0.0, `DataUriAdapter` registered
  by `config/initializers/paperclip.rb:3`): a data URI is the file, empty text assigns nothing, and other text raises
  `NoHandlerError`, answering 500 on `POST /api/v{1,2}/media` (`api/v1/media_controller.rb:13-21`,
  `api/v2/media_controller.rb:4-12`) and 400 on `PUT /api/v1/media/:id`, a status edit's `media_attributes[][thumbnail]`
  and `avatar` and `header` (`concerns/error_responses.rb:8`). Kopje takes `file` as a multipart file only (any text
  answers 422 `Validation failed: File can't be blank`); thumbnails are below and profile images under "Profile
  credentials".
- Of repeated parts of a file parameter the last is read, as Rails assigns them, but a query value is read only when the
  body has none, where Rails lets the query win (actionpack 8.1.3.1 `lib/action_dispatch/http/parameters.rb:57`). While
  video and audio uploads are active, a request whose first `file` part is video or audio answers 422
  `Validation failed: File was sent more than once` to any later `file` part, file or text, where Mastodon takes the
  last.
- An integer parameter whose `to_i` is past 2^53 − 1 is read as 2^53 − 1, so oEmbed's `width` and `height` show
  9,007,199,254,740,991 for a larger `maxwidth` or `maxheight` where Mastodon shows the number sent; a JSON number past
  a Float's range (`1e400`) too, where Mastodon answers 500.
- A vote choice Ruby's `Integer()` cannot read (`08`, `1.5`, `1e0`, trailing text) answers 422
  `Validation failed: The chosen vote option does not exist`, and an empty one is dropped (none left answers 400), where
  Mastodon answers 500 to either. A choice holding a NUL is refused too, where Ruby reads some (`"0b1_0\u0000junk"` is
  2). Accepted, 2026-11-17.
- A `limit` whose `to_i` is 0 (`0`, `-0`, `abc`) answers `[]` without a `Link` on the timelines and notifications, as
  Mastodon's do, and reads as 1 on the other lists paged by `max_id` (but `limit=0` itself answers every item on
  `/api/v1/endorsements` and a list's members, as Mastodon's do). Mastodon 4.7.5 answers 500 on those
  (`Api::Pagination#pagination_max_id`).
- A cursor (`max_id`, `since_id`, `min_id`, each the last value sent) is read only as 1 to 19 decimal digits (`CURSOR`
  in `src/mastodon/pagination.ts`) and is otherwise ignored; a 19-digit value past a signed 64-bit integer is a cursor
  like any other, with no range refusal. Mastodon casts it by ActiveModel's integer type (`Paginable`, `5abc` as 5) or
  `String#to_i` on home and lists (`Feed#get`, `abc` as 0, an empty page). Accepted, 2026-11-18.
- The body of a `GET` or `HEAD` is not read; Mastodon reads a `GET`'s JSON body as its parameters, so `{"limit":1}`
  limits a page there. Accepted, 2026-11-18.
- A filter's array parameter sent as one value without `[]` (`context=public` on `POST /api/v1/filters` or
  `/api/v2/filters`) is read as a list holding it. Mastodon's strong parameters permit `context` only as an array and
  drop a single value, so its filter has no context and answers 422. Accepted, 2026-11-18.
- A JSON body holding an unpaired surrogate escape (`"\ud800"`) is read with that code unit, which the Store keeps as
  U+FFFD. Mastodon answers 400, or 500 for a lone low surrogate only in a key, as for an inbox body ("Reading inbound
  activities", below). Accepted, 2026-11-18.
- Text holding a NUL (a list's or filter's title, a keyword, a v1 filter's phrase, a report's comment, an account note)
  is stored as sent. An account note starting with a NUL, which SQLite's `length()` reads as empty, answers 422
  `Validation failed: Comment can't start with a NUL character`, and a collection's name of NULs alone, which are
  dropped, 422 `Validation failed: Name can't be blank`. Mastodon answers 500 to each, as PostgreSQL refuses a null
  byte. Accepted, 2026-11-18.
- A marker's `last_read_id` is kept as sent, up to `MAX_LAST_READ_ID` characters (`src/domain/markers.ts`); one that
  starts with a NUL answers 422 `Validation failed: Last read can't start with a NUL character`. Mastodon reads it as a
  bigint by `to_i` (`abc` as 0) and answers 200. Accepted, 2026-11-18.
- A report's `category` that is not blank and names no category (U+FEFF, an emoji, a NUL) answers 422
  `Validation failed: Category is not included in the list`; Mastodon answers 500, as its enum raises `ArgumentError`.
  Accepted, 2026-11-18.
- A domain sent to a domain block (`/api/v1/domain_blocks` and its preview, `/api/v1/admin/domain_blocks`) is trimmed of
  JavaScript's white space, where Mastodon's `TagManager#normalize_domain` strips only NUL and ASCII white space.
  Accepted, 2026-11-18.
- `GET /api/v1/domain_blocks/preview` answers 400 to an absent `domain` or one empty once trimmed. Mastodon requires
  none and counts the local accounts followed and following for an absent one. Accepted, 2026-11-18.
- A `thumbnail` on an image, and a status edit's `media_attributes[][thumbnail]` for any attachment, answer 422
  `Validation failed: Thumbnail must be blank` (empty text or JSON `null` is none). Mastodon accepts the edit's for a
  video or audio attachment (`update_status_service.rb:58`). Kopje has not built it, as it would run Images inside the
  edit and send an `Update`, and Mastodon's web client sends only `id`, `description` and `focus` on an edit
  (`actions/compose.js:204-219`), setting a thumbnail by `PUT /api/v1/media/:id`; reopened when a client is found
  sending it. An edit's entry is judged whenever it has an `id`, where Mastodon reads only the entries of the media the
  edit keeps (`update_status_service.rb:28,54-60`). It is judged before an upload's file is processed and before an
  edit's `media_ids` are looked up, where Mastodon may report other validation errors first or alongside it. A video's
  or audio file's thumbnail is under "Media".
- `PUT /api/v1/media/:id` judges its form before the upload's processing state, where Mastodon's `check_processing`
  answers 422 `Error processing thumbnail for uploaded media` first; a multipart body holding more than 1 MiB plus 16
  KiB besides a `thumbnail` file of up to 16 MB answers 413, as does a malformed one larger than that.
- An upload (`/api/v{1,2}/media`, `/api/v1/media/:id`) with more than 16 text pairs, the query's included, or a text
  value other than `description` and `thumbnail` past 20,000 UTF-16 code units, answers 422
  `Validation failed: A form field is too long`, so a small image cannot carry megabytes of text (RES-1); Mastodon has
  no such bound.
- A body or query past 10,000 generated parameter paths (object members, array objects and empty arrays; scalar array
  items do not count) or 2,097,152 flattened UTF-16 code units answers 413; Mastodon reads any number. Nesting past 32
  levels answers 400: Rack's `param_depth_limit` for the query and a form, as on Mastodon, and Kopje's own for JSON,
  where Rails' `JSON.parse` allows 100 (activesupport 8.1.3.1 `ActiveSupport::JSON.decode`, json 2.21.2).

### Paged status lists with request conditions

- An account's statuses and the hashtag timeline with conditions (`only_media`, `tagged`, `exclude_replies`, `local`,
  `all` and the like), and their public pages, read at most `CONDITION_WALK` index entries a page before applying them
  ([visibility.md](visibility.md), "Read bounds"), so a page can be short or empty, its `Link` continuing from the last
  entry read. Mastodon applies the conditions in SQL and answers a full page (`AccountStatusesFilter#results`,
  `TagFeed#get`); the account's statuses send `next` only from a full page (`accounts/statuses_controller.rb:42-44`) and
  the hashtag timeline from any page not empty (`timelines/base_controller.rb:4`). A client that stops at a short or
  empty page stops early. Accepted, 2026-11-11.
- The `Link` of `GET /api/v1/accounts/:id/statuses` keeps `exclude_direct`, so the next page leaves direct posts out
  too; Mastodon's drops it (`AccountStatusesFilter::KEYS` lacks it).
- `GET /api/v1/timelines/home` applies `exclude_direct`, `exclude_reblogs`, `exclude_quotes` and `exclude_replies` to
  the same merged window a page without them reads ([visibility.md](visibility.md), "Read bounds"), so a page can be
  short or empty, its `Link` continuing from the window's edge when the window was cut, an empty page linking back as
  well. Mastodon 5.0 filters the at most 800 entries of its cached feed before applying `limit` and links both ways only
  from a nonempty page (`Feed#from_redis`). Accepted, 2026-12-06.
- The official iOS app sends these from its filter menu and loads past an empty page only on a further pull: with 600
  boosts above 21 originals and `exclude_reblogs`, they took about five pulls on Kopje and none on Mastodon 5.0.
  Accepted, 2026-12-11.
- Home's `exclude_replies` leaves out every reply. Mastodon 5.0 keeps one whose `in_reply_to_id` is null or the viewer's
  account id (`feed.rb:30`); the client asked for no replies.
- Home's `exclude_*` are read as Rails casts booleans (`false`, `0`, `f`, `off`, their capitals, a blank value and a
  bare name do not exclude); Mastodon 5.0 excludes on any value but a bare name, `exclude_reblogs=false` included.
- Home's `exclude_quotes` leaves out a status with a stored quote in any state, a Tombstone `quote` included. Kopje
  stores a quote from the first http(s) URI among the first elements of `quote`, `_misskey_quote`, `quoteUrl` and
  `quoteUri`, and Mastodon from the first value or object id (`StatusParser#quote_uri`), so a status whose quote
  properties name no http(s) URI though one is a non-Tombstone reference, or whose URI is its own, is shown on Kopje and
  left out on Mastodon, until that ingestion gap is closed (#1987).

### Notification policy

(`PATCH`/`PUT /api/v1/notifications/policy` and `/api/v2/notifications/policy`; the policy's conditions themselves
follow 4.7.5)

- The v1 booleans (`filter_not_following` and the rest) are read as Rails casts booleans, so `0`, `f`, `false`, `off`,
  their capitals and a blank value accept. Mastodon's setters take any value Ruby holds true (`notification_policy.rb`),
  so a form's `false` filters there; clients mean these as booleans. Accepted, 2026-11-15.
- A v2 value other than `accept`, `filter`, `drop` or 0 to 2 answers 422 `'<value>' is not a valid <field>` and changes
  nothing; Mastodon's enum raises an error no handler rescues (500). Accepted, 2026-11-15.

### Notifications and timelines

(`GET /api/v1/notifications`, `/api/v1/timelines/home`, `/list/:id`, `/public` and `/tag/:hashtag`)

- A page links `next` only when it is full or was cut at its byte or candidate bound, as every Kopje list paged by
  `max_id` does (`src/mastodon/pagination.ts`) and Mastodon's other lists do (`records_continue?`). On these five
  Mastodon 4.7.5 links `next` from any page not empty (`notifications_controller.rb:75-76`,
  `Api::V1::Timelines::BaseController`). The link timeline keeps Mastodon's rule. Accepted, 2026-11-18.

### Grouped notifications

(`GET /api/v2/notifications`; the bounds are RES-7 in [threat-model.md](threat-model.md))

- A page's walk reads at most `GROUP_WALK` notifications, shown or hidden; a walk that meets more of its groups ends
  with the groups found, its `Link` continuing from the last notification read. A group is read through at most
  `GROUP_COUNT` notifications at each end, so a larger group counts at most `GROUP_COUNT`. Mastodon reads every
  notification of the group in the page's range (`NotificationGroup.load_groups_data`).
- A page's group reads share one work budget; a page that would pass it holds the groups proven so far, or its first
  group alone, and its `Link` continues from its last group, so the next page finds the rest. This shortens a page whose
  groups hold more than about 6,000 / `limit` notifications each, or one cut by bytes after more than 40 groups.
  Mastodon has no such bound. Accepted, 2026-11-14.

### Home and lists

(`/api/v1/timelines/home`, `/api/v1/timelines/list/:id` and their streams; Mastodon's `FeedManager#add_to_feed`)

- Every boost by a followed account that passes the follow's options is shown and streamed, also when the original or
  another boost of it is newer. Mastodon leaves such a boost out when the original or a boost of it is among the 80
  newest feed entries as it arrives (`REBLOG_FALLOFF`), unless the user turned off `aggregate_reblogs`. Kopje reads home
  and lists from stored statuses on each request and keeps no record of a feed's order when a boost arrived. Accepted,
  2026-11-15.
- Once a remote account's `Undo` of its `Accept` turns a local account's follow back into a request, home stops showing
  the statuses the follow brought, those received before included, as home reads accepted follows on each request; one
  that reaches home otherwise stays. Mastodon's `revoke_request!` does not unmerge the feed (`follow.rb`), so they stay
  until they fall off. Accepted, 2026-11-18.
- The same `Undo` takes the account out of the local account's lists, which then show none of its statuses, as a list is
  read from its accepted members on each request. Mastodon's cascade unmerges nothing and its list reads the merged feed
  (`Api::V1::Timelines::ListController`, `ListFeed`), so they stay until they fall off. Accepted, 2026-11-18.
- Home and the `user` stream show the user's own boosts, and `/api/v1/preferences` reports `displaying:own:boosts` and
  `displaying:own:posts` true. Mastodon 5.0 adds own boosts to home only with the web setting `display_own_boosts`, off
  by default (`user_settings.rb`, `FeedManager#push_to_home`); ones cached before the upgrade can stay, turning the
  setting off removes them (`MultiMergeIntoOwnHomeWorker`) and a regenerated feed can bring recent ones back
  (`FeedManager#populate_home`). Kopje has no such setting, and following 5.0's default would hide every own boost with
  no way to show them again. With the setting on, Mastodon still leaves an own boost out when its original is already in
  home (`FeedManager#add_to_feed`); Kopje shows it above the original and streams it. Accepted, 2026-12-06.

### Feed streams

(the `public*` and `hashtag*` streams of `/api/v1/streaming`; Mastodon's `FanOutOnWriteService` and its streaming
server's per-connection filter; R33 in [visibility.md](visibility.md))

- A status on these streams is presented as REST presents it to the subscriber, its viewer flags, votes, quote approval
  and state, card `missing_attribution`, feature approval and `filtered` included (`test/streaming/public.test.ts`).
  Mastodon renders these streams once with no viewer (flags and votes absent, quote and feature approval `denied`,
  quotes judged for a signed-out reader) and adds `filtered` from keyword filters alone, so its web client shows the
  subscriber's favourite and bookmark as unset after a `status.update` (Elk keeps its marks). Accepted, 2026-11-16.

### Admin measures and retention

(`POST /api/v1/admin/measures` and `/retention`; the keys not served are MD-2)

- `instance_media_attachments` counts the bytes Kopje's remote media cache holds for the domain's attachments (files,
  icons and stills) while it holds them, not avatars, headers or emoji, and whatever the account's or domain's state;
  Mastodon counts each attachment's original and custom thumbnail (`combined_media_file_size`) until its files are
  removed. `human_value` is ActiveSupport 8.1.3.1's `number_to_human_size` in English, where Mastodon uses the request's
  locale. A cached file whose slot names another account than its attachment's, which no Kopje path writes, answers 422
  for the slot's domain, and the attachment owner's domain answers without those bytes.
- A cached file with a ledger no Kopje writer produces answers 422
  `measure instance_media_attachments: stored values not readable; the total is not known`, with or without dates. A
  Store imported from a dump counts 0 until the cache fills again, and after a point-in-time restore the total follows
  the ledger, as `kopje.remote_media.usage` does, until its validation.
- An absent, null or empty `domain` counts 0, since the request names no server. Mastodon
  (`Account.where(domain: params[:domain])`) counts the local accounts and their follows, statuses, reports and media
  for an absent or null one without `include_subdomains`, and nothing for an empty one
  (`instance_accounts_measure.rb:20-24`, `instance.rb:30`). Accepted, 2026-11-29.
- A `domain` is trimmed and normalized as a domain block's (`blockedDomain` in `src/platform/domain-name.ts`); Mastodon
  reads it as sent, so capitals or Unicode count no account there.
- `include_subdomains` is read as Rails casts a boolean; Mastodon takes any value sent as true, `"false"` included.
- `active_users` counts exactly the local accounts with a login on each UTC day of its window, where Mastodon estimates
  with HyperLogLog, since Kopje stores one row per account and day. `activity_api_enabled` does not turn it off, as on
  Mastodon. Accepted, 2026-11-29.
  - Its window is the dates as written, one point a day; one past 366 days answers 422 `date range too long` (the series
    is bounded by its window, so it is capped as the other keys' axis is, but on the written dates), and dates in
    reverse order answer `"0"` and `data` `[]`, since an empty window has no day to count, where Mastodon answers 500.
  - Days before migration `0072_activity_tracking` and outside the kept days (RES-4 in
    [threat-model.md](threat-model.md)) read 0, and more than 20,000 candidate login rows answer 422
    `too many logins to count (more than 20000); the total is not known`, as the read is exact or refused (RES-7).
- `active_users`, `new_users`, `opened_reports` and `resolved_reports` without both dates answer 422; Mastodon
  answers 500. Accepted, 2026-11-29.
- `start_at` and `end_at` are read as ISO 8601 only, and only when the written date and the UTC instant lie from
  1583-01-01 to 9998-12-31, so every date of the answer has four digits; any other answers 422 `Invalid date supplied`.
  Mastodon's measures read whatever `DateTime.parse` reads and Mastodon 4.7.5's retention whatever `Date.parse` reads
  (`October 1, 2026`, or `2026-10-01T25:00:00Z` as its date).
- A measure's date of JavaScript's white space alone (U+FEFF included) is absent, and one of U+0085 alone is a date that
  does not parse (422). Mastodon's `String#to_datetime` reads a value blank to Rails (U+0085 included) as absent, so
  U+FEFF fails there. Retention requires both dates as `params.require` does. Accepted, 2026-11-18.
- `previous_total` is counted in the proleptic Gregorian calendar, where Ruby's `Date` is Julian before 1582-10-15, so
  it can differ for a window starting in 1583.
- A measure past the bounds of its walk or request ([visibility.md](visibility.md), the admin measures) answers 422 and
  no count, never an undercount; rows not in the total (pending requests, accounts being deleted, accounts without a
  cached file) count toward the walk's bound. So does a stored time not in the ISO form Kopje writes (an import's) where
  the answer needs it (always for `new_users`, `opened_reports` and `resolved_reports`; for an `instance_*` measure only
  when its series has a point). Mastodon sets no bound on the walk, and Mastodon 4.7.5 clamps a `start_at` more than two
  years before `end_at` to two years, where Kopje refuses a range past `MEASURE_DAYS` days.
- `instance_follows` and `instance_followers` date a request accepted before Kopje 0.10.0, or converted from legacy
  wildebeest, by the request, as no acceptance time was stored; Mastodon dates it by its acceptance
  (`follow_request.rb:33-45`). The totals are the same. Accepted, 2026-11-29.
- Each request reads the Store; Mastodon caches each measure for 5 minutes.

### Custom emoji

(the `CustomEmoji` entities of a status, its poll and an account, and `GET /api/v1/custom_emojis`)

- A local emoji's category is a name with no featured emoji, so the listing shows `featured: false` beside each
  `category`.
- A remote emoji's `url` is Kopje's cached copy on the instance's origin (`/media/r/…`) once the cron fetched it, and
  `static_url` a still of it, or the cached file itself when no still can be made, where Mastodon serves its own copy
  and a static PNG it generates. Only PNG, GIF and WebP below 256 KiB from https URLs are cached, anything else keeping
  the remote URL, where Mastodon does not save an emoji whose image fails. Under a domain block with `reject_media` none
  is listed, as on Mastodon.
- Only a snapshot's first `EMOJI_CACHE_LIMIT` entries take their cached URLs, as reading more would pass the Store's
  memory bound for a page, and entries are shown up to `MAX_EMOJIS` and within `STATUS_EMOJIS_BYTES`,
  `ACCOUNT_EMOJIS_BYTES` or `MOVED_EMOJIS_BYTES`, so a snapshot can show fewer entries once its longer cached URLs are
  used. Mastodon lists every emoji it resolves, with no byte bound.
- A moved-to account lists only the emoji its cut display name references, and a poll only those of the status's shown
  entries its options reference. An entry whose stored URL no longer passes normalization is dropped.
- Edit history shows each version's stored snapshot with its remote URLs and lists none under `reject_media`; Mastodon
  4.7.5 looks the shortcodes up in its current emoji table (`status_edit.rb:76-83`, `custom_emoji_serializer.rb:13-19`).
  The remote URLs are an accepted risk ([threat-model.md](threat-model.md), "Accepted risks", "edit history included").
  Accepted, 2026-11-29.
- A cached emoji is deleted `EMOJI_UNSEEN_MS` after the last snapshot naming it was stored
  (`src/domain/remote-media.ts`), or once a domain block covers its domain or rejects its media, when the cron reaches
  it, then showing its remote URL until a new snapshot names it again. Mastodon 4.7.5 deletes a remote emoji by no time,
  only on a domain's purge or block, `tootctl emoji purge` or an admin's deletion (`purge_domain_service.rb:24-26`,
  `block_domain_service.rb:32-36`, `clear_domain_media_service.rb:31-35`, `lib/mastodon/cli/emoji.rb:121-130`,
  `form/custom_emoji_batch.rb:94-101`). The cache is bounded and disposable (MEDIA-7). Accepted, 2026-11-29.

### Media

(the `MediaAttachment` entity)

- A local status image is JPEG, PNG, GIF, WebP or AVIF by its signature (an avatar or header not AVIF) and is served as
  PNG for a PNG and WebP for the rest, within `IMAGE_MATRIX_LIMIT` pixels and `FULL_EDGE` (`src/platform/images.ts`), as
  Images' output is PNG or WebP only, the formats whose metadata it discards (MEDIA-3). Mastodon 4.7.5 keeps a JPEG, PNG
  or WebP in its format (re-encoding a local one to strip its metadata, `lazy_thumbnail.rb:22-37`), makes a GIF a video,
  converts HEIC, HEIF and AVIF to JPEG, and fits a status image within 8,294,400 pixels
  (`media_attachment.rb:64-65,75-97,323-329`). Accepted, 2026-11-29.
- A status image may be AVIF, listed in `supported_mime_types`, which Mastodon 5.0 dropped in a security fix
  (GHSA-62j4-hvj7-px3f, mastodon#40542; `IMAGE_MIME_TYPES`, `media_attachment.rb:53,64-65`). Kopje hands it to
  Cloudflare Images; whether the flaw can reach Images' decoder is not known. Accepted, 2026-12-06.
- Video and audio uploads, while the media processor accepts them ([media-processor.md](media-processor.md) holds the
  renditions, limits, waits and their messages), are always re-encoded, where Mastodon passes an H.264 and AAC MP4
  through:
  - A file is at most 90 MiB (`video_size_limit` 94,371,840; Mastodon takes 99 MiB), refused past it with 422
    `Validation failed: File file size must be less than 90 MB`. v1 answers 503 past `V1_TIME_MS`, where Mastodon's
    waits as long as processing takes. Two uploads processing make a third answer 503.
  - A failed processing is not run again: an upload is one unit of work, finished only by the invocation that started it
    (MEDIA-8 in [threat-model.md](threat-model.md)), and the user uploads the file again, which is a new upload charged
    to the month's budget. Mastodon retries the job once (`post_process_media_worker.rb:6`). One automatic retry of an
    `unavailable` or `timeout` failure is not built; uploads seen failing that way and passing when sent again reopen
    it.
  - Video past 600 s, audio past 20 minutes and a file past the processing envelope answer 422
    `Validation failed: File is too long or too large to process` (v1 at once, v2 on the GET), where Mastodon has no
    such limit.
  - An audio file has no artwork (`preview_url` null) unless it has a custom `thumbnail`, where Mastodon extracts the
    embedded cover (`lib/paperclip/image_extractor.rb`). Extraction is not built: the container maps only the first
    audio stream and ignores an attached picture (`container/server/plan.go`, `selectStreams`). A request to show a
    file's own cover reopens it; until then the cover can be sent as the `thumbnail`.
  - While the processor is not accepting, or under a `Content-Type` other than the plain `multipart/form-data` every
    common client sends, they answer 422 `Validation failed: File content type is invalid` (under such a `Content-Type`
    the request is read as an image's, so a file over 16 MB is refused for its size first).
  - With several errors in its form, an upload may report another than Mastodon, as Kopje judges parts as they stream. A
    second `thumbnail` answers 422 `Validation failed: Thumbnail was sent more than once`, where Rails reads the last.
    An empty text `thumbnail` is not counted, so the part beside it is the thumbnail even when the empty one comes last,
    where Rails reads that last part as none; before an image `file` the last `thumbnail` counts, as on the image path.
    Parts before the `file` part past `MEDIA_BODY_LIMIT` (`PREFIX_THUMBNAIL_LIMIT` with a `thumbnail` file) answer 422
    `Validation failed: File file size must be less than 16 MB`; Mastodon has no such bound.
- A video's or audio file's custom `thumbnail` is made by Images as an image upload is (its preview at most 640 pixels
  an edge, where Mastodon's is 230,400 pixels), and a non-empty text one, a data URI, which Mastodon accepts, included,
  answers 422 `Validation failed: Thumbnail content type is invalid`. It is taken up to `IMAGE_SIZE_LIMIT` (16,777,216
  bytes, which Mastodon's `less_than` 16 MB refuses) and past it answers 422
  `Validation failed: Thumbnail file size must be less than 16 MB`. A `PUT /api/v1/media/:id` with one counts toward the
  30 uploads per 30 minutes, where Mastodon throttles `POST` only. While processing, its owner sees the thumbnail's
  `preview_url`, `meta.small` and `blurhash`, where Mastodon masks only `url`, and an audio upload's cover art does not
  replace it, where Mastodon's worker does. Removing it (JSON `null`, or the key without a value) leaves `meta.small`
  and `blurhash` the upload's own, where Mastodon keeps the removed thumbnail's.
- On Cloudflare Free and Pro a body past the zone's 100 MiB request limit is refused by Cloudflare (413, not Mastodon
  JSON), so a file near 90 MiB leaves little for its thumbnail, which can go by `PUT`.
- No Kopje media has `meta.colors`; Mastodon's web audio player then uses its default colours.
- A local attachment's `Document` writes `duration` to the millisecond (`PT29.964S`) and only for stored seconds from
  1/48,000 to `AUDIO_DURATION_LIMIT`, the verifier's range; Mastodon writes its stored seconds as they are (ffprobe's,
  to the microsecond). The API's `meta` shows a local upload's stored duration within that range only.
- A local upload's `blurhash` (avatars and headers included; 4 × 4 components, alpha dropped) is computed from Images'
  RGBA output of Kopje's 640-pixel preview, fitted by area averaging where vips resamples, so it may differ from
  Mastodon's; when that fails the upload keeps `blurhash` null, where Mastodon fails the upload. An upload stored by an
  earlier release keeps null until the media rebuild makes its row again. A Note's `Document` carries `blurhash` only
  when the attachment has one, where Mastodon writes null.
- A local status's Note gives an attachment's `width` and `height` only as whole numbers from 1 to 100,000, which
  Kopje's receiver accepts; Mastodon writes each value of its `meta.original` that passes Rails' `present?`. Only a
  converted or imported row holds another value, and its dimension is left out. Accepted, 2026-11-29.
- A remote attachment's `blurhash` is kept when the whole string is base83 of the length its components give, where
  Mastodon's character check is line-anchored (`media_attachment_parser.rb:51-59`), so Mastodon can keep a value holding
  a line break. An attachment stored by an earlier release shows null until its next accepted explicit `Update`.
- A remote attachment's description is read as Mastodon 4.7 reads it (`summary`, else `name`), except that one Mastodon
  cannot read (a numeric `@value` or language-map value) is none, where Mastodon fails the activity.
- A remote attachment's `url` is Kopje's cached copy (`/media/r/…`) once the cron fetched it, else its remote URL, and
  `preview_url` its cached icon or image still, else the remote icon, else `url` for an image or an unknown file; an
  icon that is the file itself (its fragment aside) counts as none. Mastodon shows its own copy and a `small` style it
  makes from every image, video and gifv; Kopje makes none.
- A remote video or gifv with no icon, cached after the operator turned remote stills on, shows a still Kopje made (and
  the still's `blurhash` when it has none), else `/assets/video-poster.png`, never the video file, which a client would
  fetch whole, nor `null`, which Mastodon for Android drops as invalid.
- A remote attachment is cached only when it arrived within `MEDIA_CACHE_RETENTION_DAYS`, and its copy is deleted once
  older, then showing its remote URL. Mastodon 4.7.5 deletes no attached file for its age by default
  (`vacuum/media_attachments_vacuum.rb:10-13,47-49`) and serves one it no longer holds through its media proxy
  (`media_attachment_serializer.rb:16-38`, `media_proxy_controller.rb:17-23,39-44,54-56`). The cache is bounded and
  disposable (MEDIA-7), the remote URL its fallback ([threat-model.md](threat-model.md), "Accepted risks"). Accepted,
  2026-11-29.
- Only what the Worker can check and strip by its bytes is cached, as it decodes no remote image (NET-3): images (JPEG,
  PNG, GIF, WebP and AVIF; not HEIC or HEIF) below 16 MiB and `REMOTE_IMAGE_MATRIX_LIMIT` pixels with no rotating
  metadata (an AVIF without Exif or XMP items or an image sequence), MP4, M4A, WebM, MP3, FLAC and WAV below 40 MiB with
  a declared length (an MP4 only when faststart), and icons below 2 MiB (`src/platform/remote-media-bytes.ts`). The rest
  keeps its remote URL, where Mastodon takes 16 MB images and 99 MB video, and a GIF past 921,600 pixels is cached here
  where Mastodon refuses it. Accepted, 2026-11-29.
- A remote attachment's dimensions, duration and focus come only from what its sender declared, as the Worker decodes no
  remote file (NET-3); Mastodon 4.7.5 measures the files it downloads (`media_attachment.rb:263-271,384-427`,
  `activity/create.rb:312-332`). Each `width` and `height` is accepted as a whole number from 1 to 100,000 and
  `duration` in the fixed-length subset of XSD `duration` (Mastodon's `PT1.0e-05S` is none). A remote attachment's
  `meta` never holds `small`, a frame rate or a bitrate, and is null when nothing declared is accepted. Edges are shown
  only as a pair, since Mastodon's web client zooms from both (`media_modal.tsx:187-223`, `zoomable_image.tsx:23-45`); a
  duration is shown on any type, so an `original` with only a duration is a shape Mastodon's API never gives; Mastodon's
  web client chooses the player by `type`, and other clients may read it otherwise. Accepted, 2026-11-30.
- A domain block with `reject_media` caches nothing of the accounts it rules or the emoji of its domains, and the cron
  deletes the copies already cached. The longest matching block rules, so a nearer block without the flag keeps its
  subdomains cached; Mastodon's `ClearDomainMediaService` deletes every subdomain's copies once. The rule is read live
  with each answer, except answers already cached (15 s, served stale 30 s more and up to 86,400 s on an error, for the
  anonymous API; 300 s for the instance API; 60 s for the public pages; 180 s for the embed), and each attachment it
  rules is `unknown`, with `url` and `preview_url` on `/media_proxy/<id>/original` and `/small`, which answer 404;
  Mastodon does so only for media received under the rule.
- Edit history shows each version's attachments as recorded then, never a cached copy, and withheld as above under
  `reject_media`; Mastodon shows the current attachment's for every version (`status_edit.rb:27-31,85-96`). A version is
  the JSON recorded with the edit, and a cached file belongs to a current attachment only. The remote URLs are an
  accepted risk ([threat-model.md](threat-model.md), "Accepted risks", "every attachment of the edit history").
  Accepted, 2026-11-29. A version recorded by an earlier release, or converted from an earlier installation, shows
  `remote_url`, `preview_remote_url` and `blurhash` null, except that a withheld converted version names its stored file
  as `remote_url` unless that file is on the instance.
- A `focus` that is not blank is read as two numbers by JavaScript's `parseFloat`, each clamped to −1 to 1, one missing
  or unreadable as 0 (`src/domain/media-focus.ts`), so U+FEFF or an emoji is `{x: 0, y: 0}`. Mastodon reads each by
  Ruby's `to_f`, unclamped, and a missing second as nil (`MediaAttachment#focus=`). Accepted, 2026-11-18.
- A remote attachment's `focalPoint` is read as an upload's `focus` from a string or a list's first two entries, clamped
  (`src/federation/remote-status.ts`). A coordinate past the double range (`1e400`) is 0, where Mastodon stores `null`,
  and `parseFloat` stops where `to_f` reads on (`"0.1_5"` is 0.1, 0.15 on Mastodon). Mastodon casts every entry by
  `to_f`, unclamped, and fails the whole activity on one it cannot cast or a `focalPoint` of another shape, which Kopje
  reads as none, an `Update` then keeping the stored focus. An LD-signed activity's is read in the shape sent, where
  Mastodon compacts it under its `@list` term. Accepted, 2026-11-18.

### Filters

(a status's `filtered`, Mastodon's `CustomFilter#to_regex` over `Status#searchable_text`)

- Keywords are matched on at most `MAX_FILTER_TEXT` code units of each status's searchable text (its media descriptions
  last), and one answer's statuses, quoted statuses and boosted originals share `MAX_FILTER_REQUEST_TEXT`
  (`src/domain/filters.ts`), so a keyword deep in a long status of a very large answer may be missed where Mastodon
  matches it. Filter statuses always match. The caps bound a request's matching (RES-1, RES-7; VIS-18). Accepted,
  2026-11-29.
- An account holds at most `MAX_FILTERS` filters, a filter `MAX_FILTER_KEYWORDS` keywords and `MAX_FILTER_STATUSES`
  statuses (`src/domain/filters.ts`); one more answers 422
  (`Validation failed: You have reached the maximum number of filters`, `... of keywords for this filter`,
  `... of statuses for this filter`). Mastodon 4.7.5 bounds only a title's 256 characters and a keyword's 512
  (`custom_filter.rb:33,46`, `custom_filter_keyword.rb:20-22`). The caps bound every presentation's matching (RES-1,
  RES-7). Accepted, 2026-11-29.
- A status stored before Kopje measured its text (an upgrade, a cutover, an import) counts at an upper bound of its
  length, so an answer of such statuses may be cut and a keyword missed though its text would fit.
- A remote status's lines end at every `<br>` of its sanitized HTML, whatever its spelling or attributes, where
  Mastodon's `PlainTextFormatter` breaks only at `<br>`, `<br />` and `</p>` as the raw HTML writes them and matches a
  keyword across the others.
- A keyword's `whole_word` sent as an empty string or JSON null is read as not sent (a new keyword is whole-word, an
  existing one keeps its value) on every route that takes it; Mastodon casts it to nil, which its `NOT NULL` column
  refuses with 500 (`ActiveRecord::NotNullViolation`). Accepted, 2026-11-17.

### Posting

(`POST` and `PUT /api/v1/statuses`)

- A form's empty `media_ids[]=` reads as no media, as JSON `[]` does; Mastodon answers 422
  `Media 0 not found or already attached to another post`.
- A post or content edit whose activity would pass `DELIVERY_BYTES`, under the 1 MiB inboxes accept (RES-3 in
  [threat-model.md](threat-model.md)), answers 422 `Validation failed: Text character limit of 500 exceeded`, so the
  post does not go out unseen; Mastodon sends it, and an inbox answers 413. A scheduled post is judged when scheduled
  only. Accepted, 2026-11-30.
- Media a scheduled status holds cannot be attached by another post (422, not found), which keeps the scheduled post
  whole; Mastodon 4.7.5's `POST` attaches it (`post_status_service.rb:205` reads only `status_id`). Accepted,
  2026-11-29.
- `GET /api/v1/scheduled_statuses` answers within 8 MiB, a cut page linking on from the last one shown. An imported
  scheduled status whose `scheduled_at` is not a time shows `scheduled_at: null`, and one whose parameters cannot be
  read, which Mastodon cannot store, is left out and dropped when due.
- A status the cutover converted with a video among images is edited and published as before, where Mastodon refuses the
  edit; a new set of media is refused as on Mastodon.
- An image reservation that never completed, and a video or audio upload still being sent, are not found (Mastodon has
  no such state).
- A `scheduled_at` of white space alone (a space, U+0085, U+FEFF) answers 422 `Record invalid`, and an empty one is
  absent. Mastodon's `String#to_datetime` (`PostStatusService`) reads a value blank to Rails as absent, posting at once,
  and refuses U+FEFF. Accepted, 2026-11-18.
- A scheduled post that fails the validation of the status it would publish answers the detailed 422 an immediate post
  answers, which tells the client what to correct; Mastodon 4.7.5 answers 422 `{"error":"Record invalid"}`
  (`post_status_service.rb:146-166`, `api/error_handling.rb:7-9`). Mastodon's media checks and its direct-quote
  safeguard (`post_status_service.rb:112-120,197-212`) answer their own 422 for a scheduled post too; it runs the
  safeguard before it processes the mentions, where Kopje resolves them first. Accepted, 2026-11-30.
- An edit that sends a poll without `options[]` answers 422 `Validation failed: Choices can't be blank, …` and changes
  nothing. Mastodon 4.7.5 assigns the poll nil choices and `Poll#reset_votes!` raises on them
  (`update_status_service.rb:89-100`, `poll.rb:86-87`), answering 500 with the edit rolled back. A structured refusal
  states the same outcome. Accepted, 2026-11-30.
- Kopje checks the text, poll, `scheduled_at` and visibility before it looks the media ids up
  (`src/mastodon/statuses.ts`), where Mastodon 4.7.5 looks them up first (`post_status_service.rb:197-212`,
  `update_status_service.rb:69-83`) and checks the text and the poll as it saves (an edit its poll first,
  `update_status_service.rb:26-32`), so a request with several errors may be answered another of them.
- A scheduled post whose text is blank and whose content warning is not, quoting nothing, is scheduled and published
  with the warning as its text, no warning and `sensitive` true, as an immediate post is. Mastodon drops the warning
  from the stored parameters (`PostStatusService#scheduled_options`), so its publication fails without media and loses
  the warning with media.
- `unexpected_accounts` lists the accounts that fit the 8 MiB answer, and a scheduled post's parameters must fit 128 KiB
  of JSON (`Record invalid`). Numbers in a JSON `allowed_mentions` are kept as strings in a scheduled status's `params`,
  where Mastodon keeps the JSON types.
- A post, a scheduled post or an edit resolves the unknown `@user@host` addresses of its text before it is written
  (`src/domain/mention-addresses.ts`) as `ProcessMentionsService` does, but:
  - At most `MENTION_ADDRESSES_PER_POST` unknown addresses a request are resolved, the first in text order; the others
    stay text. Mastodon has no cap. Accepted, 2026-11-27.
  - Only the account whose address WebFinger confirms as the one typed is mentioned; an alias, a split-domain account's
    server host (`user@web.example` for `user@example`) or an old domain stays text, though the requests are made.
    Mastodon follows the WebFinger subject, mentions that account and writes its address into the text
    (`resolve_account_service.rb:91-105`, `process_mentions_service.rb:62`), so a client that lists the account search
    resolved for the alias in `allowed_mentions` gets the alias as text here. Following the subject is not built, for
    now: Kopje finds a mention's account by the address in the text, at the write, at a scheduled post's publication and
    at every edit, so mentioning another address's account needs the stored text rewritten or the typed address stored
    with the account. A post found reaching nobody because its address was typed as an alias or a server host, where
    search resolves the same address, reopens it. Accepted, 2026-11-27.
  - An address on a domain the author blocks is not fetched and does not count toward the cap; Mastodon fetches it and
    then drops the mention. The text is the same.
  - A scheduled post's addresses are resolved when it is scheduled, in the request, under its fetch budget; publication
    runs in the cron's round and fetches nothing (RES-6 in [threat-model.md](threat-model.md)). So its publication
    mentions whatever usable account holds each address then, and an address that did not resolve at scheduling stays
    text; Mastodon resolves at publication (`publish_scheduled_status_worker.rb:8-17`). The remote server sees the
    requests at scheduling, also for a post later deleted. Accepted, 2026-11-27.
  - An actor that answers 410 here leaves its address as text and deletes nothing; Mastodon queues the deletion of a
    stored actor that answers 410, and Kopje will remove it as its search does (#2029).
  - A post or edit refused after resolution, an edit that changes nothing, and a repeat of a key may have made the
    requests; a refused post keeps the accounts it stored, as Mastodon does.
- An `Idempotency-Key` lasts one hour after the status or scheduled status it made, or after a scheduled post's
  publication within that hour. A repeat answers the scheduled status it made, so that a retry learns its outcome
  (OPS-3 in [threat-model.md](threat-model.md); Mastodon answers 404 for an immediate repeat), and a key whose scheduled
  status's parameters cannot be read posts anew (above).
- A key whose status was deleted posts anew, where Mastodon answers 404 within the hour
  (`post_status_service.rb:234-240`); Kopje will answer 404 too (#2028).
- An app no user has authorized is evicted when a registration finds 500 such apps (RES-6 in
  [threat-model.md](threat-model.md)), where Mastodon removes an app only when its owner deletes it and bounds
  registration by its throttle alone (`rack_attack.rb:112-114`). A status whose app is gone (from a dump or legacy
  import) shows `application: null`, and such a scheduled status is published, where Mastodon drops it.
- An edit whose only change is `quote_approval_policy` is sent as an edit but records no history entry and keeps
  `edited_at`, as the policy is not part of a status's versions. Mastodon counts it as an edit
  (`app/services/update_status_service.rb:31,121,124,126,170-176` in v4.7.5). Accepted, 2026-11-15.

### Streaming

(`status.update` and `delete`; Mastodon's `FanOutOnWriteService`, `RemoveStatusService` and
`BatchedRemoveStatusService`; VIS-26 in [threat-model.md](threat-model.md))

- A quote's state change sends `status.update` for the quoting status whatever made it, as Kopje verifies a received
  quote after storing the status, where Mastodon decides inline before its fan-out
  (`app/lib/activitypub/activity/create.rb:81-93` in v4.7.5) and streams no rejection (`activity/reject.rb:37`) nor a
  revocation's rejection of the other quotes naming the stamp. A reset of an accepted quote by an `Update` and the
  round's decision are two events where Mastodon sends one. A repeated `QuoteRequest` of a quote already accepted sends
  none, where Mastodon broadcasts again (`activity/quote_request.rb:41`). Each event reaches only the listeners REST
  would show the status to (R33). Accepted, 2026-11-16.
- A status deletion streams `delete` for at most `CAPTURE_LIMITS.boosts` boosts of it per listening viewer on `user` and
  list streams (R32 in [visibility.md](visibility.md)). Mastodon v4.7.5 handles every reblog
  (`app/services/remove_status_service.rb:109-117`), streaming `delete` for each only when `remove_from_feed` removes it
  from that feed (`app/lib/feed_manager.rb:85-95,112-122,585-592`). Accepted, 2026-10-16.
- Purging a deleted account streams no `delete` (R32 in [visibility.md](visibility.md)). Mastodon v4.7.5's
  `DeleteAccountService#purge_statuses!` (`app/services/delete_account_service.rb:165-171`) streams `delete` through
  `BatchedRemoveStatusService` (`app/services/batched_remove_status_service.rb:35-102`) on home and list streams, and on
  public and hashtag streams for public statuses of the last two weeks. Accepted, 2026-10-16.

### Pinned statuses

(`StatusPin`, the actor's `featured` collection)

- Migration `0089_pin_cap` deleted each account's pins past its limit (5 local, 20 remote), keeping the newest, and sent
  no `Remove`, so a remote server keeps a deleted pin of a local account until it reads `featured` again (Mastodon's
  `FetchFeaturedCollectionService`). Mastodon never holds more than `StatusPinValidator::PIN_LIMIT` pins of a local
  account. Accepted, 2026-11-11.
- A remote account keeps at most 20 pins, where Mastodon sets no number ("Remote collections", above).

### Removing a favourite or bookmark

(`POST /api/v1/statuses/:id/unfavourite` and `/unbookmark`)

- The viewer's favourite or bookmark is removed even when they can no longer see the status, and the answer is then 404
  (VIS-1 in [threat-model.md](threat-model.md)), so a block, a lost follow or a removal shows them nothing they could no
  longer read. Mastodon skips its `show?` check for an existing favourite or bookmark and answers 200 with the status.
  Without one the answer follows VIS-1: an author who blocks the viewer hides every visibility, where Mastodon's `show?`
  still shows a private, direct or limited status to a mentioned viewer. Accepted, 2026-10-27.

### Inbound HTTP signatures

(Mastodon's `SignedRequest`, `app/lib/signed_request.rb`; ID-1 in [threat-model.md](threat-model.md))

- Mastodon refuses a request whose `Signature-Input` names more than one signature, before verifying any
  (`signed_request.rb:150-153`), and Kopje will refuse it too (#1999). Until then Kopje judges it by the first of at
  most three that verifies, holding that one to Mastodon's required `created` parameter and covered components
  (`@method`, `@target-uri` and, for a POST, `content-digest`; `signed_request.rb:182-184`). Accepted, 2026-11-15.
- A `Multikey` an actor lists by reference in `assertionMethod` is not fetched, so a signature by it does not verify;
  Mastodon 4.7 fetches it (`process_account_service.rb:434-444`). No known sender lists one so, and fetching would cost
  a request per key (RES-6). A legacy key a signature names is still resolved from its own document and confirmed
  against its owner's listing, and a key document typed `Multikey` alone is not read for an HTTP signature, as Fedify's
  key lookup asks for a legacy key. Accepted, 2026-11-15.
- An ML-DSA-44 key is not read, where Mastodon 4.7 stores one for proofs (`multibase.rb:62-66`): Fedify 2.4.5 cannot
  import it. The actor stays usable (ID-1). Accepted, 2026-11-15.
- An Ed25519 key in a legacy `publicKey`, or in a key document its actor lists, verifies an RFC 9421 signature, where
  Mastodon reads every legacy key as RSA (`process_account_service.rb:396`, `:414`). Its owner is judged as for every
  key, so no actor gains anything over its own keys. Accepted, 2026-11-15.
- An entry of `publicKey` or `assertionMethod` that is itself an array is skipped and the actor stays usable, where
  Mastodon 4.7 takes it for a key id and fails to process the document (`json_ld_helper.rb:96`). Accepted, 2026-11-15.

### Reading inbound activities

(Mastodon's `ActivityPub::ProcessActivityService#call`, `process_activity_service.rb:20-38` and `:66-72`; ID-1, VIS-1
and RES-2 in [threat-model.md](threat-model.md))

- An activity that carries a Linked Data signature (a `signature` object) is read as received, as every other activity
  is. Mastodon 4.7 reads it as its compaction under `full_context` (`JsonLdHelper#compact`), patched toward the body as
  received (`JsonLdHelper#patch_for_forwarding!`), and as received only where its JSON-LD limits (1,000 values; no
  `@graph`, `@included` or `@reverse`) or the compaction refuse it. Compacting would add JSON-LD processing to every
  signed activity before its HTTP signature is verified, and its readers would read a form other than the one the author
  proof verifies. `src/federation/ld-signed-body.ts` holds the rules, and `test/fixtures/ld-signed/` Mastodon's own
  reading of each form (`test/inbox-signed-forms.test.ts`). This is weighed again when a sender is seen writing one of
  the differing forms, or when the fixtures re-captured at a release of any supported series no longer read the same.
  Accepted, 2026-11-16.
  - What the captured Mastodon 4.6.11, 4.7.5, 4.7.7 and 5.0.0 and Fedify 2.4.5 LD-sign Kopje reads as Mastodon 4.7.7
    does, but an `EmojiReact`, which Kopje reads as a favourite and Mastodon not at all, and the `featuredCollections`
    below.
  - A name `full_context` defines that the body's contexts leave undefined (`QuoteRequest`, `Hashtag`, `sensitive`,
    `quote`, `atomUri`, `votersCount`, …), or define otherwise, is read by neither, so neither applies such a
    `QuoteRequest`, a `Delete` naming its status by such an `atomUri` or an `Add` of such a `Hashtag`, nor reads such a
    status's sensitivity, hashtags, emojis, quote or poll voters, or such an actor's fields or settings. Where the
    compaction keeps such a value under the name, Kopje reads less, but marks a status `sensitive` wherever Mastodon may
    and in three forms where it does not: `sensitive` typed `@id` and given an integer `0`; a definition Mastodon's
    library refuses (`xsd:boolean`) with a false value (`false`, `0`, `"false"`, `"0"`); and typed `@id` with two
    equal values (`[false, false]`).
  - An activity's `type`, and that of the activity an `Undo`, `Reject` or `Accept` embeds, given as an absolute IRI is
    read as its compacted name only in a closed body shape whose compaction Kopje can show succeeds (under the
    ActivityStreams context, alone or with security/v1's, without a proof, within 1,000 values as received and once
    compacted), and as given
    elsewhere, where such an activity applies less (an `Undo` of a block so typed leaves the block). A status's or a
    mention's `type` given as an IRI is always read as given, so such a status is refused and such a mention is read as
    absent, where Mastodon reads the compacted type.
  - A member given as a one-element array is read as unsigned: an `actor` is refused where Mastodon applies the
    activity for the signer, a text is empty where Mastodon stores the array's JSON, and an `inReplyTo`, `object`,
    `target` or `instrument` is absent or refused where Mastodon's job raises. After an array the compaction shortened
    (`to: [null]`) the patch stops, and Mastodon reads the later members as single values and applies what Kopje
    refuses, but in a retraction. The shortened array itself Kopje reads as sent: an embedded actor's `inbox: [null]`
    is read, where Mastodon's `[]` drops the update.
  - Where Mastodon gives up a compaction Kopje cannot show it gives up (an expansion that raises, a proof key starting
    with `@`, more than `PROOF_CONTEXT_LIMIT` contexts, a proof elsewhere than at the top), Mastodon reads the body as
    received and Kopje reads less.
  - A retraction (`Reject`, `Undo`, `Block` or `Delete`) is read as the compaction writes it wherever Kopje shows the
    compaction writes each value as given. A member Kopje reads (`id`, `type`, `actor`, `object`) that it cannot read
    as Mastodon does refuses the activity (ID-6), so where Mastodon applies such an `Undo` or `Reject`, Kopje reads
    less. An `id` of the activity or of the object it undoes that is not on its actor's origin is refused all the same
    (ID-6), where Mastodon's `Undo` of a block reads neither. An applied `Undo` ends only what its signer did or holds,
    so this grants nothing its signer could not send directly.
  - A plain `Delete` whose `object` is an array is refused; Mastodon's inbox raises on it (`inboxes_controller.rb`
    `unknown_affected_account?`) and answers 500 at each retry. An `actor` of two values, and an `Undo` whose undone
    `object` or type is an array, are refused, as Mastodon's job raises (`undo.rb`); an `actor` of `null` alone is
    refused too, where Mastodon applies the activity for the signer.
- An LD-signed activity is ignored (answered 202) unless nothing Kopje reads from it has another meaning in Mastodon's
  reading: its contexts must keep each ActivityStreams term and `full_context` property at that meaning, give no other
  name one of those meanings or a keyword's, set no keyword, use only preloaded context URLs that keep those meanings,
  and use plain names as keys. Mastodon reads such an activity by its JSON-LD meaning, which can address it to others
  than its literal `to`, `cc` and mentions; reading it as written could show it to viewers Mastodon would not, or apply
  what Mastodon would not. A node whose types or `@set` Mastodon's JSON-LD library cannot sort or read is ignored too:
  Mastodon then applies nothing, or reads the body as received, where Kopje reads less. Accepted, 2026-11-16.
  - A retraction may give a node reference as `{"@id": …}` alone, under a name typed `@id`, where it is an http(s) IRI
    the compaction writes as given. Elsewhere such a retraction is ignored and leaves what Mastodon's ends: a reference
    beside another key (a `Delete`'s status stays), under a name not typed `@id`, or of an IRI the compaction writes
    compact (`as:Public`).
- An LD-signed activity is ignored as well (answered 202) where it holds anything Mastodon (3.5 to 5.0) and Fedify 2.4.5
  (which writes Kopje's own LD-signed deletions) do not write: each form where Ruby's json-ld and jsonld.js part lies
  outside what those senders write, so none is read. Every captured body of those senders passes, and so does each
  Mastodon actor context from 3.5.0 to 4.3.23 (`test/fixtures/ld-signed/context-maps.json`). Accepted, 2026-11-17.
  - Such forms are a key with a control character or starting with `@` that is no keyword, a repeated context URL, an
    inline definition those senders do not write, a type that is neither a plain term (ASCII letters, digits, `_`, `-`,
    not starting with a digit or `-`) nor an absolute IRI without a space or control character, a proof that is not an
    object of string members whose context names ActivityStreams, and more than four proofs.
  - Where Mastodon applies something of such an activity, Kopje applies nothing: one typed, or with its object typed,
    as a compact IRI (`as:Undo`, `as:Note`), so such a retraction leaves what Mastodon's ends; one with another
    sender's definitions, so Misskey's LD-signed relay deliveries are ignored; and a status whose context redefines
    `sensitive`.
- Mastodon 5.0 removed `patch_for_forwarding!` (`app/helpers/json_ld_helper.rb`,
  `app/services/activitypub/process_activity_service.rb` at v5.0.0), so its handlers read a one-element array as its
  element. Given so, Mastodon 5.0 applies what Kopje refuses (the activity's `type`; the `object` of a `Follow`,
  `Block`, `Like`, `Announce`, `Add`, `Remove`, `QuoteRequest`, `Undo` or `Reject`; a `target` or `instrument`; the
  `object` or `type` of the `Block` an `Undo` names), stores a status's `content`, `summary`, `name` or `inReplyTo` that
  Kopje drops, and fetches a `Move` target (`move.rb`) where Kopje reads none. A `Question` with one `oneOf` option is a
  poll here, where 5.0's job raises. No captured payload of Mastodon 4.6.11 to 5.0.0 or Fedify 2.4.5 and 2.4.6 uses
  these forms. Accepted, 2026-12-06.
- An LD-signed `Update(Person)` whose context leaves `featuredCollections` undefined (Mastodon before 4.6.12 and 4.7.6
  sends one at every profile edit) is read as a blank node neither reads (mastodon#41728). Mastodon then clears the
  account's collections URL and ignores the owner's `Add` and `Remove` of a collection until a later document names one;
  Kopje keeps the URL it fetched or has, never stores the received one, and still applies them, so a collection the
  owner removes does not stay on a local member's account (`test/inbox-actor-collections-url.test.ts`). Past
  `PROOF_CONTEXT_LIMIT` (RES-6), or where the compaction raises, Kopje keeps its URL where Mastodon may read the
  received one. Accepted, 2026-12-05.
  - A received value that names no collection (null, a number, a relative reference) clears the URL, as the member's
    absence does. A body whose compaction passes Mastodon's JSON-LD limits both read as received,
    `featuredCollections` included.
- A remote status's `url` is the first `Link` of its `url` whose `mediaType` is `text/html`, else its first value (a
  string or a Link's `href`). Mastodon's `url_to_href` (`json_ld_helper.rb:46-61`) takes the first value of a list that
  begins with a string, else the first Link whose `mimeType` (not `mediaType`) is absent or `text/html`, or none, so it
  may take another Link, or none. A remote account's profile URL follows Mastodon's rule (above). Accepted, 2026-11-18.
- A remote status's `sensitive` is read as Mastodon casts `@status_parser.sensitive || false` to its boolean column
  (`create.rb:115`, `process_status_update_service.rb:184`; ActiveModel's `Boolean`): absent, null, `false`, `0` and
  the strings `"0"`, `"f"`, `"F"`, `"false"`, `"FALSE"`, `"off"` and `"OFF"` leave it unmarked, and any other value
  marks it. `""` casts to nil, which Mastodon's `NOT NULL` refuses, and Kopje refuses alike: a `Create` of a new status
  or an `Update` that creates one stores nothing, and an explicit `Update` (a newer `updated`) changes nothing; an
  implicit `Update`, a `Create` of a stored status and a vote apply as without it. Which `Update` is explicit differs at
  one boundary ("Retractions and edits of remote statuses", below). In a body read as received, a number with a zero
  fraction or exponent (`0.0`, `0e0`) leaves the status unmarked, where Mastodon's Float marks it: `JSON.parse` does
  not tell it from `0`. Accepted, 2026-11-17.
- A JSON text from a remote server whose string token holds an unpaired surrogate escape is refused as JSON that does
  not parse, wherever it sits (`src/platform/json-bounds.ts`), and an inbound activity so refused applies nothing (on
  spool replay and in the cutover rollback's drain too). Mastodon 4.7.5's parser (json 2.21.2) refuses a lone high
  surrogate alike but keeps a lone low one (`\udc00`) as invalid UTF-8 (`test/fixtures/json-surrogates/`). Accepted,
  2026-11-17.
  - Mastodon accepts what Kopje refuses where the value is not stored: an inbox body whose only such token a later
    duplicate key replaces (`process_activity_service.rb:9`), a fetched actor or status holding one in a member it does
    not store (`json_ld_helper.rb:366-374`; it stores nothing where a stored member holds one, as PostgreSQL refuses
    it: a name, a summary, a key's PEM at `process_account_service.rb:265`, a status's content), a JSON-LD context
    holding one outside `@context` (json-ld 3.3.2 refuses one in a term definition, `context.rb:666`), a WebFinger
    answer holding one in `aliases` (`webfinger.rb:15`), an oEmbed document (`fetch_oembed_service.rb:96`), where
    Kopje falls back to the page's OpenGraph, and a page's JSON-LD script (`link_details_extractor.rb:108`), where
    Kopje reads the next one.
  - The reverse for a card: Mastodon makes none from an oEmbed document holding one in a member it stores
    (`fetch_link_card_service.rb:32`) or from a script holding one in the headline (`link_details_extractor.rb:164`),
    where Kopje still makes the card from the page's other data.
- An inbox body that does not parse as JSON is answered 202 once its signature is checked (401 without a valid one),
  and nothing is applied. Mastodon parses an ActivityStreams body as request parameters before any signature check
  (`config/initializers/mime_types.rb:3`; actionpack 8.1.3.1, `params_wrapper.rb:294`) and answers 400
  (`parameters.rb:98`, `request/utils.rb:41`, `request.rb:438`), or 500 when invalid UTF-8 sits only in a key
  (`parameter_filter.rb:140`, from `params_wrapper.rb:302`).
  A Mastodon sender drops a delivery answered 400 as one answered 202 (`json_ld_helper.rb:380-382`) and retries one
  answered 500. Accepted, 2026-11-17.
- Bytes that are not UTF-8 make an inbound activity or a JSON-LD context JSON that does not parse (on spool replay and
  in the cutover rollback's drain too; the signature is verified over the bytes as received), and an oEmbed document is
  refused for the page's OpenGraph; a fetched document or WebFinger answer is read with each sequence as U+FFFD.
  Accepted, 2026-11-17.
  - Mastodon answers such an inbox body 400 or 500 (previous entry), but its parsing passes one whose invalid bytes
    only a later duplicate key's member holds (whether it applies a signed one is not verified), which Kopje refuses.
  - Mastodon reads a context served as UTF-8 holding them outside `@context`, refuses one holding them in a term
    definition (json-ld 3.3.2, `context.rb:666`) and one without a charset (`request.rb:270-291`; MultiJson's
    `json_gem.rb:42-45`), keeps the bytes of a fetched document, storing nothing where PostgreSQL would store them (a
    name, a summary, a status's content), and makes an oEmbed card unless a stored member holds them.
- An actor whose `inbox` is not blank but names no http(s) URL with a host is stored without a personal inbox, as
  Mastodon 4.7.7 stores `''` for one its Addressable parser refuses (`process_account_service.rb:223,235-245` at
  v4.7.7), and reached only through a usable `sharedInbox`. The parsers differ at the edges: Addressable 2.9.2 (4.7.7)
  keeps a port above 65,535, which Kopje and Addressable 2.10.0 (5.0) refuse, and 2.10.0 keeps some Kopje refuses
  (`https://999.999.999.999/inbox`). Mastodon 5.0 refuses to create such an account, or to change a stored one's inbox
  to `''` (`app/models/account.rb:135`); Kopje keeps the reading of 4.7, a supported
  series, so an actor 4.7 servers know stays known. Accepted, 2026-12-06.

### Delivery recipients

(a local account's followers and poll voters, and the audience a staged `Update` or `Remove` reaches; Mastodon's
`Account.inboxes`, `app/models/account.rb:490-493`; NET-2 and RES-2 in `docs/threat-model.md`)

- A follower or voter is reached at its shared inbox, else its personal inbox, only when that one value is text of 1
  to `REACH_INBOX_BYTES` UTF-8 bytes without NUL (`src/domain/audience.ts`), with no fallback to the personal one.
  Kopje stores at most `INBOX_URL_LIMIT` bytes of an actor document's inbox, so only an import or a restored dump holds
  one outside it, and such a follower or voter gets nothing Kopje sends to followers or voters; a retraction still
  reaches an inbox that received what it withdraws, through its recorded delivery target, and an addressed account
  still reads the inbox whole. Mastodon delivers to `preferred_inbox_url`
  whatever its length. Targets staged before the upgrade keep their inboxes, but a moderation job's do not (below).
  Accepted, 2026-11-17.
- A local account's suspension and unsuspension `Update` (Mastodon's `AccountReachFinder`,
  `app/lib/account_reach_finder.rb`) reads each inbox, its staged rows included, by the same rule, and such an account
  gets neither it nor a block's collection `Remove`. Such an inbox takes no place in a capped source (the recently
  mentioned, followed and requested accounts, `RECENT_LIMIT` inboxes each in `src/domain/suspension.ts`), so each source
  reaches as many inboxes as Mastodon's. Accepted, 2026-11-17.

### Delivery bodies

(Mastodon's `ActivityPub::DeliveryWorker`; RES-3, VIS-4 and NET-2 in `docs/threat-model.md`)

- Kopje POSTs a `Create` or `Update` of a local `Note` or `Question` with the object inline, as Mastodon does. When an
  inbox answers 413 to a public or unlisted one, Kopje POSTs it once more in the same attempt with the object given by
  its id (`/ap/o/<id>`), which the receiver fetches as it then is, an edit or a deletion since included; Mastodon gives
  the delivery up. An attempt sends at most three POSTs: the reference form keeps the signature scheme that got the 413,
  and a draft-cavage one answered 400 or 401 gets its RFC 9421 retry. Misskey 2026.11.0 refuses an inbox body over 64
  KiB with 413 and fetches an object given by id (`ActivityPubServerService.ts`, `ApInboxService.ts`). Accepted limits:
  - followers-only, direct and limited posts are still given up with 413, since `/ap/o/<id>` serves none of them;
  - Misskey without signed fetches (`signToActivityPubGet` off) reads at most 256 KiB of the Note;
  - Misskey keeps a Note whose `Delete` arrives between its fetch and its store of the Note;
  - Misskey ignores an `Update` of a Note, inline or by reference (pre-existing), and applies one of a `Question`.

  Deliveries given up with 413 before the upgrade are sent again only by the operator
  (`kopje-admin deliveries retry`). Accepted, 2026-11-30.

### Outbound HTTP signatures

(Mastodon's `Request#perform`, `app/lib/request.rb`; NET-1 in `docs/threat-model.md`)

- A signed fetch answered 400 or 401 is sent once more with an RFC 9421 signature hop by hop: the redirect hop so
  answered is sent again, and the next hop starts with draft-cavage. Mastodon 4.7 follows redirects in its client and,
  on a final 400 or 401, resends from the first URL with RFC 9421 (`request.rb:132-146`, `:189`, `:207`), so a chain
  whose two hops both need RFC 9421 takes four requests here and three there. Kopje's loader checks each hop (origin,
  host, domain policy, fetch budget) before requesting it, and retrying the hop that answered keeps every request a
  checked one. Deliveries follow no redirect and retry as Mastodon does. Accepted, 2026-11-15.

### Unavailable delivery hosts

(Mastodon's `DeliveryFailureTracker` and `UnavailableDomain`; RES-5 in `docs/threat-model.md`)

- A host is marked unavailable on the 7th distinct UTC day its deliveries failed since its last success, as Mastodon's
  tracker marks it, but only a failure the host caused counts: a name with no address or only non-public ones, a
  POST's answer neither 2xx nor permanent, a fetch's network error, or a timeout that ran the POST's whole time.
  Mastodon counts every failure of its job, its own resolver's and signer's included; Kopje counts no other lookup
  failure (a SERVFAIL or a lookup timeout, which Mastodon's `Resolv` reads as no address), no signing failure, no
  timeout the lease's deadline cut and no exhausted budget. A permanent answer (4xx but 401,
  408 and 429, and 501) neither counts nor clears. A host is the inbox's host in lowercase punycode without its
  trailing dots.
- A delivery that succeeds, an activity the Store receives from an actor whose stored inbox is on the host, and the
  operator's restart clear it, a stop included, as Mastodon 4.7.5 clears the verified signer's inbox host on every POST,
  an activity it then ignores included (`inboxes_controller.rb:77`, `delivery_failure_tracker.rb:21-24`, `:48`), and
  stores an actor's inbox on any host (`process_account_service.rb:235-245`): an actor naming an inbox on a host it does
  not control clears that host in both (RES-5's accepted gap). Accepted, 2026-11-17.
- While a host is unavailable, its deliveries but `Follow`s (Mastodon's `bypass_availability`) are written and kept
  given up `host unavailable`, where Mastodon skips the work and writes nothing. The operator may retry them
  (`kopje-admin deliveries retry`), and they are sent once the host is available. A lease taken before the mark is sent
  once, as Mastodon's started job. A target written given up does not count toward the backlog, and a failed attempt
  (a lease taken before the mark included) is given up, not retried, its shared-inbox fallback untried.
- A failing host that is not unavailable is forgotten `HOST_IDLE_DAYS` after its last counted day. At most
  `MAX_DELIVERY_HOSTS` hosts are kept: past it a new host's failures are not counted, and a stop of a new host takes the
  place of the available host of the oldest counted day, or is refused when every kept host is unavailable. Mastodon
  keeps any number.
- The operator lists, stops and restarts hosts with `kopje-admin hosts` (`/admin/hosts`), Mastodon's admin "stop
  delivery" and "restart delivery" of an instance.

### Retractions and edits of remote statuses

(Mastodon's `ActivityPub::Activity::Delete`, `Create`, `Update` and `Undo`; ID-7 in `docs/threat-model.md`)

- A retraction lasts `RETRACTION_TTL_MS` (30 days), so a `Create` replayed after that is accepted again. Mastodon's
  `Tombstone` has no expiry (written by `delete.rb`, read by `create.rb:18`, which an `Update` of a status Mastodon does
  not hold reaches through `update.rb:39`) and is cleared when the account's keys all change
  (`process_account_service.rb`). Permanent tombstones, the wildcard ones included, would grow without bound.
- An `Undo` that arrives before its `Like`, `Announce`, `Follow` or `Block` is kept as long, so the late activity is
  ignored. Mastodon remembers such an `Undo` for 6 hours (`delete_later!`, `activity.rb:102-104`;
  `undo.rb:28,79,99,112,124`) and applies the activity when it arrives after them; a late `Block` there, even within the
  6 hours, still ends the follows between the two accounts and rejects a pending request before it consults that record
  (`block.rb:14-18`), and here changes nothing. The retraction's one lifetime keeps an undone activity from coming back
  (ID-7). Accepted, 2026-11-29.
- A `Delete` of an object Kopje does not hold is recorded for its sender only. In Mastodon, which checks only that the
  object's host is the sender's (`delete.rb`), another actor's `Delete` leaves a `Tombstone` that also blocks the
  author's later `Create`.
- An `Update` replaces the content only when its `updated` is newer than the stored version (the last accepted
  `updated`, else `edited_at`, else `published`); an equal or missing one on a never-edited status is the implicit
  update (Mastodon's `handle_implicit_update!`): it refreshes the poll, the quote policy and the untrusted counts, and
  records a changed stamp of the same quoted status (not of an accepted self-quote). One missing for an edited status
  changes nothing (`process_status_update_service.rb:32-34`).
- Mastodon takes any `Update` naming an `updated` as an explicit edit of a status without `edited_at`
  (`process_status_update_service.rb:30`), where Kopje takes one equal to `published` as implicit and changes nothing
  for an earlier one (a `Create` stores no `edited_at` when `updated` is missing or equals `published`,
  `create.rb:112`). So with `sensitive: ""` the equal one refreshes the poll and quote here, where Mastodon's `NOT NULL`
  refuses it whole, and with any other `sensitive` Mastodon applies its content.
- Mastodon moves `edited_at` only on a significant edit (`process_status_update_service.rb`), so after a newer
  metadata-only `Update` it applies an older content `Update`: an author editing A, then B, then A again, whose final A
  arrives before B, ends at B there. Mastodon's behaviour is an ordering bug. A tag-only `Update` is metadata-only and
  moves the stored version here, so a replayed or older `Update` naming other collections changes no tag, where
  Mastodon replaces them again.
- A remote status's `favourites_count` and `reblogs_count` are, as in Mastodon, the untrusted `likes.totalItems` and
  `shares.totalItems` its server gives, moved with each favourite and boost Kopje stores (`status.rb:324-341`). Kopje
  moves an untrusted count by how far the status's own count moves when counted again, where Mastodon adds or takes one
  each; they differ only where the own count was stale. An own count an import stored as text moves it by nothing. A
  status stored before migration `0114_untrusted_counts`, or carried over by the cutover, has none until its next
  `Update` or refetch. A `totalItems` written as a JSON integer too large for a double is read as no count, clearing a
  stored one, where Mastodon reads the exact integer and clamps it to 100,000,000, or 0 when negative. Accepted,
  2026-11-17.
- The answer to `POST /api/v1/statuses/:id/unfavourite` and `/unreblog` of a remote status with an untrusted count
  shows its counts after the change, as a read afterwards does. Mastodon's answer shows the untrusted count before it
  (`status_serializer.rb:95-101`), which moves only in the later `UnfavouriteWorker` or `RemovalWorker`. Accepted,
  2026-11-18.
- A stored status Kopje fetches again is applied as its author's `Update`, as in Mastodon
  (`fetch_remote_status_service.rb:48`), but one fetched because it was not stored (a boost's original, a quoted status,
  an `Add`, a quote request's instrument) that a delivery stored meanwhile keeps the stored version, where Mastodon
  applies the fetched one.
- A public or unlisted status a pin sync or a replies walk (not its root) fetches is removed, with no retraction, when
  its URI answers 404 without a redirect, as Mastodon's `fetch_status` (`fetch_remote_status_service.rb:86-98`). A 410,
  a redirected 404 and a private status's 404 remove nothing, and search removes nothing
  (`resolve_url_service.rb:38-61`). Kopje hides it first and removes it in batches, so an `Update` arriving meanwhile
  goes with it, where Mastodon's would create a recent status again.
- An `Update` whose `updated` is more than five minutes (`VERSION_SKEW_MS`) ahead of the Worker's clock when the
  delivery is processed (on replay, the replay's time) is ignored and answered 202, which Mastodon's delivery worker
  takes as delivered; Mastodon has no such check. It stores a significant edit's future `edited_at` and then refuses
  the author's later edits dated before it (`process_status_update_service.rb:28,443-445`); the five minutes bound that
  window here. Accepted, 2026-11-14.
- Kopje reads `atomUri` only as an http(s) URI, so an activity naming a status only by an OStatus-era `tag:` identity
  (`OStatus::TagManager`, `app/lib/ostatus/tag_manager.rb:22`) matches nothing. Mastodon gave statuses that identity
  before ActivityPub and no longer mints it, so it survives only in migrated data, such as a stored status's uri a
  cutover keeps. A quote naming a status Kopje knows only under a differing `atomUri` is linked by the URI it names
  (VIS-28), as Mastodon names any quoted status by its URI.
- An `Undo` (Mastodon's `ActivityPub::Activity::Undo`) differs where it ends what the sender holds:
  - one without a type that names a favourite's tracked `Like` by its id ends it, where Mastodon's `handle_reference`
    seeks no favourite (`try_undo_like`), so Akkoma's unfavourites and unreactions end nothing there;
  - a typed `Undo` of a `Like` under an id the favourite does not track keeps it while another tracked id is
    outstanding, where Mastodon ends the sender's favourite whatever the id;
  - a typed `Undo` of a `Like` of a remote status ends the sender's favourite the cutover carried over, as it is the
    sender's own and the sender asked to end it, where Mastodon seeks only a local status;
  - Kopje requires what Mastodon's typed `Undo` does not read: the undone activity's id as a string on the sender's
    origin (Mastodon, Misskey, GoToSocial and Akkoma each embed one) and, where it names an actor, the sender;
  - a reference given as a string is read as one whatever it holds, where Mastodon's `String#[]` makes one whose IRI
    contains `type` end nothing.

  Accepted, 2026-11-18.

- An `Undo` of an `Accept` turns a local account's follow back into a request also at its follow limit. Mastodon's
  `revoke_request!` creates the request before it destroys the follow (`follow.rb`), so its `FollowLimitValidator`
  refuses the request and the follow stays accepted; Kopje changes the existing follow, to which no limit applies.
  Accepted, 2026-11-18.

### Quote approvals

(a local account's quote of a remote status; Mastodon's `ActivityPub::Activity::Accept`; VIS-28 in
`docs/threat-model.md`)

- A Mastodon author may revoke a local account's pending quote, sending the stamp's `Delete`
  (`revoke_quote_service.rb:42` in v4.7.5), and their server then accepts the quote's first `QuoteRequest` under that
  stamp (`quote_request.rb:31-32`). When the `Delete` arrives first, Kopje refuses an `Accept` naming the stamp while
  the retraction lasts (ID-7) and the quote stays pending; a Mastodon quoter applies it (`accept.rb:49`). The quoted
  server meanwhile holds it accepted and serves its stamp; no quote held the stamp, so it is not revoked for good and an
  `Accept` arriving after the retraction expires applies. The refusal keeps a forged or replayed `Accept` of a
  retracted stamp from taking effect. Accepted, 2026-11-11.
- An `Accept` whose `result` is longer than `ACTIVITY_ID_LIMIT` bytes is ignored, and the quote stays pending; Mastodon
  stores any. Every later Note of the quoting status carries the stamp, which would carry its activities toward the
  bound inboxes accept (RES-3). Accepted, 2026-11-30.

### Inbound Follow and Block ids

(Mastodon's `ActivityPub::Activity::Follow` and `ActivityPub::Activity::Block`; ID-7 and RES-2 in
[threat-model.md](threat-model.md))

- An inbound `Follow` or `Block` whose id is longer than `ACTIVITY_ID_LIMIT` JSON-escaped UTF-8 bytes is ignored: no
  follow, request, block, answer or retraction is recorded, and a `Block` ends no follow. Mastodon stores any length
  (`follow.rb:14, 26, 31`; `block.rb:10, 20`). Kopje stores the id, names it in its answers and records it as retracted
  (ID-7); the ids Mastodon and Misskey generate are far shorter. Accepted, 2026-12-03.

### Quote verification

(a received quote and its stamp; Mastodon's `ActivityPub::VerifyQuoteService` and `ProcessStatusUpdateService`; VIS-28
in [threat-model.md](threat-model.md))

- Kopje verifies a quote in job rounds after the status or its `Update` is stored, not inline, so the notifications of
  a verification come at the round's decision, within minutes of the activity. Accepted, 2026-11-16.
- An `Update` naming the same stamp does not verify a rejected or revoked quote again; Mastodon fetches the stamp, which
  a Mastodon server answers 404 once it has rejected or revoked the quote (`quote_authorizations_controller.rb:23-28`),
  and a revoked stamp never accepts a quote in Kopje (VIS-28). Accepted, 2026-11-16.
- An accepted quote whose stamp, fetched again, no longer names it is revoked; Mastodon keeps it accepted
  (`verify_quote_service.rb:23-24`, `:32`). A stamp that no longer proves the approval does not keep it. Accepted,
  2026-11-16.
- A rejected or revoked quote that an `Update` gives another stamp is pending until its round decides; Mastodon keeps
  it rejected or revoked meanwhile and notifies only if the stamp accepts it, where Kopje also notifies when it rejects
  the quote again. Accepted, 2026-11-16.
- An accepted self-quote keeps its state whatever stamp an `Update` names, and Kopje never fetches its stamp. Mastodon
  4.7.5 fetches it (`verify_quote_service.rb:40-51`), revokes the quote when the stamp answers 404, and resets it when
  a verified stamp changes. A self-quote needs no approval (FEP-044f, and Mastodon's own comment at `:43`). Accepted,
  2026-11-16.
- A status that arrives again while its quote's verification is in flight, or waits to retry, is answered by that
  verification, not a fetch of its own, and the wait runs out as it was; Mastodon verifies at each `Update`
  (`process_status_update_service.rb:60`, `:348`). Kopje's notification of that verification's move follows the first of
  those `Update`s, as Mastodon's first verification is the one that moves the state. So when the stamp's answer changes
  between such `Update`s, Kopje may notify once more or once less than Mastodon. Accepted, 2026-11-16.
- When a remote post that quotes a local post with an approval is edited to quote another post, Kopje retires the
  approval but sends no `Delete` of it, where Mastodon 4.7.5 sends one to the servers both posts reach
  (`RevokeQuoteService`, `process_status_update_service.rb:362`). Neither Mastodon nor Kopje edits a quote's target,
  and servers that receive the edit drop the old quote themselves. When software that sends such an edit appears,
  Kopje sends the `Delete` as Mastodon does. Accepted, 2026-11-16.

### Forwarded deletes

(a remote author's `Delete` of a status that local accounts boosted or quoted; Mastodon's `ActivityPub::Forwarder`,
`app/lib/activitypub/forwarder.rb`, run by `Activity::Delete#delete_status`)

- Kopje forwards only once the author's own proof verifies, an RsaSignature2017 Linked Data Signature or an FEP-8b32
  proof; Mastodon's `forwardable?` checks only that a `signature` is present, so it forwards an unverified LD signature
  and never an FEP-8b32 proof alone.
- The body goes as received, the same bytes to every inbox (a relayed dual-signed Fedify `Delete` without its
  `signature`, below); Mastodon sends its processed document (compacted JSON-LD
  after `patch_for_forwarding!`). A status's `Delete` whose signature Mastodon drops as unsafe to forward is not
  forwarded at all (`forwarder.rb:10-12`, `delete.rb:51`); only a stamp's `Delete` goes on without it (`delete.rb:61`).
- Each local booster or quoter forwards it to its own followers and to the inboxes that received its boost or quoting
  status, or may still, signed with its own key. Mastodon signs once, with the replied-to local account's key or else
  the first sharer's (reboosters before quoters), sends to the followers of every local sharer and of the replied-to
  account, less the author's inbox, and reads no receipts. So
  a server may get one POST per local sharer, and the author's server may get it back, but no server learns of another
  owner's boost or quote from a forward (NET-2, VIS-3). Accepted, 2026-11-29.
- A quote in any state forwards, as in Mastodon (`forwarder.rb:30-32`), but a direct or limited quoting status forwards
  only to the inboxes it was delivered to, never its author's followers, who may not see it, nor an inbox whose delivery
  of it is still in flight or never succeeded (VIS-3); Mastodon sends a direct quote's forward to its quoter's
  followers.
- A quoting status whose removal has begun forwards nothing, a reported or preserved one included, where Mastodon
  forwards through it (`remove_status_service.rb:53`, `:162-164`).
- At most `MAX_FORWARD_OWNERS` owners forward, through at most `MAX_FORWARD_QUOTES` quoting statuses (boosters first,
  then quote owners, by account id; the first quotes by status id across all owners; logged when passed;
  `src/domain/inbox.ts`), and nothing is forwarded for a body over `FORWARD_BODY_MAX` bytes as serialized or holding a
  number JSON cannot carry; Mastodon has no such caps. They bound what one inbound `Delete` may record (RES-4, RES-6).
  Accepted, 2026-11-29.
- A boost forwards only when it is kept and neither direct nor limited, since its booster's followers may not see it;
  Mastodon's kept scope counts a converted direct boost and sends to the booster's followers. Accepted, 2026-11-29.
- Kopje forwards no reply's `Create` or `Delete` to the followers of the local account it replies to, and no remote
  status's `Update` through local boosts or quotes. Mastodon forwards both (`forward_for_reply`,
  `activity/create.rb:84,491-495`, `forwarder.rb:46-62`; `forward_activity!`,
  `process_status_update_service.rb:70,473-475`). Forwarding these needs an author's proof over any body, and ID-1
  admits only the closed `Delete` profiles. So a server that holds a status only through a local boost or quote keeps
  its old text after an edit, and one that follows only the replied-to local account never receives the reply: a local
  Note lists no `replies` to fetch it from. Accepted, 2026-11-14.
- A status's `Delete` another server relays is applied, and forwarded, as the author's own only when it carries the
  author's verified proof, and only to a public or unlisted original Kopje holds as that author's (ID-1). Mastodon
  applies a relayed `Delete` whose RsaSignature2017 signature verifies (`process_activity_service.rb`
  `actor_from_verified_ld_signature`) to a status of any visibility, a boost or the author's account
  (`activity/delete.rb`), and relays of other types too ("Relayed activities", below).
- An author's proof on a `Delete`, relayed or the author's own, is considered only on a body in one of the sender
  profiles ID-1 defines (`src/federation/author-proof.ts`). Mastodon verifies a signature whatever the body's context
  and keys, refusing only unsupported JSON-LD features and, from 4.7.7, an ambiguous structure or a body its safe
  canonicalization refuses, such as one with a key left undefined (`app/lib/activitypub/linked_data_signature.rb:12-34`
  at v4.7.7; `app/helpers/json_ld_helper.rb`). So a relayed `Delete` from Misskey, or forwarded by a Mastodon whose
  `full_context` differs from 4.4 to 5.0's, is dropped with 202, and an author's own `Delete` in such a form applies but
  is not forwarded. A profile for another sender is not built: an uncovered supported Mastodon series is a gap
  ([Following a Mastodon release](#following-a-mastodon-release)), and other software's reopens when a status deleted
  there stays here because only its relayed `Delete` arrived. Accepted, 2026-11-13.
- Mastodon 4.7 also verifies an `mldsa44-jcs-2024` proof and a proof with `expires` (`object_integrity_proof.rb:7`,
  `:19`); Kopje treats either as not verifying. No sender of a profile writes them: Fedify signs `eddsa-jcs-2022`
  without `expires`, and Mastodon to 5.0 verifies proofs but signs none. Kopje's verifier (Fedify 2.4.6) lacks the
  ML-DSA-44 suite and would judge `expires` at its own clock, where Mastodon judges it at receipt (OPS-1). Verifying
  them is not built; reopened when a sender Kopje has a profile for signs a `Delete` with either. Accepted, 2026-11-15.
- A `Delete` Fedify signs with both an FEP-8b32 proof and an LD signature is proven by its proof alone, verified over
  the body without `signature`, as Mastodon 5.0 does (`process_activity_service.rb:114`); its signature is never
  verified. Relayed, Kopje forwards it without `signature`, which the proof does not cover and the relaying server could
  have altered, as Mastodon 5.0 forwards a relay whose LD signature fails and whose proof verifies (`:54-59,66-72`); the
  author's own goes as received (`:73-74`). A Mastodon 4.6 receiver applies neither form, having no FEP-8b32 verifier
  and refusing the `data-integrity/v1` proof as an unsupported JSON-LD feature; 4.7 and 5.0 verify the proof.
  Accepted, 2026-12-06.
- An author's own stamp `Delete` in a forwarded `@context` that leaves `interactingObject` undefined revokes the local
  quote and sends its `Update` without the stamp, but forwards no `Delete`, since it is not proven. Mastodon 4.7.7
  forwards it with its signature removed (`process_activity_service.rb:64-76`, `activity/delete.rb:57-65` at v4.7.7).
  Mastodon's serializers define `interactingObject` from 4.5.10 (`context_helper.rb` `quote_authorizations`). Mastodon
  forwards a stamp `Delete` through the quoting status's local sharers with no `forwardable?` check
  (`Activity::Delete#revoke_quote`), and one before 4.5.10, its `full_context` lacking the stamp's terms, drops
  Mastodon's stamp signature. Accepted, 2026-12-06.
- The local boosts still get their `Undo(Announce)`, after the forwarded `Delete`; Mastodon's `RemoveStatusService`
  sends none for them.

### Relayed activities

(an activity whose HTTP signer is not its actor; ID-1 in [threat-model.md](threat-model.md))

- Of the activities another server relays, Kopje applies only a status's or a stamp's `Delete` that carries its author's
  proof (Forwarded deletes, above), and a stamp's `Delete` without one only as a reason to verify the quote naming it
  again, which Mastodon drops; any other changes nothing, answered 202 and dropped once the relaying server owns its
  key, and 401 when it does not. Mastodon applies a relayed activity of any type whose RsaSignature2017 signature by its
  actor verifies (`ActivityPub::ProcessActivityService`; before 4.7, `ProcessCollectionService#verify_account!`), and
  from 4.7.0 one whose FEP-8b32 proof by its actor verifies (`process_activity_service.rb:42-75`). An inbound activity
  acts only for its signer (ID-1). Accepted, 2026-11-15.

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
- When the author's key cannot sign the `Delete`, the DELETE answers 503 and the status stays, so a later DELETE can
  send a proven `Delete`. Mastodon removes the status in the request and signs in its job, which raises and is
  retried. Accepted, 2026-11-13.
- An imported public or unlisted status whose uri or author's actor id can never be signed (not an http or https URL in
  the spelling URL serializing gives it, with no fragment, nor an absolute IRI to jsonld) is deleted with its `Delete`
  unsigned and addressed as the status was, and the reason is logged (`kopje.delivery.delete_unsigned`); Mastodon's ids
  are always its own URLs. Accepted, 2026-11-13.
- The `Undo(Announce)` of a public or unlisted boost is unsigned; Mastodon signs it through the same path, though it
  forwards only a `Delete`, a reply's `Create` and an `Update`, never an `Undo` (`activity/delete.rb:51,61`,
  `activity/create.rb:491-495`, `process_status_update_service.rb:473-475`). Accepted, 2026-11-13.
- The signed body goes unchanged to every target, a silent recipient's own copy included, so an inbox that is a target
  of the neutral copy and of personal copies gets the same bytes once for each; Mastodon delivers one copy per inbox.
  Each is applied once. Accepted, 2026-11-13.

### Outboxes

(`/ap/users/:username/outbox` and the instance actor's `/actor/outbox`; Mastodon's `ActivityPub::OutboxesController`,
which serves the instance actor's for `Account.representative`, empty)

- Pages are linked by `cursor`, the first as `?cursor=first`, as Fedify, which serves the route, writes them; Mastodon's
  by `page=true` with `max_id` or `min_id`. A reader follows `first` and `next`.
- The collection has no `last` and a page no `prev`, where Mastodon gives both (`outboxes_controller.rb:23-54` at
  v5.0.0): not built, as a page is read only toward older statuses and Mastodon reads an outbox only for `totalItems`
  (`process_account_service.rb:479-480`). Reopened when a server is found to read an outbox from `last` or by `prev`.
- A page that lists nothing has no `orderedItems`; Mastodon's has `[]`.
- A request whose `Accept` prefers HTML or names no JSON type, `*/*` and a missing `Accept` included, answers 406;
  Mastodon serves the collection whatever the `Accept`. The answer is Fedify's negotiation, which serves the route;
  serving every `Accept` is not built. Mastodon asks with a JSON `Accept` and reads only `totalItems`
  (`json_ld_helper.rb:339`, `process_account_service.rb:479-480` at v5.0.0). Reopened when a server or tool is found to
  fetch an outbox without a JSON `Accept`.
- No `Cache-Control` is sent; Mastodon lets the collection be cached for three minutes and a page for one
  (`outboxes_controller.rb:11-16` at v5.0.0). Not built: Fedify, which serves the route, sets none and Kopje adds none.
  Reopened when a server or a cache in front of an instance is found that would reuse an outbox answer, or when outbox
  reads load an instance (caching them at Cloudflare also needs the Cache API, as a header alone does not make it keep a
  Worker's answer).
- A page lists the same public and unlisted statuses to every reader, signed or not (VIS-4,
  [visibility.md](visibility.md) R4). Mastodon 4.7.5 reads a page through `AccountStatusesFilter` for the signer
  (`outboxes_controller.rb:56-65`): it also lists private statuses to a signed follower and statuses that mention the
  signer, and nothing to a signer the account blocks (`account_statuses_filter.rb:34-59,123-125`). Kopje serves no
  status to a fetching remote account as a viewer, so no page depends on who signs. Accepted, 2026-11-29.

### Notifications

(every notification type; R15 in [visibility.md](visibility.md))

- Kopje writes, lists and pushes no notification of any type from an account that blocks its recipient
  (`src/domain/audience.ts`). Mastodon's `NotifyService::DropCondition#drop?` checks the direct block only in the
  recipient's direction (`notify_service.rb:114`). An account that blocks the viewer hides everything of itself from
  them (VIS-1 in [threat-model.md](threat-model.md); R15). Accepted, 2026-11-29.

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

# Migrating from Kopje 0.10.x to 0.11.0

Kopje 0.11.0 replaces the `Store` Durable Object and its SQL dump with `CoreStore` and the logical `kopje-ndjson`
backup ([backup.md](backup.md)). No migration runs in place: you take a 0.10.x dump, convert it to a `kopje-ndjson`
version 1 file on your machine, and import that file into a freshly set up 0.11.0 instance during a maintenance
window. This guide is written to be followed step by step by an operator or a coding agent.

What stays the same, so followers and other servers notice nothing:

- the instance domain, every local actor URI (`https://<domain>/ap/users/<username>`), its key id (`#main-key`),
  and the 0.10.x shared inbox (`POST /inbox`, served alongside `POST /ap/inbox`);
- every signing key: the wrapped private keys move as bytes, under the same `USER_KEK`;
- every status URI: a local status of 0.10.x keeps `https://<domain>/ap/o/<uuid>`, which 0.11.0 serves at
  `GET /ap/o/:id`, and the statuses 0.11.0 creates are named `https://<domain>/ap/users/<username>/statuses/<id>`;
- the served media files: R2 objects `files/<file_token>/full` and `files/<file_token>/small` stay where they are.

## 1. Before you start

1. **Keep `USER_KEK` exactly as it is.** The import unwraps every local signing key with the target Worker's
   `USER_KEK` and refuses the dump (`422`) when one does not unwrap or is not the private half of its public key.
2. **Know the 0.10.x dump.** The 0.10.x CLI writes it: `kopje-admin dump kopje-0.10.dump`. The file is a SQLite
   script: a `-- kopje-dump-header {...}` line, `INSERT INTO ...` and `UPDATE ...` statements, then
   `-- kopje-dump-trailer {...}` and `-- kopje-dump-end`. A file without the end line is truncated; take it again.
   A dump taken while the instance is live is good for writing and rehearsing the conversion. The dump you import
   is taken inside the maintenance window ([Cut over](#3-cut-over)): what is posted or received after a dump is not
   in it.
3. **Copy the `MEDIA` R2 bucket** with an S3-compatible tool (for example `rclone sync`). The import does not write
   to the bucket, but the daily collection of 0.11.0 deletes the files of uploads no status took, and the copy is
   your way back.
4. Resolve anything 0.11.0 has no place for before the final dump (see
   [What is not carried over](#4-what-is-not-carried-over)), in particular a suspended local account, which the
   import would bring back active.

## 2. Convert the dump

Load the dump into a temporary local SQLite database that has the 0.10.x schema, read the rows, and write the
`kopje-ndjson` file. The 0.10.x schema is the `migrations/*.sql` files of the installed 0.10.x `kopje` package,
applied in name order:

```sh
for f in node_modules/kopje/migrations/*.sql; do sqlite3 v010.db < "$f"; done
sqlite3 v010.db "CREATE TABLE IF NOT EXISTS kopje_state (name TEXT PRIMARY KEY, value TEXT);"
sqlite3 v010.db < kopje-0.10.dump
```

0.10.x created `kopje_state` at runtime outside `migrations/*.sql`; creating it first keeps `sqlite3` from failing on
that table's `INSERT` statements in the dump.

The target format is defined by `src/core/backup.ts` (Valibot schemas; one JSON object per `\n`-ended line): the
header first, the records in any order, the trailer last. Every record's `data` holds exactly the columns of its
0.11.0 table (`migrations/0001_init.sql`), no more and no fewer, and `POST /admin/import` names the line and field of
the first record it refuses, so convert, import, read the `422`, and fix.

```
{"kind":"header","format":"kopje-ndjson","version":1,"domain":"<domain>","exported_at":<epoch ms>}
{"kind":"instance","data":{...}}
{"kind":"account","data":{...},"local":{...}|null}
{"kind":"status","data":{...}}
...
{"kind":"trailer","counts":{"instance":1,"account":<n>,"status":<n>,...}}
```

Rules that hold for every record:

- **Times** are Unix epoch milliseconds: convert each ISO 8601 text (`2026-10-12T00:00:00.000Z`) with
  `Date.parse`. The times inside `edits_json` versions and `markers_json` stay ISO 8601 text.
- **Booleans** in a record's own columns are `0` or `1`, and a 0.10.x `NULL` flag becomes `0`. A boolean inside a
  `*_json` column (`custom_emojis_json`, `emojis_json`, `poll_json`, `edits_json`, `filters_json`, `mentions_json`)
  is JSON `true` or `false`.
- **Ids** are 18-digit decimal text. The ids of `accounts`, `statuses`, `media_attachments`, `lists`,
  `scheduled_statuses`, `filters` and `filter_keywords` are already that and stay as they are, so every API id and
  URL a client holds stays valid. A table whose 0.10.x id is an INTEGER (`favourites`, `notifications`,
  `bookmarks`, `conversations`) gets new ids: `String((BigInt(created_at_ms) << 16n) + BigInt(n))`, with `n` counting
  up within the table from 0 and reset per millisecond, which keeps the rows in their order. After the import
  `CoreStore` mints ids above the highest imported one.
- **Dangling rows are dropped.** Leave out an account with `deleted_at` set and every row that names it, and every
  row that names an account or status you left out: the import runs with foreign keys on and refuses the whole dump
  otherwise. A status that replies to or quotes one you left out is the exception: it stays, without that status
  (see `status` below).
- **The 30-day cache rule applies during conversion.** On a long-running instance, leave out what the daily
  collection of 0.11.0 would delete anyway (`src/db/gc.ts`), so the NDJSON file stays well within Cloudflare's 100 MB
  request body and Durable Object memory limits. That is every remote status other than a `direct` one that 0.10.x
  received more than 30 days ago, unless:
  - a kept favourite, bookmark, pin, thread mute, notification or conversation (`last_status_id`) names it;
  - a kept status boosts it, replies to it or quotes it;
  - a kept scheduled status names it (`inReplyToId` or `quotedStatusId` in its `params_json`); or
  - it boosts, replies to or quotes a local status.

  Then leave out every remote account fetched more than 30 days ago that no kept status (`account_id`), follow,
  account relation, notification (`actor_id`), favourite or conversation (`participant_ids_json`) names.

- **Counters are recounted, never copied.** Do not carry over the three counters of a local account or the four
  counters of any status. Replaying the dump fires the 0.10.x trigger `quotes_count_inserted` a second time, and
  0.11.0 counts only the rows it holds. Count them last, from the records you keep:

  | Counter                              | What it counts                                                                              |
  | ------------------------------------ | ------------------------------------------------------------------------------------------- |
  | `statuses_count`                     | the account's kept statuses, boosts included, that are not `direct`                         |
  | `followers_count`, `following_count` | kept follows in state `accepted` that name the account as `target_id`, as `follower_id`     |
  | `replies_count`                      | kept `public` and `unlisted` statuses whose `in_reply_to_id` is the status                  |
  | `reblogs_count`                      | kept statuses whose `reblog_of_id` is the status                                            |
  | `favourites_count`                   | kept favourites of the status                                                               |
  | `quotes_count`                       | kept `public` and `unlisted` statuses, boosts excluded, that quote the status as `accepted` |

  A remote account keeps the three counters 0.10.x cached, which are what its own server tells.

- The trailer's `counts` are the exact number of records of each kind.

### `instance` (from `instance_settings`, one row per `name`)

| 0.11.0 field                        | 0.10.x source                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `title`, `contact_email`            | `title`, `contact_email` (`''` when missing)                                                                    |
| `short_description`                 | `description`                                                                                                   |
| `extended_description`              | `extended_description`                                                                                          |
| `privacy_policy_html`, `terms_html` | `privacy_policy`, `terms_of_service` (`''` when missing)                                                        |
| `terms_effective_date`              | `terms_of_service_effective_date` (`null` when missing)                                                         |
| `privacy_updated_at`                | `Date.parse` of `privacy_policy_updated_at`; the conversion time when the policy exists without it; else `null` |
| `terms_updated_at`                  | the conversion time when the document exists, else `null`                                                       |
| `rules_json`                        | `rules`, each rule as `{"id","text","hint"}`, see below                                                         |
| `custom_emojis_json`                | `custom_emojis` rows with `disabled = 0`, see below                                                             |
| `admin_account_id`                  | the local account whose email equals `admin_email`, ignoring case                                               |
| `instance_wrapped_privkey`          | `instance_actor_key` JSON: `<salt>.<privkey>` (both already base64)                                             |
| `instance_pubkey_pem`               | `instance_actor_key` JSON: `pubkey`                                                                             |
| `created_at`, `updated_at`          | the conversion time                                                                                             |

A 0.10.x rule is a string or an object with `text` and an optional `id` and `hint`. Write each one as
`{"id": String(id), "text": text, "hint": hint ?? ""}`: a string is its own `text`, a rule without an `id` takes
its position in the array counted from 1, and a rule without a text is left out. 0.11.0 stores no translations of a
rule; `GET /api/v1/instance` and `GET /api/v2/instance` answer each rule with `translations: {}`.

A custom emoji is `{"shortcode","storage_key","category","visible_in_picker"}`: `custom_emojis.id` names a
`media_attachments` row, `storage_key` is that row's `<file_token>/full.<ext>`, and `visible_in_picker` is JSON
`true` or `false`. The domain and the Cloudflare Access settings are not in a dump: the target keeps what its own
`/setup` wrote.

### `account` (from `accounts`, with `local_accounts` for a local one)

`data.is_local` is `1` when `domain IS NULL`. `id`, `username`, `domain`, `uri`, `display_name`, `locked`,
`avatar_description`, `header_description` and `created_at` carry over under the same name. A remote account's three
counters carry over too; a local account's are recounted (see the rules above).

| 0.11.0 field                                                               | 0.10.x source                                                                                                                                 |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                                                                      | local: `https://<domain>/@<username>`; remote: `url ?? uri` (0.10.x holds `NULL` for an actor that names no profile page)                     |
| `inbox_uri`, `shared_inbox_uri`                                            | `inbox_url`, `shared_inbox_url`                                                                                                               |
| `outbox_uri`, `followers_uri`, `following_uri`                             | remote: `outbox`, `followers`, `following` of the actor document in `raw`; local: `null`                                                      |
| `public_key_id`, `public_key_pem`                                          | local: `<uri>#main-key`, `local_accounts.pubkey`; remote: `publicKey` of `raw`, else `null`                                                   |
| `bio_html`, `bio_raw`                                                      | `note`; `bio_raw` is its plain text for a local account and `''` for a remote one                                                             |
| `avatar_key`, `header_key`                                                 | local, URL `https://<domain>/media/<token>/<file>`: `<token>/<file>`; else `null`                                                             |
| `avatar_remote_url`, `header_remote_url`                                   | remote: `avatar_url`, `header_url`; local: `null`                                                                                             |
| `fields_json`                                                              | local: `local_accounts.fields` as `{"name","value","verified_at":null}`; remote: `[]`                                                         |
| `emojis_json`                                                              | `emojis`, each `[shortcode, url]` pair as a stored emoji (see below); `[]` when `NULL`                                                        |
| `attribution_domains_json`, `also_known_as_json`                           | `local_accounts.attribution_domains`, `local_accounts.also_known_as`; remote: `[]`                                                            |
| `bot`                                                                      | `1` when `actor_type` is `Service` or `Application`                                                                                           |
| `discoverable`, `indexable`, `hide_collections`                            | the same columns (`local_accounts.hide_collections` for a local account), `NULL` as `0`                                                       |
| `default_privacy`, `default_sensitive`, `default_language`, `quote_policy` | `local_accounts.default_visibility`, `default_sensitive`, `default_language`, `default_quote_policy`; remote: `public`, `0`, `null`, `public` |
| `moved_to_uri`                                                             | the `uri` of the account `moved_to_account_id` names                                                                                          |
| `updated_at`, `fetched_at`                                                 | `created_at`; `fetched_at` (remote) or `null`                                                                                                 |

0.10.x keeps `accounts.emojis`, `statuses.emojis` and `status_edits.emojis` as an array of `[shortcode, url]` pairs.
Write each pair as `{"shortcode": shortcode, "url": url, "static_url": url, "visible_in_picker": true}`.

0.10.x invalidates a remote account whose handle another account took: its `username` becomes `! ` followed by its
`id`. Leave such an account out when no record you keep names it. Otherwise write it as 0.10.x showed it, with
`username` its `id` and `domain` `handle.invalid`, so no two accounts share a handle.

`local` is `null` for a remote account. For a local one:

| 0.11.0 field                               | 0.10.x source                                                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `email`                                    | `local_accounts.email`                                                                                                              |
| `role`                                     | `owner` for the account `admin_email` names, `user` for every other                                                                 |
| `wrapped_privkey`                          | `<base64(privkey_salt)>.<base64(privkey)>`: standard base64 of the two BLOBs, joined by a dot                                       |
| `pubkey_pem`                               | `local_accounts.pubkey`                                                                                                             |
| `preferences_json`                         | `{}`                                                                                                                                |
| `markers_json`                             | `markers`: `{"home":{"last_read_id","version","updated_at"},"notifications":{...}}` (remap `notifications.last_read_id`, see below) |
| `domain_blocks_json`                       | `domain_blocks.domain` of the account, as an array of text                                                                          |
| `followed_tags_json`, `featured_tags_json` | `[{"id","name"}]`: `tag_follows` with a new id and its `name`; `featured_tags` with its `id` and `display_name`                     |
| `filters_json`                             | `filters` with their `filter_keywords` and `filter_statuses`, as `StoredFilter` (`src/core/filters.ts`)                             |

The private keys are not unwrapped during the conversion, so it needs no `USER_KEK`: 0.10.x and 0.11.0 wrap a key the
same way (PBKDF2-SHA-256 with 10,000 iterations of the KEK and the 16-byte salt, then AES-256-GCM with the salt as
IV), and only the encoding of the two byte strings changes.

`markers.home.last_read_id` names a status id and stays as it is. `markers.notifications.last_read_id` in 0.10.x is
that table's small integer id: replace it with the new 18-digit `id` of the highest kept notification of the account
whose 0.10.x `id <= Number(last_read_id)` (or `"0"` when none is at or below it), so already-read notifications do not
count as unread after import.

### `status` (from `statuses`, with `status_edits`, `polls`, `poll_votes`, `quotes`, `status_mentions`, `status_tags`, `status_cards`)

Leave out every `statuses` row with `withdrawn = 1`: 0.10.x marks a deleted status that way as well as an undone
boost. Leave out with it the boosts, favourites, bookmarks, pins, thread mutes and notifications that point at it.
Two kinds of status that point at a status you left out stay:

- a **reply** keeps its place in the thread seam: write `in_reply_to_id: null`, keep `in_reply_to_uri`, and keep
  `in_reply_to_account_id` when that account is kept (`null` otherwise);
- a **quote** reads as 0.11.0 leaves the quote of a deleted status: `quote_id: null`, `quote_state: "deleted"`,
  `quote_approval_uri: null`, with `quote_uri` kept.

`id`, `uri`, `account_id`, `in_reply_to_id`, `in_reply_to_account_id`, `in_reply_to_uri`, `reblog_of_id`,
`spoiler_text`, `sensitive`, `language` and `edited_at` carry over. The four counters are recounted (see the rules
above). `uri` is not rewritten: that is what keeps `https://<domain>/ap/o/<uuid>` alive.

| 0.11.0 field                                                                      | 0.10.x source                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `url`                                                                             | `null` for a boost (`reblog_of_id` set); `<author url>/<status id>` for a local status (0.10.x stored `NULL`); `url ?? uri` for a remote status                                                                                      |
| `is_local`                                                                        | `1` when the author's `domain IS NULL`                                                                                                                                                                                               |
| `content_html`, `content_raw`                                                     | `content`, `source_text` (`''` when `NULL`)                                                                                                                                                                                          |
| `visibility`                                                                      | `visibility`; `limited` becomes `direct` or is left out, see below                                                                                                                                                                   |
| `created_at`, `fetched_at`                                                        | `published_at`; `created_at` (the time the row was received) for a remote status, `null` for a local one                                                                                                                             |
| `replies_uri`                                                                     | `null` for a local status; the id of `replies` in `raw` for a remote one, else `null`                                                                                                                                                |
| `quote_id`, `quote_uri`, `quote_state`, `quote_approval_uri`, `quote_request_uri` | `quotes` with `withdrawn = 0`: `quoted_status_id`, `quoted_uri`, `state`, `approval_uri` (or `<quoted author uri>/quote_authorizations/<authorization_id>` when `authorization_id` is set), `activity_uri`; all `null` without a row |
| `quote_policy`                                                                    | `statuses.quote_policy >> 16`: bit 2 `public`, bit 4 `followers`, bit 8 `following`, none `nobody`                                                                                                                                   |
| `mentions_json`                                                                   | every `status_mentions` row, as `{"id","username","url","acct","uri"}` of the account it names, with `"silent": true` added for a row with `silent = 1` (see below)                                                                  |
| `tags_json`                                                                       | `status_tags`, as `{"name","url":"https://<domain>/tags/<name>"}`; the import rebuilds `status_tags` from it                                                                                                                         |
| `emojis_json`                                                                     | `emojis`, each `[shortcode, url]` pair as a stored emoji (see `account`); `[]` when `NULL`                                                                                                                                           |
| `poll_json`                                                                       | `polls` (with `removed = 0`) and `poll_votes`, as `StoredPoll` (`src/core/poll.ts`), else `null`                                                                                                                                     |
| `card_json`                                                                       | `status_cards` with `fetched_at` set, as a whole `PreviewCard` (see below), else `null`                                                                                                                                              |
| `edits_json`                                                                      | `status_edits` in `id` order, as the versions `statusVersion` writes (`src/core/stored.ts`), each with the attachments it showed (see `media`)                                                                                       |
| `application_json`                                                                | `null`                                                                                                                                                                                                                               |

A `StoredPoll` takes `options` from the titles in `polls.options` and the counts at the same index in
`polls.tallies`, `expires_at` in epoch ms, `votes` as `{"<account id>":[<choice>,...]}` from the `poll_votes` of the
poll's current `generation`, `emojis: []`, and `told: true` for a poll that has ended. Every status has at least one
entry in `edits_json`; write one from the status's own content when `status_edits` has none. A version's `emojis`
are stored emojis like the status's own, and its `sensitive` is JSON `true` or `false`.

A `card_json` holds every field of `PreviewCard` (`src/mastodon/types.ts`), and the API answers it as stored:

| `PreviewCard` field                                          | 0.10.x `status_cards` source                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `url`, `title`, `description`, `language`, `published_at`    | the same columns                                                                                          |
| `author_name`, `author_url`, `provider_name`, `provider_url` | the same columns                                                                                          |
| `type`                                                       | `card_type`: `0` `"link"`, `1` `"photo"`, `2` `"video"` when `embed_src` is set, any other value `"link"` |
| `width`, `height`                                            | the same columns                                                                                          |
| `html`                                                       | the player below for a `"video"` card, `""` for any other                                                 |
| `image_description`, `embed_url`                             | `""`                                                                                                      |
| `image`, `blurhash`                                          | `null`: preview card images are not carried over                                                          |
| `authors`                                                    | `[{"name": author_name, "url": author_url, "account": null}]`, `[]` when `author_name` is empty           |

0.11.0 has no `"rich"` card. The player of a `"video"` card is the iframe 0.11.0 writes for one, with `embed_src`
HTML-escaped as `<src>` and `iframe_width` and `iframe_height` (the card's `width` and `height` when `NULL`) as
`<width>` and `<height>`:

```html
<iframe
  src="<src>"
  width="<width>"
  height="<height>"
  sandbox="allow-scripts allow-same-origin allow-popups"
  allowfullscreen=""
  frameborder="0"
></iframe>
```

**`mentions_json` lists every account a status addressed, not only the ones its text names.** An entry without
`silent` is a current mention: the status shows it in `Status.mentions`, and its `Note` addresses and tags it. An
entry with `"silent": true` is an account the status addressed without naming it in its current text. It still reads
a `direct` status, is still delivered each `Update` and the `Delete`, and is shown in neither `Status.mentions` nor
the `Note`. 0.10.x wrote `silent = 1` for a mention an edit took out of the text and for a `limited` status's
recipients its text never named; 0.11.0 writes `silent` itself when an edit takes a mention out.

**A `limited` status is never given a wider audience.** 0.11.0 has four visibilities, and `private` opens a status to
every accepted follower of its author, so `limited` must not become `private`:

- a **local** `limited` status becomes `direct`, with every `status_mentions` row of it in `mentions_json` and the
  rows with `silent = 1` marked `"silent": true`. A `direct` status is read by its author and the accounts in
  `mentions_json`, and by nobody else, so the recipients it never named keep reading it without showing in
  `Status.mentions` or among the `Note`'s tags.
- a **remote** `limited` status is a cached copy: leave it out unless a row you keep refers to it (a favourite, a
  bookmark, a notification, a conversation, or a kept status that replies to, boosts or quotes it), and leave out
  the rows that would dangle. One you keep becomes `direct` the same way.

### `media` (from `media_attachments`)

`id`, `account_id`, `type`, `description`, `blurhash` and `created_at` carry over. Leave out:

- a row with `processed = 0`;
- a row with `thumbnail_of IS NOT NULL`, once its parent took what it shows (see the custom thumbnails below);
- a row that any `custom_emojis` row names (`custom_emojis.id`, including rows with `disabled = 1`);
- a row whose `<file_token>/full.<ext>` is an account's `avatar_key` or `header_key`. 0.10.x kept avatars and
  headers as `media_attachments` rows with no status; 0.11.0 reads them from the account's own columns;
- an upload that neither a status nor a scheduled status holds (`status_id IS NULL` and
  `scheduled_status_id IS NULL`) and that 0.10.x already deleted or let expire: `url = ''`, or `gc_at` at or before
  the conversion time.

The daily collection of 0.11.0 deletes an upload no status holds after a day, with its files. It never deletes a row
or a file that a scheduled status keeps, that a version in an edited status's `edits_json` shows, or whose key an
account's `avatar_key` or `header_key` or a custom emoji still names, so a profile image survives a row left in by
mistake.

**`shown` decides whether a status still holds an attachment.** 0.10.x keeps the row of an attachment an edit took
off its status, with `shown = 0`, for the versions that showed it:

| 0.10.x row  | `status_id`, `position`          | What 0.11.0 does with it                                                    |
| ----------- | -------------------------------- | --------------------------------------------------------------------------- |
| `shown = 1` | carried over                     | the status shows it                                                         |
| `shown = 0` | `status_id: null`, `position: 0` | the status no longer shows it; the versions in `edits_json` that name it do |

Each version in `edits_json` lists in `media_attachments` the attachments its `status_edits.media_json` names, in
that order: for each entry, the `data` of the `media` record with the same `id`, with `status_id` the status's id
and `position` the entry's index. An entry that names a row you left out is dropped. The collection keeps a row
with `status_id: null`, and its files, for as long as a version of an edited status of the same account names it.
Without these lists a status's history loses its images, and the collection deletes those rows and files a day
after the import.

**A custom thumbnail moves onto its parent.** 0.10.x keeps the image an account uploaded as the thumbnail of a
video or audio attachment as a row of its own, and reads it over its parent whenever it shows the parent. Before you
leave the `thumbnail_of` rows out, find each parent's active child (`thumbnail_of = <parent id>`, `gc_at IS NULL`,
`processed = 1`) and write onto the parent's record:

- `preview_key`: the path of the child's `preview_url` after `/media/`, `<child file_token>/small.<child ext>`;
- `meta_json.small`: the child's `meta.small`, normalized as below;
- `blurhash`: the child's `blurhash`, which describes the image the preview now shows.

A child that is not the active one (`gc_at` set) is left out with nothing taken from it.

| 0.11.0 field                       | 0.10.x source                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `storage_key`                      | local (`file_token` set): `<file_token>/full.<ext>`, the path of `url` after `/media/`; remote: `null`                 |
| `preview_key`                      | local: `<file_token>/small.<ext>`, the path of `preview_url` after `/media/` (`null` when it has none); remote: `null` |
| `mime_type`                        | `content_type`; for a remote row the type its `url` is served as, or `application/octet-stream`                        |
| `remote_url`, `preview_remote_url` | remote: `url`, `preview_url`; local: `null`                                                                            |
| `state`                            | `ready`                                                                                                                |
| `meta_json`                        | `meta` normalized as below; `{}` when `NULL`                                                                           |

The API answers `meta_json` as stored, so write it in the form 0.11.0 writes (`MediaMeta`, `src/mastodon/types.ts`):

- `original` and `small` each keep `width` and `height` and gain `"size": "<width>x<height>"` and
  `"aspect": width / height`, when both dimensions are positive numbers; leave the pair out otherwise. `original`
  also keeps `frame_rate`, `duration` and `bitrate` of a video or audio file;
- keys only 0.10.x reads, such as `animated`, are dropped;
- `"focus": {"x": focus_x, "y": focus_y}` is added when `focus_given = 1 OR focus_x <> 0 OR focus_y <> 0`.

`<ext>` follows `content_type` (`image/jpeg` `jpg`, `image/png` `png`, `image/webp` `webp`, `video/mp4` `mp4`,
`audio/mpeg` `mp3`), and 0.10.x already stored the result in the row's own URLs. 0.11.0 serves `/media/<file_token>/<full|small>.<ext>` from the R2 object
`files/<file_token>/<full|small>`, the key 0.10.x already wrote, so no object is moved, renamed or re-encoded. The
`originals/`, `remote/` and `incoming/` prefixes are not read by 0.11.0. An upload that a scheduled status keeps
(`scheduled_status_id`) is named in that scheduled status's `media_ids_json`.

### The other kinds

| Kind               | 0.10.x source and what changes                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invitation`       | `account_invitations`, column for column                                                                                                                                                                                                                                 |
| `follow`           | `follows`: `follower_id` ← `account_id`, `target_id` ← `target_account_id`, `follow_uri` ← `uri`, `updated_at` ← `created_at`                                                                                                                                            |
| `account_relation` | one record per `(account_id, target_id)` merged from `blocks` (`blocking`, `block_uri` ← `uri`), `mutes` (`muting`, `mute_notifications` ← `hide_notifications`, `mute_expires_at` ← `expires_at`), `account_pins` (`endorsed`) and `account_notes` (`note` ← `comment`) |
| `favourite`        | `favourites`: `activity_uri` ← `uri`                                                                                                                                                                                                                                     |
| `notification`     | `notifications` the account still sees (see below): `actor_id` ← `from_account_id`, `dedup_key` ← `<type>:<actor_id>:<status_id or ''>`                                                                                                                                  |
| `status_flag`      | `bookmarks` as `kind: "bookmark"`, `status_pins` as `kind: "pin"`, and `conversation_mutes` as `kind: "mute"` on the earliest status whose `thread` is the muted one                                                                                                     |
| `conversation`     | `conversations` whose `last_status_id` names a kept status: `participant_ids_json` is the other accounts' ids sorted as text, `scope_key` the same ids joined by `,`, and `updated_at` (plus the time used to mint `id`) that status's `published_at`                    |
| `list`             | `lists`, with `member_ids_json` from `list_accounts`, keeping only the accounts the list's owner follows (see below)                                                                                                                                                     |
| `scheduled_status` | `scheduled_statuses`: `params_json` as `ScheduledParams` (`src/core/scheduled.ts`, see below), `media_ids_json` its uploads' ids                                                                                                                                         |

`follow_uri` and `activity_uri` are required and unique. When 0.10.x holds `NULL`, write the id 0.11.0 would have
minted: `<follower uri>#follows/<a new id>` for a follow and `<account uri>#likes/<favourite id>` for a favourite. Keep only the notification types 0.11.0 knows (`mention`, `status`, `reblog`, `favourite`, `follow`,
`follow_request`, `update`, `poll`, `quote`, `quoted_update`), and one notification per `(account_id, dedup_key)`.
0.10.x keys a conversation by thread and participants and 0.11.0 by participants alone: of the rows that share an
owner and participants keep the one with the highest `last_status_id`, unread when any of them was.

**Notifications.** 0.10.x hides a notification its account cleared or dismissed before it deletes the row. Leave
out, before you mint the new ids and remap `markers.notifications.last_read_id`:

- a row with `id <= notification_clears.max_id` of its account;
- a row with `id <= notification_dismissals.max_id` of its account and `group_key`;
- a row with `filtered = 1`.

**Lists.** A member of a 0.11.0 list is an account the list's owner follows. Keep in `member_ids_json` only the
accounts for which a kept `follow` record from `lists.account_id` is in state `accepted`.

**Scheduled statuses.** The `status` of a `ScheduledParams` is a whole `NewStatus` (`src/core/model.ts`): the text
as written and as HTML, its mentions, hashtags and emojis, and every setting decided. 0.10.x left `visibility`,
`sensitive` and `language` `null` to take the author's default when the status is published, so resolve each during
conversion from `local_accounts.default_visibility`, `default_sensitive` and `default_language`. 0.11.0 has no
`allowed_mentions` check: 0.10.x refused to publish a scheduled status whose text mentioned an account outside that
list, and 0.11.0 publishes it to everyone its text mentions. Before the final dump, cancel a scheduled status that
relies on the check, or schedule it again with a text that mentions only the intended accounts.

## 3. Cut over

Two facts shape the cutover:

- **`/setup` runs on the instance's real domain.** The wizard takes the domain from the address it is opened at,
  `https://<domain>/setup`, and refuses a `workers.dev` address; `POST /admin/import` refuses a dump whose header
  names another domain than the instance's. A 0.11.0 Worker can therefore be set up and imported into only once the
  Custom Domain points at it, which is why the cutover needs a maintenance window.
- **Two Workers must not run their Cron against the same live `MEDIA` bucket.** Each Worker's Cron deletes the files
  its own store holds no use for. A 0.11.0 Worker whose store is still empty deletes nothing; from the import on,
  only one of the two Workers may keep its Cron Triggers.

Deploy a new 0.11.0 Worker alongside the 0.10.x Worker and switch the Custom Domain during a maintenance window, so
the 0.10.x Worker and its `Store` Durable Object stay untouched until you are ready to delete them.

**Before the window**

1. Check that you hold the `USER_KEK` of the 0.10.x Worker.
2. Back up the `MEDIA` R2 bucket (`rclone sync`).
3. Deploy a second Worker from the 0.11.0 `deploy/` template under a name of its own, with its own Queue, bound to
   **the same `MEDIA` R2 bucket**, with **the same `USER_KEK`** and a new `SETUP_TOKEN`. Do **not** attach the Custom
   Domain yet.
4. Optional, and worth it: rehearse on a scratch domain. Deploy another 0.11.0 Worker on a spare domain with a
   **copy** of the bucket, write the header's `domain` as the spare domain, and run conversion, `/setup`, import
   and a collection there. It shows that the file imports and what a collection deletes; the URIs in it still name
   the real domain. Never point a rehearsal at the live bucket.

**The window**

1. Stop posting on 0.10.x and take the final dump: `kopje-admin dump kopje-0.10.dump`.
2. Convert it to `kopje-0.11.ndjson` ([Convert the dump](#2-convert-the-dump)).
3. Move the Custom Domain from the 0.10.x Worker to the 0.11.0 Worker, and remove the 0.10.x Worker's Cron
   Triggers. From here to the end of the import the instance answers as a fresh one.
4. Remove the 0.10.x Cloudflare Access applications (`Kopje <domain> sign-in` and `Kopje <domain> admin`) and
   reusable policies (`Kopje <domain> admin` and `Kopje <domain> admin CLI`) in Zero Trust or via the Cloudflare API.
   0.11.0 creates `Kopje sign-in (<domain>)` (`/login`, `/settings`, `/oauth/authorize`) and
   `Kopje admin (<domain>)` (`/admin`) with inline policies, and Cloudflare Access refuses overlapping destination
   paths (`422`). Custom Access policies added manually on the 0.10.x applications are not carried over.
5. Open `https://<domain>/setup`, configure Access and create the owner ([setup.md](setup.md)). The owner is a
   placeholder, which the import replaces.
6. Import at once: `kopje-admin import kopje-0.11.ndjson`, with `KOPJE_ORIGIN=https://<domain>` (replacing 0.10.x's
   `KOPJE_ADMIN_URL`) and the Access service token (`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`). The answer
   is `{"ok":true,"counts":{...}}`; compare `counts` with what you converted. An import is one transaction: a refusal
   (`422` for the dump, `409` for a target that is no longer fresh) leaves the target as it was.
7. If the instance has more than one local account (or pending invitations), sign in as the imported admin at
   `https://<domain>/login?return=%2Fsetup` and click **Update the Access applications** once. Step 5 ran before the
   import, so the sign-in Access policy initially admitted only the admin's email; updating it adds every imported
   local account and invitation email.
8. Delete `SETUP_TOKEN` (`npx wrangler secret delete SETUP_TOKEN`).
9. Verify:
   - `GET /ap/users/<username>` (`Accept: application/activity+json`) answers the same `publicKey.publicKeyPem` as
     the 0.10.x instance did, for every local account, and `GET /ap/actor` the same instance key;
   - `GET /ap/o/<uuid>` of an old public status answers its `Note` with the same `id`;
   - a `/media/<file_token>/full.<ext>` URL of an old attachment, and each account's avatar and header, answer the
     file;
   - a client signs in, and the home timeline, a poll, a quote, the lists and the filters read as before. Local
     accounts sign in again and authorize their apps again: sessions and OAuth tokens are not in a dump. `/admin/*`
     admits the service token and the imported admin's email, so the admin Access application's policy must admit
     that email.

**The way back**

During the window or after it, move the Custom Domain back to the untouched 0.10.x Worker and restore its Cron
Triggers, set `SETUP_TOKEN` on the 0.10.x Worker and re-run its `/setup` Access step once to issue fresh Access
applications for 0.10.x, and restore the bucket from its backup if a file is missing. What was posted on 0.11.0 in
between is not on 0.10.x. Delete the 0.10.x Worker, and with it its `Store` Durable Object, only once you are
satisfied.

## 4. What is not carried over

- Sessions, OAuth apps and tokens, and Web Push subscriptions: clients sign in and subscribe again.
- Delivery queues, inbound spools, job state, stream journals and caches of 0.10.x: none has a place in a dump.
- Moderation and administration data (reports, account warnings, suspensions, instance-wide domain blocks,
  announcements, trends, the moderation log), collections and annual reports: 0.11.0 does not implement them.
- Notifications of a type 0.11.0 does not know, notification policies and requests, and per-follow settings
  (`show_reblogs`, `notify`, `languages`).
- Preview card images, and the remote media cache: 0.11.0 shows remote media by its remote URL.

Some of what is carried over reads by 0.11.0's simpler model from then on:

- **`private` is followers-only.** 0.10.x also showed a `private` status to an account it mentioned that did not
  follow its author. 0.11.0 shows it to the author and the author's accepted followers alone.
- **`quote_policy` is one level.** 0.10.x kept who may quote a status as two bitmasks, of automatic and of manual
  approval. 0.11.0 keeps the one level the conversion reads from the automatic approvals: `public`, `followers`,
  `following` or `nobody`.
- **A thread mute follows the replies.** 0.10.x muted a thread by its `thread` id. 0.11.0 keeps the mute on the
  thread's earliest status and applies it to every status that reaches that one through `in_reply_to_id`, so a reply
  whose parent was left out is no longer covered.
- **The contact account is the admin account.** 0.10.x named it in the `contact_username` setting. 0.11.0 answers
  the account `admin_account_id` names.

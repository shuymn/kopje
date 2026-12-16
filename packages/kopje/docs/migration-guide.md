# Migrating from Kopje 0.10.x to 0.11.0

Kopje 0.11.0 replaces the `Store` Durable Object and its SQL dump with `CoreStore` and the logical `kopje-ndjson`
backup ([backup.md](backup.md)). No migration runs in place: you take a 0.10.x dump, convert it to a `kopje-ndjson`
version 1 file on your machine, and import that file into a freshly set up 0.11.0 instance. This guide is written to
be followed step by step by an operator or a coding agent.

What stays the same, so followers and other servers notice nothing:

- the instance domain, every local actor URI (`https://<domain>/ap/users/<username>`) and its key id (`#main-key`);
- every signing key: the wrapped private keys move as bytes, under the same `USER_KEK`;
- every status URI: a local status of 0.10.x keeps `https://<domain>/ap/o/<uuid>`, which 0.11.0 serves at
  `GET /ap/o/:id`, and the statuses 0.11.0 creates are named `https://<domain>/ap/users/<username>/statuses/<id>`;
- the served media files: R2 objects `files/<file_token>/full` and `files/<file_token>/small` stay where they are.

## 1. Before you start

1. **Keep `USER_KEK` exactly as it is.** The import unwraps every local signing key with the target Worker's
   `USER_KEK` and refuses the dump (`422`) when one does not unwrap or is not the private half of its public key.
2. **Take the 0.10.x dump** with the 0.10.x CLI: `kopje-admin dump kopje-0.10.dump`. The file is a SQLite script:
   a `-- kopje-dump-header {...}` line, `INSERT INTO ...` and `UPDATE ...` statements, then
   `-- kopje-dump-trailer {...}` and `-- kopje-dump-end`. A file without the end line is truncated; take it again.
3. **Copy the `MEDIA` R2 bucket** with an S3-compatible tool (for example `rclone sync`). The migration does not
   write to the bucket, and the copy is your way back.
4. **Stop writing to the 0.10.x instance** once the dump is taken: what is posted or received afterwards is not
   migrated.
5. Resolve anything 0.11.0 has no place for before the dump (see [What is not carried over](#4-what-is-not-carried-over)),
   in particular a suspended local account, which the import would bring back active.

## 2. Convert the dump

Load the dump into a temporary local SQLite database that has the 0.10.x schema, read the rows, and write the
`kopje-ndjson` file. The 0.10.x schema is the `migrations/*.sql` files of the installed 0.10.x `kopje` package,
applied in name order:

```sh
for f in node_modules/kopje/migrations/*.sql; do sqlite3 v010.db < "$f"; done
sqlite3 v010.db < kopje-0.10.dump
```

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
- **Booleans** are `0` or `1`. A 0.10.x `NULL` flag becomes `0`.
- **Ids** are 18-digit decimal text. The ids of `accounts`, `statuses`, `media_attachments`, `lists`,
  `scheduled_statuses`, `filters` and `filter_keywords` are already that and stay as they are, so every API id and
  URL a client holds stays valid. A table whose 0.10.x id is an INTEGER (`favourites`, `notifications`,
  `bookmarks`, `conversations`) gets new ids: `String((BigInt(created_at_ms) << 16n) + BigInt(n))`, with `n` counting
  up within the table from 0 and reset per millisecond, which keeps the rows in their order. After the import
  `CoreStore` mints ids above the highest imported one.
- **Dangling rows are dropped.** Leave out an account with `deleted_at` set and every row that names it, and every
  row that names an account or status you left out: the import runs with foreign keys on and refuses the whole dump
  otherwise.
- The trailer's `counts` are the exact number of records of each kind.

### `instance` (from `instance_settings`, one row per `name`)

| 0.11.0 field                             | 0.10.x source                                                       |
| ---------------------------------------- | ------------------------------------------------------------------- |
| `title`, `contact_email`                 | `title`, `contact_email` (`''` when missing)                        |
| `short_description`                      | `description`                                                       |
| `extended_description`                   | `extended_description`                                              |
| `privacy_policy_html`, `terms_html`      | `privacy_policy`, `terms_of_service` (`''` when missing)            |
| `terms_effective_date`                   | `terms_of_service_effective_date` (`null` when missing)             |
| `privacy_updated_at`, `terms_updated_at` | the conversion time when the document exists, else `null`           |
| `rules_json`                             | `rules`, each rule as `{"id","text","hint"}`                        |
| `custom_emojis_json`                     | `custom_emojis` rows with `disabled = 0`, see below                 |
| `admin_account_id`                       | the local account whose email equals `admin_email`, ignoring case   |
| `instance_wrapped_privkey`               | `instance_actor_key` JSON: `<salt>.<privkey>` (both already base64) |
| `instance_pubkey_pem`                    | `instance_actor_key` JSON: `pubkey`                                 |
| `created_at`, `updated_at`               | the conversion time                                                 |

A custom emoji is `{"shortcode","storage_key","category","visible_in_picker"}`: `custom_emojis.id` names a
`media_attachments` row, and `storage_key` is that row's `<file_token>/full.<ext>`. The domain and the Cloudflare
Access settings are not in a dump: the target keeps what its own `/setup` wrote.

### `account` (from `accounts`, with `local_accounts` for a local one)

`data.is_local` is `1` when `domain IS NULL`. `id`, `username`, `domain`, `uri`, `display_name`, `locked`,
`avatar_description`, `header_description`, the three counters and `created_at` carry over under the same name.

| 0.11.0 field                                                               | 0.10.x source                                                                                                                                 |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                                                                      | `url`; for a local account `https://<domain>/@<username>`                                                                                     |
| `inbox_uri`, `shared_inbox_uri`                                            | `inbox_url`, `shared_inbox_url`                                                                                                               |
| `outbox_uri`, `followers_uri`, `following_uri`                             | remote: `outbox`, `followers`, `following` of the actor document in `raw`; local: `null`                                                      |
| `public_key_id`, `public_key_pem`                                          | local: `<uri>#main-key`, `local_accounts.pubkey`; remote: `publicKey` of `raw`, else `null`                                                   |
| `bio_html`, `bio_raw`                                                      | `note`; `bio_raw` is its plain text for a local account and `''` for a remote one                                                             |
| `avatar_key`, `header_key`                                                 | local, URL `https://<domain>/media/<token>/<file>`: `<token>/<file>`; else `null`                                                             |
| `avatar_remote_url`, `header_remote_url`                                   | remote: `avatar_url`, `header_url`; local: `null`                                                                                             |
| `fields_json`                                                              | local: `local_accounts.fields` as `{"name","value","verified_at":null}`; remote: `[]`                                                         |
| `emojis_json`                                                              | `emojis` as `{"shortcode","url","static_url","visible_in_picker"}`, else `[]`                                                                 |
| `attribution_domains_json`, `also_known_as_json`                           | `local_accounts.attribution_domains`, `local_accounts.also_known_as`; remote: `[]`                                                            |
| `bot`                                                                      | `1` when `actor_type` is `Service` or `Application`                                                                                           |
| `discoverable`, `indexable`, `hide_collections`                            | the same columns (`local_accounts.hide_collections` for a local account), `NULL` as `0`                                                       |
| `default_privacy`, `default_sensitive`, `default_language`, `quote_policy` | `local_accounts.default_visibility`, `default_sensitive`, `default_language`, `default_quote_policy`; remote: `public`, `0`, `null`, `public` |
| `moved_to_uri`                                                             | the `uri` of the account `moved_to_account_id` names                                                                                          |
| `updated_at`, `fetched_at`                                                 | `created_at`; `fetched_at` (remote) or `null`                                                                                                 |

`local` is `null` for a remote account. For a local one:

| 0.11.0 field                               | 0.10.x source                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `email`                                    | `local_accounts.email`                                                                                                                    |
| `role`                                     | `owner` for the account `admin_email` names, `user` for every other                                                                       |
| `wrapped_privkey`                          | `<base64(privkey_salt)>.<base64(privkey)>`: standard base64 of the two BLOBs, joined by a dot                                             |
| `pubkey_pem`                               | `local_accounts.pubkey`                                                                                                                   |
| `preferences_json`                         | `{}`                                                                                                                                      |
| `markers_json`                             | `markers`: `{"home":{"last_read_id","version","updated_at"},"notifications":{...}}`                                                       |
| `domain_blocks_json`                       | `domain_blocks.domain` of the account, as an array of text                                                                                |
| `followed_tags_json`, `featured_tags_json` | `[{"id","name"}]`: `tag_follows` with a new id and its `name`; `featured_tags` with its `id` and `display_name`                           |
| `filters_json`                             | `filters` with their `filter_keywords` and `filter_statuses`, as `StoredFilter` (`src/core/filters.ts`); the action `blur` becomes `warn` |

The private keys are not unwrapped during the conversion, so it needs no `USER_KEK`: 0.10.x and 0.11.0 wrap a key the
same way (PBKDF2-SHA-256 with 10,000 iterations of the KEK and the 16-byte salt, then AES-256-GCM with the salt as
IV), and only the encoding of the two byte strings changes.

### `status` (from `statuses`, with `status_edits`, `polls`, `poll_votes`, `quotes`, `status_mentions`, `status_tags`, `status_cards`)

`id`, `uri`, `url`, `account_id`, `in_reply_to_id`, `in_reply_to_account_id`, `in_reply_to_uri`, `reblog_of_id`,
`spoiler_text`, `sensitive`, `language`, the four counters and `edited_at` carry over. `uri` is not rewritten: that
is what keeps `https://<domain>/ap/o/<uuid>` alive.

| 0.11.0 field                                                                      | 0.10.x source                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `is_local`                                                                        | `1` when the author's `domain IS NULL`                                                                                                                                                                          |
| `content_html`, `content_raw`                                                     | `content`, `source_text` (`''` when `NULL`)                                                                                                                                                                     |
| `visibility`                                                                      | `visibility`, with `limited` as `private`                                                                                                                                                                       |
| `created_at`, `fetched_at`                                                        | `published_at`; `created_at` (the time the row was received) for a remote status, `null` for a local one                                                                                                        |
| `replies_uri`                                                                     | `null` for a local status; the id of `replies` in `raw` for a remote one, else `null`                                                                                                                           |
| `quote_id`, `quote_uri`, `quote_state`, `quote_approval_uri`, `quote_request_uri` | `quotes`: `quoted_status_id`, `quoted_uri`, `state`, `approval_uri` (or `<quoted author uri>/quote_authorizations/<authorization_id>` when `authorization_id` is set), `activity_uri`; all `null` without a row |
| `quote_policy`                                                                    | `statuses.quote_policy >> 16`: bit 2 `public`, bit 4 `followers`, bit 8 `following`, none `nobody`                                                                                                              |
| `mentions_json`                                                                   | `status_mentions` with `silent = 0`, as `{"id","username","url","acct","uri"}` of each mentioned account                                                                                                        |
| `tags_json`                                                                       | `status_tags`, as `{"name","url":"https://<domain>/tags/<name>"}`; the import rebuilds `status_tags` from it                                                                                                    |
| `emojis_json`                                                                     | `emojis` as `{"shortcode","url","static_url","visible_in_picker"}`, else `[]`                                                                                                                                   |
| `poll_json`                                                                       | `polls` and `poll_votes`, as `StoredPoll` (`src/core/poll.ts`), else `null`                                                                                                                                     |
| `card_json`                                                                       | `status_cards` with `fetched_at` set, as `PreviewCard` (`src/mastodon/types.ts`) with `image: null`, else `null`                                                                                                |
| `edits_json`                                                                      | `status_edits` in `id` order, as the versions `statusVersion` writes (`src/core/stored.ts`)                                                                                                                     |
| `application_json`                                                                | `null`                                                                                                                                                                                                          |

A `StoredPoll` takes `options` from the titles in `polls.options` and the counts at the same index in
`polls.tallies`, `expires_at` in epoch ms, `votes` as `{"<account id>":[<choice>,...]}` from the `poll_votes` of the
poll's current `generation`, `emojis: []`, and `told: true` for a poll that has ended. Every status has at least one
entry in `edits_json`; write one from the status's own content when `status_edits` has none. A version's
`media_attachments` are 0.11.0 `media` rows.

### `media` (from `media_attachments`)

`id`, `account_id`, `status_id`, `position`, `type`, `description`, `blurhash` and `created_at` carry over. Leave
out a row with `processed = 0`, and one that only a custom emoji names.

| 0.11.0 field                       | 0.10.x source                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `storage_key`                      | local (`file_token` set): `<file_token>/full.<ext>`, the path of `url` after `/media/`; remote: `null`                 |
| `preview_key`                      | local: `<file_token>/small.<ext>`, the path of `preview_url` after `/media/` (`null` when it has none); remote: `null` |
| `mime_type`                        | `content_type`; for a remote row the type its `url` is served as, or `application/octet-stream`                        |
| `remote_url`, `preview_remote_url` | remote: `url`, `preview_url`; local: `null`                                                                            |
| `state`                            | `ready`                                                                                                                |
| `meta_json`                        | `meta`, plus `"focus":{"x":focus_x,"y":focus_y}` when `focus_given = 1`; `{}` when `NULL`                              |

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
| `notification`     | `notifications`: `actor_id` ← `from_account_id`, `dedup_key` ← `<type>:<actor_id>:<status_id or ''>`                                                                                                                                                                     |
| `status_flag`      | `bookmarks` as `kind: "bookmark"`, `status_pins` as `kind: "pin"`, and `conversation_mutes` as `kind: "mute"` on the earliest status whose `thread` is the muted one                                                                                                     |
| `conversation`     | `conversations`: `participant_ids_json` is the other accounts' ids sorted as text, and `scope_key` the same ids joined by `,`                                                                                                                                            |
| `list`             | `lists`, with `member_ids_json` from `list_accounts`                                                                                                                                                                                                                     |
| `scheduled_status` | `scheduled_statuses`: `params_json` as `ScheduledParams` (`src/core/scheduled.ts`), `media_ids_json` its uploads' ids                                                                                                                                                    |

`follow_uri` and `activity_uri` are required and unique. When 0.10.x holds `NULL`, write the id 0.11.0 would have
minted: `<follower uri>#follows/<a new id>` for a follow and `<account uri>#likes/<favourite id>` for a favourite. Keep only the notification types 0.11.0 knows (`mention`, `status`, `reblog`, `favourite`, `follow`,
`follow_request`, `update`, `poll`, `quote`, `quoted_update`), and one notification per `(account_id, dedup_key)`.
0.10.x keys a conversation by thread and participants and 0.11.0 by participants alone: of the rows that share an
owner and participants keep the one with the highest `last_status_id`, unread when any of them was.

## 3. Cut over

### Option 1 (recommended): blue/green

The 0.10.x Worker keeps serving until the last step, and stays untouched as the way back.

1. Deploy a second Worker from the 0.11.0 `deploy/` template, bound to **the same `MEDIA` R2 bucket**, with **the
   same `USER_KEK`** and a new `SETUP_TOKEN`. Leave the Custom Domain on the 0.10.x Worker.
2. Run `/setup` on the new Worker with the instance's real domain ([setup.md](setup.md)). It creates a placeholder
   owner, which the import replaces.
3. Import: `kopje-admin import kopje-0.11.ndjson`, with `KOPJE_ORIGIN` and the Access service token of the new
   Worker. The answer is `{"ok":true,"counts":{...}}`; compare `counts` with what you converted. An import is one
   transaction: a refusal (`422` for the dump, `409` for a target that is no longer fresh) leaves the target as it was.
4. Verify on the new Worker, before any traffic reaches it:
   - `GET /ap/users/<username>` (`Accept: application/activity+json`) answers the same `publicKey.publicKeyPem` as the
     0.10.x instance, for every local account, and `GET /ap/actor` the same instance key;
   - a `/media/<file_token>/full.<ext>` URL of an old attachment answers the file;
   - `GET /ap/o/<uuid>` of an old public status answers its `Note` with the same `id`;
   - the home timeline, a poll, a quote, the lists and the filters read as before in a client.
5. Move the Custom Domain to the new Worker. Local accounts sign in again and authorize their apps again: sessions
   and OAuth tokens are not in a dump. `/admin/*` admits the service token and the imported admin's email, so the
   admin Access application's policy must admit that email.
6. Once you are sure, delete the 0.10.x Worker; its `Store` Durable Object goes with it.

### Option 2: in place

The same Worker moves to 0.11.0, with downtime from the deploy to the end of the import, and no way back but the
dump: `deleted_classes` deletes the `Store` Durable Object and everything in it.

1. Take the dump and convert it first. Do not deploy before the converted file passes an import into a scratch
   0.11.0 Worker (Option 1, steps 1 to 4).
2. Update `deploy/` to 0.11.0 and write its Durable Object migrations as the history of this Worker:

   ```jsonc
   "durable_objects": {
     "bindings": [
       { "name": "STORE", "class_name": "CoreStore" },
       { "name": "USER_STREAM", "class_name": "UserStream" },
     ],
   },
   "migrations": [
     { "tag": "v1", "new_sqlite_classes": ["Store"] },
     { "tag": "v2", "new_sqlite_classes": ["CoreStore", "UserStream"], "deleted_classes": ["Store"] },
   ],
   ```

3. Deploy, run `/setup`, import and verify as in Option 1, steps 2 to 4, then sign in again.

## 4. What is not carried over

- Sessions, OAuth apps and tokens, and Web Push subscriptions: clients sign in and subscribe again.
- Delivery queues, inbound spools, job state, stream journals and caches of 0.10.x: none has a place in a dump.
- Moderation and administration data (reports, account warnings, suspensions, instance-wide domain blocks,
  announcements, trends, the moderation log), collections and annual reports: 0.11.0 does not implement them.
- Notifications of a type 0.11.0 does not know, notification policies and requests, and per-follow settings
  (`show_reblogs`, `notify`, `languages`).
- Preview card images, and the remote media cache: 0.11.0 shows remote media by its remote URL.

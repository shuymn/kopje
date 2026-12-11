# Cutover from a legacy Wildebeest instance: the converter

The whole cutover, step by step, is [cutover-runbook.md](cutover-runbook.md); this page documents its conversion step.

`kopje-admin convert` turns the D1 database of a legacy Wildebeest instance into a Kopje dump
([dump-format.md](dump-format.md)) that `kopje-admin import` loads into an empty Store. `kopje-admin verify-conversion`
checks a dump against the legacy data with expectations it computes on its own. Both run offline on the operator's
machine: they read files, write files, and never contact the legacy instance, Cloudflare or anything else (DATA-11).
The one step that downloads is `kopje-admin images-export`, which fetches the legacy instance's images from Cloudflare
Images before the conversion ("Media" below).

The exports hold everything the instance knows, direct messages, emails and wrapped private keys included. Keep them,
the dump and the working directory on an encrypted disk, and never paste them anywhere. What the commands print, and
the manifest, are safe to share: counts, stop codes and digests only (DATA-13, "Reporting format" below).

## Supported legacy instances

| Line                         | Version | Migration level                       |
| ---------------------------- | ------- | ------------------------------------- |
| T1: shuymn's Wildebeest fork | 0.1.0   | 0010 or below, 0018, 0023, 0035, 0039 |
| T2: cloudflare/wildebeest    | 0.0.1   | 0010 or below                         |

Below 0011 both lines have the same schema, so the converter reports them together as `T1 or T2`. An export whose
`d1_migrations` is not a prefix of the canonical migrations (a fork with migrations of its own, or an alpha D1), or
whose schema differs from the canonical schema at its level, is refused.

## Input: the export

Export every table except the full-text index (`search_fts` and its shadow tables), each with
`wrangler d1 export <db> --remote --table <table> --output <table>.sql`. `d1_migrations` must be among them. The
converter takes either a directory of such files (every `*.sql` file in it) or one file of them concatenated, as the
legacy backup job writes it. A `sqlite_sequence` export is optional; when present, the notification counter continues
from it, and the file needs no editing.

The export is only read, by a strict grammar (`cli/lib/cutover/sql-script.js`), and nothing from it runs:

- `PRAGMA foreign_keys`/`defer_foreign_keys`, and index, trigger, view and virtual table definitions, are ignored.
- `CREATE TABLE` is accepted only when its `DEFAULT`, `CHECK` and generated-column expressions equal the canonical
  ones for the detected level; it then runs in an empty scratch database to fingerprint the columns. Bookkeeping tables
  (`d1_migrations`, `sqlite_*`, `_cf_*`) are read by column name into a fixed schema of the converter's own.
- `DELETE FROM sqlite_sequence`, exactly as D1 writes it, is accepted once, before any `sqlite_sequence` row, and does
  nothing.
- `INSERT INTO <name> [(<columns>)] VALUES (...)` is accepted with literals only, including the
  `replace('<text>', '<marker>', char(<n>, ...))` form SQLite's `.dump` writes for control characters, nested at most
  twice. One decoded literal may hold at most 16 Mi UTF-16 units and all literals of one pass at most 1 Gi
  (`decoded-data-too-large`).
- Anything else stops the conversion with a fixed code (`invalid-insert`, `invalid-literal`, `invalid-create-table`,
  `unexpected-statement`).

**Limits.** One file may hold at most 512 MiB (a JavaScript string's limit) and the whole export 1 GiB
(`export-too-large`). The converter keeps the legacy and the Kopje databases in memory, about three times the export at
peak.

## Steps

1. **Level.** `d1_migrations` gives the level; the schema fingerprint (every exported table's columns, types,
   defaults, keys and constraint expressions, matched by name) must equal the canonical schema at that level
   (`schema-mismatch`). The canonical legacy migrations 0000 to 0039 ship with the CLI (`cli/legacy-migrations`,
   pinned by digest in `test-node/cutover-load.test.ts`). One variance is accepted: a column nullable in the export
   where the canonical one is `NOT NULL`, as long as no row holds `NULL` in it (`null-in-not-null-column`); the
   manifest lists such columns (`source.nullableInExport`). A T1 instance that ran an earlier form of 0020 has it in
   `actors.type`.
2. **Bridge.** The rows are loaded by column name into the canonical schema at that level, and the remaining canonical
   migrations bring it to 0039, deterministically (`randomblob()` and the current time are replaced by fixed values).
   Some migrations remove rows (0007 push subscriptions, 0017 extra reblogs per outbox row, 0021 duplicate remote
   objects, 0034 duplicate favourites, 0038 duplicate reply links); every removal is counted, and the converter stops
   unless `--accept-deletions` is given.
3. **Convert** into a local database with the Store schema (below).
4. **Check keys.** One KEK must unwrap every local user's key (DATA-14).
5. **Write** `<out>/kopje.dump` and `<out>/manifest.json`, mode 0600, never over an existing file or through a link
   (`output-exists`, `output-not-a-directory`). With `--images`, `<out>/originals/` (a new directory) receives the
   original of every mapped image ("Media" below).

```
kopje-admin images-export <export> --images-account <hash> --out <images dir> [--account-id <id>]
kopje-admin convert <export> --out <dir> --base-time <time> [--accept-deletions] [--accept-truncation]
                    [--catalog <file>] [--domain <host>] [--images <images dir> [--accept-missing-images]]
kopje-admin verify-conversion <export> <dump file> [--accept-deletions] [--accept-truncation]
                    [--images <images dir> [--accept-missing-images]] [--base-time <time>]
```

- `--base-time` (ISO 8601 UTC) fixes the time ids are assigned against, so the same export gives the same dump. It is
  recorded in the manifest, and `verify-conversion` of a dump of the Store takes the same value.
- `--catalog` takes the target's `kopje-admin catalog` output. Without it the converter uses the catalog of its own
  schema; `import` refuses a dump whose catalog differs from the target's either way.
- `--accept-truncation` accepts HTML longer than the sanitizer's limit (50,000 UTF-16 units), a bio longer than
  64 KiB once sanitized (as a JSON string), status content (and an earlier version's) longer than 128 KiB once
  sanitized, a content warning longer than 16 KiB and a local status's source text longer than 128 KiB (each as a JSON
  string), whose end is then cut as the Worker cuts it. Without it such a value stops the conversion, and
  `verify-conversion` fails, both counted.
- `--domain` refuses an export whose local accounts are on another domain. The domain is otherwise taken as it is.
- The KEK candidates come from the environment: the empty KEK always, and the values of `userKEK` and `USER_KEY` (the
  legacy secret names) when they are set. The values are never printed.
- `--images` maps the references to the operator's Cloudflare Images account to local media, from what `images-export`
  wrote to that directory ("Media" below). `--accept-missing-images` carries on although images `images-export` could
  not download leave their references out; without it, `convert` stops and `verify-conversion` fails on them (both
  counted). Pass the same `--images` to `verify-conversion`.
- Exit codes: `convert` 0 when the dump is written, 3 when it stopped for a decision (the manifest says why), 2 on a
  usage error; `verify-conversion` 0 on PASS, 1 on FAIL; `images-export` 0 when every image is downloaded, 3 when one
  is missing or it refuses (a fixed code), 1 when Cloudflare answers with an error (rerun it to continue).

## What the conversion does

**Kopje's own functions.** A value Kopje derives itself (sanitized HTML, search text, hashtag names, an object's
language, a domain block's or a remote account's domain, threads and conversations) is derived with Kopje's code
through `cli/lib/cutover/kopje-runtime.js`, so a converted row is the row Kopje would have written. A new derived value
follows the same rule: its module joins `kopje-runtime.js` and its function is exported from
`src/maintenance-render.ts` (the npm package ships no sources); no second version is written in the converter.

**Ids.** Accounts, statuses, media and lists get 18-digit TEXT ids. A legacy API id that already has 18 digits stays
the id; any other (a UUID) becomes `legacy_id`, which the API and `/@user/<id>` resolve, and the row gets a new id
from its creation or `published` time, with low bits from the base time and the row's URI, never from a random source.
Notifications keep their INTEGER ids (duplicates by recipient, type, sender and status keep the smallest), and the
counter continues past the larger of the exported `sqlite_sequence` value and the largest id.

**URIs.** Local actors and statuses keep their URIs (`https://<domain>/ap/users/<name>`, `/ap/o/<uuid>`). A remote
status takes its original URI and keeps its legacy proxy uuid in `statuses.legacy_ap_o`; one that lost its original
keeps the proxy as its URI (counted). A local image keeps its uuid in `media_attachments.legacy_ap_o`. After the
import, a remote proxy moves (301) to its original while the status is public and the original is https; a local image
is its Image document while its status is public or unlisted; anything else is the same 404 as an unknown id.

**Content.** Status content, earlier versions and bios go through Kopje's HTML sanitizer (HTML-1). Source text,
spoilers, sensitivity, hashtags (named by `normalizeTag`), mentions and edit history carry over, and a status's
language is read as Kopje reads a remote object's. Remote statuses and actors keep the legacy JSON as `raw`, byte for
byte. A lone surrogate in carried text becomes U+FFFD (`text:lone-surrogate-replaced`). Every other value is stored as
the Worker stores it (`src/platform/stored-bounds.ts`, RES-2), each change counted as `stored:<table>.<column>`.

**The audience never widens (DATA-15).** Who may read a status is what legacy allowed (its `isVisible`): the object's
own `to` and `cc` and the followers collection of its stored author, all captured as exported, before any bridge
migration rewrites them (0002, 0016, 0021). A non-public object whose author a bridge migration changed stops the
conversion (`statuses:author-changed-audience`).

- Addresses are read by legacy's rule (its `getApId`). An address legacy could not read, or a missing followers
  collection where it is needed, stops the conversion (`statuses:addressing-legacy-could-not-read`), anywhere in `to`
  or `cc`. Where legacy's literal followers comparison and the normalized one disagree, the conversion stops
  (`statuses:followers-spelling-ambiguous`) rather than choose between a direct and a followers-only audience.
- Visibility is legacy's: public with the full Public URI in `to`; with the author's followers in `to`, unlisted when
  Public is also in `cc`, else followers-only; otherwise direct.
- Recipients (`status_mentions`): for public and unlisted statuses, the tagged known accounts, and the other addressed
  known accounts as silent ones. For a followers-only status, none: a recipient row would be a grant that outlives an
  unfollow, so only an accepted follow, checked when the status is read, lets anyone read it, and the API shows no
  mentions on it (they stay in `raw`). For a direct status, exactly the known accounts in `to` (stored as `limited`
  when one is silent). Any other Mention tag or `cc` entry is no recipient and is counted as `mentionsNotRecipients`.
- A local status whose outbox row disagrees with its own addressing (`statuses:addressing-conflict`), and a boost whose
  outbox row has no exported audience (`reblogs:audience-unknown`), stop the conversion. An outbox row written before
  0016 (by `d1_migrations.applied_at`) agrees when its single target is within the status's own `to` or `cc`. A boost's
  visibility is its outbox row's; it has recipients only when direct.
- A local status that addresses more than `MAX_LOCAL_ADDRESSED` accounts that are not silent stops the conversion as
  `statuses:local-addressing-over-bound:<object id>` (RES-3); edit or delete it in legacy, then export again.

**Media.** Legacy stored local images (avatars, headers, attachments) in Cloudflare Images and wrote their delivery
URLs, `https://imagedelivery.net/<account hash>/<image id>/<variant>`, into actors, statuses, earlier versions and
activities. Without `--images`, those URLs stay and the media works only while the images stay in Cloudflare Images. To
move the images into Kopje's own media (R2):

1. `kopje-admin images-export <export> --images-account <hash> --out <images dir>` downloads every image under the
   operator's account hash that actor and object properties and earlier versions reference: the original through the
   Images API when `--account-id` is given with a token that can read Images in `CF_IMAGES_TOKEN` (read from the
   environment only, never printed), otherwise the variant URL, which may be resized. Each file is checked as an upload
   is (JPEG, PNG, GIF or WebP, at most 16 MiB and 33,177,600 pixels) and written to `<images dir>/originals/<image id>`;
   `<images dir>/images.json` records each image's digest, type, size, source and a secret from which the converter
   derives its file tokens. An image Cloudflare answers 404 for, or that fails a check, is recorded as `missing`. A
   rerun keeps every image whose file still matches and fetches the rest; an image keeps its secret, so its URLs do not
   change. `images.json` for another account hash or domain is refused (`images-file-differs`); any other error answer
   stops the run (`images-fetch-failed`, exit 1) after saving what it downloaded.
2. `convert --images <images dir>` maps each local reference under the operator's account to a media row as Kopje's
   upload path makes it, with its own file token, its served type and `url` at
   `https://<domain>/media/<token>/{full,small}.<png|webp>`. An avatar or header becomes the account's profile image.
   An image only earlier versions show gets an unshown row of that status. A local profile image that is one of
   legacy's defaults becomes `NULL` (`upstream`); URLs of other accounts and of remote accounts stay (`foreign`). A
   `missing` image's reference is left out. A URL under the operator's account that `images.json` does not map stops
   the conversion (`images-unmapped`). The token is HMAC-SHA256 under the image's secret of the row's key, base64url
   (43 characters): `profile\n<actor URI>\n<avatar|header>`, `attachment\n<status URI>\n<position>`,
   `image\n<Image object id>` for an unattached image, `edit\n<status URI>\n<image id>`. `convert.js` and
   `verify-expect.js` each derive it from this key, so a token cannot be derived from public URIs without the secret.
3. `convert` writes one original per row to `<out>/originals/<media id>`, checked against its digest
   (`images-original-mismatch`), and the operator puts them into the media bucket at `originals/<media id>` with
   Wrangler, as a backup restore does ([backup.md](backup.md)), before the import is published.
4. `kopje-admin media-rebuild`, run after the import and before publication (runbook step 8), makes the served files
   and corrects each row's sizes; until it has run, the mapped URLs answer 404.
5. Other servers keep the old avatar and header URLs until they fetch each local actor again. The dump lists the local
   accounts whose avatar or header changed as the `kopje_state` row `profile_updates`
   ([dump-format.md](dump-format.md)); `kopje-admin publish --yes` records an `Update(Person)` for each that is not
   suspended and deletes the row in the same transaction, and reports the count as `profileUpdates`. More than 100
   changed local profiles stop the conversion (`profile-updates-over-limit`), since publication records them in one
   transaction.

**Relationships.** Follows, favourites, boosts, bookmarks, blocks, mutes, domain blocks and lists carry over, and
counters are recomputed. A remote account's favourite keeps no Like id (`favourite_likes`,
[dump-format.md](dump-format.md)). An accepted follow with no Follow record keeps `uri` NULL (counted). Self-follows,
self-blocks and self-mutes are left out (counted). A list member the owner neither follows nor has asked to follow is
left out (`list_accounts:not-followed-left-out`), since a Kopje list, as a Mastodon one, holds an account only while
its owner follows it. Conversations of the direct statuses are made by migration `0009_conversations`'s backfill. A row
in a table legacy never wrote (its conversation tables, `account_notes`, `endorsements`) stops the conversion.

**Clients and settings.** OAuth clients keep their id, secret and scopes. Legacy settings take Kopje's names:
`server name` becomes `title`, `server description` `description`, `extended description` and `privacy policy`
`extended_description` and `privacy_policy` (with `updated_at: null` until an admin edits them, see
[setup.md](setup.md)), and rules `rules`. Any other setting name stops the conversion (`settings:unknown-name`), since
it could collide with Kopje's own settings. Each setting is stored as the Worker stores it (`INSTANCE_SETTING_BOUNDS` in
`src/platform/stored-bounds.ts`), in this order:

- a blank value (only spaces, tabs, line feeds, vertical tabs, form feeds and carriage returns) is dropped, counted
  among the normalized values as `settings:<name>-blank`;
- a value past its bound is a truncation, a problem (`settings:<name>-longer-than-bound`) unless
  `--accept-truncation` is given, then counted among the normalized values: a title is cut at 1,024 and a description
  at 200 code points; a document past 50,000 bytes and rules past 65,536 bytes are dropped. A document whose only text
  lies past the bound is a truncation too;
- a document within its bound that sanitizes to no text (only a `<script>`, for example) is dropped, counted as
  `settings:<name>-no-text`.

`verify-conversion` expects the same values, and expects each dropped setting to be absent from the dump.

Not carried: access tokens, push subscriptions, app credentials, the outbox and inbox queues and the full-text index
(users sign in again and clients register push again), and trends, which the cron works out again. Legacy never wrote
filters, follow suggestions, link cards, card images, the oEmbed endpoint cache or link trends, so a converted Store
starts without them.

**Stops.** The converter writes no dump when it finds rows it cannot carry over (`conversion.problems`: rows in tables
legacy never wrote, unknown object types, duplicate URIs, identities the Worker would never store, such as a remote
actor id that is not an http or https URL or is longer than 2,048 bytes, a status or boost URI longer than 4,096 bytes
or a remote username outside Kopje's remote username rule (Mastodon's remote syntax, 1 to 255 characters: ASCII
letters, digits, `_`, `.` and `-`, neither `.` nor `-` first or last), a local account whose username is the instance
domain (`accounts:local-username-is-domain`; rename it in legacy first), a local account whose username is not a route
username (`accounts:local-username-not-route`: empty, longer than 255 characters, `.` or `..`, or outside `A-Z a-z 0-9 .
_ ~ -`; see Local usernames), and the like), when rows reference accounts or statuses that do not exist and
`--accept-deletions` is not given (`conversion.dropped`), or when no single KEK candidate unwraps every key.

**What `--accept-deletions` drops.** Besides the rows bridge migrations remove (Steps), `conversion.dropped` counts rows
the conversion leaves out because legacy never showed them, or showed them only through what is also left out:

- notifications owned by a remote account (`notifications:owner-remote`): legacy notified the author of a boosted or
  liked status whoever it was, but listed only a local user's own notifications;
- attachments of a status's current version that are neither JSON objects nor arrays (`attachments:not-an-object`), or
  that have no `url` and take no legacy image (`attachments:without-url`): legacy showed an attachment only by its
  `url`;
- statuses whose author is not among the exported accounts (`statuses:unknown-author`): legacy reached them only by
  fetching the author live when one was shown; and with them the boosts of such statuses
  (`reblogs:unknown-account-or-status`) and the parent link of replies to them (the reply keeps its `inReplyTo` URI);
- rows that reference an account or status that does not exist (`*:unknown-account`, `*:unknown-status`).

Read `conversion.dropped` in the manifest before passing the flag: every code there should be one of these kinds.

**BlurHash and focus.** Legacy kept a remote object whole, so a remote attachment's `blurhash` and `focalPoint` are
carried as Kopje's inbox reads them, for the attachments the inbox would store: an invalid BlurHash is dropped, the
focus is clamped, and one whose `focalPoint` is absent or unreadable keeps the focus of the previous version's
attachment of the same URL that the inbox would store. A local status's attachments carry neither; `media-rebuild` makes
the BlurHash of an image `--images` moved (runbook step 8).

An edited status's snapshots (its `status_edits` rows, the current version's included) carry them only where the
conservative bound of what `/history` may present (`HISTORY_ANSWER_BYTES`, from `ACCOUNT_OCCURRENCE_JSON_MAX`,
`EDIT_ENTRY_JSON_MAX` and `EDIT_FRAME_JSON_MAX` per version) shows the whole history fits, and the snapshot with them
stays within `EDIT_MEDIA_BYTES`. Past the history bound every snapshot of the status is written without them, though the
history may fit; past `EDIT_MEDIA_BYTES` only that snapshot is. Each snapshot that leaves a valid value out counts once
under `edits:media-values-left-out`, so carried values cut no version and empty no snapshot. An answer that returns
several statuses within one byte budget and has no continuation (`/context`) can return fewer of them than without the
carried values, as when a status is received directly.

**Differences from legacy.** A version with more than `MAX_STATUS_MEDIA` attachments is kept whole, and the API shows
the first four stored, as for a status received directly and on Mastodon; legacy showed all. The four the inbox would
store can differ from those, as when a link card comes first: an attachment stored past the fourth then holds a BlurHash
and focus the API does not present. An attachment URL holding a C0 control, DEL or U+FFFD is kept as legacy stored it
and shows as none, where legacy showed it.

## Verification

`verify-conversion` computes expected records from the legacy data by its own code path, which shares no mapping with
the converter (`cli/lib/cutover/verify-expect.js`), and reads actual records from a dump. Both sides call the Worker's
runtime (`kopje-runtime.js`) for the HTML sanitizers, stored-value normalization, identity checks, the media URL form,
and the inbox's focus and BlurHash readers and its choice of the attachments it stores, so a defect in one of those
helpers is not caught by the comparison; `test-node/kopje-runtime.test.ts` pins some of their output by hand. Records
are keyed by AP URIs, never by assigned ids, and compared as exact values:

| Category                                                                                                                                                           | Record                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accounts`                                                                                                                                                         | locality, local username, display name, bio, avatar, header, lock, actor type, discoverability, remote domain, indexability                                                                                                                                                                                  |
| `profile_updates`                                                                                                                                                  | with `--images`: the local accounts whose avatar or header changed, which publication announces; a repeated one fails                                                                                                                                                                                        |
| `keys`                                                                                                                                                             | per local account: email, wrapped key bytes, salt bytes, public key, aliases (`alsoKnownAs`), posting visibility, sensitivity and language                                                                                                                                                                   |
| `raw`                                                                                                                                                              | the legacy JSON of every remote account and status                                                                                                                                                                                                                                                           |
| `statuses`                                                                                                                                                         | author, content, source, spoiler, sensitivity, time, language, edit time, hashtags                                                                                                                                                                                                                           |
| `audience`                                                                                                                                                         | legacy visibility, the recipients (silent ones included), and for a non-public status the author legacy authorized with                                                                                                                                                                                      |
| `replies`, `aliases`                                                                                                                                               | inReplyTo and the linked parent; remote proxy uuid to original URI                                                                                                                                                                                                                                           |
| `counters`                                                                                                                                                         | the notification counter                                                                                                                                                                                                                                                                                     |
| `edits`, `attachments`, `media`                                                                                                                                    | versions in order with content, spoiler, sensitivity, poll and each attachment's stored fields, its id as the row it names; each shown attachment's position, owner, type, URL, preview, description, meta, BlurHash and focus; each old image id with its URL, its owner and the status showing it, or none |
| `media_focus`                                                                                                                                                      | any focus of a media row no status shows (`focus_x`, `focus_y`, `focus_given`): none expected                                                                                                                                                                                                                |
| `media_files`                                                                                                                                                      | with `--images`: per file token, the full and preview URLs, the served type, and the full and preview sizes                                                                                                                                                                                                  |
| `boosts` (with visibility and recipients), `follows` (Follow record or NULL, reblogs, notify, languages), `favourites` (Like record or NULL)                       | by the URIs of both ends                                                                                                                                                                                                                                                                                     |
| `bookmarks`, `blocks` (Block record or NULL), `mutes`, `domain_blocks`, `lists` (policy, exclusive), `list_accounts`, `notifications`, `clients` (scopes, website) | by URI or kept id                                                                                                                                                                                                                                                                                            |
| `legacy_ids`, `settings`                                                                                                                                           | each expected key must resolve to the same value (extra keys allowed)                                                                                                                                                                                                                                        |

Any missing, extra or changed record FAILs: missing or rewritten content, a dropped relationship, a recipient removed
or added, a widened visibility, a dropped reply link and a count difference all do (DATA-12). Content over the
sanitizer's limit fails unless `--accept-truncation` is given (`truncation.overLimit`), and rows the conversion drops
fail unless `--accept-deletions` is given (`dropped`), the current version's attachments the conversion drops among
them. A snapshot's attachments (`status_edits.media_json`) fail `edits` unless they are in exactly the canonical JSON
form the conversion writes, since the history reads them with SQLite's JSON functions.

Not compared: the 18 digits of a snapshot entry's id that names no media row, which depend on the order the conversion
draws ids in (they change that snapshot entry's API `id` and, under `reject_media`, its `/media_proxy` URLs, which
answer 404 either way; an id changed to name a row or to any other form FAILs); a version's `created_at` (only
`published_at` is a compared time); and of a row no status shows, its description, type, BlurHash, position and meta
beyond its sizes. Of such rows, one with only a file token is compared without its owner and status, one with only a
legacy id without its preview, served type and sizes, and one with neither is in no record unless it has a focus; and
such rows that share a URL and position share one `media_focus` record. The dump's size limit applies to the converted
dump, which carried values make larger.

Run it twice in a cutover, with the release that converted the dump: on the converted dump before importing, and on a
`kopje-admin dump` of the Store after the import. The second needs `--base-time` with the manifest's `baseTime`
(`base-time-required`), since a dump of the Store records its own time.

**Remote domains with a port or trailing dots.** The converter stores a remote account's domain as the Worker does,
without the port or trailing dots of its actor id's host; ids that differ only by those are one address, and the later
row's username becomes the reserved `! <id>` with a refresh requested. A Store converted by an earlier release, or
restored from such a Store's dump, may keep such domains, which address lookup, the one-account-per-address rule and
the filters by domain read apart from the account's handle (domain blocks still cover it). They are not rewritten,
since nothing stored tells a converted row from an imported one; this read-only query, which reads every account,
lists the first 100 by id:

```sh
kopje-admin sql "SELECT id, uri, domain FROM accounts WHERE domain IS NOT NULL AND (instr(domain, ':') > 0 OR substr(domain, -1) = '.') ORDER BY id LIMIT 100"
```

Each such row heals when a refresh that WebFinger confirms rewrites its domain, which resolving the actor's id in search
(`resolve=true`) starts.

**Local usernames.** Kopje serves a local account's actor, collections, items, feature and quote authorizations and
pins, and builds every `/@` link, from its username as stored, which must be a route username: 1 to 255 of the
characters `A-Z a-z 0-9 . _ ~ -`, and not `.` or `..`. `maintenance-worker` (runbook step 3), `convert` and
`verify-conversion` stop on any other, each reporting the number of such accounts, never their names:

- `maintenance-worker`: `result` `stopped`, `stop.code` `accounts:local-username-not-route`, `stop.detail.accounts`;
- `convert`: `stop.code` `conversion-refused` with the reason `conversion.problems`, and the count under
  `accounts:local-username-not-route` in `conversion.problems`;
- `verify-conversion`: `FAIL`, with the count in `identities.localUsernameNotRoute`.

`maintenance-worker-check` reports the same `stop.code` only when `--worker` names a directory holding a readable
`_worker.js` (one written from an earlier export): it reads that file first, and without it stops with `failed`.
`maintenance-worker` stops before it creates its output directory, so the legacy instance is still serving and nothing
is left to deploy: rename the account in legacy and export again, which changes its actor id (its remote followers
follow the old one). Other places that find an account by its username keep their own rules: account lookup by handle,
for one, takes only a username within Kopje's remote username rule, so an account named `-a` or `a~b` is served but has
no handle it resolves. The tools read the username as the last segment of the legacy actor id, and an export that fails
earlier stops there, with that stop's report.

These ids are served for an account whose stored actor id is `https://<domain>/ap/users/<username>` byte for byte. In a
cutover, `maintenance-worker`'s snapshot check establishes it: the actor document it renders carries that id, and an
actor whose legacy id is spelled otherwise (an uppercase host, for example) stops it with `snapshot-key-mismatch`.
`convert` alone does not check it and stores the legacy actor id as it is.

The maintenance step also stops when a username and the domain together exceed 484 characters, since the snapshot key
of its WebFinger answer would pass 512. It reports this as `stop.code` `failed` with `stop.detail.error` `Error`, as it
reports an actor document that does not render or is larger than a snapshot body may be (64 KiB, which a very long
profile can pass), with no code of its own: compare the longest local username's length plus the domain's with 484.

A Store converted by an earlier release, or restored from such a Store's dump, may hold another local username (an
earlier cutover converted one of 256 or more characters) or a local actor id not spelled as `https://<domain>/ap/users/`
and the username. Nothing rewrites them. Such an account's collection ids may answer 404, its `/@` links may be cut,
opening nothing or another account, and its actor answers only at the path Fedify's router takes for the username after
the URL parser, if any (one of 256 letters as written, `a+b` only as `a%2Bb`, `.` and `..` at none). This read-only
query lists the first 100 by id with the reason and the total, never the name:

```sh
kopje-admin sql "SELECT id, reason, count(*) OVER () AS total FROM (SELECT a.id, CASE WHEN typeof(a.username) <> 'text' THEN 'not-text' WHEN instr(CAST(a.username AS BLOB), x'00') > 0 THEN 'nul' WHEN length(CAST(a.username AS BLOB)) > 255 THEN 'longer-than-255' WHEN a.username = '' THEN 'empty' WHEN a.username IN ('.', '..') THEN 'dot-segment' WHEN a.username GLOB '*[^A-Za-z0-9._~-]*' THEN 'outside-unreserved' WHEN CAST(a.uri AS BLOB) IS NOT CAST('https://' || d.value || '/ap/users/' || a.username AS BLOB) THEN 'actor-uri-mismatch' END AS reason FROM accounts a CROSS JOIN instance_settings d ON d.name = 'domain' WHERE a.domain IS NULL) WHERE reason IS NOT NULL ORDER BY id LIMIT 100"
```

With `--images`, the expected avatars, headers, attachments, old image URLs and `media_files` come from `images.json`
and the instance origin alone: a URL, a token, a served type or a size that differs fails. So does a URL under the
operator's account that `images.json` does not map, and a missing image unless `--accept-missing-images` is given
(`images.unmapped`, `images.missing`).

## Reporting format

Everything printed and the manifest are safe to paste (DATA-13): never rows, URIs, emails, keys, KEK values or the
domain (only its SHA-256). Failures carry fixed codes; an untrusted name appears only as a 12-hex-digit SHA-256 prefix,
and a parser or database error only as its class name.

`manifest.json` (also printed by `convert`):

| Field            | Content                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tool`           | command, converter format version, package version                                                                                                                                                           |
| `baseTime`       | the base time ids were assigned against                                                                                                                                                                      |
| `source`         | `level`, `levelName`, `line`, `schemaFingerprint`, `migrationsApplied`, `rowsLoaded` per legacy table, `deletions` (migration, table, rows), `foreignKeyViolations` after the bridge, `notificationSequence` |
| `kek`            | `candidates` (names), `users` (a 12-hex-digit digest of each actor URI and the candidate name that unwraps its key, or null), `uniform`, `kek`, `emptyKek`                                                   |
| `conversion`     | `domainSha256`, `localAccounts`, and per-code counts: `problems`, `dropped`, `normalized`, `legacyIds`                                                                                                       |
| `tables`         | per Store table: rows and checksum, as in the dump trailer                                                                                                                                                   |
| `dump`           | file name, SHA-256 of the file, and the trailer's body digest                                                                                                                                                |
| `exportBytes`    | the size of the export read                                                                                                                                                                                  |
| `images`         | with `--images`: references `mapped`, left out as `missing`, `upstream` defaults dropped, `foreign` kept, `unmapped`, `originals` written (one per row), `acceptMissing`                                     |
| `result`, `stop` | `converted`, or `stopped` with a fixed `code`, a fixed `message` and `detail` (counts, levels, digests)                                                                                                      |

`verify-conversion` prints `{ "result": "PASS" | "FAIL", "categories": { <name>: { expected, actual, missing, extra,
changed, expectedSha256, actualSha256 } }, "emojis": { accounts, statuses, status_edits }, "truncation": { overLimit,
accepted }, "identities": { overBound, localUsernameIsDomain, localUsernameNotRoute }, "dropped": { <code>: count,
accepted } }`. `identities` counts what the conversion refuses (actor ids, remote usernames and status URIs the Worker
would refuse; local usernames that are the domain or not route usernames), so any is a FAIL. `emojis` counts the rows
holding a custom emoji snapshot, boosts included; legacy has none, so any is a FAIL (the category `emojis`). The digests
are SHA-256 over the sorted records of each side, so two runs can be compared without seeing any record.

# Backup, export, and restore

Kopje stores relational state in `CoreStore` (SQLite-backed Durable Object) and local media attachments in the `MEDIA`
R2 bucket, with local ActivityPub private keys wrapped by `USER_KEK`.

## What to back up

1. **`USER_KEK` (and `VAPID_JWK` if configured)**: keep an offline copy in your password manager. Without `USER_KEK`,
   wrapped local account private keys in a backup cannot be unwrapped.
2. **Logical NDJSON dump (`CoreStore`)**: portable, schema-validated logical records of instance settings, local
   accounts, wrapped keys, social graph, posts, bookmarks, lists, filters, and media metadata.
3. **R2 `MEDIA` bucket objects**: uploaded local media files under `files/<token>/<full|small>`.

## Taking a backup

Kopje does not back itself up: the Worker's scheduled handler copies nothing off your Cloudflare account. Take each
backup by hand, or from a scheduler of your own:

1. **Export `CoreStore`** with `kopje-admin export --out backup.ndjson` (without `--out` the dump goes to stdout).
   The dump is `CoreStore` as of one moment, taken from the live instance. It holds wrapped private keys and
   non-public posts, so encrypt it before it leaves your machine (for example with `age`).
2. **Copy the `MEDIA` bucket** with any S3-compatible tool against R2's S3 API (for example `rclone sync`).
3. **Keep `USER_KEK` offline**, apart from the dump it unlocks.

## The dump format

A dump is `kopje-ndjson` version 1 (`application/x-ndjson`): one JSON record per line. The first line is the header
(`format`, `version`, the instance `domain`, `exported_at`), the last is the trailer with the number of records of
each kind, and between them come the instance settings, accounts (a local one with its credentials and wrapped key),
invitations, statuses, media attachments, follows, account relations, favourites, notifications, status flags,
conversations, lists and scheduled statuses, each as its `CoreStore` row. A file without its trailer is truncated.

Not in a dump: the domain and the Cloudflare Access settings, which belong to the instance that `/setup` configured,
and what is short-lived by nature (web sessions, OAuth apps, codes and tokens with their Web Push subscriptions,
idempotency keys, the ids of received activities, tombstones).

## Restore

1. Deploy a fresh instance with the same `USER_KEK` and the same domain, and run `/setup` ([setup.md](setup.md)).
2. Copy the saved objects back into the `MEDIA` bucket under their original keys.
3. Load the dump with `kopje-admin import backup.ndjson`. It answers `{"ok":true,"counts":{...}}`.

An import is all or nothing, and replaces the placeholder owner `/setup` created with the dump's accounts. It is
refused, leaving the instance as it was:

- with `409` unless the instance is fresh from `/setup`: no statuses, follows or media, and at most one local account;
- with `422` when the dump is truncated, miscounted or not valid `kopje-ndjson`, is of another domain, names no local
  account as its admin, or holds a signing key that this instance's `USER_KEK` does not unwrap into the private half
  of its public key.

After an import, local accounts sign in again and authorize their apps again. `/admin/*` admits the Access service
token and the imported admin's email.

Migrating from Kopje 0.10.x uses the same import: see [migration-guide.md](migration-guide.md).

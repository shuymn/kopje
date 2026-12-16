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

1. **Export `CoreStore`** with `kopje-admin export`, which writes the logical NDJSON dump. The dump holds wrapped
   private keys and non-public posts, so encrypt it before it leaves your machine (for example with `age`).
2. **Copy the `MEDIA` bucket** with any S3-compatible tool against R2's S3 API (for example `rclone sync`).
3. **Keep `USER_KEK` offline**, apart from the dump it unlocks.

`kopje-admin export` and `kopje-admin import` are planned for milestone M4: `kopje-admin --help` lists them, and
until they land running either reports an unknown command.

## Restore

Deploy a fresh instance with the same `USER_KEK`, load the dump with `kopje-admin import`, and copy the saved objects
back into the `MEDIA` bucket under their original keys.

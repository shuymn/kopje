# Backup, export, and restore

Kopje stores relational state in `CoreStore` (SQLite-backed Durable Object) and local media attachments in the `MEDIA`
R2 bucket, with local ActivityPub private keys wrapped by `USER_KEK`.

## What to back up

1. **`USER_KEK` (and `VAPID_JWK` if configured)**: keep an offline copy in your password manager. Without `USER_KEK`,
   wrapped local account private keys in a backup cannot be unwrapped.
2. **Logical NDJSON dump (`CoreStore`)**: portable, schema-validated logical records of instance settings, local
   accounts, wrapped keys, social graph, posts, bookmarks, lists, filters, and media metadata.
3. **R2 `MEDIA` bucket objects**: uploaded local media files under `files/<token>/<full|small>`.

## Automated daily encrypted backup

When `BACKUP_AGE_RECIPIENT`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, and
`BACKUP_S3_SECRET_ACCESS_KEY` are configured on the Worker, the scheduled handler encrypts the logical dump with `age`
to your public recipient key and uploads it to the S3-compatible bucket without exposing plaintext state to the backup
target.

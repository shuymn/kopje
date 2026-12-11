# Kopje scheduled backup

Kopje backs itself up once a day to S3-compatible storage outside Cloudflare. Every object is encrypted with
[age](https://age-encryption.org) to your public key before it leaves the Worker, so the storage provider (and anyone
who obtains the bucket) sees only ciphertext. No Cloudflare API token is involved. `src/jobs/backup.ts` implements it.

The job is on by default. Until the settings below are present it does nothing, and `kopje-admin health` reports
`backup: not-configured` with the names of the missing settings.

## What a backup contains

Each backup run has an id, `<UTC date>-<8 hex digits>` (for example `2026-10-13-5f0c1a2b`). Each invocation that works
on it adds its own 16-hex-digit attempt id. Every object is written under both ids, below the prefix (`kopje-backup/`
by default):

| Object                                           | Content                                                                    |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| `backups/<run>/<attempt>/dump.kopje.age`         | The Store's dump, in the import format of [dump-format.md](dump-format.md) |
| `media/<run>/<attempt>/originals/<media id>.age` | One R2 original, encrypted on its own                                      |
| `backups/<run>/<attempt>/media-index.json.age`   | The media index of this backup (below)                                     |
| `backups/<run>/<attempt>/manifest.json.age`      | The manifest. It is written last, so a run without one is incomplete       |

The manifest (JSON, once decrypted) has:

- `id`, `attempt` and `createdAt`, and `kopje.version`, the Kopje version that made it;
- `schema.version` and `schema.migrations`, the Store's applied migrations (an import target must have the same);
- `dump` and `mediaIndex`: each object's key, its size and SHA-256 as stored (`size`, `sha256`) and before encryption
  (`plaintext`);
- `media`: the coverage counts, below;
- `recipients`: the public keys it was encrypted to.

The media index is complete, not incremental. It lists every original the dump references: completed local uploads,
whose original is at `originals/<media id>` in R2, except a video's or an audio file's replaced custom thumbnail, which
the dump keeps but the index leaves out (only a current one is copied). Each entry is one of these:

- `copied`, with the object holding it, its size and SHA-256 before and after encryption, and the run that copied it.
  That may be an earlier run: an original is copied once per bucket and recipient set.
- `pending`: not copied yet. A backup copies at most 2,000 originals; the rest go into the next one.
- `absent`: not in R2 when the backup looked for it, for example because it was deleted after the dump. The next
  backup whose dump still references it looks again.

### Media recovery guarantee

A complete backup restores exactly the originals its index marks `copied`, each verifiable against the index. The
index's digest is in the manifest. The manifest's `media` counts (`required`, `copied`, `pending`, `absent`) say how
much of the dump's media that is, and `kopje-admin backup-verify` reports every original that is missing. A backup can
be complete and still lack originals: a later backup copies a `pending` or `absent` one only if its dump still
references it and the original is in R2 when that backup reaches it.

A video's or an audio file's custom thumbnail is indexed and restored like any upload while current; a backup taken
after it was replaced or removed does not bring it back.

The served, re-encoded files (`files/` in R2) are not backed up: `kopje-admin media-rebuild` makes them again from the
originals (restore step 6). Link card images have no original and are not in a dump (`card_images`,
[dump-format.md](dump-format.md)): a restored Store shows its cards without images until a card is recorded again.

Cached remote files (`remote/` in R2: remote avatars, headers and custom emoji) and their tables are not in a dump
either: a restored Store shows them by their remote URLs and caches them again. After a point-in-time restore, a cached
URL may answer 404 until the cache's check reaches it.

Video and audio processing (its jobs and capacity slots) is not in a dump, and a point-in-time restore takes it back to
the bookmark while a container the restore forgot may still run. Before a point-in-time restore, set
`MEDIA_UPLOAD_MONTHLY_JOBS` to 0 and wait until `kopje-admin health` shows no processing slot in use; otherwise the
restored Store may admit one more upload beside each container it no longer knows of. After the restore, a restored
slot stays busy until its job's deadline, or, once granted, until its processor confirms the container stopped (at
most 24 hours).

Custom emoji are never deleted, disabled ones included (`kopje-admin emoji`; the reason is MEDIA-5 in
[threat-model.md](threat-model.md)), so every version's original is in every
backup's index for good, copied once per destination. After a restore, the rebuild re-encodes every version at two
Images transformations each, charged to `IMAGES_MONTHLY_TRANSFORMS` (500 versions use 1,000), and reports an image past
the emoji limits as `failed` (`emoji-*`) for the operator.

## How it runs

The 5-minute cron starts a backup at the first run on or after `BACKUP_HOUR_UTC`, once per UTC day, and only on a day
after the last successful backup's day; a clock that goes back never starts a second backup for a day that has one.
The cron also continues a backup in progress. Nothing runs while the env sets `MAINTENANCE`, or while an imported
Store is not published yet. One invocation at a time holds the run, under a lease kept in the Store, and each stops 13
minutes after it starts, inside the cron's 15-minute wall time. The stages are in `src/jobs/backup.ts`.

1. **Dump.** The Store turns readonly for the dump (inbound activities are spooled and replayed afterwards) until the
   last chunk is read, or for at most its 3-minute lease. The dump waits while upgrade steps run and fails as
   `store-not-ready` while an upgrade is held or the schema diverged ([upgrade.md](upgrade.md), "Dumps during an
   upgrade"); earlier backups are kept.
2. **Media.** Each referenced original that this bucket does not hold yet is copied, encrypted on its own. An original
   larger than 64 MiB fails the run as `media-too-large`. Nothing is ever deleted from R2.
3. **Media index**, then **manifest**, then **retention**.

An interrupted backup resumes where it stopped, except an interrupted dump, which starts again. A failure is recorded
with a reason code and retried after an hour; a run that dies three times in a row is recorded as `interrupted`.

A run is tied to the bucket settings (endpoint, bucket, region, prefix) and the recipients it started with; if either
changes, a new run starts, and a new bucket or a new key gets a full copy of the media.

**Limits.** Each invocation encrypts at most 512 MiB of plaintext, to stay inside the cron's 30 seconds of Worker CPU
(measured at about 31 ms of Worker CPU per MiB of dump).

- **Media** copying and the **media index** continue at the next cron. An index too large for a whole invocation
  (over a million originals) fails as `index-too-large`.
- **The dump** cannot be split or resumed: **the largest supported dump is 512 MiB.** A larger one fails as
  `dump-too-large`, and the instance keeps serving. The database size is in `kopje-admin capacity`. A larger dump needs
  a resumable dump format, which is not built.

The wall time is mostly upload: 11 minutes at 10 MB/s is about 6.5 GB.

## Settings

Set the two credentials as secrets and the rest as variables (or as secrets; both work). Variables set in the
dashboard survive deploys (`keep_vars`).

```sh
wrangler secret put BACKUP_S3_ACCESS_KEY_ID
wrangler secret put BACKUP_S3_SECRET_ACCESS_KEY
```

| Name                          | Required | Default         | Meaning                                                                                                              |
| ----------------------------- | -------- | --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_AGE_RECIPIENT`        | yes      |                 | Your age public key (`age1...`). Several keys may be given, separated by spaces                                      |
| `BACKUP_S3_ENDPOINT`          | yes      |                 | The S3 endpoint's https origin, without a path, for example `https://s3.eu-central-1.amazonaws.com`                  |
| `BACKUP_S3_BUCKET`            | yes      |                 | The bucket. Requests are path-style: `<endpoint>/<bucket>/<key>`                                                     |
| `BACKUP_S3_ACCESS_KEY_ID`     | yes      |                 | Secret. The access key id                                                                                            |
| `BACKUP_S3_SECRET_ACCESS_KEY` | yes      |                 | Secret. The secret access key                                                                                        |
| `BACKUP_S3_REGION`            | no       | `us-east-1`     | The signing region. It must match the bucket's region on AWS (for example `eu-central-1`); some providers use `auto` |
| `BACKUP_S3_PREFIX`            | no       | `kopje-backup/` | Every object the job writes, lists or deletes is under it. Must end with `/`                                         |
| `BACKUP_RETENTION`            | no       | `7`             | How many complete daily backups to keep (1-366)                                                                      |
| `BACKUP_HOUR_UTC`             | no       | `0`             | The UTC hour from which the day's backup may start (0-23)                                                            |
| `BACKUP_ENABLED`              | no       | `true`          | `false` turns the job off                                                                                            |

Create the key pair on a machine you trust, and keep the identity (the private key) offline, never in Cloudflare:

```sh
age-keygen -o kopje-backup-key.txt    # prints the public key: age1...
```

Losing the identity makes every backup unreadable. Keep two copies, or give a second recipient.

The settings are checked apart from the rest of the configuration. A mistake there stops only the backup, which
`health` reports as `invalid` with the setting's name. The instance keeps serving.

### Storage requirements

Any S3-compatible storage that supports SigV4, path-style requests, multipart uploads and ListObjectsV2 (AWS S3,
Backblaze B2, Wasabi and MinIO, for example; only an in-memory test double has been exercised so far). In the bucket,
configure:

- **required:** a lifecycle rule that aborts incomplete multipart uploads after 1 day, for the whole prefix: a dead
  invocation's upload is otherwise left there;
- **recommended:** object versioning or object lock on the prefix, with a retention longer than `BACKUP_RETENTION`
  days. The job's credentials can delete backups, so this is what protects them if the Worker or its secrets are
  compromised.

### Minimal credentials

The job writes objects under the prefix and deletes and aborts only under `backups/`. It never deletes `media/` and
never reads anything back. Give it its own key, not one that restores. For AWS:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "WriteBackupsAndMedia",
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::BUCKET/kopje-backup/*"
    },
    {
      "Sid": "PruneBackups",
      "Effect": "Allow",
      "Action": ["s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::BUCKET/kopje-backup/backups/*"
    },
    {
      "Sid": "ListPrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::BUCKET",
      "Condition": { "StringLike": { "s3:prefix": "kopje-backup/*" } }
    }
  ]
}
```

`s3:ListBucketMultipartUploads` is optional. It does not support the `s3:prefix` condition, so granting it lets the
key list every upload in the bucket. Grant it only on a bucket dedicated to Kopje's backups; without it, the job logs
`kopje.backup.list_uploads_failed` and the lifecycle rule cleans up. On B2, use an application key limited to the
bucket and the name prefix.

Restoring uses `GetObject`, with credentials kept on your own machine.

## Retention

After each successful backup, the job keeps the newest `BACKUP_RETENTION` complete runs (those with a manifest) under
`backups/` and deletes every older run, complete or not; the newest complete backup is never deleted. `media/` is left
alone, since the kept indexes refer to originals copied long ago. A retention failure does not fail the backup: it is
shown as `retentionFailure`, and the next backup's retention finishes the job.

## Status

`kopje-admin health` (and `GET /admin/health`) shows `checks.backup`:

| Field                         | Meaning                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `state`                       | `disabled`, `not-configured`, `invalid`, `idle`, `pending` (a run waits) or `running`           |
| `lastSuccess`                 | The run id, time, manifest key, `manifestSha256` and media coverage of the last complete backup |
| `lastFailure`                 | The run id, time, stage and reason code of the last failure                                     |
| `inProgress`                  | The run in progress: its stage, uploaded dump parts and originals copied so far                 |
| `retryAt`, `retentionFailure` | When a failed run is tried again; the last retention failure                                    |

The check fails when the last failure is newer than the last success, or when the settings are invalid. "Not configured"
is only a warning. Reason codes name the step and status, for example `s3-upload-part-403`, `s3-upload-part-timeout`,
`dump-dump-in-progress`, `dump-dump-lease-expired`, `dump-store-not-ready`, `dump-too-large`, `index-too-large` or
`interrupted`. They never contain a message from the storage provider, a URL or a secret. Workers Logs has
`kopje.backup.*` events with the same codes.

**The public `/health` is aggregate operational health.** It answers `fail` while backups are failing, as it does for
other problems an operator must act on. Use it for alerting only. Do not use it to withdraw traffic from the instance
or to restart it: a failing backup does not stop the instance from serving.

## Restore

You need the identity file, `kopje-admin` (run outside the instance's repository as
[setup.md](setup.md#running-the-admin-cli) shows), `jq`, and read access to the bucket with your own credentials.
The steps authenticate each file before anything uses it. The manifest is checked against the digest your instance
recorded, and the dump and the media index against the manifest. Only then is any original downloaded, and local
paths are built only from validated ids. Work in a new, empty directory so nothing existing is overwritten.

1. **Choose and authenticate the manifest.** Take `lastSuccess.manifest` and `lastSuccess.manifestSha256` from
   `health`, or from the `kopje.backup.succeeded` entry in Workers Logs for an older backup. Download that object and
   compare its digest before decrypting it:

   Run every step below in one bash session started with `set -euo pipefail`, so any failed check stops the restore.

   ```sh
   set -euo pipefail
   mkdir restore-backup      # fails if it exists
   cd restore-backup
   aws s3 cp "s3://BUCKET/<manifest key>" manifest.json.age
   # Exits non-zero, and stops the session, unless the digest equals the recorded manifestSha256.
   echo "<manifestSha256>  manifest.json.age" | shasum -a 256 -c -
   age -d -i ../kopje-backup-key.txt -o manifest.json manifest.json.age
   ```

   Anyone with your public key and write access to the bucket could write a manifest that decrypts. The recorded
   digest ties the manifest to what your instance wrote.

2. **Download, decrypt and verify the dump and the media index** the manifest names (`dump.key`, `mediaIndex.key`).
   Do this before any media step:

   ```sh
   aws s3 cp "s3://BUCKET/$(jq -r .dump.key manifest.json)" dump.kopje.age
   aws s3 cp "s3://BUCKET/$(jq -r .mediaIndex.key manifest.json)" media-index.json.age
   age -d -i ../kopje-backup-key.txt -o dump.kopje dump.kopje.age
   age -d -i ../kopje-backup-key.txt -o media-index.json media-index.json.age
   kopje-admin backup-verify manifest.json dump.kopje --encrypted dump.kopje.age --index media-index.json \
     || [ $? -eq 3 ]
   ```

   `backup-verify` stops at the first mismatch. It checks the index's size and digest against the manifest, then
   every entry: a source must be exactly `originals/<18-digit id>`, and a copied object must be named under the
   `media/` prefix of the run that copied it. An index that fails is never used.

   The command exits `0` when everything matches and `1` at the first mismatch, which ends the session. It exits `3`
   when every file matches but the backup lacks originals the dump references, listing each as
   `missing: originals/<id> (pending|absent)`; see the media recovery guarantee above. `|| [ $? -eq 3 ]` lets only
   that status through, so read the `missing:` lines before going on. This backup supplies only the originals its
   index marks `copied`; to recover a missing one, restore a backup whose index marks it `copied` instead. Restored
   without it, step 6 reports `original-missing` for each row it would rebuild from that original.

3. **Download and decrypt the originals** the verified index marks `copied`. Local paths come only from the validated
   18-digit id, into a new directory:

   ```sh
   mkdir media media/encrypted media/originals    # fails if they exist
   jq -r '.objects[] | select(.state == "copied") | .source' media-index.json |
   while read -r source; do
     id=${source#originals/}
     [[ "$source" == "originals/$id" && "$id" =~ ^[0-9]{18}$ ]] || { echo "unexpected: $source" >&2; exit 1; }
     key=$(jq -r --arg s "originals/$id" '.objects[] | select(.source == $s) | .key' media-index.json)
     aws s3 cp "s3://BUCKET/$key" "media/encrypted/$id.age"
     age -d -i ../kopje-backup-key.txt -o "media/originals/$id" "media/encrypted/$id.age"
   done
   kopje-admin backup-verify manifest.json --index media-index.json --media media || [ $? -eq 3 ]
   ```

   It checks every original against the index and lists the missing ones again: as in step 2, status `1` ends the
   session and status `3` goes on without them.

4. **Import** into an empty Store whose `kopje-admin catalog` shows the manifest's `schema.migrations`. Run the same
   Kopje version, or deploy it first, with `MAINTENANCE=full` before the instance is exposed, and keep it until you
   publish (step 7). Before the import begins, nothing else protects the empty Store: a single write, such as an app
   registration, makes it non-empty and the import is refused. Set the instance configuration with `kopje-admin config`
   (an import never carries it), then import:

   ```sh
   kopje-admin import dump.kopje
   ```

   The import checks the dump's own trailer again (table checksums, statement count and body SHA-256) and verifies
   the rows in the Store; see [dump-format.md](dump-format.md).

   If verification fails with `push-backlog-invalid`, the dump holds more than 1,000 (`MAX_PUSH_BACKLOG`) rows in
   `push_deliveries`, and no import of it can pass. Follow
   [After a `push-backlog-invalid` refusal](#after-a-push-backlog-invalid-refusal) below.

5. **Put the originals back** into the media bucket of the Store you imported into. Replace `<media-bucket>` with
   the `bucket_name` bound to `MEDIA` in that Store's `wrangler.jsonc`, and run Wrangler in that Store's Cloudflare
   account: set `CLOUDFLARE_ACCOUNT_ID` to it, and run it where no `wrangler.jsonc` is found in the directory or above
   it, since that file's `account_id` takes precedence:

   ```sh
   bash -eu <<'EOF'   # bash whatever the shell; -e stops at the first put that fails
   shopt -s nullglob   # no originals: the loop runs zero times, and the count decides
   n=0
   for f in media/originals/*; do
     wrangler r2 object put "<media-bucket>/originals/$(basename "$f")" --file "$f" --remote </dev/null
     n=$((n + 1))
   done
   want=$(jq '[.objects[] | select(.state == "copied")] | length' media-index.json)
   [ "$n" -eq "$want" ] || { echo "put $n originals of $want" >&2; exit 1; }
   echo "put $n originals"
   EOF
   ```

   It fails when the number put differs from the number the index marks `copied`; run it again until it prints
   `put <n> originals` (a put replaces the same key).

6. **Rebuild the served files** from the originals, through Access (the Store must have admin access; set it with
   `kopje-admin config` first if the restore began with the import token). It runs only while the Store refuses other
   writes, as it does until you publish, so nothing deletes media meanwhile. To rebuild later, on a published
   instance, run `kopje-admin maintenance on`, wait 20 minutes (the rebuild refuses earlier, `rebuild-settling`, so
   that nothing that may delete media is still running), rebuild, then `kopje-admin maintenance off`; the env
   `MAINTENANCE` alone is not enough, and must not change during the rebuild. One call runs at a time, and the Store
   neither publishes nor leaves maintenance while one runs:

   ```sh
   kopje-admin media-rebuild --dry-run   # what it would make, and the rows it cannot
   ```

   It re-encodes each local media row whose served files are missing and skips the rest, so it can be run again at any
   time; a run the command stopped waiting for holds its lease for 10 minutes from its last renewal. Each rebuilt row
   counts three transformations against `IMAGES_MONTHLY_TRANSFORMS` (a custom emoji's two). It exits 0 when it
   reports no problem and no stop, 1 on an error such as a refused credential, and 3 otherwise, after printing its
   report (JSON) or, for a refusal, only a message. Status 1 or 3 ends the restore session. Go on after a 0, or after
   a 3 whose report has `stopped` null and only `original-missing` problems for ids step 2 listed as missing: open a
   new bash shell with `set -euo pipefail` in the restore directory and export the target's `KOPJE_ADMIN_URL`,
   `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` again. Then rebuild:

   ```sh
   kopje-admin media-rebuild
   ```

   The same condition decides whether to go on to step 7, again in a new shell set up the same way after a 3. In any
   other case, act on what it printed (each problem and stop carries its detail) and run it again:

   - `original-missing` for an original the index marks `copied`: the target's bound bucket lacks it; check step 5's
     bucket and account and run step 5 again;
   - `type-mismatch` (the original is not of the type the row's URLs name);
   - `failed` (the original or its output was refused, or Images could not re-encode it);
   - `stopped` on the Images quota (9422) or the monthly budget: run it again once the allowance is back;
   - `stopped` with `retry` (the media processor or Images failed for a moment), or `no-progress`, after three calls
     in a row made none, with the resume cursor and the last reason it was given: run it again later;
   - a message without a report: the Store accepts writes (`maintenance on` first), the rebuild is settling (run it
     again when the message says), or another operation holds the lease (run it again later).

   A video or audio row's file is the original itself, checked again by the output verifier. A video's still preview
   is made by the media processor while `MEDIA_UPLOAD_MONTHLY_JOBS` has a job left this month (one job and three
   transformations each); otherwise the row is counted as `fallback` and shows the plain video poster. To give stills
   to such videos later, once the processor is set up, run `kopje-admin media-rebuild --stills`.

7. **Publish.** The imported Store stays readonly (it accepts no write and delivers nothing) until you publish it, once
   it looks right:

   ```sh
   kopje-admin publish --yes        # with --import-token while the Store has no admin access
   ```

   Then deploy with `MAINTENANCE=off`.

Restore drills into a scratch instance follow the same steps; a drill that is not meant to serve is never published.

### After a `push-backlog-invalid` refusal

A source instance holds more than 1,000 `push_deliveries` rows only after an import under an earlier version, or a
point-in-time restore to such a state, and its count may have fallen since the dump was taken. These steps reset the
failed target, wait until the source holds at most 1,000 rows, and restore a backup whose dump was taken after that.
They use two shells so that no command reaches the wrong instance: shell T, the restore session, talks only to a
restore target, and shell S only to the running source.

1. **Open shell T at the refused attempt.** The failed `kopje-admin import` exited with status 1, which ended the
   `set -euo pipefail` session. Open a new bash shell in the directory of the refused attempt: `restore-backup` after
   the first, the directory step 4 made after a retry. Point it at the Store that refused the dump with the
   credentials its import used: its Access service token, or, for an import begun with `--import-token`, nothing
   more, since the import saved its session next to the dump.

   ```sh
   set -euo pipefail
   dump=dump.kopje; test -f "$dump.import.json"   # the saved import; the session ends here if it is missing
   export KOPJE_ADMIN_URL='<the admin URL of the Store that refused it>'
   export CF_ACCESS_CLIENT_ID='<its client id>' CF_ACCESS_CLIENT_SECRET='<its client secret>'   # Access only
   ```

   Without the saved file, an Access import is reset by `kopje-admin import-reset --yes`, which takes the import
   running on that Store, and a token import by `kopje-admin import-reset --abandon-stale --import-token --yes` once
   it has been idle for 15 minutes.

2. **Reset the refused import**, in shell T:

   ```sh
   kopje-admin import-reset dump.kopje --yes
   ```

   Go on when it prints `import <id> reset`. The Store is empty again and keeps its schema and configuration.

3. **Open shell S** for the source. It takes the source's Access service token only, since `capacity` and `dump`
   accept no import token:

   ```sh
   export KOPJE_ADMIN_URL='<the source's admin URL>'
   export CF_ACCESS_CLIENT_ID='<its client id>' CF_ACCESS_CLIENT_SECRET='<its client secret>'
   kopje-admin capacity | grep -w push_deliveries
   date -u +%Y-%m-%dT%H:%M:%SZ
   ```

   Go on when the count is at most 1,000, and note the time `date` printed, on a clock synchronized with the
   source's. Until then, run both again later. While `VAPID_JWK` is valid, the push worker removes every delivery
   within about 60 hours: it sends none for a notification older than 48 hours, and a retry waits at most 12.
   Without it nothing is sent, and the count falls only as users dismiss notifications or remove push
   subscriptions; restore another backup instead (the end of this section). Run the source's `kopje-admin health`
   and any `kopje-admin dump` only in this shell.

4. **Download a later backup.** Close shell T and open a new one in the directory that holds
   `kopje-backup-key.txt`, with your bucket credentials. Run restore step 1 there with a new directory name, such as
   `restore-backup-2`, in place of `restore-backup`, using a manifest of this source: `lastSuccess` from
   `kopje-admin health` in shell S, or an entry `kopje.backup.succeeded` from its Workers Logs. Then, in shell T,
   check the manifest with the time you noted:

   ```sh
   jq -e --arg seen '<the noted time>' '.dump.createdAt > $seen' manifest.json
   ```

   Go on to restore steps 2 and 3 when it prints `true`. `false` ends the session: the dump was taken before that
   time, or in the same second (a backup can finish later with a dump it took earlier). Wait for a later backup and
   repeat this step with another new directory. Originals the index marks `pending` or `absent` are a separate
   matter, which restore step 2 covers.

5. **Import into a target**, in shell T. Use the reset Store if its `catalog` shows the manifest's
   `schema.migrations`. If it shows only some of them, deploy the manifest's `kopje.dumpVersion` to it first; if it
   shows others, use an empty Store prepared as restore step 4 says. For a Store with admin access, such as a reset
   Store whose import used Access:

   ```sh
   export KOPJE_ADMIN_URL='<the target's admin URL>'
   export CF_ACCESS_CLIENT_ID='<its client id>' CF_ACCESS_CLIENT_SECRET='<its client secret>'
   kopje-admin catalog | jq -e --slurpfile m manifest.json '.migrations == $m[0].schema.migrations'
   kopje-admin import dump.kopje
   ```

   For a Store without admin access (a new Store, or a reset Store whose import used the token), the token does the
   import, then gives the Store admin access, its last use: a Store with admin access refuses the token. A new Store
   first gets the source's `domain`, and any other value the source's `kopje-admin config` shows besides its Access
   ones:

   ```sh
   export KOPJE_ADMIN_URL='<the target's admin URL>'
   export KOPJE_IMPORT_TOKEN='<its IMPORT_TOKEN>'
   kopje-admin catalog --import-token | jq -e --slurpfile m manifest.json '.migrations == $m[0].schema.migrations'
   kopje-admin config --import-token domain='<the domain>'   # a new Store only
   kopje-admin import dump.kopje --import-token
   kopje-admin config --import-token access_team_domain='<team>.cloudflareaccess.com' \
     access_admin_aud='<the /admin AUD>' access_service_token_client_id='<the CLI client id>'
   export CF_ACCESS_CLIENT_ID='<the CLI client id>' CF_ACCESS_CLIENT_SECRET='<its client secret>'
   kopje-admin config
   ```

   The Access values are the target's own, from its Access application ([setup.md](setup.md#before-you-start),
   step 5). Go on when `jq` prints `true`, the import prints `import verified`, and the last `config` answers through
   Access.

6. **Finish** with restore steps 5 to 7 against the Store you imported into, in shell T with its Access service
   token: `media-rebuild` and `publish` without `--import-token`. Step 5 puts the originals into that Store's `MEDIA`
   bucket, in its Cloudflare account; outside the instance's repository, run its `wrangler` as
   `npm exec --yes --package=wrangler@<version> -- wrangler`, with the version in the instance's `package.json`.

If the import is refused with `push-backlog-invalid` again, the dump held more than 1,000 rows although it was taken
after your reading. Once the source holds at most 1,000, it never queues more, so one of these happened: the source
was restored to an earlier state after the reading; your clock was behind the source's, so an earlier dump passed
step 4's check; shell S was set to another instance, or the manifest came from another instance's backups; or the
import read another attempt's dump. Correct that, then start again at step 1 of this list with this attempt's
directory and Store.

A `kopje-admin dump` taken in shell S after the noted time also passes the row check. Give it a new file name: an
existing name resumes an unfinished dump or is refused. Import it as restore step 4 does; it has no manifest or media
index, so restore steps 3 and 5 bring back none of its originals. Without the source, try the other kept backups,
newest first, from step 4 without its check: one whose dump holds at most 1,000 rows imports, and a refused one is
reset with steps 1 and 2. No command removes rows from a dump.

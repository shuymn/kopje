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
- `absent`: not in R2 when the backup looked for it, for example because it was deleted after the dump.

### Media recovery guarantee

A complete backup restores exactly the originals its index marks `copied`, each verifiable against the index. The
index's digest is in the manifest. The manifest's `media` counts (`required`, `copied`, `pending`, `absent`) say how
much of the dump's media that is, and `kopje-admin backup-verify` reports every original that is missing. A backup can
be complete and still lack originals: `pending` ones are copied by later backups, and `absent` ones cannot be.

A video's or an audio file's custom thumbnail is an image upload with its own original, indexed and restored like any
upload's while current. A backup taken after it was replaced or removed does not index it, so restoring that backup
does not make it current again; restoring an earlier backup that indexed it while current does. One a backup indexed
while current is kept in R2 until that backup has copied it, whatever happens to it meanwhile, so the run does not find
it `absent`.

The served, re-encoded files (`files/` in R2) are not backed up. A restore puts the originals back, and
`kopje-admin media-rebuild` re-encodes them into the served files (restore step 6). Link card images have no original
and are not in a dump (`card_images`, [dump-format.md](dump-format.md)): a restored Store shows its cards without
images, and a card recorded after the restore fetches its image again. Their files stay in the bucket.

Cached remote files (`remote/` in R2: remote avatars, headers and custom emoji) are not backed up either, and their
tables are not in a dump (`remote_media`, `remote_media_objects`, `remote_media_usage`, `remote_media_stills`): a
restored or imported Store shows them by their remote URLs and caches them again. The cron's orphan sweep deletes the
files under `remote/` that the Store does not know, a day after their upload, at most 1,000 an hour. After a
point-in-time restore, the cache writes and deletes nothing for 20 minutes; it then deletes the files the restored Store
had only reserved, checks every file it shows (at most 100 a round) and fetches a missing one again. Until the check
reaches it, a cached URL may answer 404.

Video and audio processing (its jobs and capacity slots) is not in a dump either, and a point-in-time restore takes it
back to the bookmark while a container the restore forgot may still run. Before a point-in-time restore, set
`MEDIA_UPLOAD_MONTHLY_JOBS` to 0 and wait until `kopje-admin health` shows no processing slot in use; otherwise the
restored Store may admit uploads beside containers it no longer knows of, one more for each. After the restore, a
restored slot can keep new video and audio uploads busy: one never granted to a container until its job's deadline,
and a granted one until its processor confirms the container stopped, or for at most 24 hours.

Custom emoji are never deleted, disabled ones included (`kopje-admin emoji`), so every version's original (below
256 KiB) is in every backup's index for good: it is copied once per destination and reused afterwards, and a new
destination copies them all again. After a restore, the rebuild re-encodes every version, disabled ones included, at
two Images transformations each, charged to `IMAGES_MONTHLY_TRANSFORMS` (500 versions use 1,000); a run that spends
the budget stops and resumes. It also holds each emoji's image to the emoji limits and reports one past them
(`failed`, `emoji-*`), leaving it as it is for the operator.

## How it runs

The 5-minute cron starts a backup at the first run on or after `BACKUP_HOUR_UTC`, once per UTC day, and only on a day
after the last successful backup's day. A clock that goes back never starts a second backup for a day that has one.
The cron also continues a backup in progress. Nothing runs while the env sets `MAINTENANCE`, or while an imported
Store is not published yet.

One invocation at a time holds the run. Its lease is kept in the Store and checked in the Store's transaction on every
save. Each invocation stops 13 minutes after it starts, leaving 2 minutes of the cron's 15-minute wall time. Every
request and its retries end in time for a last checkpoint.

1. **Dump.** The Store enters its dump freeze. It turns readonly, and inbound activities are spooled and replayed
   afterwards, so nothing is lost. The dump is read in 4 MiB chunks, encrypted as it streams, and uploaded in 8 MiB
   parts of one multipart upload. As soon as the last chunk has been read, one Store transaction checks that the
   freeze still holds, replaces the run's media membership with the originals the dump references, and ends the
   freeze, before the remaining parts are uploaded. If the freeze had already ended (its 3-minute lease ran out, so
   writes may have resumed), the dump fails as `dump-dump-lease-expired` and is taken again. On any failure the freeze
   is released first, before the upload is cleaned up, even if the start's answer was lost (the job aborts by its own
   id). If the Worker dies, the dump lease ends it. The whole dump is never held in memory. The dump does not start
   while the Store's schema is mid-upgrade ([upgrade.md](upgrade.md), "Dumps during an upgrade"): while upgrade steps
   run it is refused (`upgrade-in-progress`) and the run pauses until the next cron, like a run out of time. Otherwise
   it starts only while the schema is current and no upgrade marker is left: an upgrade held with its marker, or a
   diverged schema, refuses it as `store-not-ready`, and the run fails, keeping the earlier backups (a held Store whose
   applied migrations end at an earlier release's included, until the hold clears). A hold recorded after the marker
   was deleted does not stop it. An operator's `kopje-admin dump` is refused while upgrade steps run, and can still
   export a held or diverged Store.
2. **Media.** Each referenced original that this bucket does not hold yet is copied, and progress is saved after each
   one. An original of at most 16 MiB is read whole, encrypted and put as one object. A larger one, a video or audio
   file of up to 64 MiB (the largest original Kopje writes is 63 MiB), streams from R2 through age into a multipart
   upload of 8 MiB parts with both SHA-256 digests taken in the same pass, so the job holds about one part of it
   whatever its size; any failure aborts that upload, and a copy is recorded only once its upload completed. An
   original larger than 64 MiB fails the run as `media-too-large`, and one whose body does not match its stated size
   as `media-changed`. When the invocation nears its deadline, or the next original would take it past its byte
   budget, it stops, and the next cron continues; a read of an original that stalls is given up at that deadline, with
   time left to abort its upload. Nothing is ever deleted from R2.
3. **Media index**, then **manifest**, then **retention**.

A backup that is interrupted resumes where it stopped. The one exception is an interrupted dump: age's stream state
cannot be saved, so its upload is aborted and the dump starts again. Each invocation first aborts the multipart uploads
under `backups/` and `media/` that it can list, since no live invocation is writing them: each prefix is listed on its
own, and at most 100 uploads, from at most 4 listing pages a prefix, are aborted an invocation, the rest by the next. An
upload the invocation itself was writing when its time ran out is aborted within the reserve it keeps for cleanup. A
failure is recorded with a reason code and retried after an hour. A run that dies three times in a row is recorded as
`interrupted`.

A run is tied to the bucket settings (endpoint, bucket, region, prefix) and the recipients it started with. If either
changes, the run is abandoned and a new one starts. A copy of an original made under other settings counts as missing,
so a new bucket or a new key gets a full copy of the media.

**Fencing.** An invocation that loses the lease (it was too slow, or another one's clock ran ahead) can still finish a
request it already sent. That request only ever writes objects under its own attempt id. The backup the Store records
(`lastSuccess`, with the manifest's digest) is therefore never overwritten by a stale invocation. A stale invocation
can leave a second, self-consistent manifest for the same run, which retention treats as the same backup.

**Limits.** Each invocation encrypts at most 512 MiB, counted as plaintext bytes (the ciphertext is 16 bytes per
64 KiB larger). The budget keeps the work inside the cron's 30 seconds of Worker CPU; reading the dump costs the
Store's CPU, not the Worker's. On Workers, a backup of a synthetic Store finished its dump in one invocation at about
31 ms of Worker CPU per MiB of dump, for the whole run (streaming the dump, age encryption, both SHA-256 digests and the
upload), so a 512 MiB dump comes to about 16 seconds. Encrypting media copies measured about 6 ms per MiB on an Apple
M4 Pro (Node.js 24), against about 4 ms per MiB there for the dump's encryption and digests; media copies are not
measured on Workers.

- **Media** copying and the **media index** stop before the budget and continue at the next cron. An index too large
  for a whole invocation fails as `index-too-large`; that takes over a million originals.
- **The dump** cannot be split or resumed, so its plaintext must fit the budget: **the largest supported dump is
  512 MiB.** A larger one fails as `dump-too-large`, which `health` shows as the last failure. The instance keeps
  serving, and the freeze is released at once. A Kopje instance's dump is far smaller (the database size is in
  `kopje-admin capacity`). A larger dump needs a resumable dump format, which is not built.

The wall time is mostly upload: 11 minutes at 10 MB/s is about 6.5 GB. Serializing the job's state costs about 3 µs
per save, and the media index about 1 µs per original.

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

Any S3-compatible storage that supports SigV4, path-style requests, multipart uploads and ListObjectsV2. AWS S3,
Backblaze B2, Wasabi and MinIO are examples; only an in-memory test double has been exercised so far. In the bucket,
configure:

- **required:** a lifecycle rule that aborts incomplete multipart uploads after 1 day, for the whole prefix (the
  dump, the media index and the copies of large originals are all multipart uploads). The job aborts the uploads it
  can list, but listing them is optional (see below), and a dead invocation's upload is otherwise only cleaned up by
  this rule;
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

After each successful backup, the job lists `backups/` and keeps the newest `BACKUP_RETENTION` complete runs. A run is
complete when it has a manifest; runs are selected by manifest only. It deletes every run older than the oldest kept
one, complete or not. All of a run's manifests go first, so a half-deleted run never looks complete. The newest
complete backup is never deleted. Only the job's three object names under `backups/<run>/<attempt>/` are deleted.
Anything else in the bucket, `media/` included, is left alone, since the kept indexes refer to originals copied long
ago. A retention failure does not fail the backup. It is shown as `retentionFailure`, and the next backup's retention
finishes the job.

## Status

`kopje-admin health` (and `GET /admin/health`) shows `checks.backup`:

| Field                         | Meaning                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `state`                       | `disabled`, `not-configured`, `invalid`, `idle`, `pending` (a run waits) or `running`           |
| `lastSuccess`                 | The run id, time, manifest key, `manifestSha256` and media coverage of the last complete backup |
| `lastFailure`                 | The run id, time, stage and reason code of the last failure                                     |
| `inProgress`                  | The run in progress: its stage, uploaded dump parts and originals copied so far                 |
| `retryAt`, `retentionFailure` | When a failed run is tried again; the last retention failure                                    |

The check fails when the last failure is newer than the last success, or when the settings are invalid. "Not
configured" is only a warning. Reason codes name the step and status, for example `s3-upload-part-403`,
`s3-upload-part-timeout`, `dump-dump-in-progress`, `dump-dump-lease-expired`, `dump-store-not-ready`, `dump-too-large`,
`index-too-large` or
`interrupted`. They never contain a message from the storage
provider, a URL or a secret. Workers Logs has `kopje.backup.*` events with the same codes.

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
   mkdir restore-backup && cd restore-backup      # fails if it exists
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
   kopje-admin backup-verify manifest.json dump.kopje --encrypted dump.kopje.age --index media-index.json
   ```

   `backup-verify` stops at the first mismatch. It checks the index's size and digest against the manifest, then
   every entry: a source must be exactly `originals/<18-digit id>`, and a copied object must be named under the
   `media/` prefix of the run that copied it. An index that fails is never used.

   The command exits `0` when everything matches and `1` at the first mismatch. It exits `3` when every file matches
   but the backup lacks originals the dump references. Each missing original is listed as
   `missing: originals/<id> (pending|absent)`; see the media recovery guarantee above.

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
   kopje-admin backup-verify manifest.json --index media-index.json --media media
   ```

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

5. **Put the originals back** into the media bucket:

   ```sh
   bash -eu <<'EOF'   # bash whatever the shell; -e stops at the first put that fails
   shopt -s nullglob   # no originals: the loop runs zero times, and the count decides
   n=0
   for f in media/originals/*; do
     wrangler r2 object put "kopje-media/originals/$(basename "$f")" --file "$f" --remote </dev/null
     n=$((n + 1))
   done
   want=$(jq '[.objects[] | select(.state == "copied")] | length' media-index.json)
   [ "$n" -eq "$want" ] || { echo "put $n originals of $want" >&2; exit 1; }
   echo "put $n originals"
   EOF
   ```

   It runs in bash also when pasted into zsh, stops at the first `wrangler` that fails, and fails when the number put
   differs from the number the index marks `copied` (no originals passes only when none are expected); run it again
   until it prints `put <n> originals` (a put replaces the same key).

6. **Rebuild the served files** from the originals, through Access (the Store must have admin access; set it with
   `kopje-admin config` first if the restore began with the import token). It runs only while the Store refuses other
   writes, as it does until you publish, so nothing deletes media meanwhile. To rebuild later, on a published
   instance, run `kopje-admin maintenance on`, wait 20 minutes (the rebuild refuses earlier, `rebuild-settling`, so
   that nothing that may delete media is still running), rebuild, then `kopje-admin maintenance off`; the env
   `MAINTENANCE` alone is not enough, and must not change during the rebuild. One call runs at a time, and the Store
   neither publishes nor leaves maintenance while one runs:

   ```sh
   kopje-admin media-rebuild --dry-run   # what it would make, and the rows it cannot
   kopje-admin media-rebuild
   ```

   It goes through every local media row in bounded calls and, for each whose served files are missing, re-encodes its
   original as an upload is (metadata removed, long edge capped, a preview made), writes both files and records their
   real sizes and its preview's blurhash. Rows whose files exist are skipped, except a row whose preview an earlier
   rebuild wrote and whose recorded size or blurhash disagrees with it: that row takes the preview's values without
   re-encoding or charging, and counts as `built`. A preview with unreadable rebuild metadata, or a row whose `meta`
   cannot take the preview's values (not a JSON object, more than one `small` member, or past 1,024 bytes with them),
   is re-encoded and charged as a missing file. So it can be run again at any time, also
   after an interrupted run: a call the command stopped waiting for (the CLI was stopped, or Node's fetch gave up after
   300 seconds) goes on under its lease, which lasts 10 minutes from its last renewal (a call renews it while a write
   settles); the next run waits for it or reports that another run holds it, and the rows still lacking a file are
   built, and charged, again. Each rebuilt row counts three transformations against `IMAGES_MONTHLY_TRANSFORMS` (a
   custom emoji's two), and none against the account shares. A call that writes (not `--dry-run`) looks at no new row
   after two minutes once it has handled one, and the command goes on with the next call. It exits 0 when every row is
   served, and 3 with the rows that need a decision: `original-missing` (the backup did not hold it: `pending` or
   `absent` in the index), `type-mismatch` (the original is not of the type the row's URLs name), `failed` (Images could
   not re-encode it), or a stop on the Images quota (9422) or the monthly budget: run it again once the allowance is
   back. It also exits 3 (`no-progress`) when three calls in a row return the cursor they were sent: it prints that
   resume cursor (`the start`, or the last row handled before them) and the reason the last call reported (`deadline` or
   `lease-overrun`, after which the call keeps its lease until it expires); run it again later.

   A video or audio row is handled one per call. Its file is the original itself, checked again by the output verifier
   as it is copied (a file the check refuses is reported as `failed` and never served). A video's still preview is made
   by the media processor when its block is added and `MEDIA_UPLOAD_MONTHLY_JOBS` has a job left this month (one job and
   three transformations each; the first call that needs one checks the processor with a short probe clip first);
   otherwise the row is counted as `fallback` and shows the plain video poster. A still left by an earlier, interrupted
   run is reused. A run interrupted during the probe leaves stills stopped (`retry`) for an hour before the probe is
   tried again. To give stills to such videos later, once the processor is set up, run `kopje-admin media-rebuild
   --stills`.

7. **Publish.** The imported Store stays readonly (it accepts no write and delivers nothing) until you publish it, once
   it looks right:

   ```sh
   kopje-admin publish --yes        # with --import-token while the Store has no admin access
   ```

   Then deploy with `MAINTENANCE=off`.

Restore drills into a scratch instance follow the same steps; a drill that is not meant to serve is never published.

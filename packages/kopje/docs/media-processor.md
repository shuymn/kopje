# The media processor

The media processor is the optional container that turns video and audio into the files Kopje serves, and that makes
still frames of cached remote videos. It is added by the deploy template's "Video and audio" block
([deploy/README.md](../../../deploy/README.md)). This page is for the operator; the rules are in the
[threat model](threat-model.md) (MEDIA-2, MEDIA-4, MEDIA-6, MEDIA-7, MEDIA-8, MEDIA-9, RES-1, RES-6).

## Activation

Uploads of video and audio are active when all three hold, for the Worker version that is deployed; the instance
then advertises video and audio types on `/api/v1/instance` and `/api/v2/instance`, and `/api/v{1,2}/media` takes
them. Otherwise an upload of either answers 422 as an unsupported type, and the instance advertises images only.

- the `MEDIA_PROCESSOR` binding (the template's block);
- `MEDIA_UPLOAD_MONTHLY_JOBS` above 0, the container jobs uploads may start in a UTC month;
- a passed activation probe of `normalize@standard-4` for that version.

A budget without the binding is not a configuration error: it activates nothing, and health says so. A new version
starts without a verdict, so it is image-only until its probe passes.

Remote stills ([below](#remote-stills)) are active, apart from uploads, when the binding is there,
`MEDIA_STILL_MONTHLY_JOBS` is above 0 and the activation probe of `still@standard-1` passed for the deployed version.
The media rebuild's stills use the same probe.

## The activation probe

The cron (every 5 minutes) probes each profile whose own budget is positive when it has no verdict for the deployed
version, when an infrastructure failure was recorded since its last pass, or an hour after a pass whose Images step
could not be checked. Probes of one profile never overlap, and one is not claimed again within an hour
(`PROBE_RETRY_MS`) of one that recorded an outcome, or 5 minutes (`PROBE_CLAIM_MS`) of one that recorded none.

The probe of `normalize@standard-4` runs the 2-second clip that ships in the package through a container on standard-4
without Internet access, through a copy at `incoming/probe-<nonce>` in the media bucket, holds the output to Kopje's
verifier, checks the still, stops the container, then has Images re-encode the still. It is sent only with at least
`PROBE_FLOOR_MS` left once the copy is read (pinned with the clip's envelope by `plan_test.go`). Its outcome:

| Outcome      | When                                                                                                                                                                                                                                                                      | Effect                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `pass`       | every check passed and Images re-encoded the still (`imagesVerified: true`), or every earlier check passed and Images answered that the month's allowance is used up (9422; `imagesVerified: false`)                                                                      | uploads are admitted; an unverified pass is probed again after an hour |
| `fail`       | only on positive evidence that the build is wrong: a route of the protocol answered 404 or 405, a reply lacked this protocol's version, a 200 broke the reply's contract, the verifier or `verifyStill` refused the output, or Images refused the verified still as input | uploads are refused until a later probe passes                         |
| `no-verdict` | anything else: any code the container answers, busy, a gateway's reply, a lost connection, a short body, a timeout, less than the floor left, or Images failing another way                                                                                               | the last verdict stands; health shows `lastProbe: "unavailable"`       |

An upload whose still Images refuses as input, though the verifier passed it, completes with the default poster and
records an infrastructure failure, which has the next cron probe again; it revokes nothing. A container answer that is
a processing outcome of the input (a 500 such as `encode_failed`) is the upload's own failure, never the processor's.

The probe of `still@standard-1` makes a still of the same clip's copy on standard-1, holds its PNG to `verifyStill` and
has Images re-encode it, with the same outcomes; it fails on the same kind of evidence: `/healthz` or `/still` answering
404 or 405, `verifyStill` refusing the PNG, or Images refusing it as input.

`kopje-admin media-processor probe` runs the same probes on request (one profile, or every profile by default) and
records each verdict for the deployed version, even while that profile's budget is 0. A profile within its cooldown
prints `cooldown`; the CLI exits 1 for any profile whose verdict is not a recorded pass. Both start a container and
write to the media bucket, so they are refused in maintenance and while the Store is read-only. The request ends by
`PROBE_ROUTE_MS` (290 s, under the 300 s the CLI waits); a claim or record not confirmed by then answers `unconfirmed`,
a probe the probe object refuses as busy answers `not_started`, and a pass older than an infrastructure failure
recorded for its build records nothing (`stale`). The probe object stops its container by its own deadline (240 s for
normalize, 75 s for the still probe) and retries a stop every minute until the container is gone.

## Health

The detailed health report (`/admin/health`) has a `mediaProcessor` check, read from the Store without starting a
container, over the profiles the positive budgets need: `normalize@standard-4` when `MEDIA_UPLOAD_MONTHLY_JOBS` is above
0, `still@standard-1` when `MEDIA_STILL_MONTHLY_JOBS` is. Each needed profile is in one of the last three states below,
and the check's state is the worst of them (`degraded`, then `provisioned`, then `ready`), with each profile's own under
`profiles`:

| State         | Meaning                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`    | no budget above 0 (`reason: "budget"`), or a budget above 0 without the binding (`reason: "binding"`, for either budget)                        |
| `provisioned` | no verdict for this version: `lastProbe` is `unavailable` when a probe reached none, `never` before the first                                   |
| `ready`       | a pass for this version; `imagesVerified: false` notes a pass whose Images step answered 9422, `infrastructureFailure` a job's failure since it |
| `degraded`    | the probe failed for this version; its kind (uploads, or remote stills) is refused                                                              |

Each state carries the uploads' month's spent jobs (`spent`), their budget and the capacity slots in use (`slots`), and
`stills` with the remote stills' spent jobs and budget. Only `degraded` fails the check.

With both profiles needed, the top level carries `lastProbe` only when the check is `provisioned` (`unavailable` when
either provisioned profile's is, else `never`), `imagesVerified` only when it is `ready` (false when either profile's
is), and `infrastructureFailure: true` whenever a `ready` profile has one. `profiles` holds each profile's own.

## Uploads

An upload's file is staged into R2 while the request is read (at most 90 MiB, `AV_UPLOAD_LIMIT`), then queued, which
charges one job of `MEDIA_UPLOAD_MONTHLY_JOBS`; a refused or abandoned upload charges nothing. `/api/v2/media` answers
202 at once and the client polls `GET /api/v1/media/:id`. `/api/v1/media` answers within `V1_TIME_MS` of the request's
arrival, and past it answers 503 `Media processing took too long. Try a shorter file.`, cancelling an upload still
processing; one decided just before stays decided, a completed one unattached until the sweep deletes it a day later.
What a refused or abandoned upload leaves (its staging, input or reservation) is removed by the sweep, the `incoming/`
orphan pass or the bucket's lifecycle rule for incomplete multipart uploads. When the processor turns inactive after
the reservation, a v1 request goes on as an image: after the 503 it may still deduct three units from the account's and
the instance's Images allowances, image or not.

`V1_TIME_MS` is a constant of the release, not a setting: 480 s (8 minutes, `V2_PROCESS_MS`). Elk's v1 upload in
desktop Chrome, Firefox and WebKit held an answer 600 s and more, so the shortest measured wait less 10 % is past
`V2_PROCESS_MS`, which caps it. Safari on iOS and the mobile apps were not measured; a client that stops waiting sooner
shows the upload as failed while it completes, unattached, and is swept.

Estimated admission limits. The container encodes a video at its duration's rendition (below) when its conservative
encode estimate fits the encode time left, else at the first lower rendition whose estimate fits, and refuses it (422
`Validation failed: File is too long or too large to process`) only when none does. The table gives what the estimate
model (`container/server/plan.go`) and the time allocation (`allocate` in `src/domain/media-processing.ts`) admit for a
90 MiB input with audio. These are estimates: measured encodes took 0.38 to 1.08 of their estimate. Every file is also
at most 90 MiB (about 755 / b seconds at b Mb/s), and at most 600 s of video or 1200 s of audio.

| Source                                 | `/api/v1/media`                                             | `/api/v2/media`                                             |
| -------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| H.264 or HEVC, 1080p up to 30 fps, SDR | 600 s, each at its duration's rendition                     | 600 s, each at its duration's rendition                     |
| H.264, 1080p60, SDR                    | 600 s: 1080p60 up to 111 s, then 720p30 (480p30 past 300 s) | 600 s: 1080p60 up to 113 s, then 720p30 (480p30 past 300 s) |
| HEVC, 2160p30, SDR                     | 463 s, each at its duration's rendition                     | 468 s, each at its duration's rendition                     |
| HEVC, 2160p30, HDR (tone mapped)       | 91 s: 1080p60 up to 69 s, 720p30 up to 83 s, then 480p30    | 92 s: 1080p60 up to 70 s, 720p30 up to 84 s, then 480p30    |
| HEVC, 2160p60, HDR (tone mapped)       | 47 s: 1080p60 up to 35 s, 720p30 up to 45 s, then 480p30    | 48 s: 1080p60 up to 35 s, 720p30 up to 45 s, then 480p30    |
| Audio (MP3 output)                     | 1200 s                                                      | 1200 s                                                      |

A video is re-encoded to an H.264 and AAC MP4 (its duration's rendition is at most 1080p at 60 fps up to 120 s, 720p at
30 fps up to 300 s, 480p at 30 fps up to 600 s; a longer video is refused), audio to MP3. The same file may get a lower
rendition when less time is left (a slow upload, contention). A colour profile the encoder cannot use is dropped and the
video is encoded under the BT.709 label. Two uploads already processing make a third answer 503
`Media processing is busy. Try again in a moment.`

Cost. An upload runs one `standard-4` container (4 vCPU, 12 GiB of memory, 20 GB of disk) for its wall time W, at most
`V2_PROCESS_MS` (8 minutes) plus its stop: about 12 × W GiB-s of memory, 20 × W GB-s of disk and up to 4 × W vCPU-s
of CPU, billed against the Workers Paid allowance (90,000 GiB-s, 720,000 GB-s and 22,500 vCPU-s a month, shared with
any other container) and at Cloudflare's container prices beyond it. A one-minute 1080p video takes well under two
minutes; the worst job, 8 minutes, is 5,760 GiB-s, so `MEDIA_UPLOAD_MONTHLY_JOBS` × 5,760 GiB-s bounds the month's
memory. Set the budget from that bound and the allowance left for other containers. One account can spend the whole
month's budget ([threat model](threat-model.md), "Accepted risks").

Thumbnails. A video or audio upload may carry a custom `thumbnail` image, on upload or later by `PUT /api/v1/media/:id`
([mastodon-deviations.md](mastodon-deviations.md), "Media"). It runs no container: Images makes it as an image upload,
and it is charged three transformations to the instance's and the account's Images budgets, as an image upload is. The
video's own still shows again once the thumbnail is removed. A replaced or removed thumbnail's original is kept 31 days
(the point-in-time window plus a day) so a restore can bring it back.

## Capacity and cleanup

At most two uploads are processed at once (`MAX_AV_INFLIGHT`). An upload's capacity slot counts until its container's
stop is confirmed, or for at most 24 hours after the job started (`HARD_HOLD_MS`). A container whose stop never
succeeds is retried every minute; past those 24 hours Kopje admits another upload beside it, and Cloudflare bills that
container until it stops.

A container that stops answering does not hold an upload: past the job's work deadline Kopje stops the container and
fails the upload as `timeout`. The still and its preview are optional and are skipped when too little time is left, so
the upload keeps its poster. The cron redispatches an upload whose start was lost (after 2 minutes), fails jobs past
their deadline, and once an hour removes inputs under `incoming/` that are more than a day old and held by no upload,
probe copies included.

The Containers dashboard lists every destroyed container as "Failed": that is how a container Kopje stops is shown, and
is normal. Each image Kopje builds is about 300 MB in the account's container registry; delete the images of versions
no deployed Worker uses (`npx wrangler containers images list`).

## Remote stills

A remote video or gifv has a still frame of its own as its `preview_url` once Kopje has made one: Mastodon sends no
preview for most videos, and without one Kopje shows `/assets/video-poster.png`. Only a video or gifv attachment whose
file is cached after remote stills were turned on, and that has no preview of its own (none, or one that is the file
itself), gets a still; when the attachment has no blurhash, the still's is shown with it. The still is a WebP of at
most 640 pixels on its long edge, served at `/media/r/<token>/s<attempt>.webp`.

When the cache records such a video, the Store queues its still. The cron's stills round claims at most one every 5
minutes: the claim charges one job of `MEDIA_STILL_MONTHLY_JOBS`, which covers the container and its Images calls
(`IMAGES_MONTHLY_TRANSFORMS` does not count them), and reserves 2 MiB of `REMOTE_MEDIA_CACHE_BYTES` until the still is
recorded. A claim waits while the cache is within its 96 MiB headroom of the cap: nothing is evicted for a still. The
round makes the still on a fresh `standard-1` container from the cached file and checks the PNG and Images' WebP before
writing it. A video gets at most three claims between restores:

| Outcome                                                                                                                 | Disposition                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| the container refuses the input, or fails to make a still of it (`still_failed`)                                        | parked: the poster stays                                                  |
| the PNG fails Kopje's checks                                                                                            | parked, and the probe is due again (an infrastructure failure)            |
| the still's work is cut after the input reached the container                                                           | parked                                                                    |
| the input is cut before it reached the container, or is missing                                                         | retried                                                                   |
| the container does not become ready, or answers outside the protocol                                                    | retried, and the probe is due again                                       |
| the container dies, or the call is lost                                                                                 | retried                                                                   |
| Images fails for the WebP, 9422 included, or its WebP fails Kopje's checks                                              | parked (Images refusing the PNG as input also makes the probe due)        |
| Images fails only for the blurhash                                                                                      | recorded without a blurhash                                               |
| the Store refuses the write (the video was removed or got a preview of its own, `reject_media`, maintenance, a restore) | retried; a claim that finds the video no longer qualifies drops its still |

A retry is due again 75 minutes after its claim, or 10 minutes (after a first claim) or an hour (after a second) after a
failure that came later; a parked still, or one past its third claim, keeps the poster. In maintenance or while the
Store is read-only nothing is claimed. A still written but never recorded is charged nothing and deleted by the hourly
orphan sweep.

Cost (an estimate): a still runs one `standard-1` container for a few seconds, about 16 GiB-s of memory and 32 GB-s of
disk, and two Images transformations; 200 stills a month are about 3,200 GiB-s, within the Workers Paid allowance. The
Images allowance must cover the Images budgets and 2 × `MEDIA_STILL_MONTHLY_JOBS` ([setup.md](setup.md)).

## Restoring the Store

Before a point-in-time restore of the Store, set `MEDIA_UPLOAD_MONTHLY_JOBS` to 0 and wait until health shows no slot in
use. After it, a restored slot can keep uploads busy until its job's deadline, or for up to 24 hours if its job had
started, until the processor confirms its stop ([backup.md](backup.md), "Media recovery guarantee").

A restore rewinds the month's spent jobs and each video's claims to the bookmark. No still is claimed until the
restore's validation has walked the cache. A still recorded after the bookmark is deleted at the sweep's pace and made
again under a new URL, so a viewer holding the old one gets 404; a still the restored Store names may answer 404 until
validation reaches its video and queues it again. Accepted risk: this assumes a delete outstanding at the restore
landed or failed within the 20 minutes the cache waits after a restore; one landing later leaves the still answering
404, with no reset.

A restore to a bookmark at which a since-replaced custom thumbnail was current brings back its row and its original,
which is kept 31 days after the replacement; its served files were deleted, so its preview answers 404 until
`kopje-admin media-rebuild` ([backup.md](backup.md), restore step 6) makes them again from the original.

## Turning it off

Set `MEDIA_UPLOAD_MONTHLY_JOBS` to 0: uploads of video and audio are refused as an unsupported type, the instance stops
advertising them, the probe round stops probing `normalize@standard-4`, and jobs already queued finish. Set
`MEDIA_STILL_MONTHLY_JOBS` to 0: no remote still is claimed, the queued ones wait, and stills already recorded stay
shown; videos cached meanwhile get none, also once it is raised again. To remove the processor, follow
[deploy/README.md](../../../deploy/README.md), "Video and audio".

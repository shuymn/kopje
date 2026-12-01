# Kopje's logs and traces

A Kopje instance keeps its own log events in Cloudflare Workers Logs, on the instance's own Cloudflare account. This
page says what is turned on, where to read it, what it costs and what it records. The platform's invocation logs and
traces are off unless you turn them on ([Invocation logs](#invocation-logs-off-unless-you-opt-in),
[Traces](#traces-off-unless-you-opt-in)).

## What is on

The template's `wrangler.jsonc` (the same as the package's own) sets:

```jsonc
"observability": {
	"enabled": true,
	"redact_query_string": true,
	"logs": { "enabled": true, "invocation_logs": false, "head_sampling_rate": 1 },
	"traces": { "enabled": false, "head_sampling_rate": 1 },
}
```

- **Kopje's events.** Every `console` entry the Worker and the Store write is kept: one structured object per event,
  named in its `event` field (`kopje.<area>.<what>`). What an event may contain is set by the logging policy DATA-5
  of the [threat model](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/threat-model.md), which
  tests check on the paths they cover; it is a policy, not a guarantee that no event carries request text.
- **No invocation logs.** The platform's per-invocation entries record request headers verbatim, except a few it
  masks (`Authorization` is masked), and a streaming client's `Sec-WebSocket-Protocol` header can carry its access
  token (VIS-26). So the shipped block turns them off; [below](#invocation-logs-off-unless-you-opt-in) says how to
  turn them on and what that means. An instance whose `wrangler.jsonc` predates this block (`"observability":
  { "enabled": true }`) stores invocation logs until it applies the block (CHANGELOG, Instance changes).
- **`redact_query_string`** asks the platform to remove the query string from request URLs in logs and traces, so
  that search terms, the sign-in callback's `code` and `state`, and a streaming `access_token` sent in the URL are not
  kept. With it set, stored invocation logs have been observed to hold no incoming query string. For traces the
  removal is configured and expected but not verified: check it with the span checks after opting in
  ([Traces](#traces-off-unless-you-opt-in)). It matters only if you turn invocation logs or traces on.
- **Head sampling at 1**: every invocation's events are kept.

Edit the block in your instance's `wrangler.jsonc` and deploy to change it; the next deploy applies the file's block,
so a change made only in the dashboard does not last.

## Where to look

- **Dashboard:** Workers & Pages, your Worker, Observability. Events lists entries; the Query Builder filters and counts
  them. Filter on the `event` field (for example `event = kopje.store.upgrade.failed`), or on the level: something
  that should have worked and did not is written at `error`; a bound, an expected refusal or a degraded mode hit as
  designed at `warn`; lifecycle events and expected outcomes at the default level (`console.log`).
- **Request status and volume:** the Worker's Metrics in the dashboard (requests, errors, CPU and wall time), or the
  GraphQL Analytics API's Workers datasets from a script. These are aggregates, without URLs or headers.
- **Live:** `npx wrangler tail` in your instance's repository streams each request (method, URL, status, request
  details) and Kopje's events as they happen, whatever the block says, and stores nothing. Wrangler's OAuth login
  (`npx wrangler login`) is enough.
- **Telemetry API:** the query endpoint (`POST /accounts/{account_id}/workers/observability/telemetry/query`) needs
  an API token with the permission its
  [API reference](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/)
  lists, Workers Observability Write at the time of writing, even though the call only reads. Wrangler's OAuth login
  does not grant it. Reading in the dashboard is separate: it follows the member's access to the account's Workers.
- **Retention:** 7 days. Nothing older can be read.

## Events to act on

| Event                                    | Meaning                                                                                                                                                                                               | More                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `kopje.error`                            | An unexpected exception answered 500 (logged by class, method, route and status)                                                                                                                      | —                                                  |
| `kopje.config.invalid`                   | The Worker's variables or secrets do not parse; requests answer 503 until fixed                                                                                                                       | —                                                  |
| `kopje.store.upgrade.failed`             | A Store upgrade step failed, or did not finish in three attempts (the detail names it); the Store holds: readonly once the migrations are applied, refusing every request while some remain unapplied | [upgrade.md](upgrade.md), "What happens on deploy" |
| `kopje.store.unavailable`                | A request met a Store that could not serve it, by reason; not logged for the env's own maintenance                                                                                                    | [upgrade.md](upgrade.md)                           |
| `kopje.jobs.family.failed`               | A family of a jobs round failed (by `family`); the other families ran, and the next round tries it                                                                                                    | [threat-model.md](threat-model.md), RES-5          |
| `kopje.jobs.item.failed`                 | A job's batch failed or did not advance (`family`, `outcome` `error` or `stall`, `attempts`, `parked`); it backs off                                                                                  | [threat-model.md](threat-model.md), RES-5          |
| `kopje.jobs.item.parked`                 | A job (by `family`) parked after its last attempt; fix the cause, then `kopje-admin jobs retry`                                                                                                       | [threat-model.md](threat-model.md), RES-5          |
| `kopje.jobs.step.failed`                 | An unlock acceptance's authorization failed (`family`); its request stays pending for the account to answer                                                                                           | [threat-model.md](threat-model.md), RES-5          |
| `kopje.quote.fan_out.failed`             | A quote state change's notifications failed and were rolled back; the state change is kept                                                                                                            | [threat-model.md](threat-model.md), VIS-28         |
| `kopje.spool.backlog-full`               | The inbox spool is full: inbox requests that would be spooled answer 503, and peers retry                                                                                                             | —                                                  |
| `kopje.spool.replay.failed`              | A spooled inbox request failed to replay; the Queue retries it                                                                                                                                        | [cutover-runbook.md](cutover-runbook.md)           |
| `kopje.queue.unknown`                    | The Queue holds a message this version does not know; it is retried                                                                                                                                   | [cutover-runbook.md](cutover-runbook.md)           |
| `kopje.delivery.gave_up`                 | Deliveries to remote inboxes were given up after their retries (a count)                                                                                                                              | `kopje-admin deliveries`                           |
| `kopje.delivery.host_unavailable`        | A host's deliveries failed on a 7th UTC day by its own doing; its deliveries but Follows are given up                                                                                                 | `kopje-admin hosts`                                |
| `kopje.delivery.host_restored`           | An unavailable host is available again (`cause`: `delivered`, `received` or `restarted`)                                                                                                              | `kopje-admin hosts`                                |
| `kopje.delivery.hosts_full`              | A new host's delivery failure was not recorded: 10,000 hosts are kept                                                                                                                                 | `kopje-admin hosts`                                |
| `kopje.delivery.host_evicted`            | A stop of a new host took the place of the available host with the oldest counted day                                                                                                                 | `kopje-admin hosts`                                |
| `kopje.delivery.oversized_activity`      | An activity past `DELIVERY_BYTES` was enqueued or sent anyway (`type`, `bytes`, `copy`); see below                                                                                                    | `kopje-admin deliveries`                           |
| `kopje.backup.failed`                    | A backup run failed                                                                                                                                                                                   | [backup.md](backup.md)                             |
| `kopje.media.job.failed`                 | A video or audio upload failed with its `cause` (`refused`, `envelope`, `verifier`, `timeout`, `unavailable`) after its container stopped; codes and stage times only                                 | [media-processor.md](media-processor.md)           |
| `kopje.media.job.cut`                    | A wait on the container (its reply, the output's body or the still) reached its cut: the container's requests were aborted and the job failed `timeout`                                               | [media-processor.md](media-processor.md)           |
| `kopje.media.job.output_refused`         | The container refused an upload's input (`code`) or the verifier refused its output (`rule`); nothing was published                                                                                   | [media-processor.md](media-processor.md)           |
| `kopje.media.job.stop_failed`            | An upload's container did not confirm its stop; its slot keeps counting and the object's alarm retries the stop                                                                                       | [media-processor.md](media-processor.md)           |
| `kopje.media.job.abort_failed`           | An upload's multipart `abort()` rejected or passed `R2_CALL_MS` (`variant`: `original` or `full`, never the key); the incomplete upload is never served                                               | [media-processor.md](media-processor.md)           |
| `kopje.media.job.unavailable`            | An upload met a failure of the processor, R2 or the Store (`reason`); it failed `unavailable`                                                                                                         | [media-processor.md](media-processor.md)           |
| `kopje.media.job.still_refused`          | Images refused a video's still the verifier passed; the upload completed with the poster, and a re-probe is due                                                                                       | [media-processor.md](media-processor.md)           |
| `kopje.media.job.record_aged`            | An upload's object reached `V2_PROCESS_MS` + `HARD_HOLD_MS` with no confirmed release and its container stopped; it drops its record once the input is deleted                                        | [media-processor.md](media-processor.md)           |
| `kopje.media.job.input_delete_failed`    | An upload's input delete failed or passed `R2_CALL_MS`; the record and its alarm stay, and the alarm repeats it                                                                                       | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.reply_lost`          | The upload route's Store call taking its slot or queueing it lost its reply; the route asks once more, then answers 503                                                                               | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.failed`              | An `/api/v1/media` request answered 503 at `V1_TIME_MS`, and the work it left failed later                                                                                                            | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.staging_failed`      | Staging a video or audio file into R2 failed; the upload answered 503 and its slot was released                                                                                                       | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.abort_failed`        | A refused staging's multipart `abort()` rejected; the incomplete upload is never served                                                                                                               | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.run_failed`          | Starting a queued upload's processing failed; the cron's dispatch round starts it                                                                                                                     | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.input_delete_failed` | The route's delete of a refused upload's input failed; the hourly `incoming/` pass removes it                                                                                                         | [media-processor.md](media-processor.md)           |
| `kopje.media.upload.abandon_failed`      | The route could not release a refused upload's reservation; the sweep removes it                                                                                                                      | [media-processor.md](media-processor.md)           |
| `kopje.media.probe.verdict`              | A profile's activation probe did not pass (`profile`, `outcome` `fail` or `no-verdict`, and `reason`)                                                                                                 | [media-processor.md](media-processor.md)           |
| `kopje.media.probe.copy_failed`          | A probe's copy of the clip could not be deleted (`step`), its delete failing or passing `PROBE_COPY_MS`; the orphan pass removes it                                                                   | [media-processor.md](media-processor.md)           |
| `kopje.media.probe.unconfirmed`          | A probe request's claim or record did not answer by its step's end (`step`): the request answers `unconfirmed`, and a late record still commits under its claim                                       | [media-processor.md](media-processor.md)           |
| `kopje.media.images_quota`               | The month's Images transformations are used up; uploads are refused                                                                                                                                   | [setup.md](setup.md), "Before you start"           |
| `kopje.media.transform_failed`           | An uploaded image could not be transformed; the upload answers 500                                                                                                                                    | [setup.md](setup.md)                               |
| `kopje.media.no_blurhash`                | An upload was kept without a blurhash: its preview's RGBA output failed or was given up                                                                                                               | —                                                  |
| `kopje.remote_media.drift_found`         | The cache's usage row differed from its ledger's sums (the difference); the audit logs it only                                                                                                        | [threat-model.md](threat-model.md), MEDIA-7        |
| `kopje.remote_media.type_refused`        | A cached remote file's stored type is not the one its path names; it answers 404                                                                                                                      | [threat-model.md](threat-model.md), MEDIA-4        |
| `kopje.stream.output_near`               | Held stream output passed three quarters of the instance's allowance (`scope` `instance`)                                                                                                             | [threat-model.md](threat-model.md), RES-6          |
| `kopje.stream.output_closed`             | A streaming connection was closed (1013): the instance's allowance is full or a charge is unknown                                                                                                     | [threat-model.md](threat-model.md), RES-6          |
| `kopje.stream.output_refused`            | A streaming upgrade was refused (503): the instance's allowance is full or a charge is unknown                                                                                                        | [threat-model.md](threat-model.md), RES-6          |

`kopje.stream.output_near` with `scope` `instance` (warn) means held stream output passed three quarters of
`instanceBytes`: at the allowance, connections are closed and upgrades refused. It is logged once per crossing, and
again when the Store restarts above three quarters; its `closing` counts closed sockets whose clients still hold them,
as a client that keeps connections without reading does. `kopje.stream.output_closed` or `kopje.stream.output_refused`
with `scope` `unknown` follows an upgrade: streaming stays stopped until the previous release's connections end. With
`scope` `socket` (log level), `output_near` and `output_closed` are one connection's allowance, a reading client's
normal end, and need no action.

`kopje.store.upgrade.start`, `kopje.store.upgrade.step` and `kopje.store.upgrade.done` (level log, nothing to act on)
trace an upgrade, one step per Store alarm ([upgrade.md](upgrade.md)): `step` names the migration or the table the step
runs, taken from the Store's own schema; `phase` is `apply` or `verify`; `attempt` counts the step's starts by this
deployment, and the third that does not finish is followed by `kopje.store.upgrade.failed`. `kopje.store.upgrade.rearm`
(level log) records a wake-up of the upgrade that no step scheduled, by `entry`: `request` (a request found the
upgrade's wake-up lost or overdue), `lease` (a dump or an import that deferred it ended) or `retry`
(`kopje-admin upgrade retry`). An upgrade that runs by itself logs none after the first request.
`kopje.store.upgrade.rearm.failed` (error) follows a step that failed with work left and could store neither its hold
nor a wake-up: the next request schedules the upgrade again.

`kopje.jobs.item.parked` is logged at warn, not error: the attempt that parks the job also logs `kopje.jobs.item.failed`
at error with `parked: true`, and error is kept for events whose name says they failed. Family `handshake_replays` is a
held `Follow`, `Accept` or `Reject` whose replay keeps failing (VIS-30): the activity stays owed, and is recorded once
the cause is fixed and the job retried. A held `Reject` whose stored `Follow` id or actor uri is not valid UTF-8 (an
import) fails each attempt with `kopje.jobs.reject_replay.invalid_identity` (warn, no fields) and parks: repair the
uri, then `kopje-admin jobs retry`. `kopje.delivery.reject_hold_capped` (warn, no fields) records a refused `Reject` of
a request dropped because its local account already holds 100 (docs/visibility.md, "Held handshakes").
`kopje.delivery.delete_unsigned` (warn) records the `Delete` of a public or unlisted status recorded unsigned because
an import stored its uri (`reason` `status_uri`) or its author's actor id (`actor_id`) in a spelling that can never be
signed (VIS-3 in [threat-model.md](threat-model.md)); it carries no identity. The four host events
(`kopje.delivery.host_unavailable`, `host_restored`, `hosts_full` and `host_evicted`) carry no host either: `kopje-admin
hosts` lists the hosts, and `kopje-admin deliveries` the rows given up `host unavailable`.

The oversized activity warning records an activity past `DELIVERY_BYTES` (983,040 bytes) that was delivered best effort
rather than refused (RES-3 in [threat-model.md](threat-model.md) lists those activities). The log itself is best effort
and never affects the write it follows. `type` is the activity's type (`other` for one Kopje does not write), and `copy`
tells the two places apart. With `copy` `any`, `bytes` is the largest copy an addressee within the actor id bound
receives, measured on the activity as parsed and written again, and logged once, when the intent is recorded. A profile
Update that overwrites the body of one still staging is not measured: that intent has a log only if it was past the
bound when recorded, so one that passes the bound only on the overwrite is not logged. An intent restored from a dump
was not recorded by this Store, so it is never measured as `copy` `any` and may pass the bound unlogged; its personal
copies follow the `copy` `personal` rule below. An activity sent to its targets at once records no intent when it has
none, and logs nothing; a retraction or an update staged in steps is recorded, and logged, before its targets are known,
so it may log with none. An operation that fails after the row was written rolls the intent back but keeps the log. With
`copy` `personal`, `bytes` is the body prepared for one personal copy of an activity that is not immutable to an
imported account whose actor id is past that bound, measured when a confirmation prepares that copy and logged then,
before signing, if the copy is past `DELIVERY_BYTES` (a retry that prepares it again logs again), whether or not the
send then happens. Neither proves a refusal: `kopje-admin deliveries` shows the stored last status, 413 included,
and does not record whether it answered the inline copy or its reference form
([mastodon-deviations.md](mastodon-deviations.md), Delivery bodies). The event carries no identity.

`kopje-admin hosts` (`GET /admin/hosts`, `?after=<host>&limit=<1..100>`) lists the delivery hosts in host order, 100 a
page (`--after <host>` reads the next): each host whose deliveries failed by its own doing since its last success, with
the UTC days counted (`failureDays`, 7 make it unavailable; `lastFailureDay`), when it became unavailable
(`unavailableSince`) and whether its queued deliveries are still being given up (`draining`), and each host stopped.
`kopje-admin hosts stop <host>` (`POST /admin/hosts/stop` with `{"host"}`, Mastodon's "stop delivery") makes a host
unavailable now and prints how many deliveries the first step gave up; it is refused (409) when all 10,000 kept hosts
are unavailable. `kopje-admin hosts restart <host>` (`POST /admin/hosts/restart`, "restart delivery") makes a listed
host available again. A host also comes back by itself when a delivery to it succeeds or it sends an activity the
instance accepts. Deliveries given up `host unavailable` stay so until `kopje-admin deliveries retry`.

`kopje.delivery.stale_follow_answer` (level warn) records a follow answer (`type`: `Accept`, `Reject`, or `other` for an
imported answer without either) that a newer `Follow` of its pair, the follower's `Undo` of its generation or a block
superseded after a claim took it (NET-2 in [threat-model.md](threat-model.md)): `at` is `cancel` (the `Follow` or `Undo`
deleted it), `claim`, `confirm` or `failure` (it was deleted instead of being leased again, sent, or retried or given
up), or `sent_in_flight` (its POST, confirmed before it was superseded, was delivered). A `sent_in_flight` is local
evidence that the follower's server may have applied it after the newer `Follow`, not an observed disagreement. It
carries no URL or identity.

`kopje.link_cards.no_card` (level log, nothing to act on) records a link card's fetch that failed: `chain` (`page`
or `oembed`, the GET chain whose failure decided the outcome), `outcome` (`none`, or `unattempted` when the claim is
tried again), `kind` and `reason` (the web-page sink's failure kind and reason, or null) and `host` (the hostname
the failure was at, or null). It carries no URL, header or error message.

`kopje.field_links.rel_me_skipped` (level log, nothing to act on) records a profile link left unverified on a page
where the scan skipped rel=me links for where they stood (`src/platform/html-scan.ts`; the rel=me entry of
[mastodon-deviations.md](mastodon-deviations.md)): `host` (the hostname of the page, after redirects), `contexts`
(`noscript`, `select`, `foreign` for an `<svg>` or `<math>`, `long_rel`, `template`, `frameset`, or `table` when a
rel=me after a `<table>` kept the first link from being followed) and `dropped` (the rel=me links skipped). It
carries no URL or href.

The card image round logs at level log, nothing to act on: `kopje.card_images.no_image` records a claim that stored no
image, with `step` (the sink's failure kind, the processing step such as `type`, `info`, `pixels`, `edge`,
`encode output`, `output size`, `quota`, `deadline` or `budget`, or `admission` and `put`) and `host` (the hostname,
or null); `kopje.card_images.maintained` records the claim's own bounded work, counts only (`expired`, `dropped`,
`collected`, and `paused` when the image GC waited for the reconciliation backlog). `kopje.card_images.claim_failed`
and `kopje.card_images.release_failed` (level error) record a Store call that failed; the claim is taken again after
its hold. None carries a URL, a header or an error message from the remote host.

The remote media round (remote avatars, headers, custom emoji, and attachments' files and icons) logs at level log,
nothing to act on: `kopje.remote_media.no_file` records a claim that stored no file, with `kind` (`avatar`, `header`,
`emoji`, `attachment` or `thumbnail`), `step` (the sink's failure kind, or `admission` or `put`) and `host` (the
hostname, or null); `kopje.remote_media.maintained` records the maintenance call's bounded work when it did any, counts
only (`expired`, `walked`, `retired`, `aged` for attachments' files past the retention, `reclaimed`, `backfilled`,
`restored`); `kopje.remote_media.usage` records the cache's `bytes`, `doomed` bytes and `pending` slots every round; and
`kopje.remote_media.settling` records a round that did nothing because a point-in-time restore is less than 20 minutes
old. `kopje.remote_media.put_failed`, `kopje.remote_media.delete_failed` and `kopje.remote_media.head_failed` (level
warn) record a media bucket call that failed: the file is fetched again later, the deletion retried with a backoff, or
the restore's check of the file tried again, three times at most before the file is fetched again.
`kopje.remote_media.claim_failed`, `kopje.remote_media.record_failed`, `kopje.remote_media.release_failed`,
`kopje.remote_media.maintenance_failed` and `kopje.scheduled.remote_media_failed` (level error) record a Store call or a
round that failed; its claims are taken again after their hold. None carries a URL, a header or an error message from
the remote host.

The remote stills' round ([media-processor.md](media-processor.md), "Remote stills") logs
`kopje.media.still.remote_recorded` (level log, `bytes`) for a still it recorded, and `kopje.media.still.remote_failed`
(level warn) for an attempt that failed: `outcome` (`retry` or `park`), `reason` (the container's failure code,
`verify`, `images:<reason>`, `admission`, `put`, `record` or `budget`) and `settled` (the Store's answer: `settled`,
`doomed`, `stale`, or `unconfirmed` when it did not answer in time). `kopje.media.still.remote_call_failed`,
`kopje.media.still.remote_put_failed` and `kopje.media.still.remote_settle_failed` (level warn) record a call to the
processor, the media bucket or the Store that threw; `kopje.media.still.remote_unconfirmed` (level warn) a record whose
answer did not come in time (committed or not, the next round finds out); `kopje.scheduled.remote_stills_failed`
(level error) a round that failed. None carries a URL or a key.

`kopje.annual_reports.capped` (level warn, nothing to fix) records an annual report not made because the account's
year passed a cap: `cap` (`statuses`, `hashtag_uses`, `hashtag_bytes` or `followers`) and `call` (`state` or
`generate`). The account gets no report that year (the "Annual reports" entry of
[mastodon-deviations.md](mastodon-deviations.md); RES-7 in [threat-model.md](threat-model.md)), and a client asking
`state` again logs it again. It carries no account, year or other identity.

## Cost

Workers Logs is billed to the account, not to one Worker: every Worker and Pages project in the account shares the
allowance, and other observability data the account keeps counts too. Read the account's usage in the dashboard's
billing pages rather than estimating.

From 2026-12-01, Cloudflare's pricing gives Workers Paid 50 GB of ingestion and 10 GB-month of storage per billing
cycle, then charges for both. Before that date, logs are counted in events (20 million a month included). Check
Cloudflare's current pricing before relying on these figures.

**Storage runs out first.** With 7-day retention, the amount kept at any time is about 7 days of ingestion, so
GB-month ≈ 0.23 × GB ingested a month, and 10 GB-month corresponds to about 43 GB ingested, before the 50 GB ingestion
allowance. Act when the account's projected ingestion passes **40 GB a month**.

An estimate, before there is usage to read:

```text
GB a month ≈ 30 × (log bytes a day + span bytes a day) / 10⁹

log bytes a day  ≈ Kopje events × ~0.4 KB
                   + (Worker invocations + Store invocations) × ~1.2 KB   (0 while invocation logs are off)
span bytes a day ≈ spans × ~0.8 KB   (0 while traces are off)
spans            ≈ Worker invocations + Store calls × (3 + SQL statements per call) + outbound fetches, R2 and
                   Queue operations
```

Worker invocations are HTTP requests plus cron ticks (one every 5 minutes) plus Queue batches. Every term is uncertain
by about a factor of two; after a week, read the real figure in the dashboard.

## Sampling and turning things off

In this order, each in your instance's `wrangler.jsonc`, then deploy:

1. If traces are on, lower `traces.head_sampling_rate` (for example 0.25, then 0.1), or set `traces.enabled` to
   `false`. Sampled traces still show representative timings.
2. If invocation logs are on, set `logs.invocation_logs` back to `false`. This removes most log bytes and keeps every
   Kopje event.
3. Lower `logs.head_sampling_rate` below 1 only as a last resort: head sampling drops whole invocations, Kopje's error
   events included.

## Privacy: what the telemetry holds

As shipped, Workers Logs holds Kopje's own events. They are written under the logging policy DATA-5, which is not a
guarantee that none carries request text.

Anyone who can read the account's Workers Observability data (members with that access, and API tokens with a
Workers Observability or broader permission) can read them for 7 days, and can keep a copy that outlives the
retention. Do not assume that telemetry holds no secret.

## Invocation logs: off unless you opt in

Invocation logs add one platform-written entry per invocation: for an HTTP request its method, URL path (the query
string is removed), status, duration, request properties Cloudflare attaches (such as the data center and country)
and the request headers; and one for each Store (Durable Object) invocation, cron tick and Queue batch.

**To opt in**, set `"invocation_logs": true` in the `logs` object of your instance's `wrangler.jsonc` and deploy. They
are most of the log bytes (see [Cost](#cost)).

**What they disclose**:

- **Request headers**, stored verbatim except the few the platform masks (`Authorization` is masked). A Mastodon
  streaming client that sends its access token as the WebSocket subprotocol (`Sec-WebSocket-Protocol`) has that token
  stored (VIS-26), and so does any other credential a client sends in a header that is not masked.
- **URL paths**, including `/media/<token>/<file>` paths, which are the capability that opens non-public media
  ([threat model](https://github.com/shuymn/kopje/blob/main/packages/kopje/docs/threat-model.md),
  "Accepted risks").
- **Copies outlive retention.** A token or capability copied during the 7 days stays valid after the entry is gone.

**Opt in only if** every principal that can read the account's telemetry is trusted with all of that data, users'
access tokens included: every human member of the account, and every API token with a Workers Observability or broader
permission. Being a member of the account, or holding the Worker's secrets, is not by itself enough. You must also
accept that copies taken during retention outlive it.

## Traces: off unless you opt in

Traces record each invocation as spans: Store RPC sessions and methods with their durations, every SQL statement,
R2 operations, outbound requests and the Queue and cron handlers. They show where a slow request spent its time.

**To opt in**, set `"traces": { "enabled": true, "head_sampling_rate": 1 }` in your instance's `wrangler.jsonc` and
deploy. Traces count toward the same allowance as logs; lower the rate if the cost section says so.

**What spans disclose**:

- **SQL statement text** of every Store statement. Kopje's own statements pass request values as parameters, so those
  values are not in the text; but `kopje-admin sql` (`POST /admin/sql`) runs the SQL you type verbatim, so whatever
  you put in such a query is recorded.
- **R2 object keys.** A media file's key carries its capability token, so a span gives what the `/media/<token>/<file>`
  URL gives: read access to the file. That includes uploads that were never attached to a status or shared, since an
  upload is written to R2 before anyone reads it.
- **Web Push endpoint URLs.** An endpoint is a capability URL (RFC 8030, section 8): whoever holds it can send to the
  subscription, unless the push service restricts the subscription to the instance's VAPID key (RFC 8292, section 4),
  which Kopje cannot tell for a subscription a client made. A readable message still needs the subscription's own
  encryption keys. Keep endpoints secret; Kopje's logging policy keeps them out of its events (DATA-5).
- **Outbound URLs:** remote inboxes and actors, the pages and oEmbed endpoints that link cards and profile-link checks
  fetch, and the backup storage's object paths.
- **Copies outlive retention.** Spans are kept 7 days, but a capability (a media key, a push endpoint) copied from them
  during that time stays valid after they are gone.

**Opt in only if** every principal that can read the account's telemetry is trusted with all of that data: every
human member of the account, and every API token with a Workers Observability or broader permission. Being a member
of the account, or holding the Worker's secrets, is not by itself enough; a member with observability access may have
no access to the secrets or to the Store's data. You must also accept that copies taken during retention outlive it.

**After opting in, check** on your instance, with harmless marker values, what the spans hold:

- a marker in an incoming request's query string (for example a search), and a marker sent as a WebSocket subprotocol
  credential to `/api/v1/streaming`: neither appears in any span;
- the setup wizard's outbound requests to the Cloudflare API carry your API token as a bearer header (SETUP-4): give
  `/setup` a token (for example to update the Access applications) and confirm it appears in no span attribute;
- the attributes of SQL, R2, outbound fetch and Web Push spans: record the keys you see, and compare the headers
  they hold with the list Cloudflare documents as captured
  ([spans and attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/));
  headers on that list (such as `content-type` or `accept`) are expected, but no credential marker and no
  `Authorization`, `Signature` or cookie header value may appear.

If a check fails, set `traces.enabled` back to `false` and deploy.

## The maintenance worker

During a cutover, the legacy Pages project runs Kopje's maintenance worker as its `_worker.js` (see
[cutover-runbook.md](cutover-runbook.md)). It is not a Worker of its own, and this block does not apply to it. Read its
events (`kopje.maintenance.backlog-full`, `kopje.maintenance.rate-limited`) live with
`npx wrangler pages deployment tail --project-name <project>`.

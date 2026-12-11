# Kopje threat model

What Kopje protects, from whom, and the security invariants the code must keep, by ID (for example `ID-1`). It covers
security only; correctness, compatibility and design are reviewed against their own criteria.

**Keep it current.** A PR that adds an entry point, asset, trust boundary or accepted risk, or changes an invariant's
status, updates this file. IDs are never reused: an invariant that no longer applies is marked retired with the reason.

## Status of an invariant

Each part of an invariant carries one of three statuses:

- _Enforced (main)_: the cited source and tests exist on `main`.
- _Planned (topic)_: not implemented; the text names what is missing.
- _Retired_: no longer applies, with the reason. Its ID is never reused.

A **Gap** note (`_Gap:_`) names a part that no test pins yet; that part does not count as enforced.

`test-node/threat-model.test.ts` checks this contract:

- `_..._` emphasis is reserved for statuses and Gap notes, every invariant has a status, and no text names a branch.
- A status runs to the next status mark of the same invariant. An _Enforced (main)_ part cites at least one existing
  file: a path in a code span, relative to `packages/kopje` (from the repository root when it starts with `packages/` or
  `/`), a bare configuration file of the package (`wrangler.jsonc`), or a migration by name (`0011_scheduled_statuses`).
- Test names follow their file in parentheses, `test/a.test.ts` ("name", "other name"), each a contiguous part of one
  title the file declares; `…` stands for interpolated text.
- In the entry-point table, each status is `main: <paths>` or exactly `Planned (topic)`.

Planned topics: the KV sweep (expired signed-fetch cache rows: NET-4, RES-4) and restore (DATA-8).

## Deployment assumptions

- One operator, one Cloudflare account and domain, up to about 10 local accounts (which does not bound remote traffic,
  RES-6).
- One Worker does HTTP, Access and signature verification, fetching, sanitizing, delivery and the Queue. One SQLite
  Durable Object, the Store, holds all state; each operation runs in `transactionSync` with no external I/O.
- A request, a Queue batch and a Store invocation (a call or an alarm) may each use up to 60 s of CPU: the shipped
  configs set `limits.cpu_ms` to 60,000, twice the platform's default, so that each step of the Store's upgrade fits
  in one invocation (`test-node/wrangler-configs.test.ts`). The cron's limit is 30 s, and the backup is sized to it
  (OPS-5). The bounds below are in rows, bytes, calls and turns and do not grow with the limit, which sets only how
  long one Store call within them may hold the Store (A11).
  - Each upgrade step is timed before release (`RELEASING.md`). A step that grows faster than measured, a Store larger
    or shaped differently, or rows in tables the benchmark leaves empty are not covered, so a step past the limit on
    an operator's Store is not excluded.
- Access protects only `/oauth/authorize` and `/admin/*`, each with its own application; the Worker verifies the JWT.
- Media originals live in R2 and are re-encoded by Images; cached remote files live in R2 under `remote/`, verified
  but not re-encoded (MEDIA-6, MEDIA-7). Backups are age-encrypted to an offline key.

**Out of scope:** a compromised Cloudflare account or platform, a compromised operator machine, and the operator acting
against their own instance. TLS is assumed between all parties.

## Assets

| ID  | Asset                                                                                                                            | Why it matters                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A1  | Non-public posts (private, direct, limited), their edits and media, video and audio originals, and the raw upload in `incoming/` | Disclosure harms the people involved                                   |
| A2  | Local actor identity: profile and the right to publish as a local account                                                        | Forgery speaks for a local user to the whole fediverse                 |
| A3  | Actor private keys, the instance actor key, `USER_KEK`                                                                           | Possession forges A2 everywhere and cannot be revoked quickly          |
| A4  | OAuth client secrets, access tokens and authorization codes                                                                      | Possession acts as the user or app within the granted scopes           |
| A5  | Admin authority: the configuration rows, the service-token identity, `IMPORT_TOKEN`, import session credentials                  | Possession can dump, import, reconfigure or reset the Store            |
| A6  | Setup authority: `SETUP_TOKEN` and the short-lived Cloudflare API token used by `/setup`                                         | Possession fixes the domain, the Access applications and the admin     |
| A7  | VAPID keys and Web Push subscriptions (endpoints and keys)                                                                       | Regeneration breaks every subscription; endpoints are delivery targets |
| A8  | Dumps, backups, R2 originals (video and audio included) and backup storage credentials                                           | Dumps hold A1, wrapped A3, client secrets, token digests and emails    |
| A9  | Private derived copies: signed-fetch cache rows (`fedify_kv`), spooled inbox bodies, outbound intents, deliveries                | They hold A1 outside the tables that enforce visibility                |
| A10 | Integrity of relationships, counters and notifications                                                                           | Forged edges change who receives A1                                    |
| A11 | Availability and cost: Store CPU and storage, Queue, R2, Images quota, the media processor's container compute                   | The Store is a single point of service, and the operator pays          |

## Adversaries

| ID  | Adversary                                          | Capabilities                                                                                                                                           |
| --- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | A remote server or actor, malicious or compromised | Sends signed or unsigned activities; serves arbitrary documents and redirects; controls its DNS                                                        |
| R2  | An anonymous internet client                       | Calls any public route with arbitrary methods, headers and bodies                                                                                      |
| R3  | A third-party OAuth app, or a stolen token         | Holds a token with some scopes for one local account, or an app token                                                                                  |
| R4  | Another local account on the same instance         | Holds full user scopes for its own account                                                                                                             |
| R5  | A holder of a leaked dump, backup or log           | Reads files offline                                                                                                                                    |
| R6  | A person who passes Access but is not the admin    | Holds a valid Access JWT for the sign-in application                                                                                                   |
| R7  | A malicious website visited by a signed-in user    | Makes the user's browser send requests, submit forms and frame pages                                                                                   |
| R8  | A supplier of altered restore or cutover input     | Provides a dump, manifest or legacy export that is not what the operator selected                                                                      |
| R9  | Code running in the media processor's container    | Chooses its response bytes and timing and reads its work's one input as given; cannot open a connection, read or write a key, or outlive its container |

## Entry points

| Entry point                                                                 | Reached by           | Authenticated by                                                                                            | Status and code                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /inbox`, `/ap/users/:username/inbox`, `/actor/inbox`                  | R1, R2               | HTTP signature, also on replay from the spool                                                               | main: `src/federation/inbound.ts`                                                                                                                                                                                                                                                                            |
| Actor, `/actor`, WebFinger, NodeInfo, followers and following               | R1, R2               | none (public)                                                                                               | main: `src/federation/*`                                                                                                                                                                                                                                                                                     |
| `/ap/o/:uuid`, status documents and the outbox                              | R1, R2               | none (VIS-4)                                                                                                | main: `src/federation/federation.ts`                                                                                                                                                                                                                                                                         |
| Outbound document fetches                                                   | R1 answers           | final URL and parsed id (ID-2)                                                                              | main: `src/federation/loader.ts`                                                                                                                                                                                                                                                                             |
| Deliveries, remote media fetches, Web Push POSTs                            | R1 answers           | sink policy (NET-3)                                                                                         | main: `src/federation/delivery.ts`, `src/jobs/push.ts`, `src/federation/remote-file.ts`, `src/federation/remote-media.ts`                                                                                                                                                                                    |
| Outbound web page fetches (link verification, link cards, oEmbed endpoints) | R1 answers           | sink policy (NET-3)                                                                                         | main: `src/federation/web-page.ts`, `src/platform/html-scan.ts`, `src/federation/field-links.ts`, `src/domain/remote-field-links.ts`, `src/federation/link-cards.ts`                                                                                                                                         |
| Mastodon API `/api/*`                                                       | R2–R4, R7            | bearer token and route access                                                                               | main: `src/mastodon/*`, `src/domain/auth.ts`                                                                                                                                                                                                                                                                 |
| Mastodon admin API `/api/v1/admin/*`, `/api/v2/admin/*`                     | R2–R4                | bearer token with an admin scope, of the OAuth admin (VIS-29)                                               | main: `src/mastodon/admin.ts`, `src/domain/auth.ts`, `src/domain/admin-authority.ts`, `src/domain/reports.ts`, `src/domain/admin-*.ts`, `src/domain/suspension.ts`                                                                                                                                           |
| `/oauth/authorize`                                                          | R2, R6, R7           | instance host, Access JWT, Origin, consent                                                                  | main: `src/app/authorize.tsx`                                                                                                                                                                                                                                                                                |
| `/oauth/token`, `/oauth/revoke`                                             | R2, R3               | client credentials                                                                                          | main: `src/mastodon/oauth.ts`                                                                                                                                                                                                                                                                                |
| `/oauth/userinfo`                                                           | R2, R3               | bearer token with `profile`                                                                                 | main: `src/mastodon/oauth.ts`                                                                                                                                                                                                                                                                                |
| `/.well-known/oauth-authorization-server`                                   | R2                   | none (public)                                                                                               | main: `src/mastodon/oauth.ts`                                                                                                                                                                                                                                                                                |
| `/admin/*` and the `kopje-admin` CLI                                        | R2, R6               | admin Access JWT, service token, `IMPORT_TOKEN`, session                                                    | main: `src/app/admin.ts`                                                                                                                                                                                                                                                                                     |
| `/setup` and its Cloudflare API calls                                       | R2, R7               | `SETUP_TOKEN`, then the admin's web session (SETUP-2)                                                       | main: `src/app/setup.tsx`, `src/platform/cloudflare-api.ts`                                                                                                                                                                                                                                                  |
| Web UI (profiles, hashtags, follow lists, posts, settings)                  | R2, R4, R7           | session (AUTH-8), Origin and form token (WEB-4)                                                             | main: `src/app/web.tsx`, `src/app/public-pages.tsx`, `src/domain/web-pages/*`, `src/web/*`                                                                                                                                                                                                                   |
| Threads                                                                     | R2, R4, R7           | none: an anonymous viewer (VIS-4)                                                                           | main: `src/domain/web-pages/status.ts`                                                                                                                                                                                                                                                                       |
| Interaction lists                                                           | R2, R4, R7           | none: an anonymous viewer (VIS-4)                                                                           | main: `src/domain/web-pages/status.ts`                                                                                                                                                                                                                                                                       |
| `/actor/outbox`                                                             | R1, R2               | none (public)                                                                                               | main: `src/federation/federation.ts`                                                                                                                                                                                                                                                                         |
| `/authorize_interaction`                                                    | R2, R4, R7           | none for GET; session (AUTH-8), Origin and form token (WEB-4) for POST                                      | main: `src/app/interaction.tsx`, `src/domain/interaction.ts`                                                                                                                                                                                                                                                 |
| Media upload and serving, Images transformation                             | R2–R4                | bearer token; capability URL for reads                                                                      | main: `src/mastodon/media.ts`, `src/mastodon/media-av.ts`, `src/domain/media-processing.ts` (`updateOwnerMedia`, `queueNormalize`)                                                                                                                                                                           |
| Cached remote media `/media/r/:token/:file`                                 | R2–R4                | none; capability URL (MEDIA-7)                                                                              | main: `src/web/media.ts`, `src/platform/media-files.ts`                                                                                                                                                                                                                                                      |
| Media proxy `/media_proxy/:id/:style`                                       | R2                   | none; answers 404 without a Store, R2 or network read (VIS-30)                                              | main: `src/web/media.ts`                                                                                                                                                                                                                                                                                     |
| Web Push registration                                                       | R3                   | bearer token with `push`                                                                                    | main: `src/mastodon/push.ts`, `src/domain/push.ts`                                                                                                                                                                                                                                                           |
| Streaming API `/api/v1/streaming` (WebSocket)                               | R2–R4                | bearer token or subprotocol (VIS-26)                                                                        | main: `src/mastodon/streaming.ts`, `src/stream-hub.ts`, `src/domain/streaming.ts`                                                                                                                                                                                                                            |
| Queue consumer, alarms, cron                                                | internal             | —                                                                                                           | main: `src/jobs/queue.ts`, `src/platform/store-kernel.ts`                                                                                                                                                                                                                                                    |
| Delivery doorbell and cron (`src/jobs/deliver.ts`)                          | internal             | —                                                                                                           | main: `src/jobs/deliver.ts`                                                                                                                                                                                                                                                                                  |
| Media processor alarm, probe and still RPC                                  | internal; R9 answers | the Durable Object name of one unit of work, and the Store's `start_id`, grants and `teardown_id` (MEDIA-8) | main: `src/media-processor.ts`, `src/jobs/media-jobs.ts`, `src/jobs/remote-stills.ts`, `src/mastodon/media-activation.ts` (MEDIA-2, MEDIA-8, MEDIA-9)                                                                                                                                                        |
| Dump import, backup restore, cutover tools                                  | R5, R8               | admin authority, then digest chain and manifest                                                             | main: `src/platform/store-import.ts`, `cli/lib/commands.js`, `cli/lib/cutover/*`, `src/app/cutover.ts` (import, `backup-verify`, `convert`, `verify-conversion`, `cutover-preflight`, `maintenance-worker`, `fingerprint`, `cutover`: DATA-10 to DATA-16, OPS-4, OPS-7 to OPS-10); Planned (restore: DATA-8) |
| Cutover maintenance worker (the legacy Pages routes, step 3)                | R1, R2               | none; inbox requests as above, on replay (OPS-1)                                                            | main: `src/maintenance.ts` (OPS-6, OPS-7)                                                                                                                                                                                                                                                                    |
| Backup bucket (S3-compatible, outside Cloudflare) and its cron              | R5, R8               | SigV4 credentials scoped to the prefix (DATA-9)                                                             | main: `src/jobs/backup.ts`                                                                                                                                                                                                                                                                                   |

## Invariants

### Identity and inbound activities (ID)

- **ID-1: an inbound activity acts only for its signer.** It is processed only if its HTTP signature verifies, the key's
  owner equals `activity.actor`, and that actor is not local; an unsigned or unverifiable request changes nothing and
  answers 401. Live delivery, spool replay and the rollback drain (OPS-9) hold to the same rule.
  - A signature verifies only if it covers the request: draft-cavage covers `(request-target)`, `date`, and `digest`
    when there is a body (Fedify's check); RFC 9421 covers `@method`, `@target-uri`, and `content-digest` unless the
    method is GET or HEAD, each without parameters (Mastodon 4.7), besides `keyid` and `created`. A covered digest is
    compared with the body. Of at most three RFC 9421 signatures, the first that verifies is checked (Mastodon refuses
    more than one, `docs/mastodon-deviations.md`). RFC 9421 verifies with an RSA or Ed25519 key, draft-cavage only with
    RSA.
  - _Enforced (main):_ `src/federation/inbound.ts`; `test/inbox.test.ts` ("ID-1: an inbound activity acts only for its
    signer", "RFC 9421 signature leaves out a required component", "holds the rollback drain's check of a spooled
    request to the same rule"), `test-node/fedify-usage.test.ts` ("reads Signature-Input with the one
    structured-field-values Fedify resolves"), `test/inbox-key-forms.test.ts` ("RFC 9421 signatures by an Ed25519 key",
    "a draft-cavage signature naming a key that is not RSA"), `test/cutover-rollback.test.ts` ("sets aside a
    draft-cavage request naming a key that is not RSA").
  - The key's owner is the actor whose document lists the key by id and key material, and the key names no other owner.
    An actor's keys are the RSA or Ed25519 keys embedded among the first `MAX_PUBLIC_KEYS` entries of `publicKey` and of
    `assertionMethod` (FEP-521a `Multikey`), each with an id on its origin; a referenced key is not fetched. What Fedify
    parses of actor and key documents never adds a key or changes an id. _Enforced (main):_
    `src/federation/remote-actor.ts`; `test/inbox-key-forms.test.ts` ("the keys of an actor's document", "a key replaced
    under the same id"), `test/remote-actor-view.test.ts` ("hands Fedify only the inventory"),
    `test/remote-actor-images.test.ts` ("verifies a key document served at the key's URL"),
    `test/remote-actor-url.test.ts` ("verifies such an actor's signature by its key alone, and applies only its own
    document").
  - A stored key (`remote_keys`) is trusted for 24 hours after its document was fetched; after that, or when its
    signature fails, key and document are fetched anew, bypassing the cache. Exception: an actor's own `Delete` whose
    key and actor document both answer 404 or 410 verifies with its stored key at any age; another account's stale key
    is refused (401) and not taken for a relay. A live actor is never deleted with a key its current document does not
    list (401); a transient failure answers 503. _Enforced (main):_ `src/federation/inbound.ts`;
    `test/inbox-regressions.test.ts` ("stored keys, rotation and ownership", "refuses a gone actor's Delete signed with
    another account's stale stored key").
  - An activity with a Linked Data signature is read only in the shapes Mastodon and Fedify write, and only where
    nothing Kopje reads from it means something else in Mastodon's reading; any other is ignored before the gate and
    logged once as `kopje.inbox.refused` with reason `ld-context` and nothing of the body (DATA-5). Expansion and
    compaction stay within Mastodon's 1,000 values and 32 contexts (`PROOF_CONTEXT_LIMIT`, RES-6). No difference between
    the readings grants an access Mastodon's would not (a follow, an audience, a lifted block, a quote's approval); the
    others are in `docs/mastodon-deviations.md` ("Reading inbound activities"). A member Kopje reads (`id`, `type`,
    `actor`, `object`) that it cannot read as Mastodon does refuses the activity, and an applied `Undo` ends only what
    an unsigned one would (ID-6).
  - _Enforced (main):_ `src/federation/ld-signed-body.ts`; `test/inbox-signed-forms.test.ts` ("ignores an LD-signed
    activity whose context rebases its IRIs", "a spooled LD-signed activity outside the vocabulary is ignored on
    replay", "#1717: LD-signed retractions in the forms Mastodon compacts"), `test/ld-written-values.test.ts` ("are at
    most the bound mastodonCompacts takes, for any body jsonld.js compacts"), `test/ld-signed-vocabulary.test.ts` ("the
    allowed context URLs are the preloaded ones"), `test/ld-signed-proof-shapes.test.ts` ("… refuses each but a proof as
    Fedify writes one, and reads more than Mastodon nowhere"), `test/cutover-rollback.test.ts` ("does not hand on an
    LD-signed activity Kopje's inbox ignores").
  - Actor documents are fenced by revision. Keys and inboxes are replaced only by a document fetched after the last one
    stored; the profile, handle and `movedTo` also by the actor's own `Update(Person)` embedding its document, which
    never writes keys, inboxes or a key's freshness. A document fetched before another store of the actor committed is
    not stored; a superseded `Update(Person)` or `Move` target answers 503.
  - The same fence guards deletion: a stored remote actor whose own URI answers 410 with no redirect (ID-2) to one of
    those fetches is deleted as by its `Delete` (ID-7) only while its revision holds; a 404, a redirected or stale 410,
    and a 410 for a local or never-stored actor delete nothing. A key-gone signature by the actor's own stored key
    fetches the document, so its 410 deletes too. _Enforced (main):_ `src/domain/inbox.ts`,
    `src/domain/remote-actors.ts`, `src/federation/actor-gone.ts`; `test/inbox-actor-revision.test.ts`,
    `test/inbox-actor-update.test.ts`, `test/inbox-gone.test.ts`, `test/quotes.test.ts` ("keeps a Move committed during
    a stale-author stage’s fetch"), `test/remote-collections.test.ts` ("the document part of a refresh (D9)"),
    `test/collection-move-fetch.test.ts` ("the move part's fences"), `test/reply-walk-rounds.test.ts` ("a walk's author
    whose URI answers 410").
  - A second exception is a `Delete` another server relays under its own key (Mastodon forwards an author's status
    `Delete` and a quoted author's stamp revocation). Its signer must own its key, and it applies as its `actor`'s only
    with that actor's own proof (RsaSignature2017 or FEP-8b32), verified in the Worker against a key the actor's current
    document embeds, fetched anew, never from a cache. A Mastodon signature's `expires` is judged at inbox arrival (the
    spool time on replay, OPS-1).
  - A proof counts only on a body in a sender profile (`PROFILES` in `src/federation/author-proof.ts`; literal JSON,
    Fedify's preloaded contexts) whose `Delete` has exactly the literal id, one actor and one object. The profiles:
    Mastodon's status `Delete` (4.4 to 5.0) and stamp `Delete` (4.5.10 to 5.0), signed by `LinkedDataSignature#sign!`;
    Kopje's own status and stamp `Delete`; either as a Mastodon 4.4 to 4.7 holding a boost or quote forwards it,
    compacted under its `full_context`, or as a 5.0 forwards one another server relayed to it, compacted and not
    patched, so `to` may be the single value `as:Public` (5.0 forwards the author's own as received); and a `Delete`
    Fedify 2.4.5 or 2.4.6 signs with one `eddsa-jcs-2022` FEP-8b32
    proof, alone (`fedifyProof*`) or followed by an RsaSignature2017 over the body and the proof (`fedifyBoth*`).
    `mldsa44-jcs-2024` is in none. Any other form is a proof that does not verify: a relay from Misskey, or from a
    Mastodon release whose context differs, is dropped (202); an author's own `Delete` in such a form applies but
    forwards nothing.
  - In `fedifyBoth*` the RsaSignature2017 is only matched to Fedify's shape, never verified, nor its `creator` compared
    with the actor: the body is proven by its proof alone, verified over the body without `signature`, as Mastodon 5.0
    accepts a valid proof whatever the LD signature holds (FEP-8b32; `process_activity_service.rb:54-59,66-72,114`).
  - A proven relay acts on a stored public or unlisted original (never a boost) whose author is the actor and whose uri
    has the actor's origin, as the actor's own `Delete` (VIS-3); on a feature authorization as the member's own `Delete`
    (ID-6); on anything else of the actor's origin at most as a stamp; never on an actor. A relay without a proof
    changes no status and only makes Kopje verify again the actor's accepted quote naming the stamp. A failed proof, a
    gone author document, and any other relay by a key owner answer 202, change nothing and are logged; a signer that
    does not own its key answers 401. Fedify 2.4.5 refuses `@graph`, `@included` and `@reverse` around compaction and
    verifies the compacted form (the bypass Mastodon fixed in 4.5.10, GHSA-53m7-2wrh-q839).
  - _Enforced (main):_ `src/federation/author-proof.ts`, `src/domain/inbox.ts`; `test/relayed-delete.test.ts` ("a
    relayed Delete Fedify signs with both a proof and an LD signature"), `test/author-proof.test.ts` ("refuses a proof
    by a key the actor does not embed"), `test/quotes.test.ts` ("relayed revocations (ID-1’s exception)", "drops a
    forwarded stamp Delete whose proof does not hold", "judges a forwarded stamp Delete's expires at its spool time"),
    `test/inbox.test.ts` ("records no retraction for input that fails ID-1", "judges a relayed author proof's expires
    against the spool time").
  - Kopje's own stamp `Delete`s (VIS-28) and `Delete`s of public or unlisted statuses (VIS-3) carry an RsaSignature2017
    signature by the author's `#main-key`. A remote author's own `Delete` of a status local accounts boosted or quoted
    is forwarded only once its proof verifies; otherwise it applies and forwards nothing. _Enforced (main):_
    `src/federation/ld-sign.ts`, `packages/kopje/lint/fedify-usage.js`; `test/quote-requests.test.ts`,
    `test/forward-delete.test.ts` ("an invalid proof deletes and forwards nothing", "an FEP-8b32 proof forwards too", "a
    stamp's Delete forwarded by a Mastodon revokes the local quote and forwards the body as received").
- **ID-2: a fetched document is trusted only for its own origin.** The identity of a fetched object is its parsed `id`
  after JSON-LD processing, which must have the origin of the final response URL; cross-origin redirects are refused. An
  actor's `id` is checked on the projection Fedify parses (ID-1). _Enforced (main):_ `src/federation/loader.ts`;
  `test/remote-identity.test.ts`, `test/loader.test.ts`.
  - A search resolution's alternate (NET-4) may be on another origin, as Mastodon's `FetchResourceService` allows; it
    follows no redirect and is taken only when its `id` is both the href and the URL requested. The probe's own document
    whose `id` is not both the URL searched and the URL that answered is taken only as its `id` answers a fetch of it,
    so no other URL of a status's origin updates that status (ID-7). _Enforced (main):_ `src/federation/resolve.ts`;
    `test/resolve-alternate.test.ts` ("takes an alternate on another origin whose id is the href, and none whose id is
    not", "makes no second hop: an alternate answering HTML that names its own alternate resolves nothing"),
    `test/search-refetch.test.ts` ("updates nothing from another URL of the origin whose document names a stored
    status's id", "updates nothing from a document its id redirects to"), `test/interaction.test.ts` ("updates nothing
    from another URL naming a stored status's id").
  - A replies walk takes a collection's items as ids only, never an embedded object as a status, and fetches a
    collection or page only on its status's origin (Mastodon's `non_matching_uri_hosts?`); it stores only replies its
    stored rows link to its root, judging a stored status by its stored parent. _Enforced (main):_
    `src/domain/reply-walks.ts`, `src/federation/replies.ts`; `test/reply-walk-rounds.test.ts` ("takes only the ids of
    embedded items", "fetches no collection or page of another origin", "stores no self-parent, no two-node cycle",
    "judges a stored status by its stored row", "leaves a stored cycle invalid").
- **ID-3: remote input never changes local actors or local objects.** No inbound activity updates, deletes, moves or
  attributes anything to a local account or local status.
  - _Enforced (main)_ for actors and relationships: `src/domain/inbox.ts`; `test/inbox.test.ts` ("a local actor URI is
    never written", "an actor updates only itself"). An actor document on the instance's origin, the instance actor's
    included, is never stored as a remote account, even when another server's WebFinger names it, and search fetches
    nothing for an address or URL on the instance's domain (`src/domain/remote-statuses.ts`;
    `test/instance-actor-handle.test.ts`).
  - _Enforced (main)_ for statuses, favourites and boosts: a remote object must have its actor's origin and name no
    other author, and only its stored author updates or deletes it; the one other removal is a 404 at a remote
    original's own URI to a pin sync's or replies walk's fetch (ID-7), as Mastodon's `fetch_status`; that removal skips
    a local author's row. `src/domain/remote-statuses.ts`, `src/domain/inbox.ts`, `src/domain/remote-removal.ts`;
    `test/inbox-statuses.test.ts` ("nobody remote updates a local one (ID-3)", "nothing of anyone else’s (ID-6, ID-3)").
  - A status matched by an object's `atomUri` (as Mastodon matches one) keeps the rule: a `Create` or `Update` whose
    `atomUri` names another author's status, a local one included, is refused, and a `Delete` or `Undo` takes the
    actor's own status or boost by the object's id, else by its `atomUri`, refusing another author's. _Enforced (main):_
    `src/domain/inbox.ts`; `test/inbox-atom-uri.test.ts`.
- **ID-4: `Move` requires the alias.** A `Move` is honoured only if the freshly fetched target lists the source in
  `alsoKnownAs`. _Enforced (main):_ `src/federation/inbound.ts`, `src/domain/inbox.ts`; `test/inbox.test.ts` ("ignores a
  Move whose target does not list the actor").
  - The stored move (`accounts.moved_to_account_id`) is the source's own claim, as in Mastodon, and changes only its
    display, whether it may be followed (R21 in `docs/visibility.md`), suggested (R39), found by account search other
    than by exact address (R14) or listed in the directory (R12), and whether its posts appear in a link timeline (R8),
    each counting a move as `src/domain/audience.ts` does.
  - An actor document's `movedTo` may name any stored account or one the account's collection sync fetches one hop and
    stores; while that fetch is due, `accounts.move_pending` is set and a follow of the account answers 503. A verified
    `Move` sets the move and ends a pending one. Followers move only on a verified `Move` whose target has neither moved
    nor a pending move, checked at admission and before each batch, each judged by R21. _Enforced (main):_
    `src/domain/remote-actors.ts`, `src/domain/inbox.ts`; `test/inbox.test.ts` ("account moves").
  - Setting the move issues a new revision of the source (ID-1), so a document fetched before the `Move` committed never
    clears it; a target stored after its revision was read answers 503, having written nothing. Resolving the document's
    own destination issues no revision. _Enforced (main):_ `test/inbox-actor-revision.test.ts`,
    `test/collection-move-fetch.test.ts`.
- **ID-5: local documents come from stored data only.** Actor ids derive from the domain fixed at setup and the stored
  username's exact spelling; public keys come from `local_accounts.pubkey`. Another spelling or host answers 404 and has
  no key pair. An actor's `webfinger` handle names the host of the actor id its document declares. _Enforced (main):_
  `src/federation/federation.ts`, `src/domain/actor-update.ts`; `test/federation.test.ts` ("differently cased path",
  "another host, an unknown user, and the request host"), `test/signed-fetch.test.ts` ("no key pairs for a spelling"),
  `test/actor-update.test.ts` ("names the handle at its actor id's host").
  - The instance actor is served at `/actor` only; WebFinger answers it for that URI and for `acct:<domain>@<domain>`.
    It has no `accounts` row, so lookup, search, mentions and the public pages never name it. No local username is the
    domain in any case (`src/platform/identity-bounds.ts`): the cutover, the import verification and the domain's
    configuration refuse one, and invitations and `/setup` take only `LOCAL_USERNAME`, which has no `.`. A Store that
    already holds one answers WebFinger for that handle with the account. _Enforced (main):_ `test/federation.test.ts`
    ("by its handle, the domain at the domain", "no other handle at the domain", "never answers its handle for a local
    account whose username is the domain"), `test/instance-actor-handle.test.ts` ("names no account in lookup, mentions
    or the public pages"), `test-node/cutover-safety.test.ts` ("a local username that is the instance domain"),
    `test/dump-import.test.ts` ("a local username that is the instance domain").
  - A local username's spelling in a path is a route username (`isRouteUsername`: RFC 3986 unreserved characters, 1 to
    255, not `.` or `..`). The collection routes, a local collection's address, the quote stamp and the rewrite of
    followers-only pins to bare ids read it on the raw path, in its stored spelling alone. The profile page's
    ActivityPub forward reads the decoded handle, drops an optional local domain, and finds the account
    case-insensitively before it builds the actor path from the stored username. The rollback drain takes it too, and
    the cutover converts no other, stopping before the maintenance snapshot is written. WebFinger answers `acct:` for a
    route username, one outside Kopje's remote username rule (`isRemoteUsername`: Mastodon's remote syntax, 1 to 255
    characters) included. Other places that find an account by its username keep their own rules: account lookup by
    handle, for one, requires `isRemoteUsername`, so a route username such as `-a` has no handle it resolves. A Store
    converted by an earlier release, or restored from such a Store's dump, may hold another username, whose collection
    ids answer 404, whose actor answers at the path Fedify's router takes for it after the URL parser, if any (`a+b`
    only as `a%2Bb`), and which WebFinger may or may not find by `acct:` (`a+b` yes, `a@b` no), or a stored actor id not
    canonical for its username (`a%2Db` for `a-b`): an ActivityPub GET of a collection of it shown to the fetcher, at
    the path with the stored username, answers 200 with an id built from the stored actor id, and a GET of the id
    built from `a%2Db` answers 404 (`docs/cutover.md`, "Local usernames").
    _Enforced (main):_ `src/platform/identity-bounds.ts`, `src/federation/routes.ts`,
    `src/platform/collection-address.ts`;
    `test/local-username-routes.test.ts` ("has every document served under its stored actor id, and none in another
    case", "serves no document of an owner holding 256 letters"), `test-node/route-username.test.ts` ("is exactly a
    segment Fedify routes and builds unchanged"), `test/web-pages.test.ts` ("forwards a route username outside the
    handle grammar"), `test/shown-username.test.ts` ("links a long name with ~ to its own account"),
    `test-node/cutover-safety.test.ts` ("a local username that is not a route username"),
    `test-node/cutover-maintenance.test.ts` ("refuses a local username that is not a route username"),
    `test/cutover-rollback.test.ts` ("takes a route username among the accounts"), `test/dump-import.test.ts`
    ("round-trips a local username of 256 letters").
- **ID-6: each activity type has a fixed authorization rule** (Mastodon 4.5.11's table, pinned by one negative test per
  row). A same-origin but different actor is refused like a cross-origin one.
  - The activity `id`, when present, has the actor's origin before any idempotency key is reserved; only an `Add` or
    `Remove` may have none (Mastodon sends them so), keyed by nature (ID-7). Only a `FeatureRequest` may name no actor
    (Mastodon 4.7.5 sends it so): its actor is then the owner of its signature's key (ID-1). _Enforced (main):_
    `src/federation/inbound.ts`; `test/remote-collections.test.ts` ("Mastodon's Add and Remove without an id"),
    `test/inbox-signed-forms.test.ts` ("reads Mastodon's Add and Remove, and FeatureRequest (no actor) only as its
    signer's, in both forms"), `test/federation-feature-requests.test.ts` ("takes Mastodon's actor-less FeatureRequest
    as its verified signer's"), `test/cutover-rollback.test.ts` ("hands on an Add without an id, as Mastodon sends it",
    "hands on Mastodon's actor-less FeatureRequest as its signer's, and keeps one whose key another actor owns").
  - `Undo` requires the actor of the undone activity. An undone `Follow` or `Block` named by its type needs a single IRI
    of a local account as `object` and ends the sender's edge to it whatever id the edge carries; a typed `Like`, a
    single IRI, ends only the sender's favourite of that status; an `Announce` ends the sender's boost its id, else its
    `atomUri`, names. An undone `Accept` turns a local account's accepted follow of the sender, named byte for byte,
    back into a request, as Mastodon's `undo_accept` (except at the follow limit, `docs/mastodon-deviations.md`), ending
    the follower's list membership and endorsement of the sender. An untyped undone activity is sought by its id; any
    other typed one, or a malformed `object`, changes and records nothing.
  - `Accept` and `Reject` require the target of the matching `Follow`; `Update` and `Delete` the object's current
    author, and an update never changes the author. _Enforced (main)_ for Follow, Accept, Reject, Undo, Block, Move and
    actor Update and Delete: `src/domain/inbox.ts`; `test/inbox.test.ts` ("ID-6: the authorization table"),
    `test/inbox-undo-target.test.ts` ("ID-6: an Undo ends what its undone activity's object names", "ID-6: another
    actor's Undo ends nothing of the pair it names"), `test/inbox-undo-accept.test.ts` ("ID-6: an Undo of an Accept
    turns the local account's follow back into a request").
  - _Enforced (main)_ for statuses, Like and Announce: `Create` needs the actor's origin and no other `attributedTo`;
    `Update` and `Delete` the stored author (a refused `Delete` records no retraction); `Like` (spelled `Like`,
    `EmojiReact` or `EmojiReaction`) a local status the actor may see (VIS-1, which Mastodon does not check); `Announce`
    an original that is public, unlisted or the actor's own (VIS-6); `Undo` of a `Like` or `Announce` only the actor's
    own. `src/federation/inbound.ts`, `src/domain/inbox.ts`; `test/inbox-undo-target.test.ts` ("ID-6: a typed Undo of a
    Like ends only the favourite of the status its object names"), `test/inbox-statuses.test.ts` ("ID-6: another actor
    of the same origin cannot update a status", "ID-6, ID-7: keeps an Undo that arrived before its Like", "ID-6, VIS-6:
    a boost of a private, direct or unfetchable object stores nothing").
  - _Enforced (main)_ for quotes (FEP-044f): only the quoted status's author revokes a stamp (`QuoteAuthorization`), and
    only the quotes of that author's statuses naming it; the revocation is kept for good under the stamp and that author
    (`quote_revocations`) and wins over a quote that arrives later (ID-7). A received quote is accepted only as a
    self-quote or by a stamp fetched from its own id that names exactly this quote of exactly that status, on the quoted
    author's origin; a local quoted status is never accepted from outside, and an embedded quoted Note is taken only as
    its status's author's own. `src/domain/quotes.ts`; `test/quotes.test.ts` ("is not taken from anyone but the quoted
    author", "leaves a quote pending when its stamp is …", "wins over a quote that arrives after it").
  - For a local quote of a remote status, `Accept` or `Reject` must come from the quoted author and name Kopje's request
    by its id, as a string or an inlined `QuoteRequest`'s id (Mastodon 4.7's `quote_request_from_object`); an `Accept`'s
    `result` shares their origin. _Enforced (main):_ `test/quote-authoring.test.ts` ("7: Accept and Reject are each one
    compare-and-set").
  - _Enforced (main)_ for `Flag`: the actor is the reporter, available and not domain-blocked, and a domain block with
    `reject_reports` refuses it; the reported accounts are local ones named by exact actor id, or available stored
    remote ones only with a named status of theirs replying to a local account (Mastodon's `flag.rb:15-17`); a named
    status is attached only when it is the reported account's original and passes R34, a named collection only when it
    is the reported account's. Nothing is fetched. `src/domain/reports.ts`; `test/inbox.test.ts` ("Flag: the actor is
    the reporter"), `test/inbox-flag.test.ts`.
  - For remote collections (FEP-7aa9): an `Add`, `Remove` or `Update` acts only on the actor's own collections (on its
    origin, `attributedTo` the actor), an item on its collection's origin and its authorization on its member's; a
    search stores a fetched `FeaturedCollection` only for its stored attributed account. A `Delete` of a
    `FeatureAuthorization` is the member's alone, revokes the member's item only while it names the current
    authorization, and is kept as the member's retraction (ID-7). A sync applies a listing only when no change committed
    after its claim, so an older listing never undoes a later one.
  - _Enforced (main):_ `src/domain/remote-featured-collections.ts`; `test/inbox-collections.test.ts`,
    `test/collection-sync.test.ts` ("refuses a collection of another host or another owner, and cuts a long name and
    description", "applies a read claimed after the owner's change"), `test/remote-collections-api.test.ts` ("stores
    nothing for a collection whose owner Kopje does not store, or that its owner does not attribute").
  - A new or changed item (its member and authorization) is pending and queued for a check, which accepts it only when
    the fetch under its claim found the authorization served for the collection and member and no other item of the
    member holds it verified. An authorization the member retracted by the check's completion revokes the item whatever
    the fetch found, since a Mastodon server serves a withdrawn authorization from cache for up to 30 seconds
    (`feature_authorizations_controller.rb:12`). A 4xx other than 401, 408 and 429 rejects; a transient failure retries.
    A rejected or revoked item is deleted 24 hours after its last change.
  - _Enforced (main):_ `src/domain/collection-checks.ts`; `test/remote-featured-collections.test.ts` ("revokes an item
    whose authorization its member deleted before the owner listed it, though still served", "rejects on a 4xx other
    than 401, 408 and 429, and retries those and a 5xx", "accepts only an authorization naming the item's member as its
    target, on that member's server"), `test/feature-lifecycle.test.ts` ("accepts O's item whose authorization X's item
    lists first").
  - For a remote member of a local collection: its item is added pending and its `FeatureRequest` names the item's
    request (`activity_uri`). An `Accept` or `Reject` applies only from the item's account, an `Accept`'s `result` only
    as a URL on the member's origin; a request id several items hold (only an import writes one) answers nothing. A
    received `Delete` of an authorization is never overridden by a later positive answer. An `Accept` changes only a
    pending item awaiting no check, by the deletions recorded before it; a result the member holds as another item's
    authorization changes nothing. A `Reject` ends a pending or accepted item. A `Delete` of the current authorization
    revokes the item (sending `Remove` if accepted); at the member's retraction cap the item ends revoked.
  - _Enforced (main):_ `src/domain/feature-requests.ts`; `test/federation-feature-requests.test.ts` ("decides the Accept
    by the deletions that came before it, in every order", "revokes an accepted item at the member's retraction cap,
    keeping no retraction", "reads at most two rows holding a request's id, and answers none that several rows hold"),
    `test/feature-lifecycle.test.ts` ("never accepts B, served from R's cache, at Delete(A), Delete(B) and then
    Accept(B)").
  - Agreement with the member's server at quiescence has the exceptions F1-F5 (Accepted risks). A change to these rules
    changes `test/feature-model.ts` with it.
  - For a local member of a remote collection: a `FeatureRequest` is answered only when its object is a local account
    available to every read, by exact actor id (a suspended member's is ignored, R38), its id is on its actor's origin,
    and its instrument is the actor's own collection, stored or fetched once under `COLLECTIONS_CAPS`. A fetched
    instrument applies only while no collection of that uri is stored, the owner has not retracted it (ID-7), and the
    owner holds fewer than `MAX_STORED_COLLECTIONS` (else a `Reject`). With no row, the consent rule (R45) gives an
    accepted row in a live slot (local members' rows first) and an `Accept`, else a `Reject`; an accepted row answers
    `Accept` with no new check (the row is the consent, ID-9; Mastodon re-checks, `feature_request.rb:14-18`); a revoked
    row a `Reject`. Each answer names its request and goes to the owner's personal inbox (RES-4).
  - _Enforced (main):_ `src/domain/feature-answers.ts`; `test/federation-feature-requests.test.ts` ("answers each
    request by the row's state, naming the request it answers, an accepted row with no policy check", "refuses a request
    by consent, and ignores a foreign id or an instrument not the actor's", "refuses a request whose new instrument the
    owner's held collections leave no room for"), `test/collection-sync.test.ts` ("refuses a request when local members'
    rows hold every live slot").
  - Who else sees the row follows the owner's listings (R45): an `Add` or a listing shows it; only an untruncated read
    that omits it (unless the row changed at or after the read's claim), or the owner's `Remove` of its item, hides it.
    Visibility is eventual: a lost `Add` or `Remove` stands until a read covers the item, and a truncated listing keeps
    what was last observed (`docs/mastodon-deviations.md`, "Collections"). _Enforced (main):_
    `test/collection-sync.test.ts` ("shows the row on a read that lists it, and hides it, never deletes it, on one that
    omits it", "hides nothing on a truncated listing"), `test/federation-feature-requests.test.ts` ("shows an unlisted
    row to its member alone, and to everyone once the owner lists it").
  - An owner's listing of a member's authorization that Kopje serves in no collection is answered with the member's
    `Delete` of it to that owner's personal inbox alone; one Kopje serves in another owner's collection is not answered,
    since Mastodon applies such a `Delete` to whichever collection holds it (`delete.rb:80`). The member's revoke sends
    its `Delete` LD-signed to the owner and the member's followers; a block's revocation and the answers go unsigned to
    the owner's personal inbox alone, since Mastodon applies a feature authorization's `Delete` from its HTTP signer
    (`delete.rb:6`). _Enforced (main):_ `test/federation-feature-requests.test.ts` ("sends no Delete for another owner's
    … listing an authorization served in this owner's collection", "revokes with the member's LD-signed Delete to the
    owner and the member's followers", "sends the block's Delete to the owner's personal inbox alone").
  - Against a Mastodon v4.7.5 owner, grant preservation (ID-9), no unilateral end, corrective revocation and observed
    visibility hold with the exceptions F3 (its PR 6 form), F7 and F8 (Accepted risks): `spec/collection-consent/`
    checks them in every order of its scenarios. _Enforced (main):_ `test-node/collection-consent-spec/`,
    `test/collection-consent-replay.test.ts`.
- **ID-7: replay changes nothing twice.** A repeated activity creates no second relationship, counter change,
  notification, push or outbound intent (natural keys), except the answers each copy is owed: a repeated
  `FeatureRequest` is answered again by the row's state (ID-6), and each listing of an authorization Kopje does not
  serve again with the member's `Delete` (at most one waiting for a held row, RES-4). Input that fails ID-1 or ID-6
  reserves no key and records no retraction. _Enforced (main):_ `src/domain/retractions.ts`; `test/inbox.test.ts`
  ("ID-7: replay changes nothing twice", "OPS-1").
  - A valid `Delete` or `Undo` that arrives before its target is recorded for 30 days and keeps the target from
    appearing later. So is a collection owner's `Remove` of an item Kopje does not hold, which refuses the item's later
    `Add`, and its `Remove` of a collection, held or not: nothing stores that collection again while the retraction
    lives, an instrument fetched before the `Remove` included; at the owner's cap the `Remove` answers 503 with nothing
    written. So is a member's `Delete` of a `FeatureAuthorization`, which revokes the item a later `Accept` or check
    would accept (ID-6). _Enforced (main):_ `test/inbox-collections.test.ts` ("records the Remove of an item it does not
    hold, refusing the Add processed after it"), `test/federation-feature-requests.test.ts` ("stores nothing from an
    instrument fetched before the owner's Remove of its collection", "answers a held collection's Remove 503 at the
    owner's retraction cap, leaving it stored, and deletes it on a retry").
  - A repeated `Add` or `Remove` of a post or hashtag, with or without an id, acts once. A `Flag` files one report per
    Flag id and reported account (`UNIQUE (uri, target_account_id)`, migration `0054_remote_reports`). A `Flag`,
    `Follow` or `Block` id past `ACTIVITY_ID_LIMIT` is ignored before any write; the reports column's CHECK holds it for
    dumps, while `follows.uri` and `blocks.uri` keep what a dump or the cutover holds (RES-2). Report ids are never
    reused and stay within 18 digits: migration 0054 holds the upgrade if its starting value would pass that, and
    exhaustion aborts the writer's transaction. _Enforced (main):_ `src/domain/remote-collections.ts`;
    `test/remote-collections.test.ts` ("pins and features once at a repeated Add, and changes nothing at a repeated
    Remove"), `test/inbox-flag.test.ts`, `test/inbox-follow-ids.test.ts`, `test/migrations.test.ts`.
  - A Follow has generations. A superseded, undone, refused or blocked Follow id is recorded as retracted, so no late
    Undo, Accept, Reject or replay reaches a newer generation, and no Accept or Reject is recorded twice, except that a
    held handshake or `Reject` is recorded once more per hold with its original id (one whose stored identity is not
    valid UTF-8 is never sent, VIS-30). An answer's id derives from the Follow it answers. A new generation cancels the
    unleased answers it replaces and supersedes a leased one; an `Undo` cancels those of the generation it undoes
    (NET-2).
  - A `Follow` or `Block` named by its type in an `Undo` ends the sender's edge to the named local account whatever id
    the edge carries, as Mastodon's `undo.rb`, unless the undone id has a live retraction; both ids are recorded (except
    a pair id and an id past `ACTIVITY_ID_LIMIT`), so an `Undo` with a fresh id ends the current generation (Accepted
    risks). An `Undo` of an `Accept` keeps the generation and records nothing, as Mastodon's: the `Accept` delivered
    again accepts again, and the retired `Follow` is not sent again by replay or retry (a queued copy still goes once).
  - A Move is a job keyed by its id that never moves a follow made after it. An actor's deletion is a tombstone
    (`inbound_jobs`) outside the retraction cap and TTL, honoured by every upsert and Move batch, and recorded even for
    a verified `Delete` of an actor never stored; a 410 at a stored actor's own URI starts the same deletion under
    ID-1's fence (`test/inbox-gone.test.ts`). A generation change whose retraction cannot be recorded (the per-actor
    cap) is not made: a Block, and a local reject of a request (which answers 503), change nothing then.
  - Misskey's pair-shaped Follow id (`/follows/<a>/<b>`) is never recorded as retracted, on any path including R38's
    severing, so the same pair can undo a later generation; a redelivered pair Undo or Reject after a new Follow cannot
    be told from a new one. The exception is only for a Follow: a Block id is always recorded (an untyped pair id
    matching nothing is not, Accepted risks), and a `Reject` with a pair id matches Kopje's follow whatever its uri. A
    redelivered generation id is refused only while its retraction lives; severing ends a follow even at the cap. A
    Block taking a new id records its old one first, and at the cap keeps its id, edges and deliveries.
  - _Enforced (main):_ `src/domain/inbox.ts`; `test/inbox-regressions.test.ts`, `test/inbox-verify4.test.ts` ("keeps a
    Block with a pair-shaped id undone", "changes nothing when a Block takes a new id at the retraction cap"),
    `test/follow-lifecycle.test.ts`. A change to a follow-lifecycle rule here changes `test/follow-model.ts` with it.
  - For statuses, favourites and boosts: each exists once per natural key (a status's uri; one favourite and one boost
    per account and status), and a `Delete` or `Undo` that arrives first keeps it from appearing. An `Update` replaces
    the content only if its `updated` is newer than the last accepted (`statuses.remote_version`, stored as written,
    compared unclamped). One with an equal version, or none for a never-edited status, still refreshes the poll and
    quote policy, records a changed stamp of the same quoted status, and lets the rounds verify a kept quote again
    (Mastodon's `handle_implicit_update!`); an older one, or none for an edited status, changes nothing
    (`process_status_update_service.rb:32-34`). An `Update` dated more than 5 minutes ahead of the Worker's clock (the
    replay's time on replay) is ignored and answered 202 (`docs/mastodon-deviations.md`, "Retractions and edits of
    remote statuses"); a status whose `Delete` was recorded takes no `Update`.
  - _Enforced (main):_ `src/domain/quotes.ts`; `test/inbox-statuses.test.ts` ("ID-7: duplicate and reordered Create and
    Delete", "ignores an Update that is not newer"), `test/inbox-statuses-edge.test.ts` ("ID-7: the Update watermark",
    "leaves nothing for every order of Create, Update and Delete", "ID-7: an Update that names no version, of an edited
    status").
  - A status Kopje fetches again (search, `/authorize_interaction`, a signed-in poll read, a pin sync, a replies walk)
    and stores under the document's id is applied as its author's `Update` under these rules, as Mastodon's
    `FetchRemoteStatusService`, and one not stored as its `Create`, taken only from its `id` (ID-2); a pin sync applies
    only its account's own statuses (Mastodon's `expected_actor_uri`). A 404 or 410 to a search's or interaction's fetch
    removes nothing; a failed fetch answers a stored status only after a 401, 403 or 404 and a stored account only after
    a 5xx or no answer (`resolve_url_service.rb:38-63`), and the interaction page never a stored status. _Enforced
    (main):_ `src/domain/remote-statuses.ts`; `test/search-refetch.test.ts`, `test/search-fallback.test.ts`,
    `test/interaction.test.ts` ("applies a newer version of a stored status it finds again", "finds nothing for a stored
    status whose fetch answers 410, and keeps it", "shows no stored status after a failed fetch").
  - A 404 at a status's own URI, with no redirect, to a pin sync's fetch or a replies walk's fetch of a node other than
    its root (Mastodon hands the root to `FetchReplyWorker`) removes the status stored there when the fetch completes,
    if it is then a public or unlisted remote original not withdrawn, whoever its author
    (`fetch_remote_status_service.rb:86-98`). The removal records no retraction or deleted object and forwards nothing,
    as Mastodon's `RemoveStatusService` keeps no tombstone, so a later `Create` stores the uri again; a hidden reply
    leaves its parent's `replies_count` at once. A 410, a 404 after a redirect, and a private status's 404 remove
    nothing.
  - _Enforced (main):_ `src/domain/remote-removal.ts`, `src/federation/actor-gone.ts`; `test/remote-collections.test.ts`
    ("a sync's fetch of every listed status"), `test/reply-walk-refetch.test.ts`, `test/status-delete.test.ts` ("a pin
    sync's 404 of a stored reply counts it off its parent at once", "a walk applies its root's edit, and its root's 404
    removes nothing").
  - An accepted poll `Update` records the Store's time as the poll's last fetch (`polls.fetched_at`); a refused or
    removed poll and a `Create` record none. A poll read's refresh applies only while the poll's revision is the one its
    reservation took; every write moves it (the `polls_revision` trigger), so a refresh never overwrites a vote, an
    `Update` or a newer reservation. _Enforced (main):_ `test/polls-federation.test.ts` ("marks the poll fetched on an
    accepted Update, not on a Create or a refused one"), `test/poll-refresh.test.ts` ("keeps what commits during the
    fetch", "only the reservation's own refresh applies", "revisions from the maximum").
  - A stored status is also found by an object's `atomUri` when no status has its id (an http(s) URI within
    `STATUS_URI_LIMIT`): a `Create` or `Update` whose id or `atomUri` was retracted or deleted is not applied, an
    `Update` found so edits under these rules, and a `Delete` or `Undo` found so records both ids as the actor's
    retractions, both or neither within the cap; such a `Delete` records the stored uri as deleted for every actor and
    the object's id only as the actor's retraction. _Enforced (main):_ `src/federation/remote-status.ts`;
    `test/inbox-atom-uri.test.ts`.
  - A `Delete` of an unknown object of the actor's origin is recorded for that actor only; that of a stored status or
    boost is also recorded for every actor, so nobody creates or updates the uri again, bounded by the author's cap
    since it is written only with the author's own retraction. The wildcard expires when the last `Delete` that found
    the stored row set; a later redelivery renews only the author's own retraction, so another actor of the origin
    cannot prolong it. _Enforced (main):_ `test/inbox-statuses-edge.test.ts` ("ID-6, ID-7: a deleted status is not
    created again by anyone").
  - A change whose retraction cannot be recorded (the per-actor cap) is not made: the `Delete` of a stored status or
    boost, and an `Undo` of a `Like` or `Announce`, answer 503 and roll back the whole receive, its actor refresh
    included; a `Delete` of an unknown object at the cap answers 202 unrecorded, and an untyped `Undo` matching nothing
    stored answers 503. _Enforced (main):_ `test/inbox-statuses-edge.test.ts` ("ID-7: retractions at the per-actor cap",
    "ID-7: a retryable refusal commits nothing"), `test/inbox-reactions.test.ts` ("Undos at the retraction cap").
  - A remote favourite exists while it tracks the id of a `Like` whose `Undo` has not arrived (`favourite_likes`,
    migration `0052_favourite_likes`), since a server that replaces a reaction undoes the old `Like` and sends a new one
    in any order: an `Undo` removes and records only its own id. A `Like` id is tracked once in the instance (unique,
    imports too; another actor's `Like` under it is ignored), and one past `ACTIVITY_ID_LIMIT` is not stored. A
    favourite with an id of its own goes only by an `Undo` of one of its ids; an `Undo` by object removes only an
    id-less (converted) one. A favourite from before that migration keeps its `Like` id in `favourites.uri` as an
    outstanding id, cleared only by its own `Undo`. _Enforced (main):_ `test/inbox-statuses-edge.test.ts` ("removes only
    its own id"), `test/inbox-reactions.test.ts` ("Like ids are unique instance-wide, and bounded", "a legacy favourite
    of a local status").
  - An `Undo` of a `Like` that matches no stored favourite and names anything but a local original records nothing
    (Mastodon's `undo_like`), so Undos of reactions to other servers' notes spend no tombstone. A favourite tracks at
    most `MAX_TRACKED_LIKES` ids (a trigger holds it for imports); at the cap a further `Like` answers 503, except that
    the earliest id the Store received `LIKE_RETIRE_AFTER_MS` before, by its own clock, is retired and recorded as
    retracted, beyond Mastodon's and Misskey's retry windows. Accepted limits: old data with one id on several of an
    actor's favourites has only one ended by its `Undo`, and a retained id whose `Undo` was lost keeps a slot. _Enforced
    (main):_ `test/inbox-reactions.test.ts` ("is retired by the Store’s clock", "records no tombstone, unless a stored
    favourite needs it removed").
  - A local boost of a status deleted during its author's purge is withdrawn once: `statuses.withdrawn` records that its
    Undo was recorded, by whichever job, until the boost is deleted, and both jobs wait for the intent's staging first.
    A local unboost sets the same marker in one compare-and-set: a second finds nothing and writes nothing, and an
    unreblog, unfavourite or unbookmark by a withdrawn boost's id answers 404 before its original is read, so a retry
    cannot reach a newer boost (a new boost is a new kept key, `statuses_account_reblogs_kept`, migration 0075). The
    original's removal continues the withdrawn boost's `Undo`. _Enforced (main):_ `test/unboost.test.ts`,
    `test/inbox-statuses-edge.test.ts` ("withdraws a local boost once", "after its deliveries are done").
  - While an original's removal runs (its hide has marked `statuses.withdrawn`, by a local `DELETE`, a remote `Delete`
    or a 404 removal, or its author's purge started; `src/domain/audience.ts`), its local boosters cannot undo their
    boosts: an unreblog or a `DELETE` of a boost of it answers 404 before any write, as Mastodon's unreblog of a
    discarded status, so the removal's own `Undo` is the only one. _Enforced (main):_
    `test/remote-delete-cleanup.test.ts`, `test/status-delete.test.ts`. A change to a status `Create`, `Update` or
    `Delete` rule here changes `test/status-delete-model.ts` with it.
  - A proven `Delete` of a status delivered again records no second forward (VIS-3): the job's key, read before the
    proof is asked for, fences it. _Enforced (main):_ `test/forward-delete.test.ts` ("mid-job ask for no proof", "two
    proven requests held at their proof record one set", "asks for the proof once for a quote-only original").
- **ID-8: only ActivityStreams media types become objects.** A fetched document is used as an actor, key or object only
  if served as `application/activity+json` or `application/ld+json` with the ActivityStreams profile, as Mastodon
  requires, and only if its root is a JSON object (JSON-LD would fetch a string root through the context loader). Other
  JSON (an uploaded file, for example) and a combined or malformed Content-Type are refused. JSON-LD contexts never
  yield an object. Signed-document cache entries live under a versioned namespace (`SIGNED_DOCUMENT_PREFIX`), bumped
  whenever this policy or the reading of an actor's keys (ID-1) is tightened. _Enforced (main):_
  `src/federation/loader.ts`, `src/platform/media-type.ts`, `src/federation/federation.ts`; `test/loader.test.ts`,
  `test/media-type.test.ts`, `test/document-root.test.ts`, `test/signed-fetch.test.ts` ("plain JSON-LD on the context
  loader only", "ignores signed documents cached under").
- **ID-9: a local member's grant in a remote collection ends only with evidence.** A local member's accepted row in a
  remote collection, the consent its `Accept` granted, is deleted, by any path an import or a later release adds too,
  only on evidence that the grant ended: the member's revoke or block (including one a `Move` carries to the owner), the
  owner's deletion, the owner's `Remove` of the collection, the reset of an unpublished import, or the member's or
  owner's account row gone. So an `Accept` the owner processes late, by any amount, finds the row it answers.
  - An omission is no evidence: a read that does not list the row hides it (ID-6); a read that does not list the
    collection keeps it whole while it holds a local member's row in any state; the owner's `Remove` of the row's item
    hides it, since Mastodon applies an `Accept` to the item of that exact request whatever it listed
    (`activity.rb:163`). Capacity evicts no local member's accepted row: a live slot never takes one, and the stored
    bound evicts only the oldest retired row (F8).
  - Migration `0118_feature_grant_guard`'s triggers refuse a delete of such a row, or of the collection holding one,
    without that evidence: the row's state, the owner's `deleted_at`, or a `kopje_state` mark that the `Remove`'s delete
    or a reset step writes and removes inside its own transaction. Each probe names its index, so stale statistics do
    not widen it (RES-7).
  - _Enforced (main):_ migration `0118_feature_grant_guard`, `src/domain/remote-featured-collections.ts`,
    `src/domain/collections.ts`, `src/platform/store-admin.ts`; `test/feature-grant-guard.test.ts` ("refuses a delete of
    a local member's accepted row in a remote collection with no evidence", "refuses a delete of the collection holding
    it, whose cascade the item trigger cannot see", "lets the rows and the collection go under an import reset's mark",
    "reads as many rows at each delete with 1,000 unrelated local members joined after the statistics as with 25"),
    `test/ops-reset-bound.test.ts` ("deletes a local member's accepted row in a remote collection across repeated calls,
    leaving no mark").
  - _Enforced (main):_ `test/collection-sync.test.ts` ("keeps a collection holding a local member's row that a complete
    read omits, until the cleanup of the row"), `test/federation-feature-requests.test.ts` ("deletes a held collection
    on its Remove whatever its stored creation time, leaving no mark", "ends alice's membership of the Move target's
    collection when the Move carries her block to it"), `test/collection-consent-replay.test.ts`.

### Visibility (VIS)

Content authorization (may this viewer see this status at all) is separate from filtering (does this viewer want it in a
list). VIS-1 to VIS-4 are authorization; VIS-5 is filtering.

- **VIS-1: one rule decides who may see a status**, Mastodon's `StatusPolicy#show?`: the statuses of an unavailable
  author (a suspended local account, or a remote account whose purge has started) are seen by nobody; nor is a withdrawn
  status (`statuses.withdrawn`: its removal runs, or, for an identity past its stored bound, skipped), its author
  included; the author sees all else of their own; an author who blocks the viewer hides everything from them; `public`
  and `unlisted` are seen by everyone else; `private` by accepted followers and the mentioned (silent included);
  `direct` and `limited` by the mentioned only. Every read path uses the one SQL rule of the policy module
  (`docs/visibility.md`). _Enforced (main):_ `src/domain/audience.ts`; `test/audience.test.ts`,
  `test/visibility.test.ts`, `test-node/policy-boundary.test.ts`.
  - A remote account is unavailable from the first transaction of its purge (`accounts.deleted_at`), and a remote status
    its author deletes is hidden in the `Delete`'s own transaction, before any batch removes a mention, so no read and
    no new local boost sees either from then on. _Enforced (main):_ `test/inbox-regressions.test.ts` ("shows nothing of
    the actor from the Delete on"), `test/forward-delete.test.ts` ("hides an imported status with 500 mentions at
    once").
  - _Enforced (main)_ for search: `src/domain/search.ts`; `test/search.test.ts` ("never returns a status the viewer may
    not see", "drops a boosted status that became inaccessible", "returns only the account's statuses the viewer
    interacted with while it is not indexable", "adds the account's public statuses while it is indexable, and no other
    status the viewer may see"), `test/search-edge.test.ts`. Hashtag search is recent autocomplete over the viewer's own
    library windows and the newest public statuses: a tag outside them is not found. The windows keep its reads bounded
    (RES-7; `HASHTAG_LIBRARY_LIMIT` and `HASHTAG_PUBLIC_WINDOW` in `src/domain/search.ts`). _Gap:_ a saved status that
    later became hidden still takes a slot of the viewer's window, which reveals that something changed, not what.
  - Media URLs appear only in statuses that pass the rule (see the capability URL accepted risk); the object endpoint
    serves only what VIS-4 allows. The public pages apply the rule with no viewer, and oEmbed (`GET /api/oembed`) and
    the embed page take the status page's read. _Enforced (main):_ `src/domain/web-pages/profile.ts`,
    `src/domain/web-pages/status.ts`; `test/web-pages.test.ts`, `test/oembed.test.ts`.
- **VIS-2: limited stays limited.** A direct status with silent recipients (Misskey `specified`) is `limited`: shown
  only to its addressed recipients, presented as `private` by the API, never widened by an edit. _Enforced (main):_
  `src/domain/audience.ts`; `test/audience.test.ts` ("reads Misskey specified").
  - _Enforced (main)_ for inbound statuses: addressing counts the owner of the personal inbox a status came to, by a
    `Create` or by an `Update` that finds it only by `atomUri` (Mastodon's `postprocess_audience_and_deliver`), and an
    edit never changes the visibility or adds a recipient to a private, direct or limited status.
    `test/inbox-statuses.test.ts` ("VIS-2: a Misskey specified note is limited", "never widens a private audience"),
    `test/inbox-atom-uri.test.ts`.
  - Outbound, each silent recipient gets its own copy at its personal inbox naming only itself in `to` (no Mention),
    because Misskey derives `visibleUsers` from `to` and `cc` only; the copy everyone else gets never names a silent
    recipient. A recipient with no personal inbox gets nothing, never a copy at a shared inbox: the copy is kept as
    `gave_up` `no personal inbox` for the operator and logged without identifiers. A personal copy never replaces the
    neutral copy for an inbox. The exception is the signed `Delete` of a public or unlisted status (VIS-3), sent byte
    for byte to every target since it names no recipient (`to` is Public alone); such an inbox may get the same bytes
    more than once.
  - _Enforced (main):_ `src/domain/deliveries.ts`; `test/delivery-regressions.test.ts` ("sends each silent recipient a
    copy addressed to them alone", "never names a silent recipient in the copy for the followers"),
    `test/delivery-verify.test.ts` ("sends nothing to a silent recipient without a personal inbox"),
    `test/signed-delete.test.ts` ("sends the stored bytes to every target, a silent recipient's own copy included").
  - A limited status is never sent by reference after a 413 (NET-2): an inbox that refuses it inline as too large gets
    nothing. _Enforced (main):_ `test/delivery-reference.test.ts` ("R5: gives a … post up with 413").
- **VIS-3: changes reach only the original audience.** `Update` and `Delete` are addressed to the audience the status
  already had; `Delete` carries a `Tombstone`, not the content. A change to a host marked unavailable is given up unsent
  (RES-5), as Mastodon skips it, and the operator may retry it later. _Enforced (main):_ `src/domain/activities.ts`;
  `test/statuses.test.ts` ("records Create, Update and Delete for the original audience only").
  - The `Delete` of a local public or unlisted original is LD-signed with its author's key (RsaSignature2017,
    `#main-key`; Mastodon's `always_sign` with `Status#sign?`) and addressed as Mastodon's `DeleteSerializer`, `to`
    Public alone, so a booster or quoter may forward it with the author's proof. The Store records it only if it is
    exactly the activity the Store builds from its own snapshot. A token that expires while it is signed records
    nothing. It is recorded immutable and sent byte for byte; its targets come from the status's addressing, never from
    the signed body.
  - Staging reads that stored addressing only on an immutable intent and only within its validator's bounds (Public, the
    signer's followers, or a non-silent mention's stored actor id, at most 202 entries); anything else places every
    addressed account by a personal copy, which never reaches anyone VIS-2 keeps out. Copies are placed by account id,
    never by a decoded uri.
  - When the `Delete` cannot be signed for a reason that may pass (no key, signing throws), the DELETE answers 503 and
    writes nothing, so a later DELETE can still send a proven `Delete`. A private, direct or limited status's `Delete`
    is never signed (a proof would make a portable record of its addressees), nor is a boost's `Undo`. An imported
    status whose uri or author id can never be signed is deleted with an unsigned `Delete`, logged as
    `kopje.delivery.delete_unsigned` (a 503 would leave it undeletable); one recorded unsigned by an earlier release
    stays unsigned. _Enforced (main):_ `src/domain/statuses.ts`, `src/domain/deliveries.ts`, `src/mastodon/statuses.ts`;
    `test/signed-delete.test.ts`.
  - For delivery: a `Delete` or `Undo` also reaches every inbox that received the object or may still receive it
    (receipts, and the rows and unexpanded targets of earlier activities about it, leased ones included), and no other.
    A local original's `DELETE` records its `Delete` over a snapshot taken before the hide (visibility, the first
    `MAX_DELETE_NAMED` named mentions); it reaches every mention and, for a public or unlisted status, its remote
    boosters, accepted quoters, parent's remote author and poll voters, and each local boost's targets get its
    `Undo(Announce)`. No producer records content about a withdrawn status, and in each lane earlier content goes before
    the `Delete`.
  - _Enforced (main):_ `src/domain/deliveries.ts`; `test/local-delete.test.ts`, `test/deliveries.test.ts` ("VIS-3,
    VIS-7: a silent recipient", "VIS-3: a Delete reaches the inboxes that received the status"),
    `test/delivery-regressions.test.ts` ("sends a Delete to inboxes whose Create is still leased", "retires the receipts
    of local boosts"), `test/delivery-verify.test.ts` ("boosts that cascade with their original", "retraction targets in
    every state").
  - _Gap (accepted):_ a reach row removed before the staging reads it (a booster's `Undo`, a quote's retirement, a
    purge) leaves its inbox without the `Delete` when nothing else names it; Mastodon's `RemovalWorker` has a narrower
    race (`status_reach_finder.rb:70`). A server that only fetched the status is never reached, and an imported status
    whose uri or author id is past its stored bound records no `Delete`. _Gap:_ a claim that drops an exposed row
    through the send-time refusals loses that inbox's evidence.
  - Receipts belong to their status, and none is written once it is gone or a retraction is pending (except while a
    retraction is still staging over a purge). An edit goes as an `Update` only to servers that have the object (a
    receipt or a `Create` in flight); any other gets a `Create` of the current version, which replaces a waiting
    `Create` or `Update`. An `Update` supersedes only earlier `Update`s. Misskey ignores `Update` of a Note, so edits do
    not reach Misskey users. _Enforced (main):_ `test/delivery-verify.test.ts` ("a destination that never received the
    Create").
  - A local unboost records its `Undo` with no targets and hides the boost; the `Undo` reaches its receipts, earlier
    activities' targets and the booster's followers at staging. _Gap (accepted):_ a follower who unfollows or changes
    inbox before the staging and has no delivery evidence misses the `Undo`, as does a server that learned of the boost
    only from the outbox. _Enforced (main):_ `test/unboost.test.ts`.
  - A remote author's proven `Delete` (ID-1) of its own public or unlisted original, sent by its server or relayed, is
    forwarded as received (a relayed one in a `fedifyBoth*` profile less its `signature`, which its proof does not cover
    and the relaying server could have altered; the author's own keeps it; `src/federation/author-proof.ts`) by each
    local account holding a kept boost of it that is not direct or limited, or a local quote of it whose quoting status
    is not withdrawn (`quotes.withdrawn`, migration `0091_live_local_quotes`). The body is at most `FORWARD_BODY_MAX`
    bytes with no number JSON cannot carry; one immutable intent per owner, at most `MAX_FORWARD_OWNERS` owners
    (boosters first, then the owners of the first `MAX_FORWARD_QUOTES` quoting statuses: a policy cap), signed by the
    owner in its own lanes (NET-2), recorded in the `Delete`'s first transaction.
  - The forward's targets are taken before any evidence of the share is deleted. It reaches each share's receipts and
    earlier activities' rows and targets and, for a share that resolves, the owner's followers by shared inbox; a direct
    or limited quote reaches only the inboxes its `Create` was delivered to, so no server that never received such a
    quote learns of it. In each lane the `Announce` or `Create` goes before the forward and the forward before the
    boost's `Undo`. A forward is superseded by nothing and supersedes nothing. Its shared-inbox fallback (NET-2) moves a
    row only when the row names exactly one recipient with a personal inbox on that origin; otherwise it gives up
    visibly.
  - _Gap (accepted):_ a server that has the boost or quote only from the outbox or a fetch is not reached, nor are a
    quoting status's poll voters; an inbox whose `Create` of a direct or limited quote is still in flight at staging is
    not reached. _Enforced (main):_ `src/domain/inbox.ts`, `src/domain/audience.ts`, `src/domain/deliveries.ts`;
    `test/forward-delete.test.ts` ("one intent by the booster", "stages every forward before its boost is withdrawn",
    "moves a row in place only for one recipient", "forwards nothing through a converted limited boost", "forwards
    through a local quote in every state", "a direct quote's forward reaches its receipts and no follower inbox", "sends
    nothing to an inbox of a Create that gave up, is in flight or is unexpanded", "the barriers before a quote's
    evidence goes"), `test/migrations.test.ts` ("0091_live_local_quotes").
  - A profile change (images, descriptions and fields included) records an actor `Update` to Public for the followers
    only when the published document changed; it replaces waiting actor Updates and never becomes a Create. A suspended
    actor sends none. Publishing a cutover records it for each profile whose images the conversion changed (OPS-8).
    _Enforced (main):_ `src/domain/actor-update.ts`, `src/domain/deliveries.ts`; `test/actor-update.test.ts`.
- **VIS-4: the object endpoint serves public and unlisted local statuses only.** `/ap/o/:uuid` and status documents
  answer for local `public` and `unlisted` statuses, as Mastodon does for an unauthenticated fetch; `private`, `direct`,
  `limited`, remote objects, boosts (not served yet, until a peer needs one; Mastodon serves them) and statuses of
  suspended accounts answer 404, signed or not. The Note is the outbound `Create`'s presenter's, and the outbox lists
  the same statuses and boosts of public or unlisted originals. _Enforced (main):_ `src/domain/local-notes.ts`,
  `src/federation/federation.ts`; `test/object-endpoint.test.ts`.
  - A Note sent by reference after an inbox's 413 (NET-2) is fetched here, so this rule and VIS-30 decide what the
    receiver gets when it fetches: a status deleted or made unavailable by then answers 404. Legacy aliases the cutover
    kept answer by the same rule (DATA-15). _Enforced (main):_ `test/delivery-reference.test.ts` ("sends the reference
    of a status deleted meanwhile", "as the Note the inline Create carried").
  - The permalink `/@user/:id` shows the same set as HTML and answers every other case with the same 404 page; with an
    ActivityPub `Accept` it serves the Note. A profile page lists only the account's public and unlisted statuses.
    _Enforced (main):_ `src/domain/web-pages/`; `test/web-pages.test.ts` ("answers the same 404 for private, direct,
    limited, boosts, remote, another author and nothing", "hides the statuses of a suspended account").
  - For public pages: every page reads as an anonymous viewer whatever session the browser holds (its Store call carries
    no credential and its routes read no cookie). A hidden parent, ancestor, reply, boost, quote or tagged post leaves
    no id, URL or text in the page, and every hidden or unknown path of a page's shape answers the same 404 bytes,
    `noindex` decided by the path alone (`docs/web-pages.md`, "Robots"). Each list pages both ways by the ids of its
    read's candidates, the API's own cursor, or a boundary derived from the request alone (`docs/visibility.md`, "Read
    bounds"), so a status hidden by its visibility never supplies a cursor; a pager may move on by the id of an
    unavailable row, as the API's `Link` header does (RES-7), showing nothing else of it.
  - _Enforced (main):_ `src/app/public-pages.tsx`; `test-node/web-pages-boundary.test.ts` ("keeps the page reads
    anonymous and the web layer off the Store"), `test/web-read-seam.test.ts` ("serves the same page with and without a
    session", "links only the parents an anonymous viewer may see", "answers the same 404 bytes for every hidden or
    unknown page"), `test/policy-endpoints.test.ts`.
  - What each page lists: the profile's tabs (posts with boosts both visible (VIS-6) and pins; posts and replies; media;
    tagged); `/tags/:name`, the hashtag's local public statuses by the anonymous hashtag timeline's rule; the follow
    lists (VIS-8); the Featured tab, featured hashtags and the endorsements R28 lists (VIS-19); a local collection's
    page as R45 shows it anonymously (VIS-33), a remote or unknown one 404 and a suspended owner's 410; a status page's
    visible ancestors among the 40 nearest and its public or unlisted direct replies; and its boosts, favourites and
    accepted public or unlisted quotes as the API lists them anonymously (VIS-6, VIS-27, VIS-28).
  - _Enforced (main):_ `src/domain/web-pages/collection.ts`; `test/web-collection-page.test.ts`,
    `test/web-profile-tabs.test.ts` ("walks every tab to both ends, each in the order seeded, past hidden ranges longer
    than a window"), `test/web-tag-page.test.ts` ("shows nothing of a hashtag whose posts are all hidden"),
    `test/web-thread.test.ts` ("shows the visible among the 40 nearest, and each one’s page goes on up", "leaves out a
    hidden parent, and links nothing of it"), `test/web-interaction-tabs.test.ts` ("leave out a withdrawn boost, as the
    API does"), `test/web-follow-lists.test.ts` ("walk both lists to both ends in follow order, past runs of left-out
    members longer than two windows"), `test/web-featured-page.test.ts` ("walk to both ends in account id order, past
    runs of left-out accounts longer than two windows").
  - `/authorize_interaction` shows a remote account only while it is available, and a status only when an anonymous
    viewer may see it, whatever the instance actor was answered. A post's quote (R35) nests the quoted post only for an
    accepted quote of a post the viewer may see by itself, else shows only its state. A status page's edit history shows
    the versions of the status the page shows (VIS-11), each sanitized at the sink (HTML-1), within the page budget
    (`docs/response-inventory.md`); the embed shows none.
  - _Enforced (main):_ `src/domain/interaction.ts`, `src/web/view/post.ts`, `src/web/view/history.ts`;
    `test/interaction.test.ts` ("shows a status only when an anonymous viewer may see it"),
    `test/web-status-content.test.ts` ("never shows a post the anonymous viewer may not see, on the status page, the
    profile or the embed"), `test/web-edit-history.test.ts` ("shows the versions only of a status an anonymous viewer
    may see, and nothing of any other", "shows no history on the embed, and reads none for it"),
    `test/web-page-maxima.test.ts` ("the edit history at the maxima").
  - Private, direct and limited posts stay in clients, since a page reads with no viewer. Home, notifications, compose,
    personal lists and the federated timeline stay in clients too, outside the public pages' scope
    ([web-pages.md](web-pages.md)). No page browses remote accounts or posts; remote items link to their origin.
- **VIS-5: lists also apply the viewer's filters**, Mastodon's `StatusFilter`. Feeds, context, notifications, bookmarks,
  favourites, `favourited_by` and `reblogged_by` drop authors the viewer blocks, mutes or domain-blocks; a single status
  by id is not filtered. A mute counts only until it expires (VIS-14), and home also drops a status or boosted original
  that mentions an account the viewer blocks or mutes (`FeedManager#filter_from_home`). _Enforced (main):_
  `src/domain/audience.ts`; `test/audience.test.ts`, `test/visibility.test.ts` ("blocked and muted accounts stay out of
  lists").
  - _Enforced (main):_ a domain block matches an account by its stored domain and by its actor id's host, normalized
    (lowercase, no port, no trailing dots), everywhere a domain block applies (lists, notifications, relationships,
    inbound Follows and Moves, account search and resolution), so an account confirmed under another WebFinger domain
    cannot escape a block of the server it lives on. `test/inbox-canonical-address.test.ts` ("applies a block of the
    actor’s host on every path", "never lets a third-party alias replace a confirmed domain or evade a block on it").
  - Account search finds an account that is available and not on a domain the viewer blocks, leaving out a moved one
    unless the query is its exact address. Search resolution answers an account the viewer may find, and a status by the
    single-status rule (VIS-1, as Mastodon's `ResolveURLService` authorizes `show?`) unless the viewer blocks its
    author's domain; a URL of this instance is found with nothing fetched. _Enforced (main):_ `src/domain/accounts.ts`,
    `src/domain/remote-statuses.ts`; `test/inbox-statuses.test.ts` ("answers a status by the single-status rule"),
    `test/search-local-urls.test.ts` ("answers only what the viewer may see"), `test/policy-endpoints.test.ts`.
- **VIS-6: a wrapper reveals nothing its target hides.** A boost is visible only if its original is; boosting is limited
  to `public` and `unlisted` statuses and one's own `private` ones (`StatusPolicy#reblog?`). A quote embeds its quoted
  status only as VIS-27 allows. _Enforced (main):_ `src/domain/audience.ts`; `test/visibility.test.ts` ("a boost of an
  original the viewer may not see is hidden with it"), `test/statuses.test.ts` ("refuses to boost direct and others’
  private statuses").
  - A profile's posts tab shows a boost only while an anonymous viewer may see the boost and its original (VIS-4).
    _Enforced (main):_ `src/domain/web-pages/profile.ts`; `test/web-profile-tabs.test.ts`, `test/web-read-seam.test.ts`
    ("stubs a boost by its original, local or remote").
  - For inbound boosts: an `Announce` is stored only for an original that is public, unlisted or the booster's own,
    decided before anything is stored, so a boost of a private, direct, limited or unfetchable object stores nothing; a
    stale author is refreshed first, a gone one refuses the original, and an embedded copy of someone else's object is
    fetched, never trusted. A boost of an unlisted original stays out of the public timelines. The boost's `to` and `cc`
    accounts are its silent recipients, so the audience rule decides who sees the wrapper, and a reblog notification is
    shown only while its recipient may see the boost and the original.
  - _Enforced (main):_ `test/inbox-statuses.test.ts` ("VIS-6: a boost of an unlisted object stays out of the public
    timelines"), `test/inbox-stale-authors.test.ts` ("VIS-6: a private original by a stale author stores no status or
    boost; the author is refreshed"), `test/inbox-statuses-edge.test.ts` ("notifies a local author of a private boost
    only if they may see the boost", "hides an already written notification once its recipient may no longer see the
    boost").
- **VIS-7: silent recipients see, but are not mentioned.** A silent mention grants VIS-1 access only. It never appears
  in `mentions` and never produces a mention notification. _Enforced (main):_ `src/domain/status-presenter.ts`,
  `src/domain/notifications.ts`; `test/visibility.test.ts` ("none for a silent recipient").
- **VIS-8: a pending follow grants nothing.** A follow of a locked local account or of any remote account starts
  `pending`; only `accepted` follows count, appear in follower lists, or grant `private` access. _Enforced (main):_
  `src/domain/account-actions.ts`; `test/accounts.test.ts` ("requests a locked or remote account", "lists following
  without pending requests").
  - The followers and following lists (Mastodon 4.5's `FollowerAccountsController`) list nothing when the account is
    suspended, or, to anyone but the account, when it hides its network (`hide_collections`) or blocks the viewer; other
    viewers do not see accounts they block, mute or are blocked by. The public pages read the same lists anonymously,
    leave out unavailable members, and show only counts for an account hiding its network. The ActivityPub collections
    of a suspended actor answer 404, and of one hiding its network show `totalItems` only and answer a page with 403.
  - _Enforced (main):_ `src/domain/audience.ts`, `src/domain/accounts.ts`, `src/domain/actors.ts`,
    `src/domain/web-pages/follows.ts`; `test/accounts.test.ts` ("follower lists for the viewer (R13)"),
    `test/federation.test.ts` ("shows only the size of the collections of an actor that hides its network"),
    `test/web-follow-lists.test.ts` ("is set from the settings page, with its anti-forgery token, and then the lists
    show only their counts"), `test/policy-oracle.test.ts`, `test/policy-endpoints.test.ts`.
  - Familiar followers read accepted follows on both sides only, leave out suspended accounts and those the viewer
    filters out (VIS-5, VIS-14, VIS-15), show no follow the lists would not show, show nothing of an account hiding its
    network, even to itself, and leave out a follower hiding its own (Mastodon's `FamiliarFollowersPresenter`).
    _Enforced (main):_ `test/account-reads.test.ts` ("counts accepted follows only (VIS-8)", "leaves out accounts the
    viewer blocks or mutes", "shows no more than the followers and following lists show", "shows no followers of an
    account that hides its network").
  - A remote account's hiding is learned as Mastodon's ProcessAccountService learns it (a collection with no first
    page); one not learned yet hides nothing, and a collection unreadable for now, or past `NETWORK_CAPS` (RES-6),
    hides. _Enforced (main):_ `src/federation/collections.ts`; `test/remote-collections.test.ts`.
  - Suggestions count only accepted edges readable under R13 and R12 (R39); the accepted inference is in
    `docs/visibility.md` ("Suggestions"). _Enforced (main):_ `src/domain/suggestions.ts`; `test/suggestions.test.ts`,
    `test/policy-endpoints.test.ts`.
- **VIS-9: only the followed side accepts.** A pending follow of a local account becomes `accepted` only by that
  account's own authorize call or the unlock job its own unlocking starts; a pending remote follow only by an `Accept`
  that passes ID-6, matched first by the `follows.uri` of Kopje's Follow. A remote requester gets the Accept or Reject
  at its shared inbox, or its personal one without one. _Enforced (main):_ `src/domain/account-actions.ts`;
  `test/inbox.test.ts` ("Accept: only the target of our Follow accepts it"), `test/inbox-regressions.test.ts` ("with
  outbound delivery").
- **VIS-10: a notification is emitted once.** It is written only if the recipient is local and may see the status, and
  only when new under its natural key; a repeat inserts nothing (`update` replaces the previous one), and its push is
  sent only for a newly inserted row. _Enforced (main):_ `src/domain/notifications.ts`; `test/statuses.test.ts` ("a
  retry has no second side effect"), `test/timelines.test.ts` ("notifies followers who asked to be notified, once"),
  `test/follow-answers.test.ts` ("authorizing a request through the API notifies the new follower"),
  `test/push-send.test.ts` ("pushes every notification type Kopje emits, once each (VIS-10)").
  - As Mastodon's update fan-out (`fan_out_on_write_service.rb:62-75`), a `quote` or `mention` notification its
    recipient dismissed is written and pushed again at the author's next significant edit and at a quote state change
    Mastodon broadcasts (`quotes.broadcast`); a kept one is a repeat. A remote favourite notifies when created and its
    notification goes with it: a further tracked `Like` notifies nothing, and an `Undo` then the next reaction's `Like`
    notifies again. _Enforced (main):_ `src/domain/update-fan-out.ts`, `src/domain/quotes.ts`;
    `test/inbox-reactions.test.ts` ("VIS-10: the favourite notification follows the aggregate"),
    `test/edit-fan-out.test.ts` ("…but not a kept one: the same row, no new push", "a local quote's stamp Delete fans
    out its status once; a repeated Delete none", "an approval Update notifies when the round accepts the quote, not
    before").
- **VIS-11: earlier versions keep the original audience.** Edit history and earlier versions are visible only to the
  status's original audience, and an edit of a non-public status never widens that audience (a recipient added by an
  edit does not see earlier versions). This differs from Mastodon on purpose. _Enforced (main):_
  `src/domain/statuses.ts`; `test/statuses.test.ts` ("a mention added by editing a direct status adds no recipient").
- **VIS-12: metadata reveals no hidden status.** Presenter fields never disclose a status the viewer may not see:
  `last_status_at` ignores `direct` and `limited` statuses; `reblogged_by` lists only `public` and `unlisted` boosts and
  both interactor lists only accounts the viewer may see; a write response applies VIS-1 to every status it embeds;
  `source` appears only on the viewer's own status. As in Mastodon, `in_reply_to_id` and `in_reply_to_account_id` are
  shown even when the parent is hidden (the object's `inReplyTo` reaches every recipient); the parent stays behind
  VIS-1. Aggregate counters are excepted (accepted risks), as is a replies refresh's `result_count`, as Mastodon's.
  _Enforced (main):_ `src/domain/status-presenter.ts`, `src/domain/statuses.ts`, `src/domain/account-columns.ts`;
  `test/statuses.test.ts` ("review regressions"), `test/async-refreshes.test.ts` ("starts for a signed-in reader and is
  named, while it runs, to any reader").
  - A tag's `history` is an anonymous public aggregate of public originals of available accounts (as Mastodon's
    `Trends::Tags`), the same for every viewer, so it counts nothing the caller may not see. The lists count a raw
    window of the newest public entries (`LISTED_HISTORY_ROWS`, `TREND_HISTORY_ROWS`) before the rule: other rows may
    make a list undercount, never count what is hidden. _Enforced (main):_ `src/domain/tags.ts`; `test/tags.test.ts`
    ("leaves out the statuses of a suspended account", "keeps the public history whatever hidden statuses the window
    holds", "counts public statuses only"), `test/tag-history.test.ts`.
  - The trends (R41) count only public originals of available accounts (and, for links, their public boosts by available
    boosters, MD-5), through public-only indexes (`status_cards_public_link`, `statuses_public_boosts`) with
    `visibility = 'public'` and `reblog_of_id IS NULL` checked live, so unlisted, private, direct and limited activity
    changes no score, history or card. `status_cards.public` is 1 only on an attached card with a final URL whose status
    is public (migration `0071_link_trends`'s triggers, imports included). A trending status passes the anonymous public
    timeline's rule and then R8; a link's timeline answers only while the link is listed and allowed, through the same
    index.
  - _Enforced (main):_ `src/domain/trends.ts`, `src/domain/timelines.ts`; `test/link-timeline.test.ts`,
    `test/trends-round.test.ts`, `test/trend-links-round.test.ts` ("who counts", "what unlisted activity cannot change",
    "a remote delete’s hide step"), `test/trend-dump.test.ts` ("link trends in dumps"), `test/policy-endpoints.test.ts`
    ("shows no viewer a status the model does not allow, and lists exactly what it allows").
  - The instance activity (`GET /api/v1/instance/activity`) is the same for every caller: `statuses` counts local public
    or unlisted statuses and boosts at creation (Mastodon's `Status#distributable?`), and `logins` and `registrations`
    count accounts per window and name none (`activity_logins` is never presented). What weekly logins tell of a small
    instance is an accepted risk. _Enforced (main):_ `src/domain/instance-activity.ts`; `test/instance-activity.test.ts`
    ("counts local public and unlisted statuses and boosts once, at creation, and nothing else"), `test/setup.test.ts`
    ("records the account's registration and its first login with the bootstrap"), `test-node/activity-writers.test.ts`.
  - An annual report's top status is shown only while the owner may view it (R3, R44). _Enforced (main):_
    `src/domain/annual-reports.ts`; `test/annual-reports.test.ts` ("presents the report as REST::AnnualReportSerializer,
    its top status only while the owner may view it").
- **VIS-13: a block cuts both ways, as Mastodon's does.** A local block ends the follows between the two accounts in
  both directions and in either state. While it lasts the blocked account may not start a follow of the blocker (a
  remote `Follow` from it is answered with a `Reject`), sees nothing of the blocker (VIS-1), and cannot favourite or
  boost the blocker's statuses (an inbound `Like` or `Announce` is ignored, where Mastodon stores it); nothing from it
  reaches the blocker: no list (VIS-5), no notification, including mentions, replies and post notifications of a status
  that mentions it. Relationships show `blocking` and `blocked_by`. _Enforced (main):_ `src/domain/blocks.ts`,
  `src/domain/audience.ts`, `src/domain/timelines.ts`; `test/blocks.test.ts` ("blocks a local account", "mentions of
  blocked and muted accounts"), `test/inbox-statuses.test.ts` ("ignores a Like by an actor the author blocks", "ignores
  a boost by an actor the author blocks"), `test/policy-writes.test.ts`.
  - A remote `Block` (passing ID-6) does what Mastodon's `block.rb:14-16` does: it ends the blocker's accepted follow
    with a withdrawing `Reject` (`unfollow_service.rb:35-36`) and the local account's follow and request of the blocker,
    keeping the blocker's pending request; if the ended follow's id cannot be recorded as retracted (ID-7), it changes
    nothing. A withdrawn follow's unsent `Accept` is superseded (NET-2), except for a follow stored without an id. The
    kept request may still be authorized, and a `Follow` from a remote blocker is taken as any other, as Mastodon checks
    no block there (`follow.rb:18`); once accepted, the local account's statuses reach the blocker, never the reverse.
  - _Enforced (main):_ `src/domain/inbox.ts`; `test/blocks.test.ts` ("applies an inbound Block and its Undo", "an
    inbound Block by a follower"), `test/inbox.test.ts` ("records a Block, ends both follows"),
    `test/follow-answers.test.ts` ("an inbound Block by an accepted follower sends one withdrawing Reject and no Accept
    of it"), `test/follow-lifecycle.test.ts`.
  - A local block of a remote account sends, in order, the `Undo` of Kopje's follow, a `Reject` of theirs and the
    `Block`, to the blocked account only (NET-2); an unblock sends the `Block`'s `Undo`, which supersedes a waiting
    `Block` only against an operator's retry. A local block always applies: the ended remote `Follow` is recorded as
    retracted only within the actor's cap.
  - After the block, the blocked account is no recipient of the blocker's statuses: a new status or edit does not
    mention it (the name stays text, as Mastodon's `ProcessMentionsService`), and content (`Create`, a status `Update`,
    `Announce`) recorded after the block is neither addressed nor delivered to it; a `Block`, `Reject`, `Undo` or
    `Delete` still reaches it. Deliveries queued before the block are sent as queued, as in Mastodon (accepted risks).
    _Enforced (main):_ `src/domain/statuses.ts`, `src/domain/deliveries.ts`; `test/blocks.test.ts` ("sends a remote
    account Undo Follow, Reject and Block", "blocked recipients", "names and reaches the author in the Undo of a
    boost").
- **VIS-14: a mute hides only for the muter, and only while it lasts.** A mute is never federated and changes nothing
  the muted account sees or may do. It keeps the muted account out of the muter's lists (VIS-5) and home, including
  others' statuses that mention it, and, unless created with `notifications=false`, out of the muter's notifications; a
  post notification of a status that mentions it or that it wrote is left out either way, as home leaves it out
  (Mastodon's `FeedInsertWorker`), and so is its push. A mute with a duration stops applying at its `expires_at`, judged
  at each request or write, whether or not the sweep has removed it (RES-4). A `Move` carries the muter's active mutes
  to the target with their expiry, never replacing an active one.
  - _Enforced (main):_ `src/domain/audience.ts`, `src/domain/blocks.ts`, `src/domain/inbox.ts`; `test/inbox.test.ts`
    ("carries an active mute over an expired one"), `test/blocks.test.ts` ("hides the muted account from timelines and
    search", "stops applying an expired mute at its time", "keeps the viewer's own statuses in home", "leaves out post
    notifications from a sender the recipient mutes"), `test/push-send.test.ts` ("PUSH-3: pushes no post notification of
    a sender the recipient mutes").
- **VIS-15: a domain block hides the domain and ends the relationships with it.** A user's domain block matches every
  account whose stored domain or actor host is exactly the domain (Mastodon's `AccountDomainBlock` matches no
  subdomains) and hides them as VIS-5 says; following an account there is refused, a `Follow` from one is rejected, and
  none of the user's statuses mentions or is addressed to one (as VIS-13). An account there may not see the user's
  public and unlisted statuses (Mastodon's `author_blocking_domain?`), so its `Like` or `Announce` of one is ignored. A
  boost of a status by an account there leaves its author out of the `Announce`'s addressing; the boost's `Undo` still
  reaches it. The domain is normalized (lowercase, punycode, no trailing dot or slash) and this instance's own is
  refused. _Enforced (main):_ `src/domain/audience.ts`, `src/domain/activities.ts`, `src/domain/blocks.ts`;
  `test/blocks.test.ts` ("normalizes the domain").
  - As Mastodon 4.5's `AfterBlockDomainFromAccountService`, the user's follows to and from accounts there end in either
    state: each follower gets a `Reject`, each of the user's follows an `Undo`. This is a durable cleanup
    (`domain_block_cleanups`) in bounded batches (RES-6, RES-7), the first in the request and the rest in the jobs
    rounds (RES-5). Until it is done, followers there get nothing that carries content recorded after the block; a
    profile `Update`, a `Delete` or an `Undo` still reaches them, as Mastodon 4.5 sends those to `followers.inboxes`. An
    unblock stops the cleanup, keeping what it removed.
  - _Enforced (main):_ `src/jobs/queue.ts`, `src/domain/deliveries.ts`; `test/blocks.test.ts` ("ends our follows there
    with an Undo and theirs with a Reject", "finishes the cleanup in later rounds", "stops the cleanup when the domain
    is unblocked", "reads a bounded number of rows to block a domain", "sends a profile Update, but no new status, to a
    follower on a domain the cleanup has not reached yet").
- **VIS-16: a list shows its owner nothing home would hide, and nobody else anything.** A list belongs to a local
  account; to anyone else it is not found, read or written (Mastodon's `List.where(account: current_account)`). Its
  members are the owner and accounts the owner follows or has asked to follow (`ListAccount#validate_relationship`); a
  member leaves when that follow ends, whatever ends it (a trigger deletes the rows with the follow; a `Move` carries
  the membership, as Mastodon's `FollowMigrationService`), and a later follow does not bring it back. The list timeline
  shows active members' public, unlisted and private statuses under home's filters (VIS-1, VIS-5, VIS-13 to VIS-15) and
  the list's `replies_policy`; a pending member contributes nothing. An exclusive list only removes its members'
  statuses from home; post notifications are unchanged, as Mastodon's `FeedInsertWorker#notify?`.
  - _Enforced (main):_ `src/domain/lists.ts`, `src/domain/timelines.ts`, migration `0007_list_members`;
    `test/lists.test.ts`, `test/inbox.test.ts` ("list members and inbound activities"), `test/migrations.test.ts`,
    `test/policy-endpoints.test.ts`, `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`.
- **VIS-17: a conversation shows its owner only what the owner may see, and nobody else anything.** A conversation
  belongs to a local account; to anyone else it is not found, read, marked or deleted (Mastodon's
  `AccountConversation.where(account: current_account)`). It is written when a direct status is stored, for its local
  author and each local account the notification rule lets it notify (VIS-10, VIS-13, VIS-14), and a trigger removes a
  status from it however the status is deleted.
  - It is keyed by the thread each status is stored with; a received status's named `conversation` is taken whatever its
    origin (Mastodon's `conversation_from_uri`), which lets a sender group only its own statuses within a conversation
    it is a participant of. Its last status shows only while VIS-1 lets the owner see it and it is not a boost, else
    null; a block ends the blocker's conversations with the blocked account. Dismissing a conversation and a block's
    walk are accepted costs of a local user's action on their own data (RES-7).
  - _Enforced (main):_ `src/domain/conversations.ts`, `src/domain/conversation-rows.ts`, migration `0009_conversations`;
    `test/conversations.test.ts`, `test/migrations.test.ts`, `test/policy-endpoints.test.ts`,
    `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`.
- **VIS-18: a filter changes only what its owner is told.** Filters (`CustomFilter`) belong to a local account; another
  account's filter, keyword or filter status is not found, read or written. They apply after the read rule (VIS-1,
  VIS-5), in the presenter, for their owner only: each status presented carries in `filtered` the owner's active
  matching filters, and the client decides by context, as Mastodon's; nothing is removed on the server or names another
  status. A filter status is accepted only for a status the owner may view; another is refused as a missing one ("Status
  must exist") and listed by id only. _Enforced (main):_ `src/domain/filters.ts`, `src/domain/status-presenter.ts`,
  migration `0012_filters`; `test/filters.test.ts`, `test/policy-filters.test.ts`, `test/policy-bounds.test.ts`.
  - Matching is bounded (RES-1, RES-7): at most 50 filters per account, 20 keywords of 512 characters per filter and 200
    statuses per filter; each status is matched on at most 10,000 code units and one response on 400,000 together,
    shared by water-filling from each status's stored measure (`statuses.filter_text_units`) or an upper bound, so a
    keyword deep in a long status of a very large response may be missed (filter statuses always match). Each keyword is
    an escaped literal pattern that cannot backtrack. _Enforced (main):_ `test/filter-text-units.test.ts`.
- **VIS-19: a private note is its author's alone, and an endorsement lasts only as long as the follow.** A note
  (`AccountNote`) is shown only to the local account that wrote it, as the `note` of its Relationship; no other read
  path reads notes, and they are never federated. An endorsement (`AccountPin`) needs the endorser's accepted follow and
  goes when it ends, whatever ends it (a trigger deletes it with the follow); a later follow does not bring it back.
  Endorsements are public, as Mastodon 4.5's: shown to anyone while the account is available, leaving out unavailable
  endorsed accounts (R28), in the API and the Featured tab alike; not federated. A remote account's purge deletes the
  endorsements of it and notes on it (RES-6).
  - _Enforced (main):_ `src/domain/endorsements.ts`, `src/domain/accounts.ts`, migration `0014_account_notes_and_pins`;
    `test-node/policy-boundary.test.ts`, `test/account-relations.test.ts`, `test/inbox.test.ts` ("endorsements and
    inbound activities"), `test/inbox-regressions.test.ts`, `test/migrations.test.ts`, `test/policy-oracle.test.ts`,
    `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`, `test/policy-endpoints.test.ts`.
- **VIS-20: a followed hashtag brings into home only what home may show, and featured hashtags show only their counts.**
  The hashtags a local account follows are its own: only it lists them, and only its home and Tag entities read them
  (R29). Home shows a followed hashtag's public originals, not boosts, under home's filters (VIS-1, VIS-5, VIS-13 to
  VIS-15), as Mastodon's `FeedManager#filter_from_tags?`; the index it reads holds nothing else. A featured hashtag
  shows how many of the account's public and unlisted statuses carry it and the newest's date, never which; an
  unavailable account shows none, and its Featured tab links to the tagged page, which lists only what the profile shows
  anonymously (VIS-4). Home's cost is bounded per followed hashtag (RES-7); featuring and deleting the newest tagged
  status walk the owner's own history, as Mastodon does (accepted).
  - _Enforced (main):_ `src/domain/tags.ts`, `src/domain/featured-tags.ts`, `src/domain/timelines.ts`, migration
    `0016_tags`; `test/followed-tags.test.ts`, `test/featured-tags.test.ts`, `test/web-featured-page.test.ts`,
    `test/policy-endpoints.test.ts`, `test/policy-bounds.test.ts`, `test/migrations.test.ts`.
- **VIS-22: a pin shows only what its status shows, and a conversation mute is its owner's alone.** A pin (`StatusPin`)
  is of the pinner's own status, never a boost or a direct or limited one, at most five per account
  (`StatusPinValidator`), a remote account's at most `MAX_REMOTE_PINS`; storage holds the same limits for imports
  (RES-4). Pins are public, as Mastodon's: the pinned list goes through the account statuses rule (R11, VIS-1); the
  actor's `featured` collection serves the Note of a public or unlisted pin (VIS-4) and only the uri of any other; `Add`
  and `Remove` carry the uri alone to the followers (R23). A conversation mute shows in its owner's `muted` and keeps
  notifications of the conversation from being written (R15, R31); it is never federated. A remote status's removal
  deletes its pins (RES-6).
  - _Enforced (main):_ `src/domain/status-actions.ts`, `src/domain/local-notes.ts`, `src/domain/activities.ts`,
    `src/domain/audience.ts`, migration `0018_status_pins_and_conversation_mutes`; `test-node/policy-boundary.test.ts`,
    `test/status-actions.test.ts`, `test/inbox-regressions.test.ts`, `test/migrations.test.ts`,
    `test/policy-oracle.test.ts`, `test/policy-endpoints.test.ts`, `test/policy-bounds.test.ts`,
    `test/policy-writes.test.ts`.
- **VIS-23: a notification policy only withholds from its owner, and its requests are its owner's alone.** A local
  account's policy (`NotificationPolicy`) applies as notifications are written (R15), after the rules that refuse one
  (VIS-10, VIS-13, VIS-14): it can drop or filter a notification the recipient would be shown, never show one they would
  not. A filtered notification is written only if R15 lets it through, left out of every list and count unless its owner
  asks (`include_filtered`, `account_id`), judged by R15 again at each read, never pushed (PUSH-3), and a filtered
  private mention joins no conversation until accepted. A read that shows it presents `filtered: true`
  (`REST::NotificationSerializer`), and only a stored integer 1 reads as filtered; nothing else carries `filtered`.
  Nothing is federated: the sender cannot tell a filtered or dropped notification from a shown one.
  - _Enforced (main):_ `src/domain/audience.ts`, `src/domain/notifications.ts`, `src/domain/notification-groups.ts`,
    `src/domain/push.ts`, migrations `0020_notification_policies` and `0095_notification_policy_bots`;
    `test/notification-policy.test.ts`, `test/inbox-statuses.test.ts` ("a mention a remote Create tags but does not
    address"), `test/streaming/streaming.test.ts`, `test/policy-endpoints.test.ts`, `test/policy-writes.test.ts`.
  - A request (`NotificationRequest`) names the sender, how many of its mentions were filtered (at most 100) and the
    last one's status, shown only while the owner may see it (R2); it, the policy and its permissions are read and
    answered only by their owner, and anyone else's request is not found. Blocking the sender deletes the pair's request
    and permission (Mastodon's `AfterBlockService`); a domain block keeps the permissions, unusable while it lasts
    (R15). The costs are bounded (RES-6, RES-7): lists read the partial index of unfiltered notifications, so filtered
    ones cost a sender nothing; answering a request walks at most 2,000 notifications in the request and the rest in job
    rounds; a remote sender's purge deletes its requests, permissions and jobs.
  - _Enforced (main):_ `src/domain/notification-requests.ts`, `src/domain/inbox.ts`; `test/notification-policy.test.ts`
    ("dismisses in bulk a sender with more filtered notifications than the request’s batches; the job rounds delete the
    rest"), `test/policy-bounds.test.ts`, `test/migrations.test.ts`, `test/notification-policy-dump.test.ts`,
    `test/cascade-guard.test.ts`.
- **VIS-25: a report reveals to the servers it is forwarded to only what its reporter may see, and never its reporter.**
  A report (`Report`) is its reporter's: read only where it is written and answered once to its reporter (R34), gone
  with the reported account's purge. It names an available account and only statuses of it the reporter may see (R11,
  VIS-1); any other status refuses the whole report as not found, so it cannot probe. Forwarded (only for a remote
  account and `forward`), it is a `Flag` from the instance actor with the reporter's comment and the uris of the
  account, its reported statuses and collections, never the reporter's identity (DATA-7). It goes only to the inboxes
  Mastodon's `ReportService` chooses (R23): the account's server when listed, and the servers of accounts the reported
  statuses reply to, which may so learn a status uri, as with Mastodon. The work is bounded (RES-7): at most 100
  statuses, 100 domains and 50 collections.
  - _Enforced (main):_ `src/domain/reports.ts`, `src/domain/audience.ts`, `src/domain/activities.ts`, migration
    `0022_reports`; `test/reports.test.ts`, `test-node/policy-boundary.test.ts`, `test/policy-bounds.test.ts`,
    `test/migrations.test.ts`, `test/cascade-guard.test.ts`.
- **VIS-26: streaming reveals no more than the REST reads, judged when each message is made.** A socket of
  `/api/v1/streaming` opens only with a valid user token while the instance is published; none, an invalid, revoked or
  expired token, an app token and a suspended account's answer 401. The token comes from the `Authorization` header or
  the subprotocol, never the URL (Mastodon also takes `access_token`); the shipped `observability` block keeps
  invocation logs from recording it (DATA-5), and the Worker sends the Store only its sha256. Each subscription needs
  its stream's scope (`read:statuses`, or `read:notifications` for `user:notification` and for notifications on `user`),
  and a `list` the viewer's own list. Every stream Mastodon's streaming server knows is served; any other answers
  `Unknown stream type`. The work is bounded (RES-6, RES-7).
  - _Enforced (main):_ `src/mastodon/streaming.ts`, `src/stream-hub.ts`, `src/domain/streaming.ts`,
    `src/domain/auth.ts`, migration `0026_streaming`; `test/streaming/streaming.test.ts`, `test/log-redaction.test.ts`,
    `test/policy-bounds.test.ts`, `test/migrations.test.ts`, `test/cascade-guard.test.ts`.
  - A write records ids only (`stream_events`); each message is made later in its own transaction, which authorizes the
    socket's token again and runs the REST reference for its event and stream (R33), positioned at the item: the
    recipient's notification list (R15, as Mastodon pushes no filtered one), home (R9, a status published within 6 hours
    of its arrival), the viewer's own list, the public or hashtag timeline (R8, less statuses mentioning an account the
    viewer blocks or mutes, as Mastodon's streaming server), the viewer's conversation (R25). A `status.update` goes by
    home or, with `read:notifications`, the viewer's mention notification.
  - A `delete` is the one message judged at write time (R32): captured once before anything changes the status's
    audience, it names only the listening accounts that could view the status, with their boosts of it they could view
    (at most 40) and the lists that held each; a public original's tombstone decides the `public*` and `hashtag*`
    streams it goes on. `test-node/layering.test.ts` is the inventory of the capture sites.
  - Nothing authorized is kept across units. Each unit is sent at most once: its position is persisted by
    compare-and-set before its messages go, and a failed send closes the sockets left without it (1011). Every turn
    checks every socket's token again, so a revoked token, a signed-out web session or a suspended account closes (1008)
    at the next turn, and an expired token within 5 minutes. A conversation's change goes at most once to each socket.
    _Enforced (main)_ for home: `src/domain/timelines.ts`, `src/domain/notifications.ts`, `src/domain/audience.ts`,
    migration `0028_streaming_home`; `test/streaming/home.test.ts`, `test/streaming-oracle.test.ts`,
    `test/stream-delete.test.ts`, `test/inbound-job-isolation.test.ts`.
  - _Enforced (main)_ for lists, direct and merged: `src/domain/conversations.ts`,
    `src/domain/notification-requests.ts`, migration `0032_streaming_lists`; `test/streaming/lists.test.ts`,
    `test/streaming/direct.test.ts`. _Enforced (main)_ for public and hashtag: `src/domain/streaming.ts`, migration
    `0035_streaming_public`; `test/streaming/public.test.ts`, `test/stream-delete.test.ts`.
  - _Enforced (main)_ for announcements (R40): `announcement`, `announcement.reaction` and `announcement.delete` go on
    `user` only, under `read:statuses`, to every listener alike, presented with no viewer; each change journals its own
    row, and the unit presents the announcement as it is when sent (published, its entity; otherwise its delete). An
    expiry by the cron sends nothing, as Mastodon's. `src/domain/stream-journal.ts`, `src/domain/announcements.ts`;
    `test/streaming/announcements.test.ts`.
  - _Enforced (main)_ for quote policy and state changes: each sends one `edit` event of the quoting status when the
    stored value changed, the status judged when sent; a change through `/interaction_policy`, and a quote accepted by
    its `QuoteRequest`, is quiet, sent to no account that only its mention reference shows the status to (Mastodon's
    `skip_notifications`). `src/domain/stream-journal.ts`, migration `0102_quote_state_stream`;
    `test/streaming/status-update-journal.test.ts` ("a quote policy change and a held mention", "quietJournaledEdit"),
    `test/streaming/quote-updates.test.ts` ("an accepted QuoteRequest and a held mention"), `test/migrations.test.ts`
    ("0102_quote_state_stream").
- **VIS-27: a quote reveals nothing its quoted status hides.** R35 applies VIS-1/R2 to the quoted status for the same
  viewer, whatever the quoting status's own visibility: `unauthorized` carries no content, and the filter states carry
  only a status the viewer may see. Ordinary reads embed a quoted status only for an accepted quote, one level deep; the
  `DELETE` response's source also requires R2. A `quoted_update` is written and shown only while its quote is accepted
  and its recipient may see the edited status (R15). The quotes list answers 404 under R3, then applies R8 to quoting
  statuses, or R2 for the quoted author. Quotes never widen feed membership. States, legacy quotes and Mastodon's
  behaviour: `docs/visibility.md`.
  - _Enforced (main):_ `src/domain/audience.ts`, `src/domain/status-presenter.ts`, `src/domain/statuses.ts`,
    `src/domain/quotes.ts`, migration `0036_quotes_list`; `test/quotes-api.test.ts`, `test/policy-oracle.test.ts`,
    `test/policy-bounds.test.ts`, `test-node/policy-boundary.test.ts`, `test/migrations.test.ts`.
  - A remote quoting status's `Delete` ends its accepted quote in the `Delete`'s own transaction, so it leaves its
    target's quotes list and count before the removal's batches. _Enforced (main):_
    `test/remote-delete-cleanup.test.ts`.
- **VIS-28: a quote is approved only by the quoted author, and a revoked approval never becomes valid again.** A quote
  is `accepted` only as a self-quote, by a remote stamp that passes every check, or, for a local quoted status, by
  Kopje's answer to a QuoteRequest decided by R36 in the inbox's final Store round, never by a verification round. Each
  move into `accepted` draws a fresh 128-bit random authorization id that exists exactly while the quote is accepted (a
  CHECK), and every way out records it in `quote_revocations` through a trigger. A received quote of a local status, and
  an accepted self-quote, keep their state whatever the quoting status's `Update` names. _Enforced (main):_
  `src/domain/quotes.ts`, `src/domain/audience.ts`, migration `0038_quote_requests`; `test/quote-requests.test.ts`,
  `test/migrations.test.ts`.
  - Kopje serves a stamp only for the current id of an accepted quote of an available author's public or unlisted
    status, named by that author in the path, its quoting status present, ids only, `Cache-Control: no-store`; a
    recorded id answers 404 for good. A revoked quote may be accepted again by a later request with a new id, as
    Mastodon does; the author's lasting tools are the policy and blocks. _Enforced (main):_
    `src/domain/federation-reads.ts`.
  - A revoke records, in one transaction and only while the quote still holds the id its `Delete` was signed for
    (else nothing, `stale`), the quoted author's LD-signed `Delete`, sent byte for byte to the quoter
    and the receipts and audiences of both statuses, then a `Reject` of every live request the quoting author had
    answered, in the same lane. A failing update fan-out of the quoting status is logged (`kopje.quote.fan_out.failed`)
    and undoes nothing. Accepted risk: a receiver that applies an `Accept` and a `Reject` concurrently (Mastodon 4.5.11
    checks `pending?` in memory) may keep the quote. _Enforced (main):_ `src/domain/statuses.ts`,
    `src/domain/deliveries.ts`; `test/edit-fan-out.test.ts` ("…and still revokes when the fan-out fails part way,
    keeping none of its notifications, and logs it").
  - A local user's quote is accepted only by R36 at posting (a local quoted status) or by the quoted author's `Accept`
    of Kopje's QuoteRequest: one compare-and-set on a pending quote, with a stamp on that author's origin that they
    neither revoked nor retracted and no other local quote holds (a unique index). A `Reject`, or the author's `Delete`
    of the stamp, ends it and records an `Update` of the quoting status without it. A `Delete` proven by the author's
    own signature is also forwarded unedited, once, to every inbox that received the quoting status (FEP-044f "Handling
    a revocation"), an intent apart from any forward of a status `Delete` (VIS-3). _Enforced (main):_ migration
    `0039_quotes_local`; `test/quote-authoring.test.ts`.
  - _Enforced (main):_ `test/quote-lifecycle.test.ts` checks generated sequences of both sides' actions against
    `test/quote-model.ts` and, once settled, a Mastodon v4.5.11 peer. A change to a quote rule here changes
    `test/quote-model.ts` with it.
- **VIS-29: admin views and actions disclose and change only through the admin account.** Only the OAuth admin, through
  a token covering the route's admin scope, reads or acts through `/api/v1/admin/*` and `/api/v2/admin/*` (R37). The
  OAuth admin is the one local account whose email matches `admin_email` by the sign-in's rule (AUTH-9), failing closed:
  no admin when `admin_email` is unset or empty, when no account or two accounts match, or when the match is suspended.
  It is checked in each admin operation's transaction, so existing tokens follow the current match. No admin action
  targets the admin's own account, a suspension fences the account's tokens, every admin write is logged, and the OAuth
  admin never holds A5 (AUTH-5). `ADMIN_PERMISSIONS` is 1080 (manage_reports, manage_users, manage_federation,
  view_dashboard); every other admin route answers as Mastodon answers a role without the permission.
  - Every admin route is gated first, in Mastodon 4.7.5's order (`require_not_suspended!`, `Admin::PermissionsConcern`,
    `authorize_if_got_token!`): a suspended owner's token answers 403 `Your login is currently disabled` (AUTH-1);
    anyone else but the OAuth admin answers 403 `Forbidden` before the token's validity or scope, any lookup or any
    parameter is judged, so such a caller learns only that the route exists; then come token validity and scope (401,
    403), lookups (404), parameters (400, 422) and permission (403). A request without a token is answered with no Store
    call; every other answer passes the gate in the Store. _Enforced (main):_ `src/domain/admin-authority.ts`,
    `src/domain/auth.ts`, `src/mastodon/access.ts`, `src/mastodon/context.ts`, `src/domain/setup.ts`;
    `test/admin-api.test.ts` ("admin routes"), `test/mastodon-access.test.ts` ("gates exactly the routes Mastodon's
    Admin::PermissionsConcern guards"), `test/setup-access.test.ts`.
  - Reports (manage_reports): the admin sees every report with its accounts (local emails included) and only the
    statuses its reporter may still see (R37). Every admin write, and every Access repair (AUTH-5), writes its
    moderation log row (`admin_actions`, newest 10,000 kept) in its own transaction, read only through Access (`GET
    /admin/moderation-log`). _Enforced (main):_ `src/domain/reports.ts`, `src/domain/admin-account-presenter.ts`,
    `src/domain/moderation-log.ts`, migration `0029_admin_reports`; `test/admin-reports.test.ts`,
    `test/policy-bounds.test.ts`, `test/migrations.test.ts`.
  - Accounts (manage_users): only the OAuth admin lists every account, local and remote, with local emails, and logs the
    actions that change nothing (`enable`, `unsilence`, `unsensitive`); `approve` and `reject` are refused. Each list
    reads a bounded set and answers 422 rather than an unordered or empty page. _Enforced (main):_
    `src/domain/admin-accounts.ts`, `src/mastodon/admin.ts`, migrations `0030_admin_accounts` and
    `0031_admin_accounts_available`; `test/admin-accounts.test.ts`.
  - The account `action` takes `none` (which warns a local target, VIS-31, and resolves the named report) and `suspend`,
    and `unsuspend`; `disable`, `sensitive`, `silence` (not built yet, until an operator needs a temporary restriction,
    and refused rather than accepted without effect), a `text` past 10,000 UTF-8 bytes or with a NUL answer 422, a
    non-blank `warning_preset_id` and an unknown report 404, all before any write, and any action on the admin's own
    account 403 (remote suspension is VIS-30's). Every warning stored is logged in the action's transaction. _Enforced
    (main):_ `src/domain/account-warnings.ts`; `test/admin-suspension.test.ts` ("account warnings").
  - A local suspension commits in one bounded transaction the account's `suspended_at`, a new credential epoch
    (`local_accounts.credential_epoch`), the frozen report and follow bounds, its jobs and its actor's `Update`. Every
    token, code and web session carries the epoch it was issued in and is valid only while that epoch is its account's,
    with no clock: from the commit every earlier credential is refused (API, web sessions, code exchange, streaming,
    pushes, authorized apps), also after an unsuspension, which keeps the epoch. The jobs are bound to their epoch. A
    suspended local sender's queued deliveries are dropped when claimed or confirmed, except retractions and its
    suspension `Update` (R1); one confirmed before the commit may still go (VIS-30). The suspension clears pending
    profile link checks (NET-3). _Enforced (main):_ `src/domain/suspension.ts`, `src/domain/deliveries.ts`, migration
    `0034_admin_suspension`; `test/admin-suspension.test.ts`, `test/cascade-guard.test.ts`.
  - A suspension resolves only the reports filed before it and untouched by a later moderation action, judged by commit
    order, not by a clock; a job with no known bound resolves none. _Enforced (main):_ migration
    `0042_report_action_fence`; `test/admin-suspension.test.ts` ("the report fence").
  - A remote report (an inbound `Flag`) is shown the same way, its statuses while they pass the remote reporter rule;
    its `status_ids` are metadata the admin alone sees (R15, R37). A report notifies the OAuth admin (`admin.report`)
    when no other report of the account is unresolved; R15 shows, streams and pushes it only while its recipient is the
    current OAuth admin (R37), and it goes with its report. `GET /admin/reports/:id` redirects the Access admin, checked
    again in the read's transaction, to the reported account's page and reads nothing for anyone else. _Enforced
    (main):_ migrations `0040_report_notifications` and `0041_report_notifications_key`;
    `test/report-notifications.test.ts`, `test/policy-oracle.test.ts`.
  - Domain blocks and allows (manage_federation): the block API of VIS-30; no allowlist mode is built yet (until an
    operator needs one), so domain allows list none and their create answers 403. The measures (view_dashboard) are
    counts, never rows, each walk bounded (`docs/visibility.md`) and answering 422 beyond it, never an undercount;
    unserved keys answer 422 (MD-2), dimensions and retention `[]`. _Enforced (main):_
    `src/domain/admin-domain-blocks.ts`, `src/domain/admin-measures.ts`; `test/admin-domain-blocks.test.ts`,
    `test/admin-measures.test.ts`, `test/admin-measures-keys.test.ts`, `test/admin-measures-media.test.ts`,
    `test/admin-measures-bounds.test.ts`, `test/admin-domain-blocks-replay.test.ts`.
  - Announcements and trends reviews are the Access admin's (AUTH-5), never the OAuth admin's, each write logging its
    row in its own transaction; through the admin API the OAuth admin alone is shown the public trends, never cached
    publicly, and its approve and reject and the link publishers answer 403 (MD-2). _Enforced (main):_
    `test/admin-announcements.test.ts`, `test/cli.test.ts`, `test/admin-trends.test.ts`, `test/trends.test.ts`,
    `test/trend-links.test.ts`.
- **VIS-30: an instance-suspended account is shown to nobody and gets no new content.** An account the instance
  suspended (R38) is unavailable (R1) from the suspension's commit: shown to nobody, sent nothing but retractions (a
  forwarded `Delete` through its boost or quote among them, VIS-3), and its inbound activity is not applied but for its
  `Delete`, `DeleteActor`, `Undo` and `Reject`, after a routing refresh of its inbox from a verified document it fetched
  (ID-1); nothing refreshes its profile, keys or domain, or stores or updates a status of it. Its accepted follows of
  local accounts are severed in bounded rounds (R38), each with a withdrawing `Reject` to the follower's current
  personal inbox alone, as Mastodon's `reject_remote_follows!`; its requests to local accounts are kept, unlisted and
  unanswerable, and local follows of it are kept.
  - _Enforced (main):_ `src/domain/remote-suspension.ts`, `src/domain/admin-accounts.ts`, `src/domain/audience.ts`,
    `src/domain/inbox.ts`, `src/domain/remote-actors.ts`, `src/domain/remote-statuses.ts`, migration
    `0045_remote_suspension`; `test/remote-suspension.test.ts`, `test/remote-suspension-inbound.test.ts`,
    `test/search-refetch.test.ts`, `test/forward-delete.test.ts` ("sends a forward through a quote to an
    instance-suspended follower").
  - An instance domain block of severity `suspend` (R38) covers a host by its longest matching block (a child `noop`
    exempts its subdomains), with at most `MAX_BLOCK_LABELS` labels per block, judged by bytes so a restored key that is
    not valid UTF-8 is judged alike (`docs/visibility.md`, "The label bound"). A covered account (by stored domain or
    actor host) is unavailable from the block's commit, read live; nothing is fetched from a covered host, and its
    inbound activity is ignored before any fetch but `Delete`, `DeleteActor`, `Undo` and `Reject` verified with a stored
    key. A host is compared by one key on every path, in the Worker and in SQL: lowercase, punycode, no port, no
    trailing dots, so `blocked.example` covers `blocked.example..` everywhere.
  - _Enforced (main):_ `src/domain/instance-domain-blocks.ts`, `src/platform/domain-name.ts`,
    `src/federation/loader.ts`, `src/federation/inbound.ts`, migration `0046_instance_domain_blocks`;
    `test/host-trailing-dots.test.ts`, `test/instance-domain-blocks.test.ts`,
    `test/instance-domain-blocks-inbound.test.ts`, `test/domain-job.test.ts`, `test/read-windows.test.ts`.
  - The fetch verdict that comes with a Store answer is spent on the first request after it alone; every other request,
    redirect hops and RFC 9421 retries included, reads it anew. _Enforced (main):_ `src/domain/fetch-preparation.ts`,
    `src/federation/federation.ts`; `test/signed-fetch.test.ts` ("fetch preparations in the loaders", "asks the domain
    policy again before the retry"), `test/inbox.test.ts` ("Store calls on the inbox cold path"),
    `test/search-resolution-store-calls.test.ts`, `test/poll-refresh-store-calls.test.ts`,
    `test/mention-resolution-races.test.ts` ("spends the gate's verdict on the first request only").
  - A block's `reject_media`, whatever its severity, keeps media out of the remote media cache (MEDIA-7), and the
    presenters withhold the media of the accounts it rules, read live: default avatar and header, no emoji, each
    attachment `unknown` with `/media_proxy` URLs that answer 404 without a read (WEB-6), and its remote URLs kept; a
    page loads none of it (HTML-3). It is judged by the account's stored domain only, as Mastodon's
    `reject_media?(account.domain)`. _Enforced (main):_ `src/domain/remote-media.ts`, `src/domain/status-presenter.ts`,
    migration `0124_reject_media_blocks`; `test/remote-media-reject.test.ts`,
    `test/remote-media-reject-presenter.test.ts`, `test/web-reject-media.test.ts`,
    `test/streaming/reject-media.test.ts`.
  - The OAuth admin manages blocks through the admin API (VIS-29). Each change into or out of `suspend` resets the
    domain job, which applies it to the covered accounts and their follows in bounded rounds (RES-7); the admin's
    `active` and `suspended` lists answer 503 while it runs. _Enforced (main):_ `src/domain/admin-domain-blocks.ts`;
    `test/admin-domain-blocks-replay.test.ts`, `test/policy-oracle.test.ts`, `test/instance-moderation.test.ts`. A
    change to an R38 rule here or in `docs/visibility.md` changes `test/instance-moderation-model.ts` with it.
  - Each staged delivery target records the recipients behind it: up to 16 account ids and their actor hosts, or `many`.
    A reader takes stored ids only as TEXT within `PROVENANCE_BYTES` holding a JSON array of at most 16 values; any
    other value (only an import leaves one) reads as none. A row that is not a retraction is dropped when its sender is
    refused (R1), a block covers its inbox host, none of its listed accounts is available, or a block covers every
    listed host. The check runs at the claim and again right before signing and the POST, and before an RFC 9421 retry
    (NET-2); a change committed after that does not stop the POST. A dropped row writes no receipt.
  - _Enforced (main):_ `src/domain/deliveries.ts`, `src/jobs/deliver.ts`, migration `0044_delivery_provenance`;
    `test/delivery-send-check.test.ts`, `test/deliveries.test.ts` ("a row's stored provenance is read within its written
    bound"), `test/delivery-post.test.ts` ("sends no retry for a row its second confirmation drops"),
    `test/remote-suspension-deliveries.test.ts`, `test/policy-writes.test.ts`, `test/migrations.test.ts`.
  - Accepted residuals: a shared inbox serving an available recipient besides unavailable ones is sent; a row without
    provenance (older rows, staged reach, a retraction's earlier receivers, an unadmitted import) gets the host rule
    only. Mastodon's `DeliveryWorker` has no such check.
  - A dropped `Follow` or `Accept` its follow's current generation still owes holds that follow (one hold per follow),
    and a dropped `Reject` of a remote request holds its pair (one per pair, at most `HELD_REJECTS_PER_ACCOUNT` per
    local account); a job family records each again with its original id once it may be sent. Nothing else is confirmed
    while the recipient is unavailable (`docs/visibility.md`, "Held handshakes"). _Enforced (main):_
    `src/domain/handshake-replays.ts`, migrations `0088_handshake_replays` and `0092_reject_replays`;
    `test/handshake-replays.test.ts`, `test/reject-replays.test.ts`.
  - An account that moved to an unavailable one shows it redacted in `moved` (`suspended: true`, no name, note, fields,
    emojis or descriptions, default images), and an unavailable account shows `moved: null`, as REST::AccountSerializer.
    _Enforced (main):_ `test/account-moved.test.ts`.
- **VIS-31: an account warning is its target's alone.** A warning (R42, `account_warnings`) is written by the OAuth
  admin's account action `none` (VIS-29) for a local target with `send_email_notification` set, with one
  `moderation_warning` notification to the target, sent by the target, in the same transaction. It is read only through
  that notification, by its recipient, in v1, v2 and streaming: R15 shows it only when it is sent by its recipient and
  names that recipient's warning, and the presenter checks both again, so a restored notification linked elsewhere is in
  no read or count. None is written for a target unavailable at the action, and it is hidden while the target is
  unavailable. No other read, the admin API included, exposes a warning, as in Mastodon. Its `status_ids` are copied
  from the named report and may name statuses the target cannot see (an accepted disclosure of ids, as in Mastodon). The
  text is plain text, never rendered as HTML.
  - Bounds: the text at most 10,000 UTF-8 bytes with no NUL, and `status_ids` NULL or at most 100 18-digit ids, held by
    CHECKs and triggers for imports too (RES-2); a copy past the bound is dropped to `NULL`. _Enforced (main):_
    `src/domain/account-warnings.ts`, `src/domain/notifications.ts`, `src/domain/notification-groups.ts`,
    `src/domain/audience.ts`, `src/platform/stored-bounds.ts`, migrations `0062_account_warnings` and
    `0063_account_warning_notifications_key`; `test/moderation-warnings.test.ts`, `test/admin-suspension.test.ts`,
    `test/migrations.test.ts`, `test/policy-oracle.test.ts`, `test-node/policy-boundary.test.ts`,
    `test/status-bounds.test.ts`, `test/account-warning-dump.test.ts`.
- **VIS-32: a link card is fetched and held only for a public or unlisted original.** A status's card (R43,
  `status_cards`) is enqueued, claimed, recorded and copied only while the status is an original, public or unlisted, by
  an available author, with no shown attachment and no quote, so no private, direct or limited status's link is ever
  requested (Mastodon fetches every visibility: `docs/mastodon-deviations.md`, "Link previews"). The hide step of a
  remote delete, the one place a status loses eligibility, deletes its row. The linked site learns that the instance
  holds a public status naming it, as a reader would. _Enforced (main):_ `src/domain/audience.ts`,
  `src/domain/link-cards.ts`, `src/domain/inbox.ts`; `test/link-cards.test.ts` ("enqueues public and unlisted posts
  only, and resets on a text edit", "enqueues a remote status on creation, resets it on a significant update only, never
  a private one", "deletes the card with the hide when %i rows are left").
  - A card is presented only on a public or unlisted status, whatever a row holds, never on a boost's own row or a
    quoted status, each text and URL judged as decoded; a Note lists the card's URL as a FEP-8967 `Link` only where the
    card is presented. `missing_attribution` is presented to a signed-in viewer only, `true` only for the card's
    unverified author. _Enforced (main):_ `src/domain/status-presenter.ts`, `src/domain/activities.ts`;
    `test/link-cards.test.ts` ("shows no card on a status that is not public or unlisted, even from an imported row",
    "lists none while the card is pending: the Create at posting, a text edit's Update and an imported row", "shows
    missing_attribution to a signed-in viewer only, true for the card's unverified author"), `test/trend-links.test.ts`
    ("shows it to a signed-in viewer at both routes, true for the copy's unverified author only"),
    `test/policy-oracle.test.ts`, `test-node/policy-boundary.test.ts`.
- **VIS-33: a collection and its members are shown only as R45 allows.** A collection is found only while its owner is
  available, shown to a viewer the owner does not block, and listed among the owner's collections only when discoverable
  or to the owner. A member is shown only while available, accepted (or pending, to the owner) and not blocked by the
  viewer; an account's memberships (`in_collections`) are listed to it alone. An account is added only with its consent:
  available, no block either way, and local (discoverable, and unlocked, followed by the owner, or the owner) or remote
  with a stored `canFeature` granting the owner `automatic` or `manual` (added `pending` with a `FeatureRequest`, ID-6).
  A member alone revokes its membership, which keeps the row but no longer shows it. `feature_approval.current_user` is
  the consent rule's answer to the viewer the Store judged the token to be.
  - _Enforced (main):_ `src/domain/audience.ts`, `src/domain/accounts.ts`, `src/domain/collections.ts`;
    `test/collections.test.ts` ("shows a collection and its items only as R45 allows", "asks the member's consent:
    discoverable, and unlocked or followed, no block either way, local", "lets only the item's account revoke it, which
    keeps the row and the membership listed"), `test/feature-approval.test.ts`, `test/collection-notifications.test.ts`
    ("presents the collection to its recipient, with the items R45 shows the recipient, on v1 and v2"),
    `test/policy-oracle.test.ts`, `test-node/policy-boundary.test.ts`.
  - A local block revokes the blocker's memberships of the blocked account's collections and deletes the blocked
    account's memberships of the blocker's, as Mastodon's `BlockService#handle_collections`; an inbound `Block` changes
    no membership, and R45 hides the blocked side's view. _Enforced (main):_ `src/domain/blocks.ts`;
    `test/blocks.test.ts` ("revokes and deletes the collection memberships a block severs", "delivers a block's
    collection Removes to every follower in bounded rounds (RES-6)").
  - A local collection's ActivityPub documents (FEP-7aa9) apply the same rule with the fetcher as viewer, the remote
    account whose stored key the signature names (unverified: every document is also served unsigned, so a key only
    narrows the answer): not found to a fetcher the owner blocks or domain-blocks, nor, but for an authorization, while
    the owner is unavailable; an authorization only while its item is accepted and its member local, available and not
    blocking the fetcher, never cached. Member lists and counts hold only accepted, available members. Each change is
    sent, signed by the owner, to the owner's followers and the collection's remote members alone (R23), each after the
    item's `Add`; a suspension sends none.
  - _Enforced (main):_ `src/domain/collection-documents.ts`, `src/federation/routes.ts`;
    `test/federation-collections.test.ts` ("refuses a fetcher the owner blocks or domain-blocks, and an authorization to
    one its member blocks", "leaves a suspended member out of every document, and its FeaturedItem 404, as REST and the
    page do", "sends a collection's Add, Update and Remove and its items' Add and Remove to followers and members",
    "keeps an item's Add before the Removes a block and its owner record around it").
  - A status's `tagged_collections` are the collections it tags that a status can tag (owner available, `taggable`) and
    that are shown to the viewer, each with the members shown to the viewer, on an original and a quoted status (a boost
    presents its original's). A local one counts only while stored as local, owned by a local account, its id on the
    collection route's path (`isRouteUsername`); a remote one only while stored as remote, its id valid on its owner's
    origin and not on the instance's domain, its text within its writer's bounds and well-formed UTF-8. So a restored
    dump's malformed text is presented nowhere, and a remote row under a local id is neither listed, tagged nor
    authorized. No public page presents them.
  - _Enforced (main):_ `src/domain/collection-presenter.ts`, `src/domain/web-pages/site.ts`;
    `test/tagged-collections.test.ts` ("shows each viewer the collection and the items R45 shows them", "reads no
    reference for a page, which presents none, while the API presents them", "leaves out a restored collection whose
    text is malformed, however wide it decodes", "neither lists nor tags a remote row whose id is on the instance's
    origin", "gives a post's slots only to collections a status can tag, before it takes the first four"),
    `test-node/tagged-collection-reads.test.ts`.
  - A local collection's id is built from its owner's stored actor id on every surface, compared with neither the
    request's host nor the configured one, so it resolves exactly when the owner's actor id does. A search, a link, a
    Note's tag and a Flag's object name a collection through one resolver: by that id, or by an address the routes serve
    on the instance's configured domain, never by the request's host; a scheme not followed by `//` names none, as
    Mastodon's Addressable reads it.
  - _Enforced (main):_ `src/platform/collection-address.ts`, `src/platform/http-url.ts`,
    `src/platform/instance-host.ts`; `test/tagged-collections.test.ts` ("builds a local collection's id from its owner's
    stored actor id on every surface, whatever the host", "names a local collection by a URL exactly when its GET serves
    it", "references no collection by an id whose scheme has no //, as Mastodon reads it"), `test/inbox-flag.test.ts`
    ("names only local collections on the instance's domain, as a status's links do"),
    `test/search-resolution-store-calls.test.ts` ("answers a collection's address spelled without // with the plain
    search"), `test/collection-url-spelling.test.ts`.
  - The configured domain is read only from the Store's own SQLite handle, which only `src/store.ts` registers; over any
    other handle the read throws. `lint/store-sql-registration.js` and `lint/layering.js` enforce who may register or
    view the handle under `src/` (a module outside `src/` that production code imports is outside the rule);
    `src/store.ts` and the test harness (`test/`, `test-node/`) are trusted. Only code holding the Store's handle,
    writing the setting, or patching `Db.prototype` or a builtin can make it answer another. _Enforced (main):_
    `src/domain/instance-domain.ts`, `src/db/sql.ts`; `test/instance-domain.test.ts`, `test/status-rows.test.ts`
    ("decides the tagged collections over an observed handle as the Store does"),
    `test-node/store-sql-registration.test.ts`.
  - A local status's ActivityPub forms name each collection it can tag by its id alone, under the `featured_collections`
    terms, so no collection's name, description or members travel in its activities. This bounds the wire, not who
    learns of the collection: its id names the owner, and a server whose user the owner blocks may still fetch it with
    another key, its instance actor's included. _Enforced (main):_ `test/tagged-collections.test.ts` ("names each
    collection by its id alone, after the other tags, under the featured_collections terms").

### Authorization (AUTH)

- **AUTH-1: authorization happens inside the operation.** Token validity, expiry, revocation, scope and account
  suspension are checked in the same Store transaction as the operation they authorize, in Mastodon's order
  (`Api::BaseController#require_not_suspended!` before Doorkeeper 5.9.9, which finds expired and revoked rows by value).
  - A held token whose owner is suspended answers 403 `Your login is currently disabled` on every route that reads a
    token (all but AUTH-2's five `public` instance reads), expired or of an earlier epoch alike, so its holder learns of
    the suspension; then an expired or earlier-epoch row is invalid (401); then the scope.
  - A row the Store no longer holds is no credential: revocation deletes it at once, expiry at the cron's sweep, a
    suspension through its tokens job, so the 403 lasts only until then
    ([mastodon-deviations.md](mastodon-deviations.md), "Expired and revoked tokens on routes that need none").
  - The streaming API answers every refusal 401, as Mastodon's streaming server does; introspection, `token/info`, the
    setup pages and web sessions treat a suspended owner's token as any invalid one. _Enforced (main):_
    `src/domain/auth.ts`; `test/store-auth.test.ts`, `test/oauth.test.ts` ("refuses a token that survived the
    suspension"), `test/suspended-tokens.test.ts`.
- **AUTH-2: every API route declares its access.** Each Mastodon API route is `public`, `anonymous`, `optional`, `token`
  (any valid token, app tokens included), `admin`, a required user scope, or any one of several
  (`GET /api/v1/accounts/verify_credentials`: `profile` or `read:accounts`).
  - One helper decides scope coverage: parents cover children, `follow` expands to its split scopes, nothing else is
    implied (`read` does not cover `profile`, which covers nothing else). _Enforced (main):_ `src/mastodon/routes.ts`,
    `src/security/scopes.ts`; `test/scopes.test.ts`, `test/vectors.test.ts` ("Mastodon's scope hierarchy"),
    `test/oauth.test.ts` ("scopes on routes").
  - An `anonymous` route (app registration, custom emoji, oEmbed, the public account reads, peer search, the instance's
    activity, languages, translation languages, privacy policy and terms of service) needs no token, and reads a sent
    one only for its owner's suspension, as `require_not_suspended!` does.
  - For a suspended owner's token every answer is 403 `Your login is currently disabled`, early 4xx and errors included,
    without the replaced answer's headers, `private, no-store` and varying by `Authorization` (WEB-7). Any other token
    changes nothing and records no activity (RES-6). The judgment precedes every Store write such a request can make:
    the routes the access middleware judges after the handler only read, so a write added to one is judged in its
    operation. `src/mastodon/access.ts`; `test/suspended-tokens.test.ts` ("drops the replaced answer's headers"),
    `test/api-caching.test.ts` ("a token-reading instance route varies by Authorization").
  - `public` (no token read) is left to the OAuth endpoints, `/.well-known` and five reads where Mastodon reads no user:
    `GET /api/v1/instance`, `/api/v2/instance`, `/api/v1/instance/rules`, `/api/v1/instance/peers` and
    `/api/v1/instance/extended_description`, whose controllers read one only in limited federation mode, which Kopje
    does not have. _Enforced (main):_ `test/suspended-tokens.test.ts`, `test/mastodon-access.test.ts` ("reads a sent
    token on every /api route but the five instance reads").
  - An `optional` route reads no token as anonymous, and a sent token must be valid; it may declare no scope
    (`GET /api/v1/tags/:id`: app tokens read as anonymous), and a `token` route may still require a user
    (`GET /api/v1/announcements`: app tokens 422); `src/domain/auth.ts`; `test/tags.test.ts`,
    `test/announcements.test.ts`.
  - The exception: `GET /api/v1/donation_campaigns` and `POST /api/v1/accounts/:account_id/email_subscriptions`,
    answered as Mastodon with the feature off (MD-3), read a token that is not valid (unknown, revoked, expired, or of
    an earlier epoch with its owner available) as anonymous, where Mastodon reads the owner of an expired or revoked one
    ([mastodon-deviations.md](mastodon-deviations.md), "Expired and revoked tokens on routes that need none").
  - On those two routes only a user's valid token on donation campaigns (204) and a suspended owner's held token (403,
    AUTH-1) change the answer; the handlers write nothing of their own and show nothing of the owner. _Enforced (main):_
    `src/mastodon/placeholders.ts`, `src/domain/accounts.ts`; `test/placeholders.test.ts` ("answers an expired or
    revoked token as no token on the feature-off routes"), `test/mastodon-access.test.ts`.
  - The admin API's routes are `admin` routes with admin scopes: no token answers 403 `Forbidden`, and a sent token
    passes the admin gate before it must be valid and cover the scope (Mastodon's `Admin::PermissionsConcern`, then
    `authorize_if_got_token!`); they are exactly the routes Mastodon guards with
    `require_moderator_or_admin_permissions`, and who may act is VIS-29. _Enforced (main):_
    `test/mastodon-access.test.ts`, `test/admin-api.test.ts` ("admin routes").
- **AUTH-3: OAuth follows the supported contract.** _Enforced (main):_ `src/app/authorize.tsx`, `src/mastodon/oauth.ts`,
  `src/domain/oauth.ts`; `test/oauth.test.ts`, `test/vectors.test.ts`.
  - Grants: authorization code and client credentials. Codes expire after 10 minutes and are single-use. PKCE is
    optional and S256 only; a bound code needs the matching verifier, and a failed exchange burns the code.
  - Redirect URIs match a registered string exactly, denial and error paths included. Client and redirect URI errors
    stay on the page, as do out-of-band errors; later errors go to the verified callback with a unique `state` of at
    most 2,000 characters, and a repeated or longer `state` is omitted.
  - Repeated scalar OAuth parameters (query and body together) are rejected; documented array parameters are not.
  - Client authentication failures answer 401 `invalid_client`; a client can revoke only its own tokens.
  - Every authorization answer goes in the query, whatever `response_mode` says
    ([mastodon-deviations.md](mastodon-deviations.md), OAuth); `test/oauth.test.ts` ("response_mode and lang").
  - Token info and introspection (RFC 7662) answer only from the Store's token check, read no parameter from the URL,
    and never say why a token is inactive. Introspection requires client authentication, which sees only that client's
    tokens, or a valid bearer token, which sees only other tokens of its own client; `test/oauth.test.ts` ("token info",
    "introspect").
- **AUTH-4: Access JWTs are verified with jose.** RS256 only; issuer, audience and `exp` required; at most 60 s clock
  tolerance; a fetched key set used for at most 7 days. Sign-in requires an email claim. _Enforced (main):_
  `src/security/access-jwt.ts`; `test/oauth.test.ts` ("Access assertion").
- **AUTH-5: admin authority comes only from the target's own configuration.** Configuration is every name
  `/admin/config` accepts: `domain`, `access_aud`, `access_team_domain`, `access_admin_aud`, `admin_email`,
  `access_service_token_client_id`. A verified import restores the target's values exactly; an imported value never
  replaces them and an absent name stays absent. _Enforced (main):_ `src/app/admin.ts`, `src/platform/store-admin.ts`,
  `src/platform/access-settings.ts`; `test/ops-authority.test.ts`, `test/admin.test.ts`, `test/dump-import.test.ts`.
  - An admin is an identity whose email matches `admin_email` by the sign-in's rule (AUTH-9), or a service token: no
    email, a `sub` that is `""` or absent, and `common_name` equal to the configured client id.
  - A non-empty `sub` is refused whatever the `common_name`: Cloudflare documents a service token's `sub` as `""`
    (observed absent, 2026-11), and an mTLS client certificate's JWT is reported (not documented) to carry its
    `common_name` in `sub` too. No claim marks a service token positively, so the admin application's policies admit
    only the admin's email and that service token, as setup creates them; a certificate rule under the admin AUD would
    rest on the reported claim alone.
  - `IMPORT_TOKEN` only begins an import into an empty Store without usable admin access, or configures the Store while
    admin access is not usable; the Store checks this, not only the Worker.
  - A token import continues only with the one-time session credential `begin` returned, of which the Store keeps the
    SHA-256. An unverified token import idle for 15 minutes may be reset with `IMPORT_TOKEN`; an Access import never. In
    the cutover the token only configures the Store and is deleted before the import, which runs through Access. The
    token begins at most one import, into an empty Store, and nothing after it (`test/cutover-token.test.ts`).
  - Secrets are compared as fixed-size SHA-256 digests, in time independent of their contents and lengths:
    `src/security/tokens.ts`, `src/platform/store-admin.ts`; `test/ops-authority.test.ts` ("constantTimeEqual").
  - The OAuth admin of the Mastodon admin API (VIS-29) is not an admin here: it never holds an `ImportAuthority`, and
    `/api/v1/admin/*` is outside the Access application's `/admin` path. Why there is or is not one is shown only to
    Access. _Enforced (main):_ `src/app/admin.ts`; `test/admin-api.test.ts` ("GET /admin/health: oauthAdmin").
  - Which account it is, is public, as Mastodon shows it: that account's `roles` holds the Owner's badge (id, name and
    color, no permissions), every other local account's none; `src/domain/accounts.ts`;
    `test/account-entity-fields.test.ts`. The instance's contact account is configured apart.
  - Setting an account's email and unsuspending an account, which repair the OAuth admin, are Access-only. _Enforced
    (main)_ for setting an email, refusing one another local account matches: `src/domain/admin-accounts.ts`;
    `test/admin-reports.test.ts` ("set-email"), `test/cli.test.ts`.
  - _Enforced (main)_ for unsuspending, the admin API's unsuspension with its credential epoch kept, logged with the
    Access identity; it is how a suspended OAuth admin is recovered: `src/domain/admin-accounts.ts`;
    `test/admin-suspension.test.ts` ("POST /admin/accounts/unsuspend"), `test/cli.test.ts`.
  - _Enforced (main):_ custom emoji, announcement, trends and invitation writes (`/admin/emojis`,
    `/admin/announcements`, `/admin/trends`, `/admin/invitations` and their `kopje-admin` commands) are Access-only,
    refused to the import token and import sessions in the Store transaction, and logged with the Access identity;
    `src/domain/announcements.ts`, `src/domain/trends.ts`, `src/domain/account-invitations.ts`.
  - Tests: `test/local-emojis.test.ts` ("is refused for the import token and import sessions"),
    `test/admin-announcements.test.ts` ("is refused for the import token and import sessions", "answers
    announcement-not-found and refuses every authority but Access"), `test/admin-trends.test.ts` ("refuses anyone but
    the Access admin"), `test/account-invitations.test.ts` ("refuses every authority but the Access admin, writing
    nothing"), `test/cli.test.ts`. Invitations are data, not configuration: a dump carries them and an import replaces
    them (AUTH-9).
- **AUTH-6: a user acts only on what that user may touch.** User operations take the acting account from the validated
  viewer, never from the body or path, and check ownership or VIS-1 access to every referenced resource in the same
  transaction. Admin, setup and federation operations use their own rules (AUTH-5, SETUP-2, ID-6), the Mastodon admin
  API VIS-29.
  - _Enforced (main)_ for accounts and OAuth: `src/domain/accounts.ts`, `src/domain/oauth.ts`; `test/oauth.test.ts`
    ("does not revoke a token of another client"). _Enforced (main)_ for statuses and notifications:
    `test/statuses.test.ts` ("cannot edit someone else's status", "gives the source for editing to the author only"),
    `test/notifications.test.ts` ("only the viewer’s own notifications").
  - _Enforced (main)_ for scheduled statuses: every read and change of `scheduled_statuses` is the owner's (R26), so
    another account's is not found (404); its media is the poster's own; publication runs as the owner through a post's
    checks, and an account suspended meanwhile publishes nothing. `src/domain/scheduled-statuses.ts`, kept alone on the
    table by `test-node/policy-boundary.test.ts`; `test/scheduled-statuses.test.ts` ("never shows or changes another
    account's scheduled status", "nothing leaks before publication").
  - _Enforced (main)_ for a status's app: the app a post records is the validated credential's client (a scheduled
    status's, taken when scheduled), never a field of the body; `src/domain/scheduled-statuses.ts`;
    `test/statuses.test.ts` ("ignores an application or application_id the request sends").
  - _Enforced (main)_ for annual reports: every read and change of `annual_reports` is the owner's (R44) and of the
    caller's own year, so another account's report answers as one that does not exist; `src/domain/annual-reports.ts`,
    `test-node/policy-boundary.test.ts`; `test/annual-reports.test.ts` ("shows the owner's report of a year, read or
    not, and no one else's", "marks the owner's report read at the Store's time, which the list then leaves out").
- **AUTH-7: opaque credentials are unguessable and stored as digests.** Client ids and secrets, codes and access tokens
  are 32 random bytes. Codes and access tokens are stored and looked up only by their full SHA-256, at token info and
  introspection too, so a lookup reveals no prefix; a hit and a miss differ in time, and what keeps a token from being
  found by trying is its entropy (app registration is anonymous). _Enforced (main):_ `src/security/tokens.ts`,
  `src/domain/oauth.ts`; `test/oauth.test.ts` ("stores only digests of tokens and codes").
  - A Web Push subscription keeps the access token it was made with, for the payload's `access_token` (Mastodon's), only
    sealed: AES-GCM under a key derived from `VAPID_JWK`, which the Store never holds, bound to the token's digest.
    _Enforced (main):_ `src/security/web-push.ts`; `test/web-push-crypto.test.ts` ("opens a sealed token only with its
    key and digest (AUTH-7)").
- **AUTH-8: a web session is an OAuth token of the web UI, and nothing else.** The web UI is an ordinary OAuth client:
  `/login` sends the browser to `/oauth/authorize` (Access, WEB-1) with a PKCE S256 challenge. A session is an access
  token of the web client (AUTH-1, AUTH-7) with a fixed lifetime of 7 days, in an opaque `__Host-` cookie (HttpOnly,
  Secure, SameSite=Lax, Path=/), minted only by the server at the callback, never taken from a URL. Use never extends
  it, so a session ends within 7 days of its sign-in, the bound the accepted risks on an orphaned session token and on
  Access changes rely on ("Keys, OAuth, apps and sessions"); the 7 days are a value chosen for now
  (`SESSION_LIFETIME_MS` in `src/domain/web-session.ts`), reopened when use shows it too short or too long.
  - The Store keeps the attempt (state, challenge, return path, the digest of the presented session cookie) under the
    digest of an opaque id; the browser's 10-minute `__Host-` login cookie holds only that id, and nothing else from the
    browser is trusted for it. Attempts are keyed per browser, expire after 10 minutes and are pruned; `/login` is
    limited to 10 per minute per client IP, so no shared cap exists that an anonymous party could fill to lock anyone
    out.
  - The callback consumes the attempt once and the code, which must be bound to the attempt's challenge. A callback
    without the login cookie, with another state, or with a code bound to another challenge starts nothing (session
    fixation, login CSRF), and a stale callback leaves the newer login cookie in place.
  - Sessions of one browser and one account form a family: a new session deletes the family's live one and every session
    the browser presented; a session of another account, or a family that records no account, ends the family and starts
    its own, so a retired session cannot sign it out. Sign-out deletes the presented and the live session and ends the
    family, so a sign-in started before it installs nothing.
  - Every retired session is a deleted token row, refused by cookie and as a bearer token alike; suspension, expiry and
    "sign out other sessions" end sessions too. An ended family's record outlives every attempt naming it, so expiry and
    the sweep cannot lift the fence. "Sign out other sessions" also deletes the web client's unexchanged codes for the
    user, so their sign-ins in flight install nothing.
  - Only a signed-in browser's sign-out (Origin and form token, WEB-4) can end a family. Authorizations and sessions are
    listed and revoked only by a session of the web client, for the viewer's own tokens (AUTH-6). _Enforced (main):_
    `src/domain/web-session.ts`, `src/web/session.ts`, `src/app/web.tsx`.
  - `test/web-session.test.ts` ("signs in through Access and sets an opaque, HttpOnly, Secure, SameSite session cookie",
    "refuses a callback without the login cookie, or with another state", "uses a code once", "consumes a sign-in
    attempt once", "keeps one session per browser", "trusts nothing but the attempt id from the login cookie", "leaves
    the newer sign-in in place when a stale callback arrives", "installs nothing from a callback that arrives after
    sign-out", "signs out the newer session when sign-out carries the session it replaced").
  - `test/web-session.test.ts` ("keeps the sign-out fence when the session expires and is swept", "fences the sign-ins
    in flight of the sessions \"sign out other sessions\" ends", "retires every replaced or signed-out session for
    cookies and bearer use alike", "lets no anonymous flood of sign-ins or failed callbacks lock out the owner",
    "expires a session after its lifetime", "does not take an API token for a session", "signs out, and the cookie
    authenticates nothing afterwards", "signs out the other sessions only", "lists the authorized apps and revokes
    one").
  - The remote-interaction follow: _Enforced (main):_ the web client's scopes include `write:follows`; a session issued
    without it signs in again rather than gaining it, and the callback retires it as it replaces it; a session that is
    gone is dropped. `src/domain/web-session.ts`, `src/app/interaction.tsx`; `test/interaction.test.ts` ("sends a
    session without write:follows to sign in again before fetching anything, and retires it", "starts a family of its
    own when the upgrade signs in another account", "never reuses a family recorded without its account", "drops a
    revoked, expired or suspended session", "sends a session without write:follows, or none, to sign in and back to the
    look-up").
- **AUTH-9: an account is made only by setup or by its invited identity's own sign-in.** Registration through the API
  stays closed (MD-1), and passing the sign-in application's Access policy makes no account. The Access admin invites an
  email with a username (at most 10 pending; an email or username a local account or another invitation has is refused).
  The 10 (`MAX_ACCOUNT_INVITATIONS` in `src/platform/stored-bounds.ts`, also held by a trigger of migration
  `0081_account_invitations`) follows the deployment's about 10 local accounts, since an invitation ends when its
  account is made.
  - Every stage that matches an email uses the sign-in's one rule, SQLite's `lower()` (ASCII case only, no trim;
    `src/platform/login-email.ts`): the sign-in, the invitations, the OAuth admin's match and set-email (VIS-29), the
    Access admin (AUTH-5) and setup's admin email checks. A Unicode case variant is another email, and the account takes
    the invitation's email. An identity that two local accounts match (an import can hold emails that differ in ASCII
    case) signs in to neither.
  - The approval `POST /oauth/authorize` of an identity with no account, after the Access assertion (AUTH-4) and the
    `Origin` (WEB-1), makes the account in one Store transaction that checks again that the identity has no account and
    exactly one invitation and that the username is free, then removes the invitation; the consent page writes nothing.
    An identity that has an account by then is signed in to it: one identity makes one account.
  - Making an account is a write: under the env's or the Store's maintenance (OPS-1) it is refused before the key is
    made, while existing accounts still sign in. The account is made by the same code as the setup's admin. _Enforced
    (main):_ `src/app/authorize.tsx`, `src/domain/account-invitations.ts`, `src/domain/setup.ts`;
    `test/login-email.test.ts`, `test/oauth.test.ts` ("refuses an identity that two local accounts match, picking
    neither").
  - `test/account-invitations.test.ts` ("refuses an identity without an invitation, and keeps registration through the
    API closed", "refuses an invited email without a valid Access assertion, making nothing", "refuses a decision posted
    from another origin, making nothing (WEB-1)", "refuses, writing nothing, when a local account took the username
    after the invitation", "makes one account when two first sign-ins of the same identity overlap").
  - `test/account-invitations.test.ts` ("matches an email by ASCII case only, as the login does, and gives the account
    the invitation’s spelling", "signs in to the account another first sign-in made after its code found none", "makes
    no account under maintenance, from the env or the Store, while an existing account signs in", "rolls the whole
    account back when its last write fails, and works on the next sign-in").
  - An invitation in a restored dump is honoured like one the admin added; the dump could add a local account with any
    email anyway (R8), and the person must still pass Access.

### Web (WEB)

- **WEB-1: the consent decision cannot be forged cross-site.** Both methods of `/oauth/authorize` answer only on the
  instance domain, compared with the request URL's host (no header is read; the domain is stored as one canonical host,
  [dump-format.md](dump-format.md)). On any other host they give WEB-6's answer before the Access assertion is verified,
  never a redirect to the client, so the consent page names the instance domain.
  - `GET /oauth/authorize` issues nothing. The `POST` requires a valid Access identity, an `Origin` equal to the
    instance origin (missing, `null` or foreign answers 403) and `decision=approve`; the Store revalidates client,
    redirect URI, scopes and account when it writes the code. _Enforced (main):_ `src/app/authorize.tsx`,
    `src/domain/oauth.ts`, `src/platform/store-admin.ts`; `test/ops-authority.test.ts` ("stores the domain as setup
    does, lowercase and IDNA to ASCII, and refuses a value that is not a domain").
  - `test/oauth.test.ts` ("moves the consent page to the instance domain, before verifying Access (WEB-1, WEB-6)",
    "refuses a decision posted on another host, issuing nothing (WEB-1, WEB-6)", "judges the host by the request URL,
    never by a Host header (WEB-1)", "shows the consent page when the domain was configured by hand in another spelling
    (WEB-1)", "refuses a decision posted from another origin, a null origin or none (WEB-1)", "refuses an account
    suspended between the consent page and approval").
- **WEB-2: Kopje's HTML pages cannot be framed, scripted or cached.** Every value is rendered escaped. Web UI pages send
  a CSP of `default-src 'none'` with only `style-src 'self'`, `img-src 'self' https:`, `form-action 'self'`,
  `base-uri 'none'` and `frame-ancestors 'none'` (no script source), and `X-Frame-Options: DENY`.
  - Pages of a signed-in user and the sign-in flow send `Cache-Control: no-store` and `Referrer-Policy: same-origin`;
    public pages may be kept 60 s and vary with `Accept`. Not `no-referrer`: under it browsers post a same-origin form
    with `Origin: null`, which WEB-1's check refuses. _Enforced (main):_ `src/app/web-headers.ts`;
    `test/web-session.test.ts` ("is never cached, framed or opened to other origins"), `test/web-read-seam.test.ts`
    ("preloads the fingerprinted stylesheet each page links, and keeps the CSP and caching").
  - Public pages and the embed add `media-src 'self' https:` for inline video and audio, which request nothing before
    they are played (`preload="none"`, no autoplay); no other page's CSP has it. `test/web-pages.test.ts` ("sends a CSP
    naming only the L1 bundle … and none on the others").
  - The consent page alone has no `form-action`, as Mastodon's authorization pages: browsers check it on every redirect
    of a form submission, and the decision's 302 may lead on to origins and schemes Kopje cannot know. The page holds
    only Kopje's own form, posting to this origin, no script and no user HTML. _Enforced (main):_
    `src/app/authorize.tsx`, `src/web/pages/oauth.tsx`; `test/oauth-pages.test.ts` ("send the consent page without
    form-action, its form carrying the verified redirect URI"), `browser/pages.spec.ts` ("consent: approving follows the
    app's redirect on to …", "consent: under form-action self, the redirect to the app is blocked"),
    `test/oauth.test.ts` ("logs in through Access and calls the API with the token").
  - A browser's 404, 500 and 503 pages send the public pages' headers for 404 and the private pages' with `Vary: Accept`
    otherwise; only page routes and paths outside the document namespaces negotiate. `src/app/error-pages.tsx`;
    `test/error-pages.test.ts`.
  - The embed page, `/@username/:id/embed`, which oEmbed names for other sites to frame as Mastodon's, sends neither
    `frame-ancestors` nor `X-Frame-Options`, allows exactly one script (`/assets/embed-status.js`, which only answers
    the embedding page's height request) and may be kept 180 s. It shows only what its status page shows (VIS-4), with
    no form or signed-in state. _Enforced (main):_ `src/app/public-pages.tsx`; `test/oembed.test.ts` ("may be framed by
    any site", "leaves every other page unframable").
  - `/setup`: _Enforced (main):_ the same CSP, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin` and
    `Cache-Control: no-store` on every page; `src/app/setup.tsx`; `test/setup.test.ts` ("WEB-2, WEB-3, WEB-5: is never
    cached, framed, scripted or opened to other origins").
  - `/authorize_interaction`: _Enforced (main):_ the web UI's script-free CSP and `Cache-Control: no-store` on every
    answer, signed in or not; `src/app/interaction.tsx`; `test/interaction.test.ts` ("renders the look-up form,
    prefilled and with the session’s token", "refuses a missing, null or foreign Origin and a missing or wrong token,
    writing and fetching nothing").
  - Public pages with the L1 bundle ([web-pages.md](web-pages.md)): _Enforced (main):_ their CSP adds exactly
    `script-src` with the bundle's URL (never `'self'`, inline or `unsafe-*`) and
    `require-trusted-types-for 'script'; trusted-types 'none'`, from the same build value as the page's `<script>`. The
    bundle writes no HTML, script or script URL, and is served directly as JavaScript with `nosniff`; their 404 and 410
    pages keep the script-free CSP. `src/app/public-pages.tsx`, `scripts/build-assets.mjs`.
  - `test/web-pages.test.ts` ("sends a CSP naming only the L1 bundle"), `test/web-interaction-tabs.test.ts` ("mark every
    page noindex, with the tab’s cursor-less URL canonical, and load the L1 bundle"), `test-node/client-assets.test.ts`
    ("is committed as the bytes a rebuild gives"), `test-node/stylesheet.test.ts` ("serves the fingerprinted assets as
    immutable").
  - The copy control: _Enforced (main):_ every public page works without script. The bundle's controls copy a handle,
    status URL or embed code with `navigator.clipboard.writeText`, writing the catalogue's result text from `data-*`
    attributes as `textContent`, so it holds no UI text, fetches nothing and needs no Trusted Types policy.
    `src/client/copy.ts`, `src/client/local-time.ts`, `src/client/dialogs.ts`.
  - `test-node/copy.test.ts` ("shows each control and copies its value, writing the page’s result text, again on every
    click", "writes the page’s failure text when the clipboard refuses", "leaves the controls hidden without the
    Clipboard API, and a control without a status element"), `test-node/client-assets.test.ts` ("holds no UI text of the
    catalogue"), and the browser job under the production CSP.
- **WEB-3: CORS is open only where no ambient credential exists.** Wildcard CORS without credentials applies only to
  `/api/*`, `/oauth/token`, `/oauth/revoke`, `/oauth/userinfo` (bearer tokens), and for GET to `/.well-known/*`,
  `/nodeinfo/*` and local actor documents, as Mastodon opens them. `/oauth/authorize`, `/admin/*`, `/setup` and the web
  UI send none; the profile page is open only as the actor document, not as HTML. The API exposes `Link` and
  `Mastodon-Async-Refresh`.
  - _Enforced (main):_ `src/app/app.ts`; `test/oauth.test.ts` ("opens the API and token endpoints to browser clients,
    errors included"), `test/federation.test.ts` ("documents open to browsers", "opens the profile page only as the
    actor document, not as HTML"), `test/async-refreshes.test.ts` ("exposes the header to browser clients"); no CORS on
    UI routes for a foreign `Origin` (`test/web-pages.test.ts`, `test/web-session.test.ts`), nor on `/setup`, preflight
    included (`test/setup.test.ts`). _Gap:_ no test sends `/admin/*` a foreign `Origin`.
- **WEB-4: the web UI applies WEB-1 to every state change.** Each form that changes state checks `Origin` and its
  session; a return or redirect target is a validated local path.
  - _Enforced (main):_ every POST first requires `Origin` equal to the instance origin (missing, `null` and foreign
    answer 403 before the body is read), then the session and an anti-forgery token derived from it (SHA-256 of the
    session token under its own context, compared in constant time). `src/web/session.ts`, `src/app/web.tsx`;
    `test/web-images.test.ts` ("refuses a foreign, null or missing Origin and a wrong token before any transformation").
  - The only redirect targets are fixed local paths and the sign-in's return path, which must start with exactly one `/`
    and contain no backslash, whitespace, control character, `.` or `..` segment, or percent-encoded slash, backslash,
    dot, control or `%`, and resolve to a same-origin path of the same form, so normalization cannot make `//host`;
    anything else becomes `/settings`. A legacy permalink moves to the author's stored username.
  - `test/web-session.test.ts` ("refuses a missing, null or foreign Origin on every form", "refuses a missing or wrong
    anti-forgery token on every form", "accepts only local paths (WEB-4: unsafe return path)", "returns after sign-in
    only to a validated local path", "trusts nothing but the attempt id from the login cookie").
  - `/setup`: _Enforced (main):_ every POST, the `SETUP_TOKEN` sign-in included, first requires the instance `Origin`;
    every other POST then requires its authorizing session (SETUP-2) and a token derived from it under its own context.
    The only redirect target is `/setup`. `test/setup.test.ts` ("WEB-1, WEB-4: refuse a missing, null or foreign Origin
    on every form", "WEB-4: refuse a missing or wrong anti-forgery token on every form", "WEB-1: refuses a sign-in
    posted from another origin, a null origin or none").
  - `/authorize_interaction`: _Enforced (main):_ a GET fetches, stores and follows nothing. The look-up and the follow
    are POSTs checked as above. A session that is gone or lacks `write:follows`, or a Store refusing writes (503), is
    refused before any fetch and judged again where the result is stored. Resolution goes through ID-2, NET-1, NET-3 and
    VIS-30, and what it shows follows VIS-4. The target survives sign-in in the server-side attempt, never the return
    path; following goes through the follow service.
  - `src/app/interaction.tsx`, `src/domain/interaction.ts`; `test/interaction.test.ts` ("renders the look-up form",
    "keeps a URL target with an encoded slash through sign-in", "stores no target that is not a bounded URL or address",
    "refuses a missing, null or foreign Origin and a missing or wrong token, writing and fetching nothing", "refuses a
    missing, null or foreign Origin and a missing or wrong token, writing and waking nothing", "refuses a session
    revoked while the target was fetched").
  - `test/interaction.test.ts` ("refuses a session that expires while the target is fetched", "answers 503 before any
    fetch while the Store refuses writes", "answers the Origin before reading the body", "keeps an encoded-slash target
    through a cancelled sign-in", "finds this instance’s accounts and posts by address, profile URL and permalink",
    "tells apart followed, already requested, refused and not found").
  - Following from the viewer's server: _Enforced (main):_ a profile's or status's handoff page (`/@user/interact`,
    `/@user/:id/interact`) answers 200 with a link to `https://<host>/authorize_interaction?uri=<target>`, never a
    redirect. The host must be a DNS name of at least two LDH labels, at most 253 ASCII octets after IDNA and 63 per
    label, with no IP literal, credentials, port, path, query or fragment; anything else answers the same 400 bytes.
    `src/platform/domain-name.ts`, `src/domain/web-pages/interact.ts`.
  - The target is read as its page reads it, so what an anonymous viewer may not see is the ordinary 404 (VIS-4). The
    page reads no session, fetches, stores and signs in nothing, is script-free and sends
    `Cache-Control: private, no-cache`. It still shows the address to search for, for servers whose interaction path is
    another. `test/web-handoff.test.ts` ("render the dialog’s form without a server: script-free, never kept by a shared
    cache", "link to the server’s /authorize_interaction with the read’s actor or status URI, writing and fetching
    nothing", "refuse every server that is not a bounded DNS name with the same 400 bytes, showing nothing given",
    "answer the ordinary 404 for every target its page would not show, a suspended account’s included", "read no
    session: the same answer with and without one").
- **WEB-5: responses declare their type.** API and federation responses carry their exact JSON media type and
  `X-Content-Type-Options: nosniff`. _Enforced (main):_ one middleware sets `nosniff` on every response;
  `src/app/app.ts`; `test/inbox-statuses.test.ts` ("WEB-5: responses declare their type").
  - API answers also carry Mastodon's API policy,
    `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; form-action 'none'`, `X-Frame-Options: DENY`
    and `Referrer-Policy: same-origin`: every answer under `/api/*` (streaming excepted, MD-8) and of `/oauth/userinfo`,
    errors and gates included; a CORS preflight is answered before them. `src/mastodon/caching.ts`;
    `test/api-headers.test.ts` ("every API answer carries the API's security headers", "a preflight, streaming and the
    answers outside the API carry none").
  - Web UI pages: _Enforced (main):_ `text/html; charset=UTF-8` and `nosniff` on every page and error page; static
    assets get `nosniff` from `public/_headers`; `test/web-pages.test.ts`, `test/web-session.test.ts`,
    `test/error-pages.test.ts`, `test-node/stylesheet.test.ts`.
- **WEB-6: after setup, nothing is served, accepted or issued on another host.** Once setup has fixed the domain, a
  request whose URL host is not it (no header is read) gets no content, sets no cookie, writes nothing and issues no
  code or token: GET and HEAD get a 301 to the same path and query on `https://<domain>` (`no-store`, so a later domain
  change is not shadowed), any other method 421. Before setup nothing changes (SETUP-1).
  `src/platform/instance-host.ts`, `src/app/app.ts`.
  - Answered on any host: `/health`; the admin API, which authenticates itself and which the CLI reaches on its own
    hostname ([cutover-runbook.md](cutover-runbook.md)); media's capability URLs, the media proxy's 404 and `/`, which
    read no Store; a request no route serves; and the static assets.
  - Answered before the host: the env's maintenance and configuration 503s; a CORS preflight on an API or document path
    (204, as Mastodon's `Rack::Cors` answers before its host authorization); `/oauth/authorize`'s checks (WEB-1); an
    inbox POST's body within `INBOX_BODY_LIMIT`, and in spool mode the spool (202).
  - A spooled inbox request goes to the legacy instance while a cutover is rolled back, is requeued while the env is in
    maintenance or the Store refuses writes or has no domain, and is otherwise dropped for its host
    (`kopje.inbox.refused`, 421) before any signature, signed fetch or activity.
  - A snapshot rescue serves only on the domain the snapshot records, or for a row without one the stored domain, never
    inferred from the row; without a domain the row is not served (503). The cron, the Queue's other work and the Store
    have no request host. _Enforced (main):_ `src/federation/inbox.ts`, `src/federation/snapshot.ts`,
    `src/domain/snapshot.ts`; `test/media-proxy-route.test.ts` ("answers 404 to GET and HEAD of /media_proxy on any host
    without a Store, R2 or network read").
  - `test/instance-host.test.ts` ("moves a GET or HEAD on another host to the same path and query on the domain",
    "answers 421 to any other method on another host, writing nothing", "keeps the domain's own spellings: case, the
    default port, and the Host header", "answers the health check, the admin API, media and paths no route serves on any
    host", "changes nothing before setup has fixed the domain", "reads the domain once more only where the route does
    not read it", "drops a spooled inbox request to another host at replay, applying nothing", "serves a rescued
    snapshot only on the domain it records, or a legacy one on the stored domain").
- **WEB-7: no cache hands one caller's API answer to a caller whose answer differs.** Every answer under `/api/*`
  (streaming excepted, MD-8) and of `/oauth/userinfo` carries `Cache-Control: private, no-store`, errors, maintenance
  and gate answers included, but a 2xx answer the route table declares public; a CORS preflight carries none.
  - A route that reads the bearer token (any access but `public`, AUTH-2) may be public only to a request without an
    `Authorization` header, with `Vary: Authorization` (and `Accept-Language` where read); any `Authorization` header
    makes it `private, no-store`, as Mastodon's `enforce_cache_control!`. Only a route that never reads a token may be
    public to every request, and the route table refuses any other. The API reads no cookie, so a cache that honours RFC
    9111 never serves a caller an answer that does not fit.
  - _Enforced (main):_ `src/mastodon/caching.ts`, `src/mastodon/routes.ts`; `test/suspended-tokens.test.ts` ("drops the
    replaced answer's headers"); `test/api-caching.test.ts` ("an authenticated read is private", "the app registration
    is private", "an error answer is private", "a refused token is private and varies by Authorization", "a thrown error
    is private", "an unavailable Store's answer is private", "a maintenance answer is private", "an unknown API path is
    private", "an off-domain answer stays private", "userinfo is private").
  - `test/api-caching.test.ts` ("an anonymous public read", "any Authorization header makes it private", "trending
    statuses vary by language", "an everyone read", "a token-reading instance route varies by Authorization", "the block
    list varies by Authorization under every setting", "a preflight carries no Cache-Control", "streaming keeps its own
    headers", "only routes that never read a token declare EVERYONE", "decides every declaration, status class and
    Authorization").

### Setup (SETUP)

- **SETUP-1: nothing is published before setup.** Federation paths answer 503 until `/setup` has fixed the domain;
  sign-in answers 503 until Access is configured. The wizard's steps before the bootstrap write only a draft in the
  setup session. _Enforced (main):_ `src/federation/setup-gate.ts`, `src/domain/federation-reads.ts` (the self-gated
  federation reads), `src/app/authorize.tsx`; `test/app.test.ts` ("answers 503 on federation routes until setup has
  fixed the domain"), `test/federation-store-calls.test.ts` ("answers the setup 503 from the one read before setup"),
  `test/oauth.test.ts` ("answers 503 until Access is configured"), `test/setup.test.ts` ("confirms the host the request
  came to, and refuses workers.dev, IP addresses and ports").
- **SETUP-2: `SETUP_TOKEN` only bootstraps.** `/setup` changes require `SETUP_TOKEN` (at least 32 characters), compared
  as fixed-size digests (AUTH-5). Once the domain and admin exist, the token cannot change the domain, the admin or the
  Access configuration.
  - _Enforced (main):_ the token opens a setup session: an opaque id in a `__Host-` cookie (HttpOnly, Secure,
    SameSite=Strict) for at most an hour, of which the Store keeps only the SHA-256. Each setup operation authorizes in
    its own transaction: a setup session only while nothing is bootstrapped (any configuration row or local account
    counts), the admin's web session only afterwards.
  - After bootstrap the admin may see the status, run the checks and reconcile the Access applications (keeping
    `admin_email` and the domain), never change the domain or the admin. `src/domain/setup.ts`, `src/app/setup.tsx`;
    `test/setup.test.ts` ("a reused setup token opens nothing", "a setup session opened before bootstrap cannot change
    the domain, the admin or Access", "shows the status to the admin, runs the checks, and reconciles Access with a new
    token", "refuses a signed-in user who is not the admin", "AUTH-5: refuses when SETUP_TOKEN is unset or shorter than
    32 characters").
  - A reconciliation reserves a lease with a Store-issued deadline before its first Cloudflare call and renews it at a
    checkpoint before every write; a checkpoint refuses a superseded run or one whose authority ended. The Worker sends
    nothing with less than 15 s left, aborts each request at the deadline or after 10 s, and a reservation is superseded
    only 30 s after its deadline.
  - So no request of a run is in flight once a newer run may reserve, as long as the Worker's and the Store's clocks
    differ by less than the 30 s grace minus the 10 s request bound. Before any write the run checks that the team is
    the selected account's organization, and it changes only objects whose ids it recorded or a single checked object of
    its name.
  - `test/setup-access.test.ts` ("a run paused before its reservation makes no external write after bootstrap", "a run
    whose checkpoint answer arrives after its lease dispatches nothing; the next waits out the grace", "stops at the
    next checkpoint when the admin’s session expires during the run", "refuses a team that is not the selected account’s
    organization, before any write", "refuses a reusable policy attached to other applications").
- **SETUP-3: bootstrap happens once.** The domain, the Access configuration, `admin_email` and the first admin's account
  are written in one Store transaction that fails if any configuration row or local account exists, so concurrent
  requests cannot create two. It also refuses while a reconciliation runs or is unresolved, or when the session's Access
  outcome is not the latest completed revision, and ends every setup session.
  - _Enforced (main):_ `src/domain/setup.ts`; `test/setup.test.ts` ("SETUP-3: concurrent bootstraps create one admin",
    "SETUP-3: refuses when … is configured already", "SETUP-3: refuses when a local account exists already", "SETUP-3:
    writes the domain, the Access configuration and the admin together", "SETUP-3: a failure at the last insert rolls
    the whole bootstrap back"), `test/setup-access.test.ts` ("only the latest completed run bootstraps", "bootstrap
    waits while a run is in progress", "a failure after external write … of 4 leaves the state unresolved").
- **SETUP-4: the Cloudflare API token is transient.** It is used only within the request that received it and is never
  stored, logged or returned. _Enforced (main):_ it is read from one POST's form and sent only to `api.cloudflare.com`
  as a bearer token, never rendered, put in a cookie or redirect; redirects are refused. A failure is reported as a
  fixed category with the step, the HTTP status and the API's validated numeric error codes, no text of the answer or a
  thrown error (DATA-5).
  - `src/platform/cloudflare-api.ts`, `src/app/setup.tsx`; `test/setup-access.test.ts` ("SETUP-4: uses the API token in
    its own request only, and never stores, logs, renders or redirects it", "shows no fragment of the token for an
    echoed error across a truncation boundary, a thrown name or a redirect").

### Network (NET)

- **NET-1: document fetches are bounded and public-only.** The safe loader fetches https only, refuses URLs with
  credentials, literal IPs, `localhost` and single-label hosts, checks that the name resolves to public addresses,
  re-checks every redirect hop (same origin, at most 5), stops at 1 MiB and 5 s for the whole load, and honours abort
  signals.
  - A signed request answered 400 or 401 is sent once more at once, signed with RFC 9421 by the same key (`@method`,
    `@target-uri`), after the same checks and within the same load, hop by hop, where Mastodon 4.7's `Request#perform`
    resends from its first URL ([mastodon-deviations.md](mastodon-deviations.md), "Outbound HTTP signatures").
  - Search resolution's requests follow the same rules with Mastodon's `FetchResourceService` Accept; an alternate's
    request follows no redirect and takes a 200 only. A `text/html` body is read only when its alternate is needed,
    whole, refused past 1 MiB (Mastodon's `body_with_limit`), within its own 5 s and the request's deadline.
  - _Enforced (main):_ `src/federation/loader.ts`; `test/loader.test.ts`, `test/resolve-alternate.test.ts` ("sends
    Mastodon's Accept on the first request and on the alternate's", "follows no redirect of an alternate: the page's
    resolves nothing, the header's falls back to the page", "resolves nothing for an alternate on a blocked domain or at
    a private address", "resolves nothing for a page past DOCUMENT_BODY_LIMIT, by Content-Length or as read").
  - Every global `fetch()` is also strictly public: `global_fetch_strictly_public` routes it through Cloudflare's front
    door, so a host in the instance's own zone gets its route's Workers and security settings instead of reaching the
    zone's origin, which the host and DNS checks cannot see (Cloudflare docs, Compatibility flags, "Global fetch()
    strictly public"). Durable Object stubs and in-process `app.fetch` are not global fetches.
  - _Enforced (main):_ the flag in `wrangler.jsonc` and `/deploy/wrangler.jsonc`; `test-node/wrangler-configs.test.ts`
    ("shipped Kopje Worker configs"). A running Worker without it fails the health report's `runtime` check
    (`src/app/health.ts`; `test/health-runtime.test.ts` ("runtime check in healthReport")).
- **NET-2: deliveries reach only the audience's inboxes.** Inboxes come from the stored audience and are deduplicated by
  shared inbox. Targets pass NET-3, and a non-public activity is never sent to a redirect target. _Enforced (main):_
  `src/domain/deliveries.ts`, `src/federation/delivery.ts`.
  - A follower's or poll voter's inbox (its shared inbox, else its personal one, chosen before it is judged) is used
    only when it is text of 1 to 4,096 UTF-8 bytes without NUL, on every path that stages targets, a moderation job's
    staged rows judged again; targets already recorded keep theirs. `src/domain/audience.ts`;
    `test/reach-inboxes.test.ts`, `test/admin-suspension.test.ts`.
  - An activity without `to` (a Like, Follow, Accept, Reject, Block or their Undo) goes to the recipient's shared inbox
    when it has one; R38's severing `Reject` goes to the personal inbox, as Mastodon's `reject_remote_follows!` sends
    it. A row to a host marked unavailable is given up unsent but a `Follow` (RES-5).
  - A remote actor's shared inbox is the one Mastodon 4.7.5 reads, kept only when Kopje POSTs to the URL Mastodon POSTs
    to for its spelling; otherwise the personal inbox is used, never a guessed one. `src/federation/remote-actor.ts`;
    `test/remote-actor-images.test.ts` ("keeps a spelling only where Kopje POSTs to Mastodon's URL").
  - A shared-inbox row answered 404, 405 or 410 moves in place (same lane, within its attempts) to a distinct personal
    inbox on the same origin: that of the first available recipient its provenance names (VIS-30) among the activity's
    first `FALLBACK_AUDIENCE_MAX` audience accounts or, without provenance, of an audience account whose shared inbox
    the row's inbox still is. A follower is no candidate, and a forward's row without provenance does not move. The
    candidates' read is bounded (RES-7).
  - `test/deliveries.test.ts` ("the shared-inbox fallback by the row's provenance", "reads the provenance's candidates
    by key, flat as other rows grow", "moves a Follow and its Undo to the personal inbox once when the shared inbox
    answers 404").
  - The path from claim to POST (key loading, DNS, signing, each POST) runs under one deadline, the earlier of 30 s and
    10 s before the 60 s lease ends, checked after the key loads and right before each POST; a stale lease's completion
    settles nothing.
  - A lane is `(actor, inbox origin)`: everything an actor sends one server arrives in order, so a later `Update` or
    `Delete` cannot overtake the `Create`. A forwarded `Delete` (VIS-3) is one intent per local booster or quoter,
    signed by it in its own lanes, never by one owner for another's audience. It stays behind the `Create` of its
    quoting statuses in each lane, and its shared-inbox fallback moves a row in place for a single recipient behind the
    inbox only.
  - A POST answered 400 or 401 is sent once more, signed with RFC 9421 (`@method`, `@target-uri`, `content-digest`) as
    Mastodon 4.7's `Request#perform` does, after the deadline, host and Store checks again; its answer settles the
    delivery, and a retry the deadline leaves no room for fails as transient, never as the first answer. A 413 to a
    `Create` or `Update` of a local public or unlisted Note resends once to the same inbox with the Note by its id (at
    most three POSTs an attempt); any other 413 is permanent; the stored intent is never rewritten
    (`test/delivery-reference.test.ts`).
  - `test/delivery-post.test.ts` ("the RFC 9421 retry", "sends no retry past the deadline", "NET-2: never follows a
    redirect", "NET-2: times out the POST before the lease ends"), `test/deliveries.test.ts` ("NET-2: delivers a public
    status once per shared inbox", "NET-2: a recipient outside the audience gets nothing", "NET-2: an expired lease is
    claimed again"), `test/delivery-regressions.test.ts` ("keeps a Create to a server's shared inbox ahead of an
    Update", "counts slow DNS and slow key loading against the budget", "refuses to send once the lease budget has run
    out").
  - A remote `Follow` cancels, in its receive transaction, the unleased or unexpanded answers of its pair that it
    replaces: every `Accept`, and a `Reject` of the generation it takes over (naming its own or the edge's current id,
    no id, a Misskey pair id, or already superseded). Servers match answers by account pair (Mastodon 4.5's `Accept` and
    `Reject` fall back to it; Misskey 2026.10.0 resolves a `Reject` to the pair), so the new generation's answer must be
    the only one about it.
  - Any other `Reject` (a removal from the followers, a block, a refused request, a suspension's severing) is kept and
    delivered ahead of the new answer while active in its lane: the follower's server may still hold that generation,
    and Mastodon delivers its own `Reject` as a job nothing cancels (see the accepted risks). A `Follow` refused for a
    block records its `Reject` and cancels nothing.
  - An `Undo` of a `Follow` (typed, untyped or by id alone, as Mastodon's `Undo#handle_reference`) cancels and
    supersedes the answers of the generation it undoes, and a Misskey pair `Undo` every answer of the pair. The kind and
    the answered `Follow` are compared byte for byte in SQL (DATA-6), within RES-6's bounds.
  - A leased answer is kept and holds its lane, but its intent is superseded: its next claim, confirmation or failed
    completion deletes it and promotes the lane instead of sending, retrying or giving it up, a failed POST still
    counting toward its host (RES-5); so is an `Accept` a block's `Reject` superseded. Only a POST confirmed before the
    `Follow` or `Undo` committed still goes (see the accepted risks); `kopje.delivery.stale_follow_answer` records each
    by type and step only (DATA-5).
  - A replayed `Accept` (VIS-30) is cancelled as any other answer (`test/handshake-replays.test.ts` ("a replayed Accept
    is the pair's answer")).
  - A held `Reject` is owed only while its pair holds no follow: a stored follow, or an `Undo` naming the held `Follow`
    id or a Misskey pair id, ends it. An `Undo` naming no local target reaches only the pairs a named answer or hold
    finds, so a pair id reaches no other local account's pair by its shape alone.
  - Once replayed, a `Reject` is an ordinary queued answer under the keep rule, with its accepted window: a newer
    `Follow` arriving before its claim keeps it, and an `Undo` of its generation before the claim cancels it
    (`test/reject-replays.test.ts` ("a replayed Reject under NET-2's keep rule")).
  - `src/domain/inbox.ts`; `test/follow-answers.test.ts` ("a Follow keeps the Reject of a generation Kopje no longer
    holds", "a renewal cancels every answer of the pair that is not leased, claimed before or not", "a superseded answer
    under lease gets no further attempt", "a superseded imported answer without an activity type gets no further
    attempt", "the follow-answer check leaves other superseded activities alone"), `test/follow-lifecycle.test.ts`.
- **NET-3: every outbound sink has its own policy.** Any URL derived from remote or user input is fetched only through a
  sink client that applies NET-1's host rules (https, public address, re-checked hops, a hop limit) plus its own budget.
  Credentials and signatures never follow a redirect to another origin, and Fedify's sending and queueing are not used.
  - The DNS check does not pin the address the request connects to: protection against DNS rebinding rests on production
    `deps.fetch` being the Worker's global fetch, never a service binding, which NET-1 makes strictly public.
  - Documents as NET-1, tighter where a caller caps them: a collection sync's collections part reads the account's own
    origin only, without redirects and at most 512 KiB a document (`COLLECTIONS_CAPS`); a remote collection item's check
    reads only its candidate authorization on its member's host, without redirects and at most 64 KiB
    (`ITEM_CHECK_CAPS`), within the round's budget and the owner's daily quota (RES-6). _Enforced (main)_ for documents
    and the Fedify rule: `packages/kopje/lint/fedify-usage.js`.
  - Deliveries: _Enforced (main):_ the public-host rules and the DNS check before every POST, the RFC 9421 retry's
    included, no redirects, 30 s; the DNS check lets no host through that Fedify's `validatePublicUrl` refuses.
    `src/federation/delivery.ts`, `src/federation/loader.ts`; `test-node/delivery-host-resolution.test.ts`,
    `test/delivery-post.test.ts` ("NET-3: refuses inboxes that fail the public-host rules", "runs the host check again
    before the retry").
  - Web Push: _Enforced (main):_ the same sink before every POST, no redirects, and the rules that need no lookup at
    registration. `src/jobs/push.ts`, `src/platform/http-url.ts`; `test/push.test.ts` ("NET-3: refuses endpoints that
    are not public https URLs"), `test/push-send.test.ts` ("PUSH-2: the endpoint is an outbound sink at every send",
    "never follows a redirect, and retries instead").
  - Web pages (link verification and link cards): _Enforced (main):_ every hop, a HEAD probe's included, passes the URL
    rules (https, the default port, no credentials, literal IP, local, single-label or trailing-dot host, at most 2,048
    characters), the domain policy and the DNS check before its request; at most 3 redirects to any origin; the request
    carries only accept, user-agent and a bounded accept-language, with redirect `manual`. `src/federation/web-page.ts`.
  - A call is bounded by a deadline (10 s GET, 5 s HEAD), per-call ceilings of subrequests and Store calls, and a
    caller's shared budget charged before each step. Only a 200 HTML or XHTML body whose Content-Encoding workerd
    decodes is read, as a 1 MiB decoded prefix, and scanned within fixed output caps (`src/platform/html-scan.ts`); a
    failure names a closed kind and the hostname only, with nothing partial.
  - `test/web-page.test.ts` ("NET-3: refuses web page URLs that fail the public-host rules before any request", "NET-3:
    reads the domain policy and the DNS check before every hop, the HEAD probe included", "NET-3: follows at most 3
    redirects across origins, each hop re-checked and charged", "NET-3: never requests a redirect target that is not
    public https", "NET-3: sends only the allowlisted headers and never lets fetch follow", "NET-3: counts decoded
    bytes, stops past the cap and cancels the body", "NET-3: ends the whole call at its deadline, a stalled DNS check or
    body included").
  - `test/web-page.test.ts` ("NET-3: a domain-policy answer after the deadline starts nothing", "NET-3: charges DNS
    lookups, requests and Store calls against a shared budget without overspending", "NET-3: the HEAD probe never
    follows and returns the raw Location whatever the status", "NET-3: scans only 200 text/html or application/xhtml+xml
    and cancels other bodies", "NET-3: an unparsable page is a failure with no partial scan", "NET-3: a scan still
    pumping at the deadline returns timeout, publishes no scan and stops", "NET-3: failures carry the host only"),
    `test/web-page-encoding.test.ts` ("NET-3: decodes compressed bodies through workerd's fetch path and cancels them at
    the cap").
  - `test/html-scan.test.ts` ("never finds a rel=me the scripting-off parser does not", "refuses the counterexample",
    "collects no rel=me after a noscript holding a comment, which it reads as raw text", "collects no rel=me after a
    noscript holding", "collects no rel=me after a select start tag", "collects no rel=me after an svg or math start tag
    the region rules refuse", "collects no rel=me hidden in a CDATA section Nokogiri reads in an SVG title").
  - `test/html-scan.test.ts` ("collects no rel=me inside a template", "refuses a rel=me inside a template whatever its
    context", "refuses rel=me after a raw-text element after a table-structure tag in a template", "refuses rel=me after
    a table-structure tag in a template", "latches rel=me after a <%s> in a template", "never finds a rel=me the
    scripting-off parser does not, and returns its first first, after regions"), `test/html-rewriter-facts.test.ts`.
  - A rel=me candidate has the token "me" among its rel tokens, ASCII case-insensitively, as Mastodon's
    `NokogiriHandler.link_rel_include`; a rel past 2,048 decoded characters stops the collection, so a later anchor
    never stands first where Mastodon finds an earlier one (`test/html-scan.test.ts` ("finds the token me past the first
    relTokens tokens of a rel", "collects no rel=me at or after a rel past REL_CHARS")).
  - Search resolution's HTML page (NET-4) is a NET-1 document fetch, decoded as this sink decodes a page
    (`src/platform/html-body.ts`), read whole within 1 MiB and scanned for one alternate href: the first alternate
    `<link>` as Mastodon's `FetchResourceService#process_html` selects it, and none at or after a `<noscript>`,
    `<select>`, `<template>`, `<table>`, `<svg>` or `<math>` start tag, a rel past its cap, or on a `<frameset>` page,
    where lol-html cannot place a `<link>` as an HTML5 tree does.
  - `test/resolve-alternate.test.ts` ("reads and scans a 1 MiB page of <link> elements, %s, within the request's
    deadline"), `test/resolve-extractor.test.ts` ("never takes an alternate other than the HTML5 tree's first", "takes
    no alternate %s"). Each caller's differences from Mastodon's parser are listed in
    [mastodon-deviations.md](mastodon-deviations.md).
  - Local profile link verification (`src/federation/field-links.ts`) runs only from the cron, one claimed account a
    round, within RES-6's budgets; it collects rel=me hrefs, the title and lang, logs the failure kind, skipped contexts
    and hostname only, and HEADs no rel=me found after a `<table>`, so never another link than Mastodon's first. Each
    hop's domain policy is read before and after its DNS check; a failed policy read leaves the value unchecked.
  - Its writes are fenced by the claim token, the credential epoch and availability, so a suspension or maintenance
    during a round stamps nothing; a request already under way may still be sent (Mastodon does not fence it either).
    `test/field-links.test.ts` ("refuses hosts and redirects the sink refuses before any request, and logs the host
    only", "never contacts a host the domain policy refuses", "sends no HEAD when the first rel=me href is %s", "sends
    no HEAD when a rel=me came after a table, whose first rel=me may not be Mastodon's", "logs the rel=me candidates
    skipped for their context on %s, with no URL").
  - `test/field-links.test.ts` ("stamps nothing for an account suspended during a GET, nor once it is unsuspended",
    "retries a round the Store refused during a GET once its hold ends", "discards a late record and finish from an
    older claim", "starts no request and follows no redirect once maintenance is entered during a DNS check", "leaves a
    value unchecked when a policy RPC fails %s the DNS check").
  - The same round checks remote accounts' fields (`src/domain/remote-field-links.ts`): up to 4 hrefs a remote actor
    chose, under the same sink, budgets and hop admission, against the account's profile URL or actor id. Its writes are
    fenced by the claim token, an open claim, the row's generation (new on every insert and change of the links) and
    availability now (R1). `test/remote-field-link-rounds.test.ts` ("refuses an old claim’s record and finish once the
    candidates were removed and the row recreated", "records nothing after %s during a GET, and stops the round",
    "leaves a value whose policy read failed unchecked, and checks it after the hold").
  - Status cards (`src/federation/link-cards.ts`, R43) run only from the cron, at most 6 claims a round, 3 at a time,
    each in at most two GET chains (the page then its oEmbed endpoint, or a host's cached endpoint then the page),
    within RES-6. A claim URL the sink refuses is no card before any network or cache step.
  - An oEmbed endpoint is fetched in the sink's JSON mode: only the User-Agent sent, a 200 of any type read whole within
    64 KiB decoded, fatal UTF-8 and RES-2's JSON caps. A discovered endpoint is upgraded to https and must pass the URL
    rules; a cached template is expanded only when its length, computed first, is within 2,048 bytes
    (`src/federation/card-oembed.ts`).
  - Every hop's domain policy is a Store write, refused in any maintenance and during a dump or import, read before each
    DNS check and again after it, so no redirect, DNS check or request starts once maintenance is entered. A failed read
    releases the claim unattempted; a refused host is no card. Logs carry the failure kind and reason, the chain and the
    hostname only.
  - Records are fenced by the claim token, the row's generation, an open claim, a pending row and the status's
    eligibility now (R43), so an edit, delete, hide or suspension in force at the record attaches nothing (one lifted
    within the round is an accepted risk). A page's `fediverse:creator` is judged against a local account only, with no
    request, by the final URL's host and the account's attribution domains (`src/domain/link-cards.ts`).
  - `test/link-card-rounds.test.ts` ("records the local account a page names and does not credit, judged by the final
    URL's host", "reads one account row, its domains within ATTRIBUTION_DOMAINS_BYTES, with every input at its cap"),
    `test/link-cards.test.ts` ("reads a creator as ResolveAccountService does up to its direct-local resolution, and
    fetches nothing"), `test/card-oembed.test.ts` ("computes the expansion length before building it").
  - `test/link-card-rounds.test.ts` ("gives no card for a blank title, a failed fetch or a refused URL, without
    retrying", "drops the record of a claim whose status was edited or deleted during the fetch", "drops the record of a
    status suspended during the fetch", "starts no fetch and follows no redirect once maintenance is entered during a
    DNS check", "releases a claim unattempted when a policy RPC fails %s the DNS check", "gives no card for a host the
    domain policy refuses, before or after redirects").
  - `test/link-card-rounds.test.ts` ("discards a late record of an older claim", "starts no endpoint request once
    maintenance is entered during chain 2's DNS check", "releases a claim unattempted when a policy RPC of chain 2 fails
    %s its DNS check", "upgrades an http endpoint to https, and tries none of another scheme or one the sink refuses",
    "refuses a claim URL the sink refuses before any network or cache work"), `test/web-page.test.ts` ("NET-3: parses a
    200 of any content type, sending only the User-Agent", "NET-3: reads the whole body within WEB_JSON_BODY_LIMIT bytes
    and refuses one byte more unparsed", "NET-3: shares the hop rules").
  - Card images (`src/federation/card-images.ts`) run only from the cron, at most 3 claims a round, one at a time, in
    the sink's image mode (only the User-Agent sent, a final 200 of any type, a body below 8 MiB refused at the first
    byte past it), hops admitted as above, and the bytes judged by their signature (JPEG, PNG, GIF or WebP) before the
    Images binding reads them.
  - Kopje decodes no image in the Worker: a blurhash's pixels are a second Images output of the same input and
    transformation as raw RGBA, read within 4 × w × h bytes of the checked output's size and refused past it; the
    package check at the repository root refuses a bundle that carries a wasm module.
  - A local upload's blurhash reads the RGBA of its preview within `PREVIEW_RGBA_LIMIT`, given up after `RGBA_CALL_MS`
    or `UPLOAD_SAVE_RESERVE_MS` before the writer deadline and not started with less than `RGBA_MIN_CALL_MS` left, so it
    delays the save by at most `RGBA_CALL_MS`; a failure keeps the upload without a blurhash (`src/platform/images.ts`;
    `test/images-codec.test.ts` ("processImage, the preview blurhash")).
  - _Enforced (main):_ `test/web-page.test.ts` ("NET-3: reads a 200 of any content type within maxBytes", "NET-3: keeps
    a body of exactly maxBytes and refuses one byte more", "NET-3: shares the hop rules, the status rule"),
    `test/card-image-rounds.test.ts` ("refuses a source the sink refuses", "a policy RPC failure leaves the claim
    unattempted", "follows no redirect and starts no request once maintenance is entered during a held DNS check"),
    `test/card-image-process.test.ts` ("the RGBA output is of the same input and transformation as the WebP, read at its
    header size", "encodeRgba refuses a size past its limit or empty before any call", "reads the RGBA within 4 × w × h
    bytes, refusing one more while it is read").
  - Remote media: _Enforced (main):_ a URL the sink refuses, or one on the instance's own host, fails before any network
    step; every hop is admitted before and after its DNS check, the own host refused at every hop; the request is
    unsigned, carries only the User-Agent (and `accept-encoding: identity` when streamed) with redirect `manual`; the
    whole call, reading a returned stream included, ends at the file's deadline (`WEB_MEDIA_TIMEOUT_MS`).
    `src/federation/remote-file.ts`, `src/federation/web-page.ts`.
  - An image is read whole within its kind's cap (avatars, headers and thumbnails below 2 MiB, emoji below 256 KiB,
    attachment images below 16 MiB), counted decoded, then judged without decoding a pixel
    (`src/platform/remote-media-bytes.ts`): its type by its signature, never the remote Content-Type; a walk of its
    whole container; at most 16,777,216 pixels; a non-identity orientation refused; metadata stripped and the output
    checked again. A still of an animated one is remuxed within a still cap, never decoded.
  - Video and audio are streamed only with a Content-Length below 40 MiB and identity encoding, recognized from their
    first 1 MiB (MP4 and M4A without HEIF or QuickTime brands, WebM, MP3, FLAC, WAV; Ogg refused) before more is read;
    the stream errors on any other byte count and holds back the bytes that complete the length until the end is
    confirmed. A failure names a closed kind and the hostname only.
  - `test/remote-file.test.ts` ("NET-3: refuses a URL the sink or the own-host rule refuses before any network step",
    "NET-3: admits every hop before and after its DNS check, follows at most 3 redirects, never lets fetch follow",
    "NET-3: refuses the own host on a redirect as a blocked host", "NET-3: a host the policy refuses, before or after
    its DNS check, is blocked and never requested", "NET-3: cancels a body at its kind cap", "NET-3: ends at the file
    deadline, a stalled DNS check or body included").
  - `test/remote-file.test.ts` ("NET-3: a returned stream errors at the file deadline while its consumer is still
    reading", "classifies failures as permanent or transient, each with the host only", "refuses a stream without a
    length, past the cap or encoded, before reading it", "refuses Ogg, a category mismatch and an image from the prefix,
    cancelling the rest unread", "stores a streamed file whole in R2, and nothing of a short or long one").
  - `test/web-page.test.ts` ("NET-3: reads a 200 whole within maxBytes and returns every hop host, sending only the
    User-Agent", "NET-3: allows the whole call WEB_MEDIA_TIMEOUT_MS", "NET-3: streams exactly the declared length after
    its prefix, asking for identity", "NET-3: the streamed mode refuses", "NET-3: a streamed body shorter or longer than
    its length errors", "NET-3: a returned stream errors at the deadline while its consumer is still reading").
  - `test/web-page-encoding.test.ts` ("NET-3: the streamed mode asks for identity and gets it from an origin that
    negotiates", "NET-3: the streamed mode refuses an origin that answers gzip although identity was asked for"),
    `test/image-still.test.ts` ("makes none past the still cap", "handles a hostile 16 MiB GIF in linear time").
  - `test/remote-media-bytes.test.ts` ("accepts every image type with its real structure", "strips APP1, APP13 and COM
    between scans and after the last scan, and data after EOI", "refuses orientation", "refuses an AVIF with a
    non-identity irot or any imir", "refuses an image past the pixel limit", "recognizes video and audio by their
    containers", "refuses Ogg whatever it carries", "never reads out of bounds or throws on truncated or mutated
    files").
  - Remote avatars, headers, custom emoji and attachments: _Enforced (main):_ only the cron's round fetches them,
    through this sink alone (`src/federation/remote-media.ts`, `src/domain/remote-media.ts`). A slot is claimed only
    while eligible: its URL is still the stored one byte for byte, the account or author is available, an attachment's
    status is not withdrawn and arrived within `MEDIA_CACHE_RETENTION_DAYS`, and no domain block covers the host.
    Admission before each put and the record are fenced by the claim, the slot's generation, its reserved token and that
    eligibility again, with no recorded redirect host blocked.
  - A round has one deadline (240 s): its maintenance first (45 s), then at most 30 files (24 in lane 0, three at a
    time; 6 attachment files in lane 1, one at a time), each started only when its 30 s fits before 220 s; every
    external operation starts only when its budget fits. A streamed video or audio file is admitted, then put to R2 as
    read, exactly its declared length; a refused one's body is cancelled.
  - `test/remote-media.test.ts` ("fetches, verifies and puts a still profile image, and an animated one with its still",
    "fails a file the sink or the verification refuses, recording each failure", "records nothing for a claim whose URL
    changed, whose account was suspended or blocked, or an older claim", "records nothing for a redirect host the domain
    policy covers, nor for another category", "records nothing once the reservation expired, nor for another generation
    of the same claim").
  - `test/remote-media-rounds.test.ts` ("makes the derived own Store calls and puts through a full round of files with
    stills", "starts no request once maintenance is entered during a held DNS check", "starts no operation whose budget
    does not fit what is left of its allocation"), `test/remote-emoji.test.ts` ("enqueue the emoji of a stored Note, a
    newer Update and an Update(Person)", "keeps one slot a domain and url, in either arrival order, and a block of one
    domain retires only its own", "enqueues nothing for a local or unset domain, a covered host or a URL the fetch
    refuses", "stores an emoji with its still, and fails a JPEG one for good").
  - `test/remote-attachments.test.ts` ("enqueues each attachment’s file in lane 1 by its category and its icon in lane
    0", "resets the file of an attachment whose type changes at the same URL", "claims no file of an attachment whose
    status is hidden or has a delete job waiting", "stores a streamed video just under 40 MiB whole, exactly its length,
    and charges it", "cancels a streamed body its admission refuses, putting nothing", "gives up a streamed put at the
    file deadline, keeps the call outstanding, and dooms what lands late", "reads one attachment file at a time while
    profile images go on beside it").
  - Kopje fetches nothing for local emoji. The media processor's container is no sink: it starts with
    `enableInternet: false` and Kopje sets no outbound handler, so R9 reaches nothing (MEDIA-8).
    `test/media-processor.test.ts`, `test/media-processor-steps.test.ts` ("the uninterrupted run completes, releases the
    slot and clears the storage (H2's control)").
- **NET-4: signed fetches stay with their signer.** A document fetched with a signature is cached under a key that
  includes the signing key id and is never served to another key or to the unsigned path; the RFC 9421 retry (NET-1)
  signs with the same key. _Enforced (main):_ `src/federation/federation.ts`; `test/signed-fetch.test.ts` ("caches
  signed documents per signing key", "caches a document fetched through the retry under its signing key").
  - Expiry within 5 minutes: _Enforced (main):_ an entry carries Fedify `kvCache`'s default lifetime of 5 minutes, and
    the KV store reads an expired entry as absent (`src/federation/kv-store.ts`, `src/domain/fedify-kv.ts`);
    `test/kv-store.test.ts` ("honors expires_at with the injected clock"), `test/signed-fetch.test.ts` ("NET-4:
    caches a signed document for Fedify kvCache's default 5 minutes"). A sweep of expired rows: _Planned (KV sweep):_
    nothing deletes expired `fedify_kv` rows yet.
  - _Enforced (main)_ for the fetches of inbound processing and search: a boost's original and its author are fetched
    with the personal inbox owner's key or the instance actor's, never from the signed-document cache. Search with
    `resolve=true` fetches as the instance actor only, for a valid token with the scope that names a user (401, 403 or
    422 before anything is fetched), WebFinger unsigned, and the search judges the token again afterwards.
  - Posting, scheduling and editing fetch their text's unknown mention addresses the same way, after the Store's mention
    gate answers the token in OPS-8's order, the write judging it again (`src/federation/resolve.ts`;
    `test/mention-resolution-store-calls.test.ts`). A signed-in poll read's refresh fetches by its signer's key (DATA-7)
    through the request's memo, never the cache (`src/federation/poll-refresh.ts`;
    `test/poll-refresh-store-calls.test.ts` ("Store calls of a poll read")).
  - A URL that answers 200 with another type is followed as Mastodon 4.7.7's `FetchResourceService`
    (`process_link_headers || process_html`): to its `Link` header's alternate (`rel` exactly `alternate`, type
    `application/activity+json` or the profiled `application/ld+json`) and, when that gives one of Mastodon's nil
    answers, to the first such `<link>` of a `text/html` page.
  - Each alternate is fetched once, as the instance actor, with no redirect or second hop; a failure Mastodon raises or
    the domain policy ends the resolution with nothing (`test/resolve-alternate.test.ts`). The actor an alternate names
    is fetched again and its handle confirmed as on a direct URL (`test/resolve-alternate.test.ts` ("stores an actor an
    alternate names under its handle only as a direct URL would")).
  - Nothing is resolved, and the search answers as without `resolve=true`, while the env's `MAINTENANCE` is not `off` or
    the Store refuses writes (OPS-8), which the Store decides before any DNS check or fetch, a failing token answered
    first and a refusal handing over no signer or key (`src/domain/inbox.ts`); a write refused while resolving also
    leaves the plain search (`src/mastodon/search.ts`).
  - An account's handle is decided as Mastodon 4.7.7's `ActivityPub::ProcessAccountService#check_webfinger!`. The actor
    claims one: its FEP-2c59 `webfinger`, else its `preferredUsername` at the actor id's host. WebFinger for
    `acct:<claim>`, unsigned within the request's budget, must name the claim as subject and the actor id as `self`;
    another subject is looked up once and must answer with that subject and the same actor id.
  - A claim or subject on this instance's domain is refused without a fetch. These equalities keep an actor from taking
    an address on a domain it does not control: that domain's WebFinger must name this actor.
  - The Store decides the handle for every path in one place (`src/domain/remote-actors.ts`): a confirmed handle is
    taken; otherwise a stored account keeps its handle and the rest of the document is stored; otherwise nothing is
    stored, and a confirmation that may pass later answers as a document that may load later (503 from the inbox).
  - One remote account holds an address (the UNIQUE `accounts_domain_username`): a confirmed handle another account
    holds invalidates that account's (`! <id>`, Mastodon's `invalidate_username!`), which keeps its rows and is
    refreshed at most once a day. An invalidated handle names no account by address; lookup names it by
    `<id>@handle.invalid`; `test/account-invalid-handle.test.ts`.
  - Every domain from an address, claim or subject goes through one strict parser: lowercase, punycode for an IDN, two
    labels or more, no port, userinfo, path, trailing dot or IP literal; a subject needs exactly one `@` and no empty
    part. Domains are compared and stored only in that form, so a Unicode and a punycode spelling find the same account.
  - The host a claim falls back to is the actor id's host as Mastodon's `Addressable::URI#normalized_host` takes it,
    also without trailing dots (`src/platform/domain-name.ts`; [mastodon-deviations.md](mastodon-deviations.md)); the id
    itself stays whole for origin checks (ID-2). A search by an alias finds the account by its actor id, whose own claim
    decides its address.
  - `test/inbox-handles.test.ts`, `test/inbox-canonical-address.test.ts` ("the canonical address of a remote account",
    "the domains of WebFinger subjects and addresses, parsed one way"); a replies walk confirms an author it fetches the
    same way (`test/reply-walk-rounds.test.ts` ("stores a reply by an unknown author once WebFinger confirms", "stores
    no reply by an unknown author whose handle WebFinger refuses")).
  - `src/federation/federation.ts`, `src/federation/resolve.ts`; `test/inbox-statuses.test.ts` ("signed by the instance
    actor (NET-4)", "resolves a status URL as the instance actor", "answers 401 without a token and fetches nothing",
    "account search with resolve=true (NET-4, VIS-1)"), `test/inbox-statuses-edge.test.ts` ("NET-4: search resolution
    fetches nothing without a valid token"), `test/search-resolution-store-calls.test.ts` ("a resolving search refused
    before any network work").
- **NET-5: snapshots come only from authoritative local data.** A rescue snapshot holds only a canonical actor,
  WebFinger or NodeInfo document rendered on the fixed domain from Store columns, and is kept only if its source still
  matches the Store when saved; request hosts, arbitrary queries and remote documents never create or change one.
  - A NodeInfo body matches when its usage is the one counted at its render's time or, when the Store's time falls on
    another UTC day, with its user counts counted again at the Store's time; a body matching neither is refused.
    NodeInfo is rendered from the request's one Store read, the domain and usage of one transaction.
  - Suspending an account removes the snapshots of its actor document and WebFinger answers in the same transaction, so
    the rescue path answers 503 for them, never the document from before the suspension. _Enforced (main):_
    `src/domain/snapshot.ts`, `src/domain/federation-reads.ts`, `src/federation/routes.ts`; `test/snapshot.test.ts`
    ("snapshots of a suspended actor", "a NodeInfo saved after UTC midnight").

### Content (HTML)

- **HTML-1: remote HTML is sanitized by allowlist.** Tags, attributes and URL schemes are allowlisted by a maintained
  sanitizer (or custom code that passes the vector suites below). Sanitized HTML enters only rich-content sinks
  (`content`, `note`, field values) and is not escaped a second time.
  - _Enforced (main)_ for bios, status content (sanitized once before it is stored, an Article's or Page's converted
    text included) and profile field values (sanitized when presented, at most 16): sanitize-html with Mastodon's
    `MASTODON_STRICT` allowlist, styles never allowed, in `src/security/html.ts`; `test/html.test.ts`,
    `test/inbox-statuses.test.ts` ("sanitizes content by allowlist with http(s) links only", "shows PropertyValue fields
    with sanitized values").
  - As `MASTODON_STRICT` does (`mastodon#39114`), every kept element keeps its `lang`, any value, and a heading's goes
    on the `strong` it becomes, written double-quoted and escaped. _Enforced (main):_ `test/html.test.ts` ("keeps a
    hostile lang as one attribute of one %s", "keeps lang on every kept element"), `test/inbox-statuses.test.ts` ("keeps
    it in a status’s content, a bio and a field value"), `test/web-pages.test.ts` ("keeps the lang of stored HTML at the
    sink").
  - The web UI sanitizes again at the sink: stored HTML reaches a page only as the sanitizer's output (`SafeHtml`),
    whatever the Store holds. That pass cuts its input at `STORED_HTML_LIMIT`, the largest stored bound, not at the raw
    cap, since sanitizing lengthens its input and a cut inside an attribute would drop the rest. _Enforced (main):_
    `src/web/safe-html.ts`; `test/web-pages.test.ts` ("sanitizes stored HTML at the sink and drops non-http links",
    "shows stored HTML that sanitizing lengthened past the raw cap"), `test/html.test.ts` ("keeps a stored value whose
    %s sanitizing lengthened past the raw cap", "cuts at a bound that admits every stored value").
  - Only `Rich` sets `dangerouslySetInnerHTML`, only `src/web/safe-html.ts` casts to `SafeHtml`, only the doctype uses
    `hono/html`, and a route hands Hono's `c.html` only JSX: _Enforced (main):_ `test-node/raw-html.test.ts`.
  - Custom emoji in that HTML are added in the same pass: sanitize-html hands each kept text run, already escaped, to a
    filter whose output it writes unescaped; the filter keeps the text and adds only an image whose attributes it
    escapes, for a shortcode and url that pass the stored bounds again at the sink; attribute values and dropped
    elements never reach it. In names, warnings, field names and poll choices an emoji is an element hono/jsx escapes.
    _Enforced (main):_ `src/security/html.ts`, `src/web/view/emoji.ts`; `test/web-emoji.test.ts` ("gets each run of text
    escaped and writes what it returns unescaped", "are refused at the sink for a shortcode or url the stored bounds
    would refuse").
  - The operator's documents (extended description, privacy policy, terms of service) are stored as written or converted
    and sanitized once per sink with the same allowlist, h2 to h4 kept as headings without attributes
    ([mastodon-deviations.md](mastodon-deviations.md), Instance and apps): in the Store for the API, at the page for the
    web. A link that is not absolute http(s) stays as text (HTML-3). At most 50,000 UTF-8 bytes each (RES-2), so the raw
    cap never cuts one.
  - _Enforced (main):_ `src/domain/instance.ts`; `test/html.test.ts` ("keeps headings as h2 to h4, without attributes,
    under the page’s own h1", "keeps lang on its other elements and none on its headings"),
    `test/instance-reads.test.ts` ("keeps a document’s headings in the API, as the pages show them", "serves the privacy
    policy sanitized", "keeps the end of a document that sanitizing lengthens past the raw cap"),
    `test/web-pages.test.ts` ("serve the privacy policy and the terms of service as stored, sanitized at the sink",
    "shows the extended description sanitized at the sink").
- **HTML-2: local text becomes HTML only by escaping and linking.** Status text, bios, profile fields and announcements
  are stored as plain text, escaped, then absolute http(s) URLs, known mentions and hashtags are linked (fields: URLs
  only); an import can hold no HTML for them. Display names stay plain strings.
  - _Enforced (main)_ for bios: `src/domain/plain-text.ts`; `test/accounts.test.ts` ("stores plain-text profile fields
    safely"). _Enforced (main)_ for status text: `src/domain/status-text.ts`; `test/status-text.test.ts`. _Enforced
    (main)_ for profile fields, in the API and as the actor's `PropertyValue` attachments: `src/domain/status-text.ts`;
    `test/web-session.test.ts` ("saves the profile"), `test/profile-fields.test.ts` ("publishes fields as PropertyValue
    attachments of the actor").
  - _Enforced (main)_ for announcements, rendered when presented by the status pipeline: `src/domain/announcements.ts`;
    `test/announcements.test.ts` ("presents a published announcement in Mastodon’s key order").
- **HTML-3: navigable URLs are http(s) only.** Before a profile URL, avatar, header, attachment URL, field link or app
  website is emitted, it is parsed and must be http or https; anything else becomes absent or the default. This applies
  to fetched and imported data too.
  - The one other scheme a page emits is the about page's `mailto:` for the operator's contact email, only for an
    address of one plain local part and domain (no space, `?`, `#`, `%`, `/`, `:` or second `@`, so it adds no header or
    recipient), percent-encoded (RFC 6068 §6.1); anything else is shown as text (`src/web/pages/about.tsx`,
    `test/web-pages.test.ts`).
  - _Enforced (main)_ for app websites at registration: `src/platform/stored-bounds.ts` (_Gap: untested_). _Enforced
    (main)_ for the account presenter and local actor documents (profile URL, avatar, header, icon, image, aliases):
    `src/platform/http-url.ts`; `test/accounts.test.ts`, `test/federation.test.ts`.
  - _Enforced (main)_ for attachment URLs in the API and Note attachments: `src/domain/status-presenter.ts`,
    `src/domain/activities.ts` (_Gap: no test with a non-http stored attachment URL_). A remote attachment's
    `remote_url` and `preview_remote_url` equal its `url` and icon, except for one withheld by `reject_media` (VIS-30),
    whose `url` and `preview_url` are `/media_proxy` paths; `test/remote-media-reject-presenter.test.ts`.
  - _Enforced (main)_ for edit history: every URL of a recorded attachment passes the live media rule: as decoded,
    within 2,048 UTF-8 bytes, well-formed, without NUL, other C0 controls, DEL or U+FFFD, then normalized within 2,048
    bytes and 4,098 JSON bytes. `src/domain/statuses.ts`; `test/status-bounds.test.ts` ("judges a media URL as decoded,
    then as normalized", "judges an imported snapshot's URLs and blurhash as live media").
  - _Enforced (main)_ for remote actors at ingest (profile URL, avatar, header, inboxes) and links in remote HTML:
    `src/federation/remote-actor.ts`, `src/security/html.ts`; `test/inbox.test.ts` ("stores the remote actor"),
    `test/remote-actor-images.test.ts` ("keeps only an absolute http(s) URL within its bound"),
    `test/remote-actor-url.test.ts` ("keeps Mastodon's URL for each form, or the listed difference"),
    `test/html.test.ts`.
  - _Enforced (main)_ for field links and remote statuses at ingest (the status url and attachment and preview URLs,
    dropped unless http(s)): `src/federation/remote-status.ts`; `test/inbox-statuses.test.ts` ("keeps only http(s) media
    (HTML-1, HTML-3)", "http(s) links only").
  - _Enforced (main)_ for custom emoji: `url` and `static_url` pass the emoji URL rule (http(s), serialized, within 512
    bytes and `EMOJI_URL_ALPHABET`) when an `Emoji` tag is read and again when a snapshot is presented, so an imported
    entry that fails is dropped; stored-bound triggers refuse any other scheme (RES-2). `src/domain/custom-emojis.ts`,
    `src/federation/remote-emoji.ts`; `test/custom-emojis.test.ts` ("drops what the trigger would refuse and still
    stores the status", "normalizes stored urls again, drops one that does not pass, and cuts at the presented bound"),
    `test/emoji-bounds.test.ts`.
  - _Enforced (main)_ for local emoji: their URLs pass the same rule when a snapshot is taken, and the category is
    judged again on every presentation, so an imported value that is not well-formed UTF-8 is left out
    (`test/local-emoji-api.test.ts`).
  - Web UI pages emit only local paths and http(s) URLs; a link of another host, or a same-host path starting with `//`,
    stays absolute; field links carry `rel="me"`: _Enforced (main):_ `src/web/view/link.ts`, `src/web/view/account.ts`;
    `test/web-pages.test.ts`, `test/web-contracts.test.ts`.
  - An attachment whose url is not http(s) is left out, a poster is an attachment's own http(s) preview and never its
    file, and an attachment of a type the page does not play is a link, its stored type never written:
    `src/web/view/media.ts`; `test/web-status-content.test.ts` ("shows an attachment of another type as a link, and
    nothing of a URL that is not http(s)").
  - An attachment withheld by `reject_media` (VIS-30) is a link to its http(s) `remote_url` with no preview, poster or
    size, so the page loads none of its files and nothing under `/media_proxy/`; one without such a `remote_url` is left
    out: `test/web-reject-media.test.ts` ("renders no media of a rejected domain, and links the attachment's
    remote_url").
  - _Enforced (main)_ for a card's video: its `html` is never remote markup but Kopje's fixed iframe template (fixed
    sandbox and attributes) from its src alone, which must be an absolute http(s) URL as decoded (no base, no
    protocol-relative form, none of `"<>\^{|}`, a backtick, controls or whitespace) within 512 bytes normalized and once
    its `&` is escaped (exactly once, at render), when kept and when presented; otherwise a link without html.
    `embed_url` is always `''`.
  - `src/domain/status-presenter.ts`, `src/platform/stored-bounds.ts`; `test/link-cards.test.ts` ("presents a video from
    its fixed template, a photo without an image, and judges each stored value again"), `test/card-oembed.test.ts`
    ("keeps a src only as an absolute http(s) URL within its bounds").
  - _Enforced (main)_ for a card's `image`: built from the stored image's server token on the instance origin, never
    from the remote source URL, which is never presented; `src/domain/status-presenter.ts`; `test/link-cards.test.ts`
    ("presents a stored image on the instance origin with its blurhash").
  - _Enforced (main)_ for cached profile images: a remote account's `avatar`, `avatar_static`, `header` and
    `header_static` are instance-origin paths built from the cached object's server token and stored type, shown only
    while the slot's URL is the account's current one, otherwise the stored http(s) URLs. `src/domain/remote-media.ts`;
    `test/remote-media-presenter.test.ts` ("show the cached files of the current URLs, the still as the static, and the
    remote URLs otherwise", "show the cache for a moved-to account and for a partial account", "never shows a slot for a
    local account (ID-3)").
  - _Enforced (main)_ for cached custom emoji: of a remote snapshot's first `EMOJI_CACHE_LIMIT` entries, one whose
    (domain, url) slot holds a stored file shows instance-origin paths (its still as `static_url`); every other entry
    its stored http(s) URL. `src/domain/custom-emojis.ts`, `src/platform/stored-bounds.ts`;
    `test/remote-emoji-presenter.test.ts` ("show the cached file and its still for the first entries, the remote URL
    past them or uncached", "reads an entry past the limit, or a malformed cache, as the remote URL").

### Media (MEDIA)

- **MEDIA-1: only the owner uses an attachment.** Only the uploader may update, delete or attach an attachment, and only
  while it is unattached or attached to the status being edited; media an edit drops stays attached to its status, not
  shown, so only a later edit of that status may attach it again. Attaching refuses anything else (422, one message for
  every reason), and an upload the sweep has selected is refused by every route that would reference it (MEDIA-2).
  - _Enforced (main)_ for attaching: `src/domain/statuses.ts`; `test/statuses.test.ts` ("attaches own unattached media",
    "media_ids"), `test/media-sweep-claim.test.ts`.
  - _Enforced (main)_ for reading, updating and deleting: an upload is read or updated only by its owner while
    unattached, and deleted only through its owner's status with `delete_media`, by its owner while unattached and not
    held by a scheduled status, or by the sweep after its grace period; a doomed or still-processing upload cannot be
    attached. `src/domain/media.ts`; `test/media.test.ts` ("shows and updates own unattached media only", "deletes own
    unattached media with its R2 objects, and nobody else’s").
  - _Enforced (main)_ for a video or audio upload still processing or failed: its owner alone reads, updates and deletes
    it, and another account gets 404 in every state. While it processes the owner's answer is 206 with no URL of the
    unfinished upload (only a completed custom thumbnail's preview); once failed or past its deadline, 422; attaching it
    refuses with `not_ready`. A completed upload's URLs are on the instance origin (HTML-3).
  - `src/domain/media-processing.ts`, `src/mastodon/media-av.ts`; `test/media-av-upload.test.ts` ("answers another
    account 404 in every state", "the owner's reads of an upload in each state", "DELETE through the route", "a video or
    audio upload through the route (v2)").
  - _Enforced (main)_ for custom emoji images (MEDIA-5): an emoji's image is an upload of the OAuth admin but never
    read, updated, deleted, attached, scheduled or made a profile image through the API; `src/domain/media.ts`;
    `test/media-reconcile.test.ts` ("keeps both emoji and their files").
  - _Enforced (main)_ for a video's or audio file's custom thumbnail: an image upload of the owner's that, once linked
    (current or retired), is never the owner's media: GET, PUT, PATCH and DELETE by its id answer 404, `media_ids`
    naming it are not found, and it is never an avatar or header. Only the owner links one, to their own local video or
    audio upload, in one Store transaction. `test/media-thumbnails.test.ts` ("PUT's link (updateOwnerMedia's thumbnail,
    T3)", "thumbnail rows are never the owner's media (T2, MEDIA-1)"), `test/media-thumbnail-put.test.ts`,
    `test/media-av-thumbnails.test.ts`.
- **MEDIA-2: R2 keys are server-made.** Keys derive from server-generated ids and stored records; no filename, path
  segment or encoded separator from a request selects or overwrites a key. Originals are not publicly readable. The
  Store holds a row for every key before it is written, and nothing deletes an object only because no row names it,
  outside the `remote/` cache.
  - _Enforced (main):_ originals at `originals/<id>`, served files at `files/<token>/<variant>`, an upload's input at
    `incoming/<id>`, a card image at `files/<token>/full` of a token the Store accepted as held by no other owner, and a
    cached remote file under `remote/<token>/` of a token reserved in the Store's ledger before any key exists; the
    serving route builds only `files/` keys from a token of the server's form. `src/platform/media-files.ts`,
    `src/domain/card-images.ts`, `src/domain/remote-media.ts`.
  - `test/image-bytes.test.ts` ("media keys"), `test/media.test.ts` ("serves only well-formed paths of served files"),
    `test/remote-media-serving.test.ts` ("serves the same type map the cache stores, under remote/ only").
  - The sweep deletes a row only after its objects. A write started before an upload's deadline can land after the
    sweep, so the sweep leaves a tombstone for each upload that never completed, and reconciliation deletes its keys
    again a day after the deadline. Neither runs during maintenance, a dump, an import or before setup; tombstones are
    not dumped, so a restored or imported Store deletes nothing it restores. `src/mastodon/media.ts`;
    `test/media-reconcile.test.ts` ("deletes nothing from R2 for a Store that knows nothing of it", "deletes nothing
    during maintenance, an import, or before setup", "deletes a late write of a failed upload").
  - The exception is the cache's orphan sweep, only under `remote/`, a disposable cache (MEDIA-7): at most once an hour,
    outside maintenance and a restore's settle period, one page of at most 1,000 keys, deleting those uploaded more than
    a day before whose token the ledger does not hold. A remote still's key is deleted once no slot names it, its
    attempt can no longer record, and it is older than `LATE_PUT_MS`; a key a slot names is kept at any age. A failed
    page keeps the cursor and is listed again an hour later.
  - `test/remote-media.test.ts` ("sweeps only unknown objects older than a day, once an hour"),
    `test/remote-media-stills.test.ts` ("keeps a named key at any age, deletes an unnamed one only past LATE_PUT_MS, and
    keeps main's rule elsewhere", "keeps a key whose attempt can still record on the Store's clock, whatever its
    uploaded time").
  - The media rebuild (`kopje-admin media-rebuild`, `src/mastodon/media-rebuild.ts`) builds keys from the row's id and
    token only, and writes only while nothing deletes media: while a verified import is unpublished, or once the Store's
    readonly maintenance has lasted `REBUILD_SETTLE_MS` (longer than any cron invocation or post-delete sweep that may
    still run). The env `MAINTENANCE` alone is not enough, since the Store records no start for it.
  - While the rebuild's lease is live, every media-deleting write, leaving maintenance and a PITR restore are refused.
    Every R2 write starts only after the Store confirms the lease, renewals name the take's generation so a late one
    changes nothing, and a confirmation leaving less than a minute starts nothing. A restore is recorded outside the
    database (`restoreMarkerKey`), and readiness counts only from it. The rebuild deletes nothing but files it wrote for
    a row that went meanwhile.
  - `test/media-rebuild.test.ts` ("leaves out remote, doomed and unfinished rows", "runs only where delete_media, the
    sweep and reconciliation cannot delete media", "is refused in a writable Store and under the env maintenance alone",
    "waits for maintenance to settle", "refuses leaving maintenance and every media-deleting write while the lease is
    live", "awaits a pending write past the deadline", "deletes the files it wrote for a row that went while it wrote
    them", "refuses a restore while the lease is live", "counts the settle period again from a restore", "starts no
    write on a confirmation whose reply arrives once the lease may have ended").
  - Accepted residual risk: R2 cannot check the lease's generation, so a write already pending when its call's lease
    ended (a terminated Worker, delayed heartbeats) can land after a newer holder's write of the same key. It is one put
    in flight, under the capability URL of a row that existed when the rebuild started, and passes the checks. A video's
    or audio's `full` is byte-identical whatever the writer; a `small` that disagrees with the row's metadata is
    reconciled by the next rebuild call, with no Images call or R2 write; an image's `full` may leave its recorded size
    and animated flag disagreeing.
  - `test/media-rebuild-av.test.ts` ("converges when an earlier holder's still put lands over the small a later call
    recorded"), `test/media-rebuild.test.ts` ("converges when an earlier holder's preview lands after the later call's",
    "takes a late preview's edges but no unmeasured hash", "reconciles a preview that lands after a call passed the
    row").
  - A video or audio row is rebuilt under the same lease, one a call within `REBUILD_AV_MS`: its `full` is the original
    streamed through the output verifier (MEDIA-3), the last chunk held until the whole stream passes; its `small` is an
    existing object adopted only after a bounded read shows a still WebP without metadata, or a still made by the media
    processor; with no still the preview is cleared. `src/mastodon/media-rebuild-av.ts`.
  - `test/media-rebuild-av.test.ts` ("publishes nothing the verifier refuses", "a call that loses its lease after
    `full`", "a call held right after its still's put loses the lease", "a restored row whose preview metadata predates
    the small", "falls back without the processor"), `test/media-processor.test.ts` ("MediaProcessor stillNow").
  - Video and audio uploads ([media-processor.md](media-processor.md)): _Enforced (main)_ for the Store, and for its
    processor and upload route below. The sweep and reconciliation delete an upload's `incoming/` input with its other
    keys, in chunks of `R2_DELETE_KEYS`; a failed image or emoji upload's cleanup deletes only its own original and
    served files, never an input. `src/domain/media-processing.ts`; `test/media.test.ts` ("a failed upload deletes its
    own keys only, never its incoming/ input (#1828 plan 1.1)"), `test/image-bytes.test.ts` ("media keys (MEDIA-2)").
  - One media clock: every time stored on `media_attachments` (reservation, write deadline, `gc_at`, a tombstone's
    `delete_after`) is written and compared in a Store transaction at the Store's time; the Worker counts its own write
    window from its own reading, so the two clocks' difference never extends it. `test/media-processing-clock.test.ts`
    ("the reservation's time is the Store's (H1)", "one media clock: the Store's"), `test/local-emojis.test.ts` ("an
    emoji upload's write start, on the route's clock"), `test/card-images.test.ts` ("the claim's tombstones on the
    Store's clock").
  - One path per reservation: a candidate takes the image path or the AV path, whichever comes first, and each refuses a
    reservation the other chose, a doomed one and a finished one; an emoji's reservation is marked, so neither an emoji
    nor a media upload's completion or cleanup takes the other's row. A doom is never revived, and a row without a URL
    is never live. `test/media-processing-path.test.ts` ("one path per reservation", "interleavings, each actor held",
    "an emoji upload acts on an emoji's reservation only", "the Worker's clock off the Store's", "the emoji reservation
    marker on imported and legacy rows (T13, T14, T17)").
  - The sweep's claim: its selection marks every row it returns as swept, in its own transaction before any R2 delete,
    and from then to the purge the row stays swept or doomed whatever later writes reach it at whatever Store time;
    attaching, editing, scheduling, publishing, a profile image, a thumbnail link, completion and AV writes all refuse
    it. Every write of `gc_at` uses `src/domain/media-gc.ts`'s forms, checked by `lint/gc-at-writes.js`,
    `test/gc-at-audit.ts` and `test-node/gc-at-writes.test.ts`.
  - Its stated limits: writes already allowed at the selection (a write grant, a started put, an admitted upload start
    whose completion is then refused) land and are taken by the purge's tombstone and reconciliation; under a backward
    clock, AV steps that publish nothing may still act on a claimed row; a delete list an earlier build selected across
    a deploy is unprotected until selected again. An imported or restored claim stays a claim.
    `test/media-sweep-claim.test.ts`, `test/media-thumbnails.test.ts` ("holds a doomed thumbnail the copying backup run
    holds pending", "keeps a held claimed child claimed", "claims a full batch"), `test/gc-at-audit.test.ts`.
  - An AV write deadline is `AV_WRITE_WINDOW_MS` after the reservation. A write is confirmed one at a time only under
    the live start id of a running row before its deadline, and completion takes only the verifier's facts. A
    reservation made at or before the latest restore marker is fenced: it is never staged or processed, so a restored
    Store starts no processing a restore forgot; an unreadable marker refuses (503) only the operations it would change.
    The `incoming/` orphan pass classifies as orphans only inputs no attachment holds and probe copies older than a day.
  - `test/media-processing-ownership.test.ts` ("table 1.1, the Store's side"),
    `test/media-processing-precedence.test.ts` ("with the reservation at or before the restore marker (K3)", "named
    cells"), `test/media-processing-replay.test.ts` ("table 1.4: a repeat after a lost reply"),
    `test/media-processing-path.test.ts` ("the restore fence on the image path"), `test/media-processing.test.ts` ("the
    incoming/ orphan pass (W4)", "W13: a restore between the sweep's selection and its deletion", "the dispatch round",
    "the completion's own facts and the text (P7, P9)").
  - The processor's side is _Enforced (main)_: an upload's object reads only its row's `incoming/<id>`, once, as the
    body of its one operation, and writes only that row's `originals/<id>`, `files/<token>/full` and
    `files/<token>/small`, each final write reauthorized by the Store right before it. It deletes the input after its
    terminal step, and the hourly `incoming/` orphan pass deletes what the Store classifies as orphans.
    `src/media-processor.ts`, `src/jobs/media-jobs.ts`.
  - Accepted limit: a write started on a grant issued before a DELETE, maintenance or the write cut lands after it, one
    write per grant started at most `AV_GRANT_MS` after the grant, and is served until the sweep removes it; it is
    reachable only through its unguessable file token, known only to the uploader who deleted it, and attached to
    nothing. `test/media-job-concurrency.test.ts` ("W1 and the per-write reauthorization", "a restored live run (K3)
    writes nothing, and no third upload takes a slot before its S8"), `test/media-job.test.ts` ("incomingOrphans (G14,
    W3)"), `test/media-processor-steps.test.ts` ("D8: the input is deleted before the record goes (M1, MEDIA-3)").
  - The upload route's side is _Enforced (main)_ for the cases its route tests cover; staging with real files and at the
    envelope's edges is not yet tested. The route writes `incoming/<id>` only for its own reservation after it took the
    processing slot, starts each R2 write only before its staging deadline, and writes no other key. Its cleanup runs in
    the background within `waitUntil`'s 30 s, deleting the input only when the Store hands it back; anything left falls
    to the sweep, the orphan pass or R2's lifecycle rule for incomplete multipart uploads. `src/mastodon/media-av.ts`.
  - A documented limit outside the tests: the Worker has no incoming `Request.signal` at the deployed compatibility
    date, so a disconnected staging's cleanup starts at its deadline if the invocation still lives; a staging slot stops
    counting after `STAGING_MS`, and an incomplete multipart upload waits for the bucket's abort rule (R2's default:
    seven days). A failed slot or queue call is asked once more; after that the route answers 503 and deletes nothing.
  - `test/media-av-upload.test.ts` ("the route's rows of 1.1 and 1.4", "the parts of a video or audio upload (P7,
    C2-M6)", "the staging of a video or audio upload (P6)", "the v1 wait (P8, H1, C2-M3, r4 H1, M5, W5)", "the route's
    bounded waits (code review r1)", "the route's answers and its cleanup (code review r2)", "M3: a staging refusal's
    authorized delete starts while abandonMedia is held", "M3: an S2 `released` received after its deadline, before the
    timer fires, deletes nothing"), `test/multipart-stream.test.ts`.
  - A custom emoji upload (`kopje-admin emoji add`) builds its keys from a reservation the Store records before any
    write; completion and promotion are one transaction, and a failure abandons only that reservation. The sweep, the
    purge and profile releases exclude emoji images, and the foreign key of `custom_emojis` refuses deleting one.
    `src/mastodon/emoji-upload.ts`, `src/domain/local-emojis.ts`; `test/local-emojis.test.ts` ("emoji completion").
  - A custom thumbnail builds its keys as an image upload's from its own reservation. A current thumbnail is doomed with
    its parent's row; a replaced or removed one's served files are deleted, and its original is kept `THUMBNAIL_KEEP_MS`
    (the 30-day PITR window plus a day, longer while a backup holds it), so a restore to a bookmark that names it can
    rebuild its preview. `test/media.test.ts`, `test/media-thumbnails-pitr.test.ts`, `test/media-thumbnail-put.test.ts`
    ("keeps the attempt and charge of a thumbnail whose link is refused", "replaces a thumbnail"),
    `test/media-av-thumbnails.test.ts` ("answers at the end while the thumbnail's R2 put is pending, and discards it
    only once the put settles").
- **MEDIA-3: served images are re-encoded.** An uploaded image, and a card image, is served only as Images output with
  location metadata removed; if transformation fails, the upload is refused and original bytes are never served. Cached
  remote files are not transformed; MEDIA-6 holds for them.
  - _Enforced (main):_ outputs are PNG or WebP only, for which Images documents that it discards all metadata;
    production Images does not: from a PNG it keeps an Exif block with any field but orientation and an XMP `iTXt` chunk
    (measured on a staging instance, November 2026). So every output (uploads, profile images, emoji, the rebuild, card
    images) is stripped in place, must walk with no byte after its end, and is refused with any EXIF, XMP, IPTC,
    comment, text chunk or unknown JPEG application segment left (500, as Mastodon answers a failed transformation).
    `src/platform/images.ts`, `src/platform/image-bytes.ts`.
  - Colour signalling is not metadata: ICC profiles and PNG 3's `cICP`, `mDCV` and `cLLI` say how to display the pixels,
    not who made the image or where, and are kept only at their specified lengths. Production Images converts a PNG to
    sRGB and writes neither `iCCP` nor `cICP`, so an upload is served in sRGB.
  - `test/image-bytes.test.ts` ("refuses every EXIF block", "refuses XMP, IPTC, comments"),
    `test/remote-media-bytes.test.ts` ("stripImageOutput"), `test/media.test.ts` ("re-encodes an image without its
    location", "refuses a failed transformation", "strips … from an output", "refuses an output that does not walk",
    "uploads a screenshot", "a PNG's Exif orientation is applied", "keeps a PNG output's colour signalling"),
    `test/card-image-process.test.ts` ("stores a WebP output whose EXIF Images kept"). Tests use Miniflare's local
    Images binding (sharp); the production binding is verified on a deployed instance.
  - An avatar or header is asked for and checked in its role's shape (a 400×400 cover for an avatar, Mastodon's
    750,000-pixel box as a square for a header), its preview too; an animation of the wrong shape is remade as a still,
    and any other output of the wrong shape refuses the upload. `test/images-codec.test.ts` ("processImage of a profile
    image"), `test/profile-images.test.ts` ("update_credentials: the avatar's and header's shape").
  - The media rebuild goes through the same processing, writes nothing for an original that fails, never serves an
    original, and refuses one whose type differs from the row's; a row its account names as avatar or header is built in
    that role and given that account's statics. `test/media-rebuild.test.ts` ("builds a profile row in its account's
    shape, a header first", "gives a rebuilt profile row its account's statics after its files are written", "rebuilds a
    row named as an avatar without touching the account for …", "writes both statics of an animated row both images
    name, …", "makes both files … and corrects meta", "reports a missing original and a type mismatch").
  - An upload preview's RGBA output is only hashed, never stored or served. A custom thumbnail is an image upload
    through the same processing, and one Images refuses refuses the request; `test/media-av-thumbnails.test.ts` ("ends
    the staging on … while making it").
  - Custom emoji: an input is PNG, GIF or WebP by signature, below 262,144 bytes, with edges of at most 1,024 checked
    before anything is charged; the published `full` is below 262,144 bytes (Mastodon's `CustomEmoji::LIMIT`) and
    `small` at most 524,288, judged before any R2 write. The rebuild applies the same checks and checks existing files;
    an imported emoji's image must record edges of at most 1,024. `src/platform/emoji-image.ts`;
    `test/local-emojis.test.ts` ("emoji upload"), `test/media-rebuild.test.ts` ("media rebuild of custom emoji images").
  - A served video or audio file of an upload is the stream Kopje's verifier passed for that upload's run (MEDIA-9), and
    a video's still is Images WebP output of a PNG the still verifier passed, or none; the raw upload is never served,
    kept or backed up. _Enforced (main)_ for the processor's side: `test/media-job.test.ts` ("runUpload (P12)", "the
    upload's still (G2-3, C2-M4)").
- **MEDIA-4: media cannot run as instance content.** Uploads are accepted by detected type from an allowlist and served
  with their stored type and `nosniff`; HTML, SVG and other active types are never served from the instance origin.
  - _Enforced (main):_ images are JPEG, PNG, GIF, WebP or AVIF by signature, and Images must read the same type; served
    files are JPEG, PNG and WebP with `nosniff` and a `sandbox` CSP (`src/web/media.ts`). While video and audio uploads
    are inactive ([media-processor.md](media-processor.md)) they are refused; while active, a file is accepted by a
    container signature in its first `SNIFF_BYTES`, before any byte is staged, and served only as the processor's
    verified MP4 or MP3 (MEDIA-9). Profile images and custom emoji stay image-only (MEDIA-5).
    `src/platform/av-bytes.ts`.
  - `test/media.test.ts` ("the upload route with video and audio active (P1, Q1, C2-M6)", "refuses active and
    unsupported types by their bytes", "never serves a stored object of another type"), `test/local-emojis.test.ts` ("an
    emoji while video and audio uploads are active").
  - A local file is served only under the extension its stored type names among its variant's types: `small` an image,
    `full` an image or the processor's MP4 or MP3; anything else answers 404. Video and audio answer ranges as a cached
    remote file does, with `nosniff` and the `sandbox` CSP. `src/platform/media-files.ts`; `test/media.test.ts` ("serves
    ranges of a local video"), `test/image-bytes.test.ts` ("builds the paths of video and audio as full only", "maps
    only served files of a well-formed token to a key").
  - A card image is only stored as a still WebP without metadata that Images made from a source of an accepted
    signature, checked before it is written: `src/federation/card-images.ts`; `test/card-image-process.test.ts`
    ("refuses a signature that is not JPEG, PNG, GIF or WebP", "refuses an output of CARD_IMAGE_OUTPUT_LIMIT + 1 bytes
    while it is read").
  - A cached remote file is served from `REMOTE_SERVED_TYPES` (JPEG, PNG, GIF, WebP, AVIF, MP4, WebM, M4A, MP3, FLAC,
    WAV, one extension each): only a `remote/` key of a server token whose stored type is in the set and named by the
    path's extension, with `nosniff`, a `sandbox` CSP and no Store read; anything else answers 404.
    `test/remote-media-serving.test.ts` ("serves a stored file with exact headers, in maintenance and with no Store
    read", "answers 404 for a type mismatch, an unknown key and a path outside remote/", "answers ranges with 206, an
    unsatisfiable one with 416, and a multi-part one with the whole file").
- **MEDIA-5: a custom emoji's image is never deleted, disabled emoji included.** A post's emoji snapshot, and the Notes
  and actors peers were sent, name the image's URL (`localEmojiSnapshot` in `src/domain/custom-emojis.ts`), so a
  deleted image would break earlier posts here and on any peer that fetches it later. Its media row has the emoji's id,
  which the foreign key of `custom_emojis` holds (no cascade), the 0055 image trigger requires a kept upload, and every
  destructive or API selection excludes it (MEDIA-1, MEDIA-2). _Enforced (main):_ `src/domain/media.ts`, migration
  `0055_local_custom_emojis`; `test/media-reconcile.test.ts` ("custom emoji images after every grace period"),
  `test/migrations.test.ts`.
- **MEDIA-6: a cached remote file is verified bytes.** A remote file is cached only as the bytes the Worker recognized
  by their signature and walked whole within its kind's cap (NET-3), with metadata stripped and no non-identity
  orientation; its type is the recognized one, never the remote Content-Type, and a still is remuxed from it, never
  decoded. A video or audio file is cached only as a container recognized from its first 1 MiB (Ogg is not cached),
  exactly its declared length, its bytes as served.
  - _Enforced (main)_ for avatars, headers and custom emoji (PNG, GIF and WebP), attachments' icons and images (JPEG,
    PNG, GIF, WebP and AVIF) and their video and audio: the round puts only the remote file client's output, and the
    Store records only a type of the served set. `src/federation/remote-file.ts`, `src/platform/remote-media-bytes.ts`,
    `src/platform/stored-bounds.ts`, migration `0077_remote_media`; `test/remote-media-bytes.test.ts` ("accepts every
    image type with its real structure", "refuses orientation"), `test/remote-media.test.ts` ("fails a file the sink or
    the verification refuses"), `test/remote-file.test.ts` ("refuses Ogg, a category mismatch and an image from the
    prefix, cancelling the rest unread").
  - A remote video's or gifv's still is made by the media processor from the cached file, never by the Worker: its PNG
    passes the still verifier before any Images call, and Images' WebP must be a still WebP without metadata within
    `STILL_LONG_EDGE` and `STILL_OUTPUT_LIMIT` before it is put. _Enforced (main)_ for remote stills:
    `src/jobs/remote-stills.ts`; `test/remote-stills-round.test.ts` ("each outcome of the PR5 plan's 1.4 (P19c, design
    4.14)", "parks a WebP that stillWebpSize refuses, with no put", "puts the WebP at remote/<token>/s<attempt> as
    image/webp after its admission, and the route serves it").
- **MEDIA-7: the remote media cache is bounded and disposable.** It holds no original: every cached file can be fetched
  again or replaced by its remote URL. _Enforced (main)_ for avatars, headers, custom emoji and attachments' files and
  icons (`src/domain/remote-media.ts`, `src/federation/remote-media.ts`, migration `0077_remote_media`):
  - Bytes: every object is charged in the transaction that changes it (its reservation from the claim, its bytes once
    stored, a doomed one until its delete is confirmed). A claim is admitted only within `REMOTE_MEDIA_CACHE_BYTES`
    (default 4 GiB), and reclamation dooms the oldest stored objects once the charge and the next round's reservations
    pass the cap less `LANE1_HEADROOM`. The cap is 0 (caching off) or at least 256 MiB; another value fails the
    configuration (`src/platform/config.ts`).
  - `test/remote-media.test.ts` ("admits a reservation exactly at the cap, defers one byte past it, and charges no
    attempt", "reclaims the oldest stored objects past the threshold, one large victim sufficing", "accepts a cap of 0
    or at least 256 MiB", "reclaims nothing exactly at the threshold of the least cap", "with caching off (a cap of 0)
    claims nothing and reclaims nothing", "keeps the usage row equal to the ledger after any sequence of operations"),
    `test/remote-media-maintenance.test.ts` ("reports no drift for writes between the audit chunks").
  - Deletion: an object is doomed in the transaction that leaves it unused and leaves the ledger only once its R2 delete
    returned; one that may still receive a put is deleted no sooner than `LATE_PUT_MS` after its claim, longer than any
    cron invocation. A delete that failed or was not confirmed leaves it doomed and charged, retried after a backoff in
    ever smaller groups, so it holds back neither new deletions nor the others.
  - `test/remote-media.test.ts` ("confirms a deletion only after the delete returned", "dooms the object of a partial, a
    failure and a release LATE_PUT_MS after its claim", "takes a deletion never tried past DELETE_BATCH retried ones,
    each group by its own seek, after ANALYZE and growth"), `test/remote-media-rounds.test.ts` ("records a partial when
    maintenance is entered between the full put and the still put").
  - `test/remote-media-maintenance.test.ts` ("keeps an object whose delete failed doomed and charged", "keeps an object
    whose delete was given up charged though the delete landed", "deletes again an object whose delete returned but
    whose confirmation failed", "keeps an object doomed and charged between its committed delete and the confirmation",
    "does not let a delete that fails every time hold back the others", "put given up and landed late only once
    LATE_PUT_MS has passed since its claim").
  - Eligibility: the validity walk, the suspended accounts and a purge retire slots no longer eligible (NET-3), among
    them a slot whose account's stored domain (never its actor host: VIS-30) or emoji domain has a rule with
    `reject_media`, which no enqueue, claim or record admits either. The rule is sought by domain for each suffix, so a
    walk's reads grow with its slots, not with the blocks (`src/domain/audience.ts`).
  - `test/remote-media-reject.test.ts` ("enqueues nothing of an account, an attachment author or an emoji domain whose
    rule rejects media", "backfills nothing of a domain whose rule rejects media, in every phase", "claims nothing of a
    domain once its rule rejects media, and admits or records no claim made before it", "stores nothing of a domain
    whose rule came to reject media while the round held its fetch", "judges an account by its stored domain alone, not
    by its actor host").
  - `test/remote-media-reject.test.ts` ("retires in the validity walk every cached file of a domain whose rule came to
    reject media", "decides by the nearest block", "seeks the reject_media rule by domain for each slot the validity
    walk reads, however many blocks, after ANALYZE and growth", "reads no block for the rule's walk while no block has
    reject_media, after ANALYZE and growth"), `test/domain-suffix-walk.test.ts` ("walks the literal suffixes of any
    key's bytes and answers their rule", "rejects a key past the bound in the cache and not in the presenters, with or
    without a flagged block").
  - A slot never outlives the row it names: a purge retires every slot of its account before deleting it, an attachment
    an edit drops or a removed status's attachments have their slots retired before their rows go, within each batch's
    change budget, and no delete of a remote attachment row takes one a slot still names. `test/remote-media.test.ts`
    ("retires in the validity walk a slot whose account became unavailable or whose redirect host was blocked"),
    `test/remote-media-rounds.test.ts` ("resumes a retirement the batch budget cut short, writing nothing else first",
    "retires stored and reserved slots first, resuming over batches, and deletes the account after the last", "never
    clears a slot through the generic reference loop").
  - `test/remote-attachments.test.ts` ("resets a changed URL, dooms a dropped attachment’s files before its row goes",
    "costs SLOT_RETIRE_CHANGES, its most, to retire a pending slot with its reserved object mid-audit", "retires no more
    slots than … changes left allow mid-audit", "keeps each … batch within its rows, retiring stored and reserved files
    mid-audit, and resumes to the end", "reads a bounded window a batch for a status with many uncached attachments
    before a cached one, or many uploads").
  - `test/remote-attachments.test.ts` ("retires every cached file of a deleted status before its attachment rows go,
    across batches", "keeps an attachment row while a slot names it", "retires the cached files of an account’s
    unattached attachments in its purge before the rows go"), `test/inbound-job-isolation.test.ts` ("advances a delete
    by retiring its attachments’ cached files alone, batch after batch, and finishes"), `test/cascade-guard.test.ts`
    ("retires each logical reference to a child before the child, through an index of its column").
  - Dumps, backups and restores: the cache's tables are not dumped (DATA-3) and `remote/` is not backed up. After a PITR
    restore a round makes no write and no R2 operation for `REMOTE_SETTLE_MS`; then restored reservations are doomed,
    every stored object is checked with a head and a missing one fetched again, and the orphan sweep deletes what the
    restored ledger does not know. An object whose heads fail three times in a row is handled as missing.
    `src/platform/dump-catalog.ts`, `test-node/schema-coverage.test.ts`.
  - `test/remote-media.test.ts` ("settles after a restore with no write, then dooms the restored reservations and
    validates every variant", "starts the validation walk again for a restore to a bookmark taken mid-validation",
    "reads the validation batch in token order through its index, past a doomed prefix, after ANALYZE and growth"),
    `test/remote-media-maintenance.test.ts` ("records the prefix whose heads fit before the record, and resumes after
    it", "does not let an object whose heads fail every time hold back the walk", "after a restore during a held delete,
    confirms nothing restored and fetches the missing file again").
  - Remote stills ([media-processor.md](media-processor.md), migration `0122_remote_media_stills`,
    `src/domain/remote-media-stills.ts`, `src/jobs/remote-stills.ts`): a still is queued only for a cached remote video
    or gifv without a preview, while the processor is bound, the monthly budget `MEDIA_STILL_MONTHLY_JOBS` is positive
    and the activation probe passed. A claim reserves `STILL_OUTPUT_LIMIT` within the cap less `LANE1_HEADROOM`, and
    reclamation never dooms anything for a still. Each claim is a fresh attempt with its own key, taking a unit of the
    month's budget, at most `STILL_CLAIMS` a video between restores.
  - The put and the record are fenced on the claim's attempt and deadline, and a put starts only within
    `STILL_PUT_GRANT_MS` of its grant with maintenance off; a key a refused record leaves is never charged and goes to
    the orphan sweep (MEDIA-2). After a restore a missing still is reset to be made again, never dooming the video. This
    assumes a delete outstanding at the restore has finished before validation heads the key, which the settle period
    provides in practice; R2 states no completion bound. `test/remote-media-stills.test.ts`,
    `test/remote-stills-round.test.ts`, `test/remote-media-stills-pitr.test.ts`,
    `test/remote-media-stills-interleavings.test.ts`.
  - Walks across rounds record the progress they completed, written with or after the work, and an item that fails every
    time holds back none behind it: claims, the backfill, the audit, validation, deletions and the orphan sweep.
    `test/remote-media-maintenance.test.ts` ("does not let a file that fails every time hold back the claims of the
    others", "backfills every account once though accounts change between its chunks", "keeps the time of a due sweep
    from both deletion groups", "lists a page again an hour after its orphan delete failed", "lets deletions and
    validation progress in the other rounds while the sweep fails every hour"), `test/remote-media.test.ts` ("sweeps
    only unknown objects older than a day, once an hour").
  - Presentation reads at most one slot an account and kind, in one statement a presentation chunk (RES-3):
    `test/remote-media-presenter.test.ts` ("reads one chunk with one statement of one seek a slot, after ANALYZE and
    growth"), `test/answer-budgets.test.ts` ("reads them with one statement a chunk, within ids × kinds × the packed
    cap").
  - Emoji: one slot a (domain, url), kept while a snapshot names it within 90 days, a block of its domain retiring it; a
    failed one is reset at a later sighting a day after, within the pending limit. The backfill walks the remote
    accounts' and recent statuses' snapshots, resuming where the pending limit stopped it, from the first entry of a
    snapshot changed meanwhile.
  - `test/remote-emoji.test.ts` ("records a sighting at most once a day, and retires an emoji unseen for 90 days",
    "resets a failed emoji at a later sighting after a day, within the pending limit only", "starts again after the
    profile pass, covers emoji-only accounts and remote statuses arrived within retention", "stops inside a snapshot at
    the pending limit and resumes at the entry it stopped at", "walks a … whose … changed after the stop from its first
    entry", "reads the statuses phase by its id window, retention a residual condition, after ANALYZE and growth").
  - Attachments: a remote attachment's file (lane 1) and icon (lane 0) are enqueued while it arrived within
    `MEDIA_CACHE_RETENTION_DAYS` (0 keeps every one), reset when the URL or category changes, and doomed once stored
    longer than the retention. `test/remote-attachments.test.ts` ("enqueues nothing for an attachment that arrived
    longer ago than the retention, unless it is 0", "dooms stored attachment files and icons past the retention, newest
    kept, and nothing at 0", "walks the attachments shown with their statuses within the retention once the accounts are
    done", "reads the retention walk, the attachments phase and the lane 1 walk by their indexes, after ANALYZE and
    growth").
- **MEDIA-8: the media processor is isolated per unit of work.** One upload, still or probe per Durable Object and
  container lifetime, its container stopped and the stop confirmed before any final write; no network; one
  server-selected input read once and given as the request body; two fixed operations; a running upload finished only by
  the invocation that started it.
  - _Enforced (main)_ for uploads and the activation probe: an upload's object is named for its upload and file token
    and the probe's for its build and profile; the container starts with `enableInternet: false`; the object arms its
    cleanup alarm first, stops the container before the first final write, and keeps the slot, its record and its alarm
    until the stop is confirmed and the input deleted. R9's timing holds nothing: every wait on the container ends at a
    cut on the processor's clock, after which the requests are aborted, the container stopped and the job failed
    `timeout`.
  - `test/media-processor-steps.test.ts` ("the stop and its confirmation", "table 1.3 D3: every wait on the container
    ends at its cut"), `test/media-job-concurrency.test.ts` ("the start rule"), `test/media-job.test.ts` ("records
    unavailable and reports the stop unconfirmed when the container does not stop"), `test/media-processor.test.ts`
    ("sets the alarm past the probe's deadline and destroy before the start, and ends the stages at the deadline").
  - _Enforced (main)_ for remote stills: each runs on a fresh object named for its token and attempt, reads
    `remote/<token>/full` once as the request body, and answers a still only once its container is destroyed (otherwise
    `pending`, left to the object's alarm). The round's lease (`STILL_LEASE_MS`) is an admission hold, not a bound on
    the container: past it one more still container may start while a failing destroy is retried (accepted).
  - `test/media-processor.test.ts` ("runs a remote still on s:<token>:<attempt>, reading remote/<token>/full once,
    destroyed before it answers", "labels a cut input-deadline while the input's body stalls, and operation-deadline
    once it drained", "answers by its deadline when its destroy never answers, and the alarm stops the container
    later"), `test/remote-stills-round.test.ts` ("keeps the lease past the next tick after a lost answer, then claims
    once it expires").
- **MEDIA-9: no processor output is published unverified.** Nothing reaches `originals/`, `files/`,
  `remote/<token>/still` or `remote/<token>/s<attempt>` unless Kopje's walker accepted the stream that is written, and
  every stored fact comes from the walker.
  - _Enforced (main)_ for uploads: the output streams through the verifier, held to the duration the container declared,
    into multipart uploads not completed until the whole stream passes; a refusal, an early end or a different length
    completes neither, and completion takes the verifier's facts. The activation probe holds its output to the same
    verifier (`src/mastodon/media-activation.ts`). `test/media-job.test.ts` ("runUpload (P12)"),
    `test/media-probe-run.test.ts` ("the activation probe's outcomes (P4, P5)").
  - _Enforced (main)_ for remote stills: the PNG passes the still verifier before Images sees it, the WebP its size and
    shape check before it is put, and the record takes the WebP's bytes and Images' blurhash only
    (`src/jobs/remote-stills.ts`); `test/remote-stills-round.test.ts`.

### Web Push and polls (PUSH, POLL)

- **PUSH-1: a subscription belongs to its token.** Subscription operations require the `push` scope and select the
  subscription by the authenticated token, never by an id from the request. _Enforced (main):_ `src/mastodon/routes.ts`,
  `src/domain/push.ts`; `test/push.test.ts` ("PUSH-1: another token, of another user or the same one, cannot read,
  change or delete a subscription", "requires the push scope and a user").
- **PUSH-2: endpoints are outbound sinks.** A push endpoint passes NET-3 at registration and at every send: at
  registration the rules that need no lookup (https, no credentials, no literal IP, no local or single-label name, at
  most 2,048 characters); at every send the delivery sink, which adds the DNS check, refuses redirects and keeps the
  delivery budget. _Enforced (main):_ `src/mastodon/push.ts`, `src/jobs/push.ts`; `test/push.test.ts` ("NET-3: refuses
  endpoints that are not public https URLs"), `test/push-send.test.ts` ("PUSH-2: the endpoint is an outbound sink at
  every send").
- **PUSH-3: push reveals no more than notifications.** A push is sent only for a VIS-10 notification the recipient may
  still see when sending. Revoking the token or suspending the account deletes its subscriptions and pending pushes,
  which cascade from the token.
  - A push is recorded only for a new notification and a subscription whose alert and policy want it. The claim, and
    again a check right before the POST under the claim's lease, confirm that the notification exists and is shown to
    its recipient as the rules stand then (mutes, the mention rule), that the subscription still wants it with a valid
    token of an unsuspended account, and that it is at most 48 hours old; otherwise it is dropped unsent. What is sent
    is read at that last check.
  - The payload carries only what the notification shows: the sender's name and avatar, and the status's content warning
    or text (at most 140 characters), or the sender's note. _Enforced (main):_ `src/domain/push.ts`, `src/jobs/push.ts`,
    `migrations/0002_web_push.sql`; `test/push-send.test.ts` ("PUSH-3: a push reveals no more than the notification",
    "PUSH-3: sends nothing when … while the host check runs", "PUSH-3: applies the mention rule at sending", "PUSH-3:
    judges a mute at the time of sending"), `test/push.test.ts` ("PUSH-3: revoking the token or suspending the account
    deletes its subscriptions").
- **POLL-1: votes are the voter's own.** Only the poll's author changes its definition or results. A vote is attributed
  to the verified voter, names a valid option of that poll, respects expiry and single or multiple choice, and a replay
  counts once.
  - _Enforced (main):_ a local poll changes only by its author's edit and a remote one only by its author's Create or
    Update (ID-6); a local vote is the authenticated viewer's, a remote one the signed actor's Note in reply to a local
    poll: open, a choice it has, not the author's own, not again (VoteValidator's rules); counts change only with a vote
    written. `src/domain/polls.ts`, `migrations/0013_polls.sql`; `test/polls.test.ts` ("refuses a vote as Mastodon's
    VoteValidator does"), `test/polls-federation.test.ts` ("counts once, as Mastodon counts it, and is never stored as a
    status", "takes the counts … of an Update(Question) that names no new version, but not new choices").
- **POLL-2: a poll shows no more than its status, and never who voted (VIS).** A poll is read and voted on only by
  whoever may see its status by itself (R3), and a vote needs R27 (the voter blocks neither the author nor its domain);
  otherwise 404 (403 for a voter who blocks the author, as Mastodon). A remote vote passes the same rule (Mastodon
  checks none).
  - Only counts and the viewer's own votes are shown; `hide_totals` hides each choice's count from everyone until the
    poll ends, in the API and in the Question (no `totalItems`). `poll_votes` is read outside the policy module only in
    `polls.ts` and, for the viewer's own votes of the current generation, in `status-rows.ts`
    (`test-node/policy-boundary.test.ts`, R27). _Enforced (main):_ `test/polls.test.ts` ("shows a poll only to whoever
    may see its status", "refuses a voter who blocks the author (R27)", "hides the counts … from everyone"),
    `test/polls-federation.test.ts` ("is refused from an account the author blocks (R27)").
  - Public pages: _Enforced (main):_ the status page, the feeds and the embed show a poll as it is presented to an
    anonymous viewer: each choice's share only when every count is shown, so none while `hide_totals` holds, and never a
    vote form. `src/web/view/poll.ts`; `test/web-status-content.test.ts` ("holds every choice’s count until a
    hide_totals poll ends, and then shows them (whole page)").
- **POLL-3: polls cost bounded work (RES).** Presenting reads each poll's row and the viewer's own votes, never the
  votes; the cron ends at most 25 polls and records at most 25 Updates of counts a run; a local poll's count Update is
  debounced (3 minutes after the first vote since the last one sent), never one per vote; a remote poll keeps at most
  100 choices of at most 1,000 code units (Mastodon's and Misskey's fit whole); votes are deleted in bounded batches of
  a purge or of the cron.
  - _Enforced (main):_ `test/policy-bounds.test.ts` ("polls are presented from their counts, not their votes"),
    `test/polls.test.ts` ("ends at most … polls a run", "falls due a while after the first vote", "RES-6: votes go in
    bounded batches").
- **POLL-4: polls federate as Mastodon's (AP).** A local poll's status is a Question (`oneOf`/`anyOf`, `endTime`,
  `closed` once ended, `votersCount`, each choice's `replies.totalItems`) in its Create, Update and served object; a
  local vote in a remote poll is a Create of a Note (`name`, `inReplyTo`) to the author alone, through the delivery
  queue; an inbound Question is stored with its poll, an implicit Update refreshes only counts, end and voters, and a
  vote Note is never a status. _Enforced (main):_ `test/polls-federation.test.ts`.

### Resources (RES)

- **RES-1: input is bounded before it is parsed.** Every body, text field and fetched document has a raw cap that
  applies before it is parsed or counted. A post or an edit is admitted only while its activities fit RES-3's
  `DELIVERY_BYTES`; that bounds admission, not every send: a personal copy to a restored addressee whose actor id is
  past `ACTOR_URI_LIMIT` can pass it, and is sent and logged (RES-3).
  - Bodies: API parameter bodies and inbox bodies stop at 1 MiB, by `Content-Length` or while streaming. _Enforced
    (main):_ `src/platform/body.ts`, `src/mastodon/params.ts`; `test/gate.test.ts` ("refuses an inbox body over 1 MiB",
    "stops reading a streamed inbox body").
  - Routes that read files (`readParams`' file rule: avatar, header, the settings page's image, a media thumbnail) take
    a multipart body of the route's limit plus each file and its part headers, chosen from `Content-Type` before any
    byte is read, with the text parts and the query within the limit. A data-URI `avatar` or `header` is text under
    these bounds, decoded before anything is reserved or charged. `update_credentials` and the profile update check the
    token before reading a multipart body. _Enforced (main):_ `src/mastodon/accounts.ts`; `test/profile-images.test.ts`
    ("answers 413 for a data URI past the text bound, decoding nothing", "takes a multipart body up to the text limit
    plus two files and refuses one byte more"), `test/profile-api.test.ts`.
  - Parameter trees: a JSON body, the query and a form body are each refused past 10,000 parameter paths, 2,097,152 code
    units of key names or 32 levels of nesting, charged before each key is built; the query and a urlencoded body also
    past Rack's 4 MiB and 4,096 fields, and a multipart body at its 4,096th part or 128th file part. The query beside a
    JSON body, or a body of any other type, is also bounded by Workers' 16 KB URL limit in production. _Enforced
    (main):_ `src/platform/rails-params.ts`; `test/params.test.ts`, `test/param-shapes.test.ts`. A query that a route
    reads through Hono on its own (`/api/v1/accounts/lookup`, `/api/oembed`, `/api/v1/peers/search`, the public pages,
    `/login`, `/auth/callback`, `/settings`, the admin pages): _Gap._
  - Local text: status text and its warning as sent are refused past 10,000 code units in the Store before blank text is
    judged, and a local bio past the same bound before its links are counted. _Enforced (main):_
    `src/domain/statuses.ts`, `src/mastodon/accounts.ts`, `test/status-text.test.ts` ("raw input bound"),
    `test/statuses.test.ts`, `test/accounts.test.ts` ("refuses a note past the raw bound before parsing it").
  - Search terms stop at 500 characters; media at 16 MB, read with the body bound, and 33,177,600 pixels judged from
    Images' `info()` before any output. _Enforced (main):_ `src/mastodon/search.ts`, `src/mastodon/media.ts`;
    `test/search.test.ts` ("bounds the query"), `test/media.test.ts` ("refuses a file over 16 MB").
  - Remote profiles: bios are cut at 50,000 code units before sanitizing, display names at 2,048 and image descriptions
    at 150 code points. _Enforced (main):_ `src/security/html.ts`, `src/federation/remote-actor.ts`;
    `test/profile-descriptions.test.ts`.
  - Remote statuses: content is stored within `STATUS_CONTENT_BYTES`, as the sanitized form of a shorter prefix when the
    whole does not fit; a warning within `SPOILER_BYTES`; a media URL past `MEDIA_URL_LIMIT` is not stored. A local post
    whose rendered content or warning passes those bounds is refused with Mastodon's length error. _Enforced (main):_
    `src/federation/remote-status.ts`, `src/domain/statuses.ts`; `test/status-bounds.test.ts`.
  - A marker's `last_read_id` stops at 255 characters, which Mastodon bounds as a bigint. _Enforced (main):_
    `src/domain/markers.ts`; `test/markers.test.ts`.
  - Scheduled statuses: `scheduled_at` is read up to 64 characters and must name a date the calendar has (Ruby's
    `DateTime.parse`). Params are a JSON object of a fixed shape, refused over 128 KiB by the Store and by migration
    `0011_scheduled_statuses`; params that are not text or hold a NUL are refused by migration `0110_scheduled_params`,
    imports included, and an older restored row reads as unreadable and is dropped when due. _Enforced (main):_
    `src/domain/scheduled-statuses.ts`; `test/scheduled-statuses.test.ts`, `test/migrations.test.ts`,
    `test/dump-import.test.ts`.
  - A search resolution's non-ActivityPub answer (NET-4): its `Link` header is read only within `LINK_HEADER_CHARS` and
    `LINK_HEADER_LINKS`, in linear time, and its HTML body within 1 MiB (NET-1). _Enforced (main):_
    `src/platform/link-header.ts`; `test/resolve-alternate.test.ts`, `test/resolve-extractor.test.ts`.
  - Custom emoji: at most `MAX_EMOJI_TAGS` `Emoji` tags of an object are examined, each url within `MAX_URL_LENGTH`; an
    upload is a JSON body of 1 MiB with an image below 262,144 decoded bytes of strict base64. _Enforced (main):_
    `src/federation/remote-emoji.ts`, `src/mastodon/emoji-upload.ts`; `test/custom-emojis.test.ts`.
  - Announcements: an admin body within `JSON_BODY_LIMIT`, a text within `ANNOUNCEMENT_TEXT_BYTES`, and a reaction name
    judged within 128 bytes before the emoji pattern runs. _Enforced (main):_ `src/platform/emoji-names.ts`;
    `test/admin-announcements.test.ts`, `test/emoji-names.test.ts`.
  - Trends: `Accept-Language` is read within 1,024 code units; review inputs pass the stored name, card URL and domain
    rules. _Enforced (main):_ `src/mastodon/trends.ts`, `src/domain/trends.ts`; `test/trends.test.ts`,
    `test/admin-trends.test.ts`.
  - Video and audio processing capacity: at most `MAX_AV_INFLIGHT` slots count at once, and a staging past it answers
    `busy`. A slot is apart from its upload (`media_av_slots`) and counts until the processor confirms its stop with the
    slot's `teardown_id`, a slot never granted until `held_until`, a granted one at most `HARD_HOLD_MS` after
    `granted_at`. _Enforced (main):_ `test/media-processing-precedence.test.ts`,
    `test/media-processing-ownership.test.ts`. Accepted: after a restore by `docs/backup.md` a restored slot may answer
    `busy` until its bound passes (W2); a restore made otherwise can let one more container run per forgotten grant
    (W3).
  - The video and audio upload route (`src/mastodon/media-av.ts`), for the cases its route tests cover: the token is
    authorized and the reservation made before any body byte is read; bytes read before the type is known stop within
    two chunks of `MEDIA_BODY_LIMIT` (`PREFIX_THUMBNAIL_LIMIT` with a leading thumbnail); a video or audio file streams
    to R2 in `PART_BYTES` parts, refused past `AV_UPLOAD_LIMIT`; later parts stay within `API_BODY_LIMIT`, a thumbnail
    within `IMAGE_SIZE_LIMIT`, a part head within `PART_HEAD_LIMIT`. _Enforced (main):_
    `src/platform/multipart-stream.ts`; `test/media-av-upload.test.ts`, `test/multipart-stream.test.ts`.
  - A video's custom thumbnail: one `thumbnail` part is taken (a second answers 422, unread). The file's last part is
    sent and released before a trailing thumbnail is collected, so each allocation peak stays under the 128 MB isolate.
    The thumbnail is made before the staging's end, every Images call given up at it (`ProcessOptions` `guard` in
    `src/platform/images.ts`). `PUT`/`PATCH /api/v1/media/:id` checks the token before reading a multipart body.
    _Enforced (main):_ `test/media-av-thumbnails.test.ts`, `test/images-codec.test.ts`,
    `test/media-thumbnail-put.test.ts`.
  - Upload timing: staging writes start only before `STAGING_MS` and, on v1, before the route's cut; v1 answers by
    arrival + `V1_TIME_MS`; Store and R2 calls wait at most `STORE_CALL_MS` and `R2_CALL_MS`; cleanup runs within the
    invocation's 30 s after the response. _Enforced (main):_ `test/media-av-upload.test.ts`. Accepted: once S1 answers
    `inactive` the image path runs uncut, so after a 503 it may still charge Images and complete an unattached image,
    swept after its grace; the route has no disconnect trigger (MEDIA-2).
- **RES-2: parsing work is bounded.** Every regex, parser and normalization over input at the RES-1 cap has an
  adversarial fixture with a time bound, or runs in linear time by construction.
  - Text and HTML: _Enforced (main):_ `test/statuses.test.ts` ("handles the worst case at the bound within a generous
    time"), `test/image-bytes.test.ts` ("walks a worst-case file at the upload bound"), `test/html.test.ts` ("at the raw
    cap within a generous time", "at the stored cap within a generous time"), the latter at `STORED_HTML_LIMIT`
    (HTML-1).
  - Scans by index, with no backtracking pattern: stripping, a card's CDATA lines, parameter nesting, data URIs, a
    host's trailing dots and usernames (`isRouteUsername` an anchored class test of at most 255 characters, after a
    `[^/]+` capture linear in the path, which RES-1 bounds for a request). _Enforced (main):_ `src/platform/strip.ts`,
    `src/platform/rails-params.ts`, `src/platform/data-uri.ts`, `src/platform/domain-name.ts`,
    `src/platform/identity-bounds.ts`; `test/accounts.test.ts`, `test/polls.test.ts`, `test/error-pages.test.ts`,
    `test/link-details.test.ts`, `test/param-shapes.test.ts`, `test-node/cutover-convert.test.ts`,
    `test/host-trailing-dots.test.ts`, `test/username.test.ts`, `test/interaction.test.ts`.
  - Interaction policies: each half of a `canQuote` or `canFeature` is read whole, as Mastodon reads it, within
    `MAX_JSON_NODES`. _Enforced (main):_ `src/federation/remote-status.ts`, `src/domain/remote-actors.ts`;
    `test/quote-authoring.test.ts`, `test/feature-approval.test.ts`.
  - JSON bounds: every inbound activity, fetched document and JSON-LD context stays within `MAX_JSON_NODES` values and
    `MAX_JSON_DEPTH` levels before anything reads it or hands it to JSON-LD, a cached context again on every hit. A JSON
    text with an unpaired surrogate in any string token, or an activity or context that is not UTF-8, does not parse.
    _Enforced (main):_ `withinJsonBounds` in `src/platform/json-bounds.ts`, `boundedContexts` in
    `src/federation/federation.ts`; `test/inbox-statuses.test.ts` ("refuses an activity or a fetched document past the
    JSON bounds before reading it"), `test/inbox-statuses-edge.test.ts`, `test/inbox-json.test.ts`.
  - JSON-LD work per activity: one request fetches at most 8 documents (RES-6) and the Store asks the Worker for
    documents at most 3 times an activity. Inbound activities are read as received JSON without JSON-LD (deviation:
    `docs/mastodon-deviations.md`, Reading inbound activities); an LD-signed body's vocabulary check visits each value
    once. _Enforced (main):_ `test/inbox-statuses-edge.test.ts` ("the Store asks for documents at most three times"),
    `test/inbox-signed-forms.test.ts`.
  - Actor documents reach Fedify only as `actorProjection` under `ACTOR_VIEW_CONTEXT`, key material checked against
    `KEY_PEM_CHARS` or `KEY_MULTIBASE_CHARS` before import: no context is loaded and at most 2 × `MAX_PUBLIC_KEYS` keys
    are imported. An author proof's `signatureValue` and `proofValue` stop at `SIGNATURE_VALUE_MAX` and
    `PROOF_VALUE_MAX` before anything decodes them. _Enforced (main):_ `src/federation/remote-actor.ts`,
    `src/federation/author-proof.ts`; `test/remote-actor-view.test.ts`, `test/inbox-actor-update.test.ts`,
    `test/inbox-key-forms.test.ts`, `test/author-proof.test.ts`.
  - A card's oEmbed document is read within 64 KiB and the JSON bounds, its iframe by a streaming parser that builds no
    output. _Enforced (main):_ `src/federation/web-page.ts`, `oembedIframe` in `src/security/html.ts`;
    `test/web-page.test.ts`, `test/card-oembed.test.ts`.
  - Stored values: each column of `STORED_COLUMNS` and `INSTANCE_SETTING_BOUNDS` holds a fixed point of its projection
    P, and triggers abort any write, imports included, where `P(NEW.x) IS NOT NEW.x`; reads take the value as stored.
    Writers produce P's fixed points, so they never fail. The bounds per column are in
    [dump-format.md](dump-format.md#stored-bounds). _Enforced (main):_ `src/platform/stored-bounds.ts`, migrations
    `0048_stored_bounds` and `0049_instance_bounds`; `test/stored-bounds.test.ts`, `test/migrations.test.ts`,
    `test/dump-import.test.ts`, `test/admin-instance.test.ts`, `test-node/cutover-stored-bounds.test.ts`.
  - Columns bounded by their own triggers, imports included, each writer storing only what its trigger accepts:
    _Enforced (main):_ media descriptions by bytes (`0105_media_description_bytes`), emoji snapshots
    (`0053_custom_emoji_snapshots`, `test/emoji-bounds.test.ts`), reports (`0054_remote_reports`), local emoji
    (`0055_local_custom_emojis`, `test/local-emojis.test.ts`), announcements (`0056_announcements`), trends
    (`0057_trends`, `0071_link_trends`, `0098_card_attribution`), collections (`0103_collections`,
    `0107_collection_notifications`, `0113_featured_collection_syncs`, `0125_account_move_pending`), field verification
    (`0066_field_verification`, `0068_remote_field_verification`, `0076_field_link_checks`); each in
    `test/migrations.test.ts`.
  - Single-column bounds by trigger, imports included: _Enforced (main):_ account moves (`0060_account_moves`), static
    images (`0061_account_static_images`), status applications (`0064_status_applications`), media BlurHash
    (`0065_media_blurhash`, Mastodon's `supported_blurhash?`), actor document revisions
    (`0073_actor_document_revision`), filter text units (`0079_filter_text_units`), untrusted counts
    (`0114_untrusted_counts`, Mastodon's clamp), feature policies (`0115_feature_policies`) and media focus
    (`0116_media_focus_given`); each in `test/migrations.test.ts` and `test/dump-import.test.ts`.
  - Accepted: a report comment keeps a NUL within its 5,000 code points, where other writers remove it; it is plain text
    never rendered as HTML, at most about 120 KB of JSON.
  - Columns with no stored bound are read through a projection in SQL, so no value past it reaches the Worker:
    followers' and voters' inboxes (`reachInboxSql`, within `REACH_INBOX_BYTES`), attribution domains
    (`attributionDomainsSql`), status times (`statusPublishedSql`, `statusEditedSql`), account counts and featured
    hashtags' counts (`presentedCountSql`), featured hashtags' times (`LAST_STATUS_BYTES`) and a removed hashtag's
    spelling (`REMOVE_SPELLING_BYTES`). _Enforced (main):_ `src/domain/audience.ts`, `src/domain/featured-tags.ts`;
    `test/reach-inboxes.test.ts`, `test/admin-suspension.test.ts` ("reads no inbox past REACH_INBOX_BYTES in any
    phase"), `test/attribution-domains.test.ts`, `test/status-times.test.ts`, `test/account-counts.test.ts`,
    `test/featured-tags.test.ts`.
  - _Gap:_ the decrements of an ended accepted follow (`endFollow`, `undoAccept`) do not normalize an imported count
    outside the range, so a REAL or a value past `MAX_ACCOUNT_COUNT` + 1 can remain one; reads present it as 0.
- **RES-3: lists are bounded.** Pageable lists return at most 80 items; relationships read at most 100 ids; any other
  collection names its count and byte bound. _Enforced (main):_ `src/mastodon/pagination.ts`, `MAX_RELATIONSHIP_IDS` in
  `src/domain/accounts.ts`. _Gap: neither cap is tested._
  - Search: _Enforced (main):_ at most 40 results per type (80 for accounts), `limit=0` answers nothing, and offsets
    past 10,000 answer an empty page, as Mastodon's; `test/search.test.ts` ("bounds the query, the limit and the
    offset").
  - Fixed lists: _Enforced (main):_ domain blocks 200, as Mastodon's (`src/mastodon/blocks.ts`); peers `MAX_PEERS`; the
    public domain block list whole blocks within `ANSWER_BYTES`, with no continuation; `familiar_followers` 20 ids and
    80 accounts each; follow suggestions `SUGGESTIONS_KEPT`; annual reports `REPORTS_LISTED`, each within
    `REPORT_JSON_BYTES`; `test/instance-reads.test.ts`, `test/account-reads.test.ts`, `test/suggestions-bounds.test.ts`,
    `test/annual-report-bounds.test.ts`, `test/annual-reports.test.ts`.
  - More fixed lists: _Enforced (main):_ announcements 16, each within its derived conservative maximum of 249,022 JSON
    bytes, the admin page 50 (`test/announcement-bounds.test.ts`); trends 20 hashtags, 40 statuses within the answer
    budget, 20 links, and the admin pages 20, 40, 20 and 100 publishers (`test/trends-maxima.test.ts`); local emoji
    1,000 entries admitted within `ARRAY_ANSWER_BYTES` (`test/local-emoji-api.test.ts`), the admin page 200; scheduled
    statuses 40, admitted whole within `ARRAY_ANSWER_BYTES`, each with at most `MAX_STATUS_MEDIA` media
    (`test/scheduled-statuses.test.ts`).
  - Answer budgets: _Enforced (main):_ every answer that presents statuses, accounts or notifications is owned by one
    Store operation with one budget of `ANSWER_BYTES` (8 MiB of the answer's JSON, containers included) or a stated unit
    or count bound, and admits items whole in traversal order, the first whatever its size; so what is held past the
    admitted answer is one chunk of rows and one item ("Heap at 8 MiB per answer"). A cut page continues from its last
    admitted item. `src/domain/answer-budget.ts`; `test/answer-budgets.test.ts`. Each operation's rules are in
    [response-inventory.md](response-inventory.md).
  - An answer that presents statuses owns `STATUS_ANSWER_BYTES` instead (7,815,168 bytes, 8 MiB less 560 KiB): each
    admitted byte is held three times in the heap model, and this is the largest multiple of 8 KiB that keeps it at
    least 4,096 bytes under half (`test/status-bounds.test.ts` ("keeps the peaks of the heap model within their bounds,
    from the maxima per column")) of the Store isolate with tagged collections at their maxima. Every status item fits
    it. _Enforced (main):_ `test/notification-budgets.test.ts`, `test/conversation-budgets.test.ts`,
    `test/admin-reports.test.ts`.
  - _Gap:_ under that heap model a page of grouped notifications or of admin reports passes half of the Store isolate's
    128 MB, below 128 MB: their single item dominates, so no chunk target lowers it. A measured factor for presented
    objects, or lower unit maxima, would close it.
  - Accounts: _Enforced (main):_ an answer of many accounts (`limit=0` lists and endorsements, familiar followers) is at
    most `ANSWER_BYTES` (8 MiB, `src/domain/answer-bytes.ts`), read in chunks of 50 that stop once it is reached; a
    `limit=0` answer cut there links `next` with `max_id` (deviation). Familiar followers share the bytes in rounds,
    independent of the accounts' order. Windowed account lists read the page's profiles only.
    `test/account-answer-bytes.test.ts`, `test/admin-accounts.test.ts`.
  - Filters: _Enforced (main):_ one presentation per answer compiles the viewer's filters once and fixes the filter text
    level (`MAX_FILTER_REQUEST_TEXT`) in a pass that reads one stored figure per candidate in SQL, no text, so chunked
    presentation matches as a whole one does. `src/domain/status-presenter.ts`; `test/filter-text-units.test.ts` ("the
    level pass reads figures, never text").
  - Streaming: an event over 254 KiB is skipped whole, measured before it is encoded (RES-6; deviation:
    `docs/mastodon-deviations.md`, "Streaming."). The raw presenters are not exported, so every path presents one unit
    or admits within a budget. _Enforced (main):_ `test/streaming/public.test.ts`.
  - Presented accounts: _Enforced (main):_ a remote account shows at most 16 fields within 32 KiB of JSON, chosen in SQL
    and then by the presenter (`REMOTE_ATTACHMENT_SQL`, `test/remote-fields-bound.test.ts`); a bio within
    `REMOTE_BIO_BYTES` as sanitized HTML; profile URLs within `PROFILE_URL_LIMIT`, images shown only within it as JSON;
    a display name of 2,048 code points; a username of 255. `src/domain/accounts.ts`.
  - Malformed imported UTF-8 can pass a stored bound and decode past it (each byte becomes a three-byte U+FFFD), so
    display names, bios and image descriptions are bounded again after decoding (`presentedDisplayName`,
    `presentedNote`, `presentedProfileDescription`), in every Account, in `source.note` and in the local actor's
    document. _Enforced (main):_ `src/domain/actor-row.ts`; `test/account-text-bounds.test.ts`,
    `test/profile-descriptions.test.ts`, `test/actor-update.test.ts`.
  - An actor id is bounded by `ACTOR_URI_LIMIT` as stored and as JSON, `''` otherwise. A moved account shows the account
    it moved to one level deep, through `MOVED_ACCOUNT_COLUMNS` (cut in SQL by bytes and in the presenter by decoded
    length; no note or fields). One account is then at most the account occurrence of "Maxima of presented units".
    _Enforced (main):_ `src/domain/account-columns.ts`; `test/status-bounds.test.ts` ("the moved-to account"),
    `test/account-moved.test.ts`.
  - Presented statuses: _Enforced (main):_ the status columns hold their stored bounds (RES-2) and are read as stored;
    content, source text and the warning are bounded again after decoding (`presentedContent`, `presentedSpoiler`), as
    are media descriptions (`presentedMediaDescription`, `MEDIA_DESCRIPTION_BYTES`), in every presented status, edit,
    `/source` answer and Note. `test/status-text-bounds.test.ts`.
  - Columns that keep a read-time projection go through their helper in `src/domain/status-bounds.ts`: a uri past 4,096
    bytes reads as `''`; at most 4 attachments, 200 mentions, 70 hashtags and 100 poll choices of 1,000 code points a
    status, each cap reading only its own rows through an index of shown rows; an edit snapshot's media within
    `EDIT_MEDIA_BYTES`; a conversation's first 12 participants; every URL within its bound as serialized. _Enforced
    (main):_ `test-node/bounded-columns.test.ts`, `test/status-bounds.test.ts`.
  - A local status's `application` shows a name of at most 60 code points and a website that is a well-formed http(s)
    URL within 2,000 bytes holding none of the characters listed in [mastodon-deviations.md](mastodon-deviations.md),
    "Instance and apps", else null; registration refuses the same websites. _Enforced (main):_ `isAppWebsite` in
    `src/platform/stored-bounds.ts`; `test/statuses.test.ts` ("application").
  - Identities are bounded by `src/platform/identity-bounds.ts`, shared by ingestion and the cutover: an actor id past
    2,048 bytes or a status uri past 4,096 is refused, never cut, and reads as `''` in a converted row. _Enforced
    (main):_ `test/status-bounds.test.ts`. Accepted: a hashtag past 256 code units or 1 KiB among a status's first is
    left out, not replaced.
  - Accepted: `follows.uri` and `blocks.uri` have no bound of their own; a stored value is bounded only by the row
    limit (8 MB). The inbox refuses a `Follow` or `Block` id past `ACTIVITY_ID_LIMIT` JSON-escaped bytes since 0.10.0
    (ID-7), so only these hold a stored id past `ACTIVITY_ID_LIMIT` raw bytes:
    - a release before 0.10.0: under 3 MiB from 0.1.0 through 0.5.2, which decoded an inbox body's bytes that are not
      UTF-8 as U+FFFD, and under 1 MiB from 0.6.0 through 0.9.0;
    - the cutover, which copies the legacy value;
    - data originating in a restore or a modified source, including rows later written from it.

    When an inbound `Follow` over such a follow, or an inbound `Block` over such a block or ending such a follow,
    reaches its classification, the handler reads the TEXT id whole into the Worker once: the `Follow` and the ending
    `Block` take whether it is a Misskey pair id and its origin, each only where its branch needs it, and the `Block`
    over a block its origin. A BLOB is not read for this. The whole URL is needed, since URL parsing of a prefix can
    differ from that of the whole (a percent-encoded dot segment, or a host, cut at the prefix's end). Byte equality
    with the new id, the count of the actor's live retractions and the copy of the stored bytes into a retraction are
    done in SQL; the ending `Block` measures the id's JSON string in the Worker. Two limits follow:
    - for a TEXT id that passed the checks before it, a `Block` ending the follow returns `id-past-bound` when the
      id's JSON string, quotes included, passes 1 MiB: the `Block` changes no relationship and records no `Reject`;
    - an inbound `Block` ending the local account's follow of the sender fails, and its transaction is rolled back, when
      that follow's id takes its `Undo` delivery row past the row limit (the id is in it three times). The other callers
      of the same reverse `Undo` (a `Move`, a local block or unfollow, a user's domain block, an instance's domain
      suspension) meet the same row limit with their own failure handling. Only data originating in a restore or a
      modified source holds such an id.

    _Enforced (main):_ `test/inbox-follow-edge-row-limit.test.ts`, at the row limit. For its id of stray continuation
    bytes, the decoded string takes 2 bytes a stray byte as UTF-16, and one URL serialization 9 a stray byte
    (`%EF%BF%BD`). Not verified: that this stays within the isolate's memory for such an id near the row limit, which
    the `Follow` and the ending `Block` can parse twice; the test measures bytes, not the heap.
- **RES-4: stored derived data is bounded.** Snapshots, the KV cache, the spool and deliveries each have a size cap, a
  count cap or an expiry with a sweeper.
  - Remote statuses: _Enforced (main):_ one status stores at most 4 attachments (Mastodon's limit), 100 hashtags, 200
    mentions (local accounts first) and content cut at 50,000 code units before sanitizing; its history at most 100
    versions; an arriving parent links at most 100 earlier replies; a boost at most 200 recipients. A deleted status is
    hidden in the `Delete`'s transaction (`HIDE_ROWS`) and removed by a job in batches of `PURGE_BATCH` rows.
    `src/domain/remote-statuses.ts`; `test/inbox-statuses.test.ts` ("caps the attachments, tags and content one status
    stores", "deletes a status with many children in bounded batches"), `test/inbox-statuses-edge.test.ts`.
  - Fan-outs: _Enforced (main):_ an edit's update fan-out reads one mention key per local account, whatever a converted
    status holds (`LOCAL_MENTIONS_SQL`); a quote state change runs it at most once, and a stamp's `Delete` at most
    twice. `src/domain/update-fan-out.ts`; `test/edit-fan-out.test.ts`.
  - Pins: _Enforced (main):_ an account holds at most `PIN_LIMIT` pins if local and `MAX_REMOTE_PINS` if remote, imports
    included (migration `0089_pin_cap`); writers keep below it. The pinned read reads at most the account's limit of
    pins by primary key. `pinCapSql` in `src/domain/status-actions.ts`; `test/pin-cap.test.ts`,
    `test/migrations.test.ts` ("0089_pin_cap").
  - Status cards: _Enforced (main):_ one row per status, deleted with it; a pending row is attached or dropped a day
    after it was enqueued, at most `CARD_EXPIRE_BATCH` a claim, and a claim that never finished is given up after 2. The
    `accounts_url` index grows with the remote accounts that store a url (migration `0111_account_urls`).
    `src/domain/link-cards.ts`; `test/link-card-rounds.test.ts`, `test/link-cards.test.ts`.
  - Card images (migration `0070_card_images`): _Enforced (main):_ one row per image URL; a pending row is dropped a day
    after the last card named it, when no card names it, past a stored bound or after 2 unfinished claims. Each claim
    leaves a tombstone so a late R2 put is reconciled; the GC collects at most `CARD_IMAGE_GC_WALK` rows a claim and
    pauses at `CARD_IMAGE_GC_BACKLOG` due tombstones. `src/domain/card-images.ts`; `test/card-images.test.ts`,
    `test/card-image-rounds.test.ts`.
  - Accepted: uploads and claims stay within reconciliation's 28,800 tombstones a day for N local accounts while 1,440
    N + 864 ≤ 28,800, that is N ≤ 19 (admin emoji reservations are not rate-limited).
  - oEmbed endpoints: _Enforced (main):_ one row per host, at most `OEMBED_ENDPOINTS_MAX`, each live 24 hours, a claim
    expiring at most `OEMBED_EXPIRE_BATCH`, an import's excess included. `test/link-card-rounds.test.ts` ("keeps at most
    OEMBED_ENDPOINTS_MAX rows").
  - Remote media cache (MEDIA-7, migration `0077_remote_media`): _Enforced (main):_ one slot per account and kind, at
    most 20,000 pending, a slot pending a week dropped, bytes in R2 within `REMOTE_MEDIA_CACHE_BYTES`, and each
    maintenance call bounded. `src/domain/remote-media.ts`; `test/remote-media.test.ts`.
  - Snapshots: _Enforced (main):_ `test/snapshot.test.ts` ("snapshot caps"). KV cache: _Planned (KV sweep):_ its entries
    expire (NET-4), but expired rows are never deleted, so the table has no count or size cap.
  - Spool: _Enforced (main):_ a request is spooled only within one Queue message (`SPOOL_MESSAGE_LIMIT`) and while the
    backlog as last read is under `SPOOL_BACKLOG_MESSAGES` and `SPOOL_BACKLOG_BYTES`; an unreadable backlog admits
    nothing. Each isolate reads the backlog at most every 10 s, so the backlog is a budget that all isolates can
    overshoot within one interval. `createAdmission` in `src/federation/spool.ts`; `test/gate.test.ts`,
    `test/maintenance-worker.test.ts`.
  - Deliveries: _Enforced (main):_ delivered rows are deleted at once and given-up rows after 30 days
    (`sweepDeliveries`); a lane holds at most 500 and the Store 10,000 active rows, past which new work is written given
    up (`backlog full`). Retractions (`Delete`, `Undo`, a `Reject` ending an accepted follow) are exempt: they are
    bounded by what was sent. Operator retries pass the same admission. Rows for an unavailable host (RES-5) count
    toward neither cap. `test/deliveries.test.ts`, `test/delivery-regressions.test.ts`, `test/inbox-verify2.test.ts`.
  - A local member's `Delete` answering a remote owner's listing of an authorization Kopje does not serve is a
    retraction only for a row Kopje holds for that member in that owner's collection, and at most one copy waits per
    row; any other answer is new work under the caps. _Enforced (main):_ `test/federation-feature-requests.test.ts`
    ("admits an answer of no row under RES-4's caps, and one of a revoked row as a retraction past them").
  - Delivery hosts: _Enforced (main):_ at most `MAX_DELIVERY_HOSTS` (trigger `delivery_hosts_cap`, imports included);
    past it a new host's failure is not recorded and an operator's stop of a new host evicts the oldest available one,
    or answers 409; the sweep forgets idle failing hosts after 30 days. `test/delivery-hosts.test.ts`.
  - Retractions: _Enforced (main):_ they expire after 30 days, each inbound round sweeps `SWEEP_BATCH` expired rows, and
    an actor has at most 10,000 live rows; finished inbound jobs expire 30 days after they finish. `test/inbox.test.ts`,
    `test/inbox-regressions.test.ts`, `test/retraction-reads.test.ts`.
  - Announcements and trends: _Enforced (main):_ at most 1,000 announcements kept and 16 published or scheduled, 8
    reaction names each; at most 250 rows in each trend table (200 allowed, 50 for review), 3 statuses per author and
    10,000 decisions per review table. `test/migrations.test.ts`, `test/admin-announcements.test.ts`,
    `test/trends-round.test.ts`, `test/trend-links-round.test.ts`.
  - Instance activity: _Enforced (main):_ `activity_counts` and `activity_logins` keep today, the 184 days before it and
    tomorrow (Mastodon's 6-month expiry), judged on the Store's clock (`activityKeptDays`); the cron deletes at most 500
    rows of each table a run. Accepted: a future day's row imported early counts once its day is kept, unless a prune
    deleted it first. `pruneActivity` in `src/domain/instance-activity.ts`; `test/instance-activity.test.ts`,
    `test/admin-measures-logins.test.ts`.
  - Replies walks (migration `0099_reply_walks`): _Enforced (main):_ one walk row per root, kept a day while it runs and
    an hour after; at most `WALK_STATUSES` nodes a context walk and `CREATE_WALK_STATUSES` a create walk; a store
    records at most one create walk with 1 + `CREATE_WALK_ITEMS` nodes; a completion writes at most what an inbound
    `Update` at its caps writes. `src/domain/reply-walks.ts`; `test/reply-walk-create.test.ts`,
    `test/reply-walks.test.ts`, `test/reply-walk-debt-bounds.test.ts`.
  - Reply-walk cursors and debts (migration `0106_reply_walk_debts`): _Enforced (main):_ one cursor per status and at
    most `WALK_STATUSES` × S debts, neither dumped, both deleted with their statuses within the batch budget.
    `test/cascade-guard.test.ts`, `test/dump-import.test.ts`.
  - Collections: _Enforced (main):_ an account holds at most `COLLECTION_LIMIT` collections through the API and 50
    stored, a collection 25 live and 50 stored items; the cron deletes retired items a day old, 500 a run, child-first.
    A block's step, a collection's deletion and a purge write bounded rows, child-first, each counted against its
    budget; a block's `Remove`s reach the owner's followers through `collection_jobs` rounds of
    `COLLECTION_REACH_ROUND`. In a Store only Kopje's writer filled, or one whose import passed the push count check, a
    collection's deletion deletes at most `MAX_PUSH_BACKLOG` pushes by its foreign keys (RES-5, Web Push).
    `src/domain/collection-jobs.ts`; `test/collections.test.ts`,
    `test/collection-notifications.test.ts`, `test/blocks.test.ts`, `test/tagged-collections.test.ts`.
- **RES-5: retries are bounded, but maintenance is not a failure.** Waiting out maintenance consumes no processing
  retry; real processing errors count against `max_retries`. _Enforced (main):_ `src/jobs/queue.ts`; `test/gate.test.ts`
  ("spool consumer").
  - Deliveries: _Enforced (main):_ a delivery gives up after 15 attempts (`min(30s·2^n, 12h)`) or at once on a permanent
    answer (Mastodon's rule: 4xx but 401, 408 and 429, and 501; Mastodon also treats 401 as permanent for a permanently
    unavailable sender), judged on the RFC 9421 retry's answer after a draft-cavage 400 or 401 (NET-2). A 404, 405 or
    410 can move an eligible delivery to the personal inbox on the same origin (`personalFallback`, `forwardFallback`).
    In maintenance nothing is claimed. Given-up rows are listed and retried through `/admin/deliveries` and `kopje-admin
    deliveries`; a superseded activity is never sent again (409 `superseded`). `src/domain/deliveries.ts`,
    `src/jobs/deliver.ts`; `test/deliveries.test.ts`, `test/delivery-post.test.ts`, `test/delivery-regressions.test.ts`,
    `test/delivery-verify.test.ts`, `test/follow-answers.test.ts`, `test/cli.test.ts`.
  - Unavailable hosts (deviation: `docs/mastodon-deviations.md`, "Unavailable delivery hosts"): _Enforced (main):_ a
    host whose deliveries failed by its own doing on 7 UTC days since its last success is unavailable, as Mastodon's
    `DeliveryFailureTracker` marks it; Kopje's own failures (resolver, key, signing, deadline, budget) never count. A
    success, an activity from an actor whose inbox is on the host, or the operator's restart clears it. While it lasts
    only `Follow`s are sent and the host's queue is drained in bounded steps (RES-6). `src/domain/delivery-hosts.ts`;
    `test/delivery-hosts.test.ts`, `test/delivery-host-drain.test.ts`, `test-node/delivery-host-resolution.test.ts`.
  - _Gap (accepted):_ failures count by host, so an actor whose inbox on another origin fails retryably can mark that
    host unavailable for every account on it, and any actor whose document names an inbox on a host clears that host's
    mark, an operator's stop included; Mastodon 4.7.5 counts and resets the same way. The operator stops the host again.
  - Spool messages: _Enforced (main):_ a message whose retries run out goes to the dead-letter queue (OPS-10); a request
    refused for good (401, 404, 415) is dropped as the live inbox answers it. `handleQueue` in `src/jobs/queue.ts`,
    `dead_letter_queue` in `wrangler.jsonc`; `test/gate.test.ts` ("retries, and so counts against max_retries, only on
    real processing errors").
  - Jobs rounds: _Enforced (main):_ a jobs message is only a nudge, acked and never retried; a Queue batch runs at most
    one jobs round and sends at most one jobs message. Each family runs behind its own error boundary: one that fails is
    logged (`kopje.jobs.family.failed`) and stops no other; a Store refusal ends the round and counts nothing. A call
    the platform terminates fails its own family only. `jobsRound` in `src/jobs/queue.ts`; `test/job-families.test.ts`.
  - Inbound jobs: _Enforced (main):_ each batch of a purge, `Move` or status deletion runs in its own savepoint
    (`src/domain/job-attempts.ts`); a batch that throws a recoverable error or stalls is rolled back alone and recorded,
    runs again after 5, 10, 20, 40 and 80 minutes, and parks at the `MAX_JOB_ATTEMPTS`th; one that advances makes the
    job fresh. Maintenance counts no attempt. A parked job fails safe:
    a deletion keeps its status hidden, a purge keeps the account unavailable. `test/inbound-job-isolation.test.ts`.
  - Accepted: a termination no code catches (a CPU or memory limit, an isolate reset) records nothing, so its batch runs
    again next round, confined to its family; an imported job already parked whose status was never hidden leaves it
    shown until a delivery of its `Delete` or a retry-all.
  - Retry-all: _Enforced (main):_ `kopje-admin jobs retry` (`POST /admin/jobs/retry`) makes every failing job of every
    family fresh, 100 a call, keeping the rest of its state; run it after a fix. `test/cli.test.ts` ("makes every
    failing job fresh, a page at a time"), `test/family-job-isolation.test.ts` ("retry-all over every job table").
  - Other job families: _Enforced (main):_ each item of a stamp revocation, a domain block cleanup, a notification
    request job, a clear's or dismissal's removal, a moderation job, a held handshake and a held `Reject` runs in its
    own savepoint with the same retry state (`runJobItem`, migration `0084_family_job_attempts`); their batches always
    advance, so only a failure counts. Ids past 2^53 are compared in SQL as TEXT (DATA-6). A request's first batch
    failing leaves the request committed. A parked item fails safe, and a new decision makes it fresh.
    `test/family-job-isolation.test.ts`, `test/job-families.test.ts`, `test/quotes.test.ts`, `test/blocks.test.ts`,
    `test/notification-policy.test.ts`, `test/notification-clears.test.ts`.
  - Unlock acceptances keep no retry state: an authorization that throws is rolled back alone, logged, and its request
    stays pending for the account to authorize by hand. _Enforced (main):_ `test/unlock-accepts.test.ts`.
  - Web Push: _Enforced (main):_ the deliveries' schedule and limit; a push older than 48 hours is dropped; a 4xx but
    408 and 429 deletes the subscription and its pushes, as Mastodon 4.5 does; nothing is claimed in maintenance or
    without a `VAPID_JWK`; a notification's pushes take only the room left under `MAX_PUSH_BACKLOG`, and an import fails
    verification when it has scanned every table and counted more (`push-backlog-invalid`, DATA-3). So in a Store only
    Kopje's writer filled, or one whose import passed this check, one statement deletes at most `MAX_PUSH_BACKLOG`
    pushes, directly (a local unboost) or by a cascade; this bounds no other row it deletes. A Store an earlier version
    imported with more, or a point-in-time restore to such a state, keeps its count: its deletes are bounded only by
    that count, no new push is created until it falls below the bound, and a dump taken while it holds more is
    refused on import (RES-4; DATA-3 says with which problem).
    `src/domain/push.ts`, `src/jobs/push.ts`, `src/platform/store-import.ts`; `test/push-send.test.ts`,
    `test/dump-import.test.ts` ("push backlog (RES-4)").
- **RES-6: one request cannot trigger unbounded work.** An inbound activity has fixed limits on dereferences,
  recipients, collection expansion and notifications. Delivery backlog and concurrency are bounded. Anonymous app
  registration, inbox spooling and media transformations have rate or storage budgets with a visible refusal.
  - An LD-signed body is read within the JSON bounds, and rule (5) of ID-1 runs before any context is read: a context
    names at most the 17 allowed URLs, each once, and a body at most four proofs. A data-integrity proof is expanded
    once, with the preloaded contexts alone, only within Mastodon's 1,000 values and `PROOF_CONTEXT_LIMIT` contexts;
    jsonld.js fetches at most 11 context URLs for one `@context`. The worst bodies answer in milliseconds
    (`test/inbox-signed-forms.test.ts` ("checks an LD-signed body at the JSON bounds within a generous time")).
  - One request's fetches share a budget (`requestBudget`, below). Search resolution makes one Store call (`actorState`)
    before each actor fetch and probe, follows at most two alternates with no second hop, and fetches nothing when its
    answer is empty whatever it finds; its longest plain path is six requests. Past the budget the next request is a
    transient failure (`test/search-resolution-store-calls.test.ts`, `test/resolve-alternate.test.ts`,
    `test/search-fallback.test.ts`; deviation: [mastodon-deviations.md](mastodon-deviations.md), Search).
  - Confirming a handle (NET-4) loads at most two WebFinger answers within the same budget
    (`test/inbox-handles.test.ts`, "the fetch budget"). A fetch whose actor answers 410 makes one Store call and one
    purge batch. The revision fence (ID-1) adds no fetch beyond the budget.
  - Posting and editing resolve at most 4 unknown `@user@host` addresses, the first in text order, with one budget of 16
    fetches, 2 MiB and the 15 s deadline; the rest stay text (`src/domain/mention-addresses.ts`;
    `test/mention-resolution-store-calls.test.ts`). The Store calls between loads are not cut by the deadline, so the
    resolution has no wall-clock bound of its own. A scheduled publication fetches nothing.
  - A remote poll is refreshed at most once a minute however many users read it, the attempt reserved before the fetch
    (`reservePollRefresh` in `src/domain/polls.ts`; `test/poll-refresh.test.ts`,
    `test/poll-refresh-store-calls.test.ts`). Every actor state read is one seek pinned with `INDEXED BY` (RES-7;
    `test/inbox-actor-revision.test.ts`).
  - Inbox spooling: _Enforced (main):_ the spool's budget (RES-4), refused with 503 (`createAdmission` in
    `src/federation/spool.ts`; `test/maintenance-worker.test.ts`).
  - Domain blocks: _Enforced (main):_ a cleanup scans at most 500 follows a batch and 4 batches a round, its first in
    the request, so blocking a domain stays bounded and always succeeds (RES-5; VIS-15, `test/blocks.test.ts`).
  - Local suspension: _Enforced (main):_ the suspension's transaction writes a fixed number of rows; its work runs in
    `moderation_jobs` rounds, at most 4 a run: tokens and their children deleted child-first at most 200 rows a round,
    reports resolved 100 a round, the `Update`'s audience staged into `moderation_reach` and written 500 rows a round,
    each source capped as Mastodon's `AccountReachFinder` caps it and no inbox read past `REACH_INBOX_BYTES`. Every
    round writes at most 600 rows and persists its cursor. `src/domain/suspension.ts`; `test/admin-suspension.test.ts`,
    `test/remote-suspension.test.ts`, `test/moderation-plans.test.ts`.
  - App registration: _Enforced (main):_ `POST /api/v1/apps` is limited to 5 a minute per client IP before its body is
    read (429), and the Store keeps at most 500 never-authorized apps, evicting the oldest unused ones past a day, then
    never-authorized ones past an hour, else 429. A restored backlog is brought under it at most 500 a registration,
    each count reading at most `PENDING_READ_CAP` through `oauth_clients_pending`. `registerApp` in
    `src/domain/oauth.ts`; `test/apps-budget.test.ts`.
  - An app is authorized once a user's code is issued for it (migration `0086_authorized_apps`) and is never counted or
    evicted, as Mastodon v4.7.5 removes no application: each authorization is one local user's consent behind Access
    (AUTH-4), while an app token needs no user and so never marks an app. The cron removes no app, and at most 500
    expired codes, tokens and web sign-in rows a run. _Enforced (main):_ `sweepOAuth` in `src/domain/oauth.ts`;
    `test/apps-budget.test.ts` ("removes no app from the cron, and removes expired codes and sessions").
  - Unlocking an account: _Enforced (main):_ the update starts a cursor job; each round authorizes at most 20 requests,
    each in its own transaction, every step advancing the cursor (`src/domain/unlock-accepts.ts`;
    `test/unlock-accepts.test.ts`).
  - Held handshakes (VIS-30): _Enforced (main):_ a follow holds one at most; a claim writes at most `CLAIM_LIMIT`; a
    round runs at most `HANDSHAKE_REPLAYS_PER_ROUND` steps, each its own transaction of a bounded number of reads and
    writes; a hold not replayable is moved once per `HANDSHAKE_RECHECK_MS`. Paths without a row budget stay bounded per
    follow. `src/domain/handshake-replays.ts`; `test/handshake-replays.test.ts`.
  - Held Rejects (VIS-30, migration `0092_reject_replays`): _Enforced (main):_ one hold a pair and at most
    `HELD_REJECTS_PER_ACCOUNT` a local account, by the writer and by triggers for imports; the cap is set by storage
    (about 420 KB an account) and recheck load. They share the handshakes' rounds and budget, and a purge deletes them
    within its budget. `test/reject-replays.test.ts` ("bounds"), `test/cascade-guard.test.ts`.
  - Profile link verification: _Enforced (main):_ a save only arms a check; the cron's round claims one account at most
    once a hold, reads at most `FIELD_LINK_CLAIM_WALK` due rows, checks at most 4 values within one budget of 60
    subrequests and 20 policy reads (NET-3), and ends within 60 seconds; a value is checked once per save; a claim that
    never finishes is given up after 2. `src/domain/field-links.ts`, `src/federation/field-links.ts`;
    `test/field-links.test.ts`.
  - Remote accounts' fields share that round: a store arms its row with at most 2 statements; a claim expires at most
    `REMOTE_LINK_EXPIRE_BATCH` rows and walks at most `REMOTE_LINK_CLAIM_WALK` due rows only when the local walk found
    no work, writing at most 628 rows. At most 288 claims a day. _Enforced (main):_
    `test/remote-field-link-rounds.test.ts`, `test/remote-field-links.test.ts`.
  - Status cards: _Enforced (main):_ a write only enqueues its link; a remote status picks it from at most
    `CARD_CANDIDATES` anchors, each mention test (Mastodon's `mention_link?`) reading at most 207 rows by index whatever
    the status holds. A claim expires at most `CARD_EXPIRE_BATCH` rows, walks at most `CARD_CLAIM_WALK` and claims at
    most `CARD_ROUND_CLAIMS`, writing at most 728 rows; URL lookups read only fresh copies and open holds.
    `test/link-cards.test.ts`, `test/link-card-rounds.test.ts`.
  - A card round makes at most two GET chains a claim, 3 claims at a time, within 144 subrequests, 48 policy reads and
    60 seconds; at most 1,728 network claims a day. Its memory is at most 8,319,336 bytes for three claims, lol-html's,
    `JSON.parse`'s and htmlparser2's internal buffers not counted. _Enforced (main):_ `src/domain/link-cards.ts`,
    `src/federation/link-cards.ts`; `test/link-card-rounds.test.ts` ("computes the memory model of a round from its
    bounds").
  - Card images: _Enforced (main):_ a record links its card's image; the cron's round runs at the share
    `IMAGES_CARD_MONTHLY_TRANSFORMS` (default 0: no fetch, no Images call), expiring, collecting and walking bounded
    rows, at most `CARD_IMAGE_ROUND_CLAIMS` claims; a claim reads at most 128 rows and writes at most 759. Each claim
    runs alone within 16 seconds, every call under its deadline; a 9422, a lost claim, a spent share or a call given up
    stops the round's further claims, and a call given up keeps its memory, so no claim starts until it settles.
    `src/federation/card-images.ts`; `test/card-images.test.ts`, `test/card-image-rounds.test.ts`.
  - Cron memory: the card images, card, field-link and remote-media rounds hold at most 52,010,535 bytes together,
    within the 64,000,000 allowed. _Enforced (main):_ `test/cron-memory.test.ts` ("stays within half the isolate"),
    `test/remote-media-rounds.test.ts`, `test/card-image-process.test.ts`.
  - The cron's tasks share one invocation; their bounded contributors sum to 744 requests, 400 DNS lookups, 400 policy
    reads and 162 own Store calls (`test/remote-media-rounds.test.ts`, `test/reply-walk-rounds.test.ts`). Accepted: the
    loaders' DNS lookups, other Store calls, the media sweep, Queue sends and the backup have no counter, so nothing
    bounds the invocation's total against Workers Paid's 10,000 subrequests.
  - Activity: _Enforced (main):_ after an authenticated response the Worker sends `noteActivity` unless its memo shows
    the token already did that UTC day; the memo is best effort, and the Store's conditional UPDATE writes an account's
    `active_on` at most once a day, by key, starting no stream turn. `src/domain/auth.ts`, `src/mastodon/activity.ts`;
    `test/activity.test.ts`, `test/streaming/activity.test.ts`.
  - Scheduled statuses: _Enforced (main):_ an account holds at most 300, 25 on one UTC day, each at least 5 minutes
    ahead (Mastodon's limits); the cron publishes at most 25 a run, each once, retrying a failure after 5, 15, 60 and
    240 minutes and dropping it after 5 attempts; nothing is published in maintenance. A scheduled status holds at most
    `MAX_STATUS_MEDIA` uploads, imports included (migration `0109_scheduled_media_cap`). `publishScheduled` in
    `src/store.ts`, `src/jobs/scheduled.ts`; `test/scheduled-statuses.test.ts`, `test/migrations.test.ts`.
  - Media: _Enforced (main):_ before the body is read the Store counts upload attempts to 30 per 30 minutes per account
    (Mastodon's limit) and checks the monthly budgets; right before Images it charges `TRANSFORMS_PER_UPLOAD` to the
    month against `IMAGES_MONTHLY_TRANSFORMS` (default under the Images free plan's 5,000) and the account's share
    `IMAGES_ACCOUNT_MONTHLY_TRANSFORMS`, so one account (R4) cannot lock the others out; refusals answer 429, a spent
    Images allowance 503. Avatar and header uploads, and a still fallback (MEDIA-3), stay within the same charge.
    `reserveMedia` in `src/domain/media.ts`; `test/media.test.ts`, `test/media-reconcile.test.ts`,
    `test/images-codec.test.ts`, `test/profile-images.test.ts`.
  - A custom emoji charges two transformations to the instance budget. Card images draw on their own counter,
    `IMAGES_CARD_MONTHLY_TRANSFORMS`, never the uploads'; the operator's Images allowance must cover both ceilings
    (`docs/setup.md`). Unattached uploads are swept after a day, 100 a run. Accepted: disabled emoji versions are kept,
    with their storage, backup copies and two rebuild transformations each after a restore ([backup.md](backup.md)).
  - Video and audio processing: _Enforced (main):_ an upload is charged one unit of `MEDIA_UPLOAD_MONTHLY_JOBS` at its
    queue and never again; a job's `deadline_at` is fixed at the queue within `V2_PROCESS_MS`, and a stage with less
    than `T_MIN_ENCODE` of encode left fails it. The v1 route waits on one clock from arrival and answers 503 at
    arrival + `V1_TIME_MS` (480 s, set from measured browser waits, `docs/media-processor.md`); after such a 503 the job
    may go on (W5), its completion swept unattached. For the cases the route tests cover.
    `src/domain/media-processing.ts`; `test/media-av-upload.test.ts`, `test/media-av-budget.test.ts`,
    `test/media-processing.test.ts`.
  - A video's custom thumbnail is an Images upload charged `TRANSFORMS_PER_UPLOAD` at `startTransforms`; on `POST` it
    counts no attempt of its own, on `PUT`/`PATCH` one; every refusal of the form comes before the reservation.
    _Enforced (main):_ `test/media-av-thumbnails.test.ts`, `test/media-thumbnail-put.test.ts`,
    `test/media-thumbnails.test.ts`.
  - Remote stills: _Enforced (main):_ the cron claims at most one still a tick, each charged one unit of
    `MEDIA_STILL_MONTHLY_JOBS`, at most `STILL_CLAIMS` a video between restores, each step only when its budget fits
    `STILL_ROUND_MS`. `test/remote-stills-round.test.ts` ("the round's bounds (P-RND, G1, RES-6)").
  - Delivery: _Enforced (main):_ an activity's targets are expanded `EXPANSION_STEP` at a time; a claim reads at most 16
    lane heads; an unavailable host's drain shares the step and gives up its n rows within ⌈n / 100⌉ steps, reading no
    other host's rows; the consumer runs at most 4 batches (`max_concurrency`). Targets are stored in chunks of at most
    100 and 512 KiB, so no row grows with the audience (a Durable Object row is limited to 2 MB).
    `test/delivery-host-drain.test.ts`, `test/deliveries.test.ts`, `test/delivery-post.test.ts`,
    `test/delivery-chunks.test.ts`, `test/inbox-verify4.test.ts`.
  - An actor id and an inbox or shared inbox URL are at most `ACTOR_URI_LIMIT` and `INBOX_URL_LIMIT`, by Kopje's own
    policy (Mastodon sets none; Misskey stores 512 characters): past them the actor is unusable, or its shared inbox
    ignored. A document whose `inbox` is blank is no actor, as Mastodon's `ProcessAccountService` raises. _Enforced
    (main):_ `src/federation/remote-actor.ts`; `test/inbox-actor-update.test.ts`, `test/inbox-verify4.test.ts`.
  - _Gap: computing an activity's targets reads all of the signer's remote followers in one transaction._ Each inbox is
    judged in SQL first, and each source returns at most 34 rows per distinct inbox; the number of distinct inboxes and
    the window's sort are not bounded by it.
  - Fetch budget: _Enforced (main):_ one request's fetches share 8 fetches (documents, contexts, redirect hops and RFC
    9421 retries), 2 MiB and 15 seconds; running out answers 503 and records nothing, so the spooled copy retries. An
    actor's keys: at most `MAX_PUBLIC_KEYS` entries of each property imported, at most 40 imports to read an actor and
    20 keys stored; a key listed by reference is not fetched; a request is verified at most twice. `requestBudget` in
    `src/federation/loader.ts`, `verify` in `src/federation/inbound.ts`; `test/loader.test.ts`,
    `test/remote-actor-view.test.ts`, `test/inbox-key-forms.test.ts`.
  - Collection syncs: _Enforced (main):_ each round runs one sync within its own budget, at most
    `COLLECTION_SYNCS_PER_ROUND` a call; each part fits one budget with a redirect or retry on each document, the
    network part's documents within `NETWORK_CAPS`. One generation makes at most 632 requests, and each stored source
    document leads to at most 2 generations, 1,264 requests and 40 pins, since a stored destination of a move chains no
    further. `src/federation/collections.ts`, `src/domain/remote-collections.ts`; `test/remote-collections.test.ts`.
  - Accepted: a document needing both a redirect and the RFC 9421 retry can spend a round before its part is read, the
    part retried until `MAX_SYNC_ATTEMPTS`; only a server that refuses draft-cavage needs the retry, and Mastodon 4.7,
    Fedify and Misskey accept it. No policy limits how often an actor's document is stored, but pending work coalesces
    per actor.
  - A move's destination is read once a read claim, as the instance actor (DATA-7), with no redirect; its WebFinger
    answers share the round's fetches, bytes and deadline. Accepted: a destination whose WebFinger answers redirect
    several times, together pass the bytes left, or whose document names contexts that are not preloaded spends the
    round as a failure that may pass, and is given up with the read.
  - The collections part reads the `featuredCollections` root and at most `FEATURED_COLLECTION_PAGES` pages under
    `COLLECTIONS_CAPS`, keeps at most `MAX_REMOTE_COLLECTIONS` collections of `MAX_REMOTE_ITEMS` embedded items, fetches
    no URI-only entry, and deletes other stored collections only after a complete read, a local member's row excepted
    (ID-9). _Enforced (main):_ `test/collection-sync.test.ts`, `test/tagged-collections.test.ts`.
  - Collection item checks: _Enforced (main):_ a claim reads at most `ITEM_CHECK_CANDIDATES` due items and claims at
    most `ITEM_CHECKS_PER_ROUND`, each fetched once under `ITEM_CHECK_CAPS`; a revision has at most 5 attempts, and an
    owner at most `OWNER_CHECKS_PER_DAY` claims a UTC day. Accepted: one owner keeps up to that many fetches a day going
    to its members' servers. `src/domain/collection-checks.ts`; `test/remote-featured-collections.test.ts`.
  - Follow answers: _Enforced (main):_ a `Follow` or its `Undo` reads at most 33 unsettled answers of its pair, so it
    admits and cancels at most 32 (NET-2); over any bound it answers 503 and writes nothing. A history already over the
    bound clears as it delivers and sweeps. `followAnswersOf` in `src/domain/deliveries.ts`;
    `test/follow-answers.test.ts` ("bounds and refusals").
  - Moves and purges: _Enforced (main):_ a Move moves 100 followers a batch and carries at most 100 blocks and mutes; a
    deleted actor's purge writes at most `PURGE_BATCH` rows a batch, every write counted (`total_changes()`), the
    account unavailable from the first batch (VIS-1). Each status is deleted only after its children, so no delete
    cascades: `STATUS_CHILDREN` and `PURGED_ACCOUNT_CHILDREN` in `src/domain/inbox.ts`, which
    `test/cascade-guard.test.ts` checks against the schema's cascading foreign keys and writing triggers.
    `test/inbox.test.ts`, `test/inbox-regressions.test.ts`, `test/report-notifications.test.ts`.
  - A proven `Delete` of a remote original records at most `MAX_FORWARD_OWNERS` forward intents of at most
    `FORWARD_BODY_MAX` bytes, naming at most `MAX_FORWARD_QUOTES` quotes, apart from the batch budget; its transaction
    writes at most 685 rows. The job's `bound` is read within 512 bytes and used only as a list of canonical ids; any
    other forwards nothing. _Enforced (main):_ `test/forward-delete.test.ts`, `test/remote-delete-cleanup.test.ts`.
  - A local status's `DELETE` writes at most `REQUEST_ROWS` rows and stores a `Delete` envelope within `ENVELOPE_BYTES`
    unsigned and `SIGNED_ENVELOPE_BYTES` signed, its activity within the `FORWARD_BODY_MAX` a Kopje forwarder takes
    (VIS-3); its job's batches take the rest within `PURGE_BATCH`. A favourite's tracked `Like` ids are at most
    `MAX_TRACKED_LIKES`. _Enforced (main):_ `test/local-delete.test.ts`, `test/inbox-reactions.test.ts`.
  - A user's unboost writes at most 1,361 rows, its `Undo` an intent alone, every read a key seek; its job stages the
    targets and deletes the receipts a batch at a time. The bound counts its notification's pushes as RES-5's Web Push
    item bounds them, so it holds where that item's condition does. An unboost of an original whose removal runs is
    refused (ID-7). _Enforced (main):_ `removeReblog` in `src/domain/statuses.ts`; `test/unboost.test.ts`.
  - Deletion jobs are durable (`inbound_jobs`), continued by the Queue and cron; a round runs at most 4 batches of
    `PURGE_BATCH` rows (RES-5). A boost of a boost cannot be removed by these batches, so restore refuses a dump holding
    one ([dump-format.md](dump-format.md), "Bounded work") and a Store already holding one parks the job. A remote boost
    that others boost is hidden and removed by its job, never in a cascade. _Enforced (main):_
    `test/inbound-job-isolation.test.ts`, `test/inbox-verify4.test.ts`.
  - Retraction staging (`stageRetraction` in `src/domain/deliveries.ts`, migration `0085_retraction_staging`): _Enforced
    (main):_ a staging retraction is never deleted while it stages (`test-node/staged-intents.test.ts`), the reset of an
    import excepted, which replaces the whole Store. Each call reads at most `STAGING_READ` rows and returns at most
    `STAGING_BYTES`, consuming its first candidate whatever its size so every call progresses; sources are read from
    cursors on the staging's row, inboxes by `reachInboxSql`; the merged set is written in pages of `EMIT_BYTES`; a
    call's heap stays within a quarter of the Store isolate. `test/retraction-staging.test.ts`.
  - _Gap (accepted):_ a source row removed before its cursor reads it is missed unless other evidence names its inbox; a
    follow made after the staging began is not reached; a delivery moved to a personal inbox after the walk passed it
    can be missed; a large audience takes about two batches per `STAGING_READ` targets; each call parses the activity
    whole in the Worker.
  - _Gap (accepted), imported Stores only:_ a replaced `staged` leaves a staging unended; a malformed UTF-8 key may be
    written twice; a personal copy past `TARGET_CHUNK_BYTES` is refused; and the envelope's audience read in SQL departs
    from `JSON.parse` on duplicate keys, objects, strings and large integers.
  - Received quotes: _Enforced (main):_ a verification goes in stages of one document each, through loaders of their
    own, and applies only to the generation it read; only job rounds verify. A round verifies at most `QUOTE_ROUND`
    quotes, each stage with its own budget; a traversal stops `QUOTE_HOPS` levels below the arrival; a failure retries
    five times. A relayed `Delete` without proof renews only idle work. `src/domain/quotes.ts`,
    `src/federation/quotes.ts`; `test/quotes.test.ts`, `test/policy-bounds.test.ts`.
  - Only a delivered activity or a user's request gives a quote its budget; a sync's pin gets none. `Update`s add at
    most one work between decisions. A work applies at most `QUOTE_AUTHOR_FETCHES` author documents. So one arrival
    leads to at most 3 statuses, 13 author documents, 26 sync generations and 520 pins, handle invalidation aside.
    _Enforced (main):_ `test/remote-collections.test.ts` ("bounds the quote chain's author documents with their
    destinations").
  - A stamp's `Delete` changes the quotes naming it in batches of 500 rows, at most `REVOCATION_BATCHES` a round within
    one allowance; a new status links at most 100 unresolved quotes; a state change journals at most one row
    (`stream_quote_state`, migration `0102_quote_state_stream`). QuoteRequests: one fetch and one answer per id, kept 30
    days, at most 100 live per actor (503 past it). _Enforced (main):_ `test/quotes.test.ts`,
    `test/quote-requests.test.ts`, `test/streaming/quote-updates.test.ts`, `test/cascade-guard.test.ts`.
  - Replies walks: _Enforced (main):_ only job rounds walk, one document a step; a round claims at most
    `REPLY_WALKS_PER_ROUND` walks of at most `REPLY_STEPS_PER_WALK` steps, each with its own budget. The Store hands a
    node out only by charging it (`NODE_ATTEMPTS`, `WALK_PAGES`), so a walk records at most `WALK_STATUSES` nodes and
    hands out at most 500 documents however its rounds end; a step carries at most `REPLY_READ_ENTRIES` entries.
    `src/domain/reply-walks.ts`, `src/federation/replies.ts`; `test/reply-walks.test.ts`,
    `test/reply-walk-rounds.test.ts`, `test/reply-walk-refetch.test.ts`.
  - A walk's reply verifies its quote one hop short, and nothing a walk stores, verifies or syncs starts another walk,
    so a walk leads to at most 400 statuses, 1,400 author documents and 2,800 sync generations, handle invalidation
    aside. Scans and debts: at most 200 scans of `REPLY_SCAN_ROWS` rows a walk and 81,000 debt-row changes, debts at
    most `WALK_STATUSES` × S. _Enforced (main):_ `src/domain/reply-walk-debts.ts`;
    `test/reply-walk-debt-bounds.test.ts`, `test/reply-walk-debts.test.ts`, `test/reply-walk-generated.test.ts`.
  - Create walks (Mastodon's `Create#fetch_replies`): _Enforced (main):_ only stores of what was delivered or asked for
    start one; it takes a node's first `CREATE_WALK_ITEMS` items, reads first pages only, records at most
    `CREATE_WALK_STATUSES` nodes and hands out at most 50 documents; context walks are claimed first, and a create walk
    a day old is dropped. `src/domain/reply-walk-create.ts`; `test/reply-walk-create.test.ts`.
  - Streaming (VIS-26): _Enforced (main):_ at most 16 sockets per account (429) and 256 per instance (503), reached only
    if the output allowance holds them; 16 subscriptions a socket and 16 stream keys an account, the attachment within
    the runtime's 16 KiB (429); incoming messages text only, at most 4 KiB and 120 a minute. The fan-out runs in turns
    of at most 512 checks, 64 presentations and 4,096 sends, each turn a request to the Store's own stub; a unit runs
    only while the turn covers its worst case. `src/stream-hub.ts`, `src/domain/streaming.ts`;
    `test/streaming/streaming.test.ts`.
  - A payload is measured before it is encoded (`encodedTwiceBytes`) and skipped past 254 KiB; a unit within it is
    encoded once and sent one envelope at a time, so a unit's peak is its rows, its presented object and four frames of
    the largest at most, 48,559,771.5 bytes ("Heap at 8 MiB per answer"). A turn starts no unit past 4 MiB of payload.
    _Enforced (main):_ `test/status-bounds.test.ts`, `test/streaming/split.test.ts`.
  - Held output: _Enforced (main):_ every frame handed a socket is charged to it until the socket leaves
    `getWebSockets()`, as the runtime queues a Close behind pending frames; a unit that would take a socket past
    `STREAM_OUTPUT.socketBytes`, or all past `instanceBytes`, closes that socket with 1013 first, and an upgrade the
    instance cannot hold answers 503. A fresh socket is charged `SOCKET_BYTES`, so `instanceBytes` holds 212 fresh
    sockets. `src/stream-output.ts`; `test/streaming/output.test.ts`, `test-node/stream-output.test.ts`.
  - `instanceBytes` is sized so that held output, the runtime's tables at their largest, 1.25 × the measured idle
    baseline and the largest request (RES-3) fit 128,000,000 bytes; `socketBytes` is a third of it, so two full sockets
    leave the instance serving. The hub marks a closed socket's attachment, since a hibernated socket can be listed open
    again after a wake. While a socket's charge is unknown, no frame is sent and upgrades answer 503. _Enforced (main):_
    `test/streaming/output.test.ts` ("keeps a socket it closed closed when a wake lists it open").
  - Journal: _Enforced (main):_ it records nothing once it spans 4,096 ids and is pruned 500 rows a call; a delete's
    capture holds at most one row per listening account, each within 16 KiB (excess boosts and lists dropped and
    logged), a tombstone within 27 KiB; a conversation's change journals one event per owner; a turn resumes from the
    persisted position. Every stream event kind must pass `test/streaming/split.test.ts` (`KINDS`).
    `src/domain/streaming.ts`; `test/streaming/public.test.ts`.
  - _Gap:_ the budgets count work, not CPU time; a turn at the limits is to be measured on a deployed instance. The
    platform closes a silent hibernated socket after about 6,010 s with no close frame; Kopje sends no server ping, and
    clients reconnect as Mastodon's do.
  - The held-output bound rests on premises no runtime contract enforces: the allocator assumption, allowances derived
    from workerd's and KJ's source, the idle measurement and the heap model. A reading client is closed after its
    lifetime allowance ([mastodon-deviations.md](mastodon-deviations.md), "Streaming output").
  - Announcements: _Enforced (main):_ the cron's round publishes at most the 16 due and takes down the 16 ended in one
    transaction; a delete writes at most `ANNOUNCEMENT_DELETE_ROWS`, refused before it passes it.
    `test/admin-announcements.test.ts` ("the cron’s round", "an announcement’s delete").
  - Trends: _Enforced (main):_ the round writes at most 500 rows of each trend table in one transaction, its reads
    metered against `TREND_ROW_CAPS.round`; a status's or account's delete reserves its trend rows.
    `test/trends-bounds.test.ts`, `test/trend-links-round.test.ts`, `test/cascade-guard.test.ts`.
  - Instance activity: _Enforced (main):_ a local status or boost adds one counter upsert to its transaction, and an
    activity stamp at most one key insert per account and UTC day (`test/instance-activity.test.ts`).
- **RES-7: query work is bounded, not only the rows returned.** Feeds apply visibility and filters in the query before
  `LIMIT`. Context traversal visits a bounded number of statuses before sorting. A status keeps a bounded number and
  size of edits.
  - Scans under stale statistics: _Enforced (main):_ every statement the domain code runs in the Workers suites is
    planned under singleton statistics, and a whole-table or whole-index read fails the suite unless
    `test/plan-audit-entries.ts` lists it or a reviewed fragment allowance (`test/plan-audit-allowances.ts`: the
    suspend-block and reject_media-block probes, each reading one entry) stands for it. `test/plan-audit.test.ts`
    ("fails a statement whose pin is removed").
  - _Gap:_ the listed statements, statements no test runs, a probe used other than as a predicate, and prefix or range
    walks the plan shows as a search.
  - Statement depth: _Enforced (main):_ every statement the Workers suites run prepares at `CTE_GUARD_LIMIT`, 4 below
    workerd's limits on expression depth and on tables numbered before a CTE reference (`test-node/sql-depth.ts`,
    `test/sql-cursor-calibration.test.ts`).
  - Filtering before `LIMIT`: _Enforced (main):_ `src/domain/timelines.ts` (_Gap: untested_); the tag feed reads only
    public statuses' hashtags (`status_tags.public`), each requested tag in id order from the cursor, so a page reads
    the same rows however long the tag's history (`test/policy-bounds.test.ts`, `test/tag-timeline.test.ts`).
  - Read windows: _Enforced (main):_ every paged read whose rule hides rows reads an indexed candidate window from its
    cursor and applies the rule to it alone (`src/domain/windows.ts`), so a hidden range costs a window per request, and
    a page may be short or empty; a row hidden by its own audience is never a candidate or a cursor. The windows and
    what each may skip: docs/visibility.md "Read bounds". `test/read-windows.test.ts`.
  - A request's own conditions that no index serves walk at most `CONDITION_WALK` entries a page and continue from the
    last examined (`walkedWindow`; `test/condition-walk.test.ts`); home's `exclude_*` filters are tested by key inside
    home's own window (`test/home-filters.test.ts`). A status page's replies and its Boosts, Favourites and Quotes tabs
    read partial indexes that hold no hidden or withdrawn row. _Enforced (main):_ `test/web-thread.test.ts`,
    `test/web-interaction-tabs.test.ts`.
  - _Gap:_ the number of streams is the viewer's follows, and the bounds harness grows histories evenly; rows hidden by
    visibility are walked past in account statuses read by a non-follower (accepted: a remote account's private statuses
    are stored only while a local account follows it; `test/exclude-direct-reads.test.ts`); the public timeline's
    `local`, `remote` and `only_media` are tested inside its `LIMIT`, so a page may walk every public row.
  - Search: _Enforced (main):_ statuses pass `listableSql` before `LIMIT`; each source reads at most 2,500 rows through
    an index in the order it returns, each candidate judged by at most six key seeks; hashtags come from at most 500
    entries per source and 2,000 public statuses; an account search reads the exact address, 1,000 prefix candidates,
    the 5,000 newest and the local accounts, or 5,000 accepted follows. `src/domain/search.ts`; `test/search.test.ts`
    ("filters before LIMIT"), `test/search-edge.test.ts`, `test/search-plans.test.ts`.
  - Instance and hashtag reads: _Enforced (main):_ the peers list seeks each next domain; the public block list reads
    suspend blocks in chunks of 500 from `instance_domain_blocks_public`; a tag's history reads seven days of public
    statuses by index and at most 20 entries a hashtag in a list (200 for trends lists); familiar followers read at most
    10,000 of the viewer's follows (above Mastodon's default follow limit of 7,500); suggestions judge at most 10,000
    candidates. `test/instance-reads.test.ts`, `test/tag-history-bounds.test.ts`, `test/tags.test.ts`,
    `test/account-reads.test.ts`, `test/suggestions-bounds.test.ts`.
  - _Gap:_ suggestions read every hashtag row of the newest 1,000 own statuses of the year, and nothing caps a status's
    hashtag rows (an import any number); a cap in the statement read more for every status a local post can write, so it
    waits for an index or a bound at the edges.
  - Scheduled statuses: _Enforced (main):_ a page reads the account's ids by index and each admitted status by key with
    at most `MAX_STATUS_MEDIA` media; a publication round reads due rows by time (`test/scheduled-statuses.test.ts`,
    `test/policy-bounds.test.ts` ("however many accounts schedule")).
  - Grouped notifications: _Enforced (main):_ a page walks at most `GROUP_WALK` notifications, each group read through
    `(account_id, group_key, id)` within `GROUP_COUNT`; a page's admission passes share one budget of
    `GROUP_ADMISSION_VISITS` and `GROUP_ADMISSION_CANDIDATES`, with a reserve for the fallback, so a page reads at most
    2,000 notifications in its walk and 7,200 in its groups. `src/domain/notification-groups.ts`;
    `test/notification-group-budgets.test.ts`, `test/policy-bounds.test.ts`.
  - Accepted ([mastodon-deviations.md](mastodon-deviations.md), "Grouped notifications"): a group counts at most
    `GROUP_COUNT`; a walk that meets more than `GROUP_WALK` ends with the groups found; a page over its budget holds its
    proven prefix (`provenPrefix`) or its first group alone.
  - Clearing and dismissing notifications hide what they remove from every read at once (`keptFloorSql`, migration
    `0023_notification_clears`) and delete it in batches of 2,000. _Enforced (main):_ `src/domain/audience.ts`;
    `test/notification-clears.test.ts`. _Gap:_ until a large dismissed group is deleted, a walk that reaches what is
    left passes over each with a key lookup; a clear has no such gap.
  - Context and edits: _Enforced (main):_ a context reads at most `CONTEXT_LIMITS` replies (8,192, 240 anonymous)
    breadth first before the list rule and order apply, and a status keeps at most `MAX_STATUS_EDITS` versions within
    RES-1's bound. `src/domain/statuses.ts`; `test/context-work.test.ts`, `test/statuses.test.ts` ("bounds the edit
    history at write time").
  - Streamed reads: _Enforced (main):_ the fan-out reads a window of 64 journal events, each unit's item by key, and a
    status's checks narrowed to it (home at its author's window, at most 50 exclusive lists, followed hashtags by key);
    a delete's capture reads the smaller side, at most 2,000 boosts or the account's follows; feeds read by the status's
    key. `test/policy-bounds.test.ts` ("a streamed status reads its item"). _Gap:_ a status with more than 2,000 boosts
    costs each listening account its follows.
  - Quotes (R35, VIS-27): _Enforced (main):_ a response reads quote rows by key and embeds one level; the quotes list
    reads one window of `quotes_accepted` (migration `0036_quotes_list`); a request's cap reads at most 100 rows of its
    actor. Accepted: a client that stops at an empty page sees fewer quotes, as on Mastodon.
    `test/policy-bounds.test.ts` ("the quotes list reads a window").
  - Inbound `Flag`s (R34): _Enforced (main):_ at most `MAX_FLAG_OBJECTS` objects read, each by key; at most
    `MAX_UNRESOLVED_REMOTE_REPORTS` unresolved reports an actor (not per server); the follower check is two probes of
    `FOLLOWER_PROBE` rows, so a private status beyond them is not attached (accepted). The admin's report list reads at
    most 2 × limit index entries. `test/inbox-flag.test.ts`, `test/admin-reports.test.ts`,
    `test/admin-suspension.test.ts`.
  - Trends (MD-5): _Enforced (main):_ the round reads the newest 4,000 public originals since yesterday, at most 100
    hashtag rows each and 8,000 in all, cut raw before any rule, and scores at most 650 statuses; at saturation it reads
    at most 1,179,344 rows, flat in older and hidden statuses (`test/trends-cost.test.ts`, ceiling 1,250,000). The link
    part reads at most 4,000 boosts and keeps 400 links with a qualifying copy.
  - The link part's SQLite working memory is derived at 39,406,256 bytes, within 64 MiB, and the Store isolate's peak
    while it runs at most 59,812,006 bytes, within half of 128 MB; workerd's SQLite reports no high-water, so these are
    derived, not measured. `GET /api/v1/trends/tags`, `/links` and `/api/v1/timelines/link` read at most 64,108, 772,980
    and 3,257 rows at their caps. _Enforced (main):_ `test/trend-links-round.test.ts`, `test/trends-maxima.test.ts`
    (ceiling 800,000), `test/link-timeline.test.ts` (ceiling 3,500).
  - Key seeks from bounded inputs: _Enforced (main):_ the presenter's reads, the visibility rule's lookups, search
    candidates, relationship and account batches, mention resolution, inbound addressing and lane promotion drive key
    seeks from their inputs (`CROSS JOIN`, `INDEXED BY`), so stale statistics cannot make them scans; each witness plans
    the production statement on a Store grown after `ANALYZE`. `test/status-rows.test.ts`, `test/filters.test.ts`,
    `test/account-relations.test.ts`, `test/account-presenter-reads.test.ts`, `test/context-work.test.ts`,
    `test/delivery-send-check.test.ts`, `test/follow-answers.test.ts`.
  - More seeks: _Enforced (main):_ the retraction sweep reads at most 2 · `SWEEP_BATCH` rows; an `Accept` or `Reject`
    naming no follower reads at most 2L + 1 rows for L local accounts; followers' and voters' readers stay linear in the
    signer's own; `follow_requests_count` reads a window of 120; bounded writes run one statement per row by key
    (`src/db/by-ids.ts`). `test/retraction-reads.test.ts`, `test/inbox-accept-reads.test.ts`,
    `test/reach-inbox-plans.test.ts`, `test/account-presenter-reads.test.ts`, `test/account-moved.test.ts`.
  - Purges, the stale-vote sweep, the domain job and a suspension's report resolution are planned the same way, each
    batch within `PURGE_BATCH`; the instance activity reads each of its 12 windows by key, at most 8,592 rows a day; a
    forward's reads are pinned. _Enforced (main):_ `test/purge-plans.test.ts`, `test/moderation-plans.test.ts`,
    `test/domain-job.test.ts`, `test/instance-activity.test.ts`, `test/forward-delete.test.ts` ("plans no scan of a
    large table").
  - Annual reports (R44): _Enforced (main):_ `state` and `generate` read the owner's year through pinned indexes, each
    stage a `LIMIT` subquery, under four caps counted raw before the rest is read (`REPORT_YEAR_STATUSES`,
    `REPORT_FOLLOWERS`, `REPORT_HASHTAG_USES`, `REPORT_HASHTAG_BYTES`); an account past one gets no report and
    `kopje.annual_reports.capped` is logged (deviation). Within them `state` reads at most 1,200,010 rows and `generate`
    2,600,049. `src/domain/annual-reports.ts`; `test/annual-report-bounds.test.ts`, `test/annual-reports.test.ts`.
  - The report is made within the `generate` request, so the caps keep both calls to one request's work: they are the
    largest of 20,000, 50,000, 100,000 and 200,000 for which both calls on the all-caps witness run within 1,000 ms
    together (`BUDGET_MS` in `test/bench/annual-report.bench.ts`, a tuned value reopened when an account needs a larger
    cap); the rows-read ceiling is the enforced bound, the times are measurements. Accepted: during the campaign an
    account without a report pays these reads on each `state` call, where Mastodon's are two `EXISTS` queries.

#### Maxima of presented units (RES-3)

Each shape is measured with every column at the largest value its stored bound allows, or, for a column no CHECK bounds,
the largest its writers produce or its read projection shows. `test/status-bounds.test.ts` ("the table of maxima")
builds every part at its bound and measures each shape over five fills (`FILL_SHAPES` and `COLUMN_FILL` in
`test/presented-maxima.ts`), counting SQLite bytes as the UTF-8 bytes of every value read (8 per number), nodes as the
objects, arrays and strings presented, and rows as the rows returned. `test-node/presented-maxima.test.ts` compares this
table with those figures cell by cell.

- The conservative JSON of a shape adds what no single fill holds at once: 12,286 bytes for each poll it shows, the
  fields of a local account, each nested moved-to account at its caps, each status's `application` (2,399 bytes), card
  (`CARD_JSON_MAX`), and each notification's `fallback` (`FALLBACK_JSON_MAX`). Shares are of it.
- Imported text of malformed UTF-8 decodes to up to three times its bytes; the account, status, attachment and tagged
  collection witnesses read and present it within the fills (`test/status-bounds.test.ts`,
  `test/tagged-collections.test.ts`). The presenter leaves out a tagged collection whose text decodes replaced.
- A conversation never shows a boost as its last status (`conversationStream`), so a quote is the largest last status it
  shows.

| Shape                                                            | Most SQLite bytes | Most JSON bytes | Conservative JSON | Rows read | Nodes | Share of 8 MiB |
| ---------------------------------------------------------------- | ----------------- | --------------- | ----------------- | --------- | ----- | -------------- |
| Account occurrence, with the account it moved to                 | 124,507           | 142,608         | 150,428           | 1         | 216   | 1.8%           |
| Moved-to account (nested), derived from its caps                 | 12,472            |                 | 11,340            | 1         |       | 0.1%           |
| Status                                                           | 4,631,485         | 2,818,530       | 2,826,334         | 1,597     | 3,296 | 33.7%          |
| Quote (the status and its quoted status)                         | 7,184,358         | 5,627,413       | 5,642,778         | 2,140     | 6,574 | 67.3%          |
| Boost of a quote                                                 | 7,480,691         | 6,038,549       | 6,059,878         | 2,199     | 7,658 | 72.2%          |
| Conversation: 12 participants presented, its last status a quote | 8,883,741         | 7,338,678       | 7,396,823         | 2,191     | 9,157 | 88.2%          |
| Notification group: 8 sample accounts, its status a quote        | 8,259,880         | 6,768,701       | 6,812,586         | 2,191     | 8,314 | 81.2%          |
| Report: its first status a quote past the 2 MiB allowance        | 7,570,020         | 6,232,244       | 6,254,979         | 2,158     | 7,607 | 74.6%          |
| An admin.report notification of that report                      | 2,374,257         | 411,542         | 444,352           | 1,074     | 596   | 5.3%           |
| A moderation_warning notification, its local account at bounds   | 134,442           | 294,570         | 364,965           | 8         | 694   | 4.4%           |
| Its notification group                                           | 134,442           | 294,759         | 365,154           | 8         | 701   | 4.4%           |
| A filtered favourite of the quote, as include_filtered lists it  | 7,319,711         | 5,770,147       | 5,789,077         | 2,163     | 6,794 | 69.0%          |
| ActivityPub Note: a local status at its bounds, 1,000 addressed  | 3,821,648         | 4,279,101       |                   | 1,343     | 3,212 | 51.0%          |
| Its Create (the Note and its addressing again)                   |                   | 6,335,745       |                   |           |       | 75.5%          |
| Profile, derived from its caps                                   |                   | 326,185         | 372,038           |           |       | 4.4%           |
| Announcement: each part derived from its caps                    |                   | 121,799         | 249,022           |           |       | 3.0%           |
| Trending hashtag (Tag with history), derived from its caps       |                   | 4,508           | 4,572             |           |       | 0.1%           |
| Listed hashtag (search, followed, suggested), from its caps      |                   | 4,543           | 5,070             |           |       | 0.1%           |
| Access admin's trending hashtag, derived from its caps           |                   | 4,551           | 4,625             |           |       | 0.1%           |
| Access admin's trending status, derived from its caps            |                   | 27,748          | 29,060            |           |       | 0.3%           |
| Trending link (TrendsLink), derived from its caps                |                   | 4,783           | 10,296            |           |       | 0.1%           |
| Access admin's trending link, derived from its caps              |                   | 4,166           | 4,217             |           |       | 0.1%           |
| Instance activity (12 weeks), derived from its caps              |                   | 1,189           | 1,189             | 8,592     |       | 0.0%           |
| Scheduled status, derived from its caps                          |                   | 884,489         | 885,033           | 5         |       | 10.6%          |

Rows derived from caps are computed by their own suites: the Profile by `test/profile-api.test.ts`, the trends shapes by
`test/trends-maxima.test.ts` and `test/tag-history-bounds.test.ts`, a scheduled status by
`test/scheduled-statuses.test.ts` ("a scheduled status at its caps"), an announcement by
`test/announcement-bounds.test.ts`, and a collection (`LOCAL_COLLECTION_JSON_MAX`, `COLLECTION_JSON_MAX`) by
`test/collections.test.ts`. A collection notification presents less than a warning notification, so it adds no shape
(`test/collection-notifications.test.ts`).

A moderation_warning as a stream payload, encoded again as a string, is past the hub's 254 KiB, so it is skipped on the
stream and shown by the notifications list (`docs/mastodon-deviations.md`, "Streaming."). One announcement is at most
249,022 bytes (3.0% of 8 MiB), the list at most 3,984,369, a stream payload double-encoded at most 498,046, past the
hub's 254 KiB, so an announcement at it is skipped on the stream and listed by `GET /api/v1/announcements`. Its rows are
read through a RowMeter capped by `ANNOUNCEMENT_ROW_CAPS` (`src/domain/announcements.ts`).

The conversation's conservative JSON is 69,038 bytes within 89% of 8 MiB (7,465,861), the least whole percent that keeps
it at least the 4,096 bytes a change may not cross: `SPARE_FLOOR`, a margin so that a change approaching the ceiling
fails `test/status-bounds.test.ts` and is reviewed before it reaches the ceiling. Every shape stays within 89% of an
answer of 8 MiB with filter results included, measured and conservative alike, and so within `STATUS_ANSWER_BYTES`,
93.2% of 8 MiB: 89% of 8 MiB is 95.5% of it, and the largest shape, the conversation's conservative JSON, 94.65%. So an
answer that admits whole items always fits its first. Through the real Store RPC, each maximal answer returns within
`ANSWER_BYTES` (8 MiB), well under the 32 MiB RPC limit (`test/answer-budgets.test.ts`, `test/rpc-budgets.test.ts`).

A Note shows what the Status entity shows, through the same projections (`statusFacts` in `src/domain/activities.ts`). A
local status addresses at most `MAX_LOCAL_ADDRESSED` accounts, which the cutover's conversion refuses past
(`src/platform/identity-bounds.ts`). What the author writes is sent within `DELIVERY_BYTES` (983,040:
`INBOX_BODY_LIMIT`, the 1 MiB that Kopje's and Mastodon's inboxes accept, less 64 KiB): a post, schedule or content edit
whose Create, QuoteRequest or Update would pass it for a copy to an addressee within `ACTOR_URI_LIMIT` is refused with
the text-length error, writing nothing; the measure reserves `PERSONAL_COPY_BYTES` for a personal copy of an activity
that is not immutable (`deliveredBytes` in `src/domain/deliveries.ts`; `test/delivery-bound.test.ts`).
A converted or imported row is not refused: with every part at its bound, its Create is 76% of `OUTBOX_BYTES`.

- What the author does not start (a scheduled publication, a quote policy change, the Updates of a poll, stamp, policy,
  converted row or grown mentions) is delivered best effort past the bound and logged
  (`kopje.delivery.oversized_activity`, `copy` `any`). So is a personal copy to an imported addressee whose actor id is
  past `ACTOR_URI_LIMIT` (`copy` `personal`, logged when a confirmation prepares it, before signing). After an inbox's
  413 the copy is sent with its Note by id only when smaller (`bodyFor`; `test/delivery-reference.test.ts`).
- Accepted: a restored status's quoted uri, which no CHECK bounds, can make a Create larger than a Durable Object row,
  so its scheduled publication fails and is dropped at its fifth attempt; grown mention urls make the rendered-content
  check drop it.
- A report's statuses after the first stop at 2 MiB; a group's status is the owner's own, so at most a quote. The
  featured collection shows its Notes within `OUTBOX_BYTES` and the pins past them by uri.

Heap at 8 MiB per answer. Assumptions: one request at a time per isolate; the answer's JSON is at most 8 MiB, and an
answer that presents statuses at most `STATUS_ANSWER_BYTES` (RES-3), since every item is below them. The model:

- Rows. A JavaScript string with any character above U+00FF stores two bytes per code unit, so text counts at twice its
  UTF-8 bytes, and each row adds 64 B for its object and 32 B per value. Peaks add 25% headroom to rows.
- Presented objects take at most three times their JSON bytes (an assumption, as workerd exposes no heap to measure):
  the admitted answer's 25.2 MB (23.45 MB at `STATUS_ANSWER_BYTES`), the first rejected item's three times its JSON.
  Shared string instances are not credited.

Chunks. An answer's statuses are read in chunks whose row heap is planned within `PAGE_CHUNKS` (pages, contexts, search
and lookups) or `LARGE_ITEM_CHUNKS` (grouped notifications and admin reports). A chunk's rows are metered at its target,
past the cap by at most the row that passed it (at most 1.20 MB, measured: a poll of 100 choices of 1,000 escaped
characters); a chunk past the cap is dropped, logged (`kopje.presenter.row-cap-exceeded`) and read one status at a
time. SQLite's caches and garbage awaiting collection are not bounded by it (`src/domain/status-rows.ts`;
`test/status-rows.test.ts`).

Peaks, as `test/status-bounds.test.ts` computes them per column: an item's rows are the most heap any fill gives each
column, with 25% headroom; the largest single row sums each column's largest value the same way (1.20 MB, the escaped
poll row); the rejected item is three times the item's conservative JSON; the admitted answer three times its budget,
`STATUS_ANSWER_BYTES` for each answer below (23.45 MB). The test asserts the timelines' peaks within half of the Store
isolate's 128 MB with at least 4,096 bytes to spare, and the groups' and reports' within the whole; `HEAP_PEAKS` in
`test/presented-maxima.ts` holds them exactly, and `test-node/presented-maxima.test.ts` compares the tables below with
it.

| Item                                           | Rows, with 25% headroom | Rejected-item objects |
| ---------------------------------------------- | ----------------------- | --------------------- |
| Boost of a quote (the largest timeline item)   | 20.34 MB                | 18.18 MB              |
| Group: its status (a quote), 8 sample accounts | 22.40 MB                | 20.44 MB              |
| Report: its status and 4 accounts              | 20.57 MB                | 18.76 MB              |

Groups and reports also keep the presentation's compiled filters and cached filter results: 10.1 and 12.5 MB.

| Answer (Store isolate)                      | Normal   | Backstop fired, the dropped chunk still live | A single item |
| ------------------------------------------- | -------- | -------------------------------------------- | ------------- |
| Timelines (largest item a boost of a quote) | 61.98 MB | 63.99 MB                                     | 61.98 MB      |
| Groups                                      | 76.40 MB | 79.21 MB                                     | 76.40 MB      |
| Reports                                     | 75.30 MB | 78.12 MB                                     | 75.30 MB      |

A chunk of several takes at most its target of heap: 392 KiB (0.40 MB) for timelines, 1 MiB (1.05 MB) for groups and
reports. Normal: the rows are the larger of 1.25 × the target and the item's rows, plus the admitted answer, the
rejected item and, for groups and reports, their state. With the backstop fired, 1.25 × (the target + 1.20 MB) of
dropped rows more. The 392 KiB timeline cap and `STATUS_ANSWER_BYTES`, the largest multiple of 8 KiB that does with that
cap (each byte of budget is three of heap, so 8 KiB more would pass half by 14,571.5 bytes), keep the fallback below
half the isolate's memory even while the dropped chunk remains live, with at least 4,096 bytes to spare under 64 MB; the
conversation's JSON keeps 69,038 under its ceiling. A boost shows no quote, media, mentions, hashtags or poll of its
own; if it did, a timeline's largest item would pass half at a chunk of one.

| Phase                                             | Store isolate | Worker isolate |
| ------------------------------------------------- | ------------- | -------------- |
| RPC copy (serialized; deserialized in the Worker) | 8.4 MB        | 25.2 MB        |
| The Worker's JSON string and the body             |               | 25.2 MB        |
| Peak, normal                                      | 61.98 MB      | 50 MB          |
| Peak, the backstop fired                          | 63.99 MB      | 50 MB          |

The Store's peak is the timelines', while an item is admitted; the RPC copy comes after it. The Worker's JSON string is
counted at two bytes a character (16.8 MB) and the body at its UTF-8 bytes. Timelines stay within half of the Store
isolate's 128 MB, and the Worker within half of its own. Groups and reports pass half of the Store isolate (RES-3, the
Gap note on their heap).

A stream unit (`src/stream-hub.ts`, RES-6) presents one subject for one viewer, outside any answer. Its peak is its rows
with 25% headroom at their per-column maxima, three times its conservative JSON, and four frames of `MESSAGE_MAX` at two
bytes a code unit with its presentation's scratch. `MESSAGE_MAX` is the largest frame, 261,706 bytes: the payload limit,
the envelope's keys, the longest event and the longest stream. `test/status-bounds.test.ts` ("bounds a stream unit's
isolate peak by the most a subject presents") computes each within half of the Store isolate's 128 MB and pins them
(`STREAM_UNIT_PEAKS` in `test/presented-maxima.ts`).

| Stream unit (Store isolate)                            | Rows, with 25% headroom | Presented objects | Strings and scratch | Peak     |
| ------------------------------------------------------ | ----------------------- | ----------------- | ------------------- | -------- |
| Status (`update`, `status.update`: a boost of a quote) | 20.34 MB                | 18.18 MB          | 1.06 MB             | 39.58 MB |
| Conversation (its last status a quote)                 | 24.02 MB                | 22.19 MB          | 1.06 MB             | 47.28 MB |
| Notification (its status, report and warning together) | 26.89 MB                | 20.61 MB          | 1.06 MB             | 48.56 MB |
| Announcement                                           | 7.28 MB                 | 0.75 MB           | 1.92 MB             | 9.95 MB  |

Held stream output (RES-6) is charged within `instanceBytes`, which leaves room for the measured idle isolate with 25%
headroom, the largest peak of one request and the runtime's tables at their largest, so the Store isolate's 128 MB holds
them together.

### Data and keys (DATA)

- **DATA-1: private keys stay wrapped outside cryptographic use.** Actor and instance keys are stored wrapped with
  `USER_KEK` in the legacy format. The Worker unwraps a key per call, only to sign and for the health key check, never
  caches it, and never puts it in a response or a log. The Store hands keys over wrapped only, the gates' fetch
  preparation included, and the Worker unwraps such a key on the request's first fetch, or never. _Enforced (main):_
  `src/security/key-wrap.ts`, `src/security/keyring.ts`; `test/keyring.test.ts`, `test/health-keys.test.ts`.
- **DATA-2: VAPID keys are never regenerated implicitly.** `VAPID_JWK` is a secret Kopje only reads. An invalid value,
  or one without its private scalar, is a misconfiguration; without one, Web Push is unavailable rather than keyed anew.
  _Enforced (main):_ `src/platform/vapid.ts`, `src/platform/config.ts`, `src/mastodon/push.ts`; `test/instance.test.ts`
  ("refuses an invalid VAPID_JWK as misconfiguration"), `test/push.test.ts` ("DATA-2: without a VAPID_JWK, push is
  unavailable and no key is made", "refuses a VAPID_JWK without its private key as misconfiguration (DATA-2)").
- **DATA-3: dumps are exact and verified.** A dump keeps exact bytes and storage classes. Import accepts only exact
  template statements with bound literals, into an empty Store with the same schema, and verification recomputes the
  digests from the imported rows. When verification has scanned every table and counted more than
  `MAX_PUSH_BACKLOG` rows in `push_deliveries`, it refuses the import (`push-backlog-invalid`); a row check that refuses
  earlier reports its own problem instead. An import recorded as failed, as these refusals leave it, keeps the rows it
  applied: the Store refuses domain operations and publication, answers a repeated verification with the same report,
  and `import-reset` deletes the rows children first in bounded steps, returning the Store to before the import with its
  configuration kept. _Enforced (main):_ `src/platform/store-dump.ts`, `src/platform/store-import.ts`,
  `docs/dump-format.md`; `test/dump-import.test.ts`, `test/ops-regressions.test.ts`, `test/dump-format.test.ts`.
- Of `kopje_state` an import restores only the names the dump declares, and refuses any not among the Store's
  (`last_local_id`, `profile_updates`); of `sqlite_sequence`, only the counters of tables the schema declares
  AUTOINCREMENT (RES-6).
  _Enforced (main):_ `test/import-bounds.test.ts`.
- Left out of dumps (`src/platform/dump-catalog.ts`), so a restored Store starts without them: media tombstones
  (`media_orphans`, which name R2 objects to delete); card images (`card_images`, which have no original; cards show
  without images until fetched anew); video and audio processing (`media_processing`, `media_av_slots`, which name the
  old Store's containers and inputs); the remote media cache (MEDIA-7; the backfill refills it and its orphan sweep
  deletes unknown files under `remote/`); the instance activity's kept answer. _Enforced (main):_
  `test/card-image-dump.test.ts` ("are left out with their tombstones, the links kept, and the cards shown without
  them"), `test/media-processing.test.ts` ("the dump (DATA-3)"), `test/remote-media-stills.test.ts` ("leaves out the
  stills, the lease and the stills counter"), `test-node/schema-coverage.test.ts`.
- A custom thumbnail's link (`media_attachments.thumbnail_of`) is dumped with its row. Once every row is in, the
  import checks each current link (`ThumbnailLinkCheck`: the parent exists, of the same account, local, video or
  audio; else `thumbnail-link-invalid`); a replaced link may name a parent the sweep removed. The instance activity's
  tables are restored as stored, held to the CHECKs of `0072_activity_tracking`, and a restore counts nothing.
  _Enforced (main):_ `test/dump-import.test.ts` ("thumbnails (0123_media_thumbnails)"),
  `test/instance-activity.test.ts` ("round-trip as stored…").
- Each import call's work is bounded by what it writes, not by the bytes it receives, so a large instance imports
  within the Durable Object's CPU limit (`docs/dump-format.md`, "Bounded work"). _Enforced (main):_
  `test/dump-import.test.ts` ("import work per call"), `test/ops-reset-bound.test.ts`.
- **DATA-4: backups leave Cloudflare only encrypted.** Dump chunks, R2 originals, media indexes and manifests are
  age-encrypted (`age-encryption`) to the run's pinned recipients before upload; the identity never reaches Cloudflare.
  A media copy counts only for the bucket and recipients it was made under, so a key change re-encrypts everything.
  _Enforced (main):_ `src/jobs/backup.ts`, `src/platform/backup-crypto.ts`; `test/backup.test.ts` ("writes the dump, the
  originals the dump references", "abandons a run whose recipients changed").
- **DATA-5: logs carry no secrets or content.** Log entries are structured events. They never include request bodies,
  post content, tokens, keys, Access assertions, URLs with credentials, or any text a request supplied: errors are
  logged by class, standard error name and known Store reason, and requests by standard method (else `OTHER`), route
  template and status. Detail the Store produces from no request input is allowed, such as the raw SQLite or migration
  error and the schema's own migration and table names in `kopje.store.upgrade.failed` and `kopje.store.upgrade.step`.
  It holds on the paths the tests cover, not by construction. _Enforced (main):_ `errorFields` in
  `src/platform/error-message.ts`; `test/log-redaction.test.ts`; `packages/kopje/lint/log-events.js` (a syntactic check
  of each log call's shape and fields).
- Access failures log only jose's error code, and the CLI never prints secrets (`test/cli.test.ts`). Stream output
  events carry the scope and counts only, never an account, a token or a stream. Forward events carry a reason, sizes
  and caps, never the body or an identity. Job events carry the family, outcome, count and the error's class, never
  the job's key or the error's message. The media processor logs codes, stages and times, never a container's or R2's
  body, and records a failure by its cause only. _Enforced (main):_ `test/streaming/output.test.ts` ("logs the scope
  and counts only"), `test/inbound-job-isolation.test.ts` ("parks a permanently failing first job"),
  `test/family-job-isolation.test.ts` ("parks a permanently failing first item"), `test/unlock-accepts.test.ts`
  ("passes over its request"), `test/media-job.test.ts` ("keeps a container's or R2's body out of the log and the
  recorded failure (DATA-5)").
- Platform telemetry, which Kopje does not write, is outside this rule. The shipped `observability` block keeps
  Kopje's events for 7 days, readable by every member and API token with Workers Observability access on the account,
  and sets `redact_query_string`. It turns invocation logs off, since they record request headers verbatim but for a
  few the platform masks (a streaming subprotocol token, VIS-26) and paths such as `/media/<token>/<file>`. It leaves
  traces off, since spans record SQL text, R2 keys, push endpoints and outbound URLs. Turning either on takes the
  Accepted risks below (`docs/observability.md`); an instance whose config predates the block stores invocation logs
  until it applies it. _Enforced (main):_ `wrangler.jsonc`, `/deploy/wrangler.jsonc`;
  `test-node/wrangler-configs.test.ts` ("pins the observability block", "leaves observability out of the maintenance
  worker config").
- **DATA-6: ids stay strings end to end.** Ids never pass through JS numbers. INTEGER edge and notification ids are read
  with `CAST(id AS TEXT)` and compared with `CAST(? AS INTEGER)`; 18-digit TEXT status ids compare as TEXT, a shorter
  client cursor zero-padded first.
- Edges: _Enforced (main):_ `listFollows` in `src/domain/accounts.ts`; `test/accounts.test.ts` ("edge ids beyond
  2^53", "keeps 18-digit ids exact").
- Status cursors: _Enforced (main):_ `statusCursor` in `src/domain/windows.ts` (_Gap: untested_).
- Forwards: their intent ids are TEXT in the job's `bound` and sought with `CAST(? AS INTEGER)`, and their references
  are 18-digit TEXT status ids. _Enforced (main):_ `recordForwards` in `src/domain/inbox.ts`;
  `test/forward-delete.test.ts` ("plans no scan of a large table", "keeps the ids as TEXT from the envelope through
  both readers").
- The Store's other INTEGER ids, fences, epochs, generations and sequences are compared exactly in the Worker; a
  requested key past 2^63 - 1 names no row, and an increment past it throws and rolls back, as does the trigger
  `conversation_statuses_removed`. _Enforced (main):_
  `src/domain/ids.ts`, migration `0090_exact_conversation_seq`; `test/integer-ids.test.ts`,
  `test/streaming/integer-ids.test.ts`, `test/migrations.test.ts` ("0090_exact_conversation_seq"),
  `test/inbox-reactions.test.ts` ("DATA-6: favourite and Like ids past 2^53").
- _Gap_: the push entity's `id` and a push payload's `notification_id` are JSON numbers, as Mastodon serialises them
  (`src/domain/push.ts`), so an id past 2^53 is shown rounded there; the Store's own reads stay exact.
- **DATA-7: the instance key signs only recipient-neutral fetches and the instance actor's own activities.** It never
  signs an activity attributed to a user. The fetch rule's one home is `fetchSignerOf` in `src/domain/actors.ts`.
- A fetch without a specific recipient is signed by the instance actor, and one for a personal inbox by the
  recipient's key. A fetch on a remote account's behalf (a sync of its collections, the pinned status an `Add` names)
  is signed by a local account that follows it, else by the instance actor, never by a personal inbox's recipient:
  Mastodon's `local_follower` for the featured and pin fetches ([mastodon-deviations.md](mastodon-deviations.md),
  Accounts, for the others). The follower's key is used only while it is available and still follows, checked again
  then. _Enforced (main):_ `src/domain/follower-signer.ts`, `src/federation/federation.ts`;
  `test/signed-fetch.test.ts` ("signed fetches", "the signer of a fetch"), `test/remote-collections.test.ts`.
- The sync's move part fetches the destination a stored `movedTo` names as the instance actor, with unsigned
  WebFinger, while the source's collections keep the follower's key. _Enforced (main):_
  `src/federation/collections.ts`; `test/collection-move-fetch.test.ts`.
- A replies walk has no recipient: the instance actor signs its fetches, as Mastodon's representative does, and its
  WebFinger lookups go unsigned (`JsonLdHelper#fetch_resource_without_id_validation`). _Enforced (main):_
  `src/federation/replies.ts`; `test/reply-walk-rounds.test.ts` ("signed by the instance actor").
- A signed-in read of a remote poll refreshes it as the instance actor for a public or unlisted post, which tells its
  server nothing about the reader, and by the reader's key for any other; a fetch refused by the remote or the domain
  policy is not sent again by the other signer ([mastodon-deviations.md](mastodon-deviations.md), "Polls"). _Enforced
  (main):_ `src/domain/polls.ts`; `test/poll-refresh.test.ts` ("signs a public or unlisted post's fetch as the
  instance actor, another's as the reader", "a refused fetch answers the stored poll and waits a minute").
- A signer is judged when it is chosen: a suspension or unfollow committed after that costs at most that request's
  fetches, and the next Store round refuses what they bring. _Enforced (main):_ `test/quote-requests.test.ts`.
- An activity is signed by its author's key: a delivery with its lane account's key, its RFC 9421 retry included.
  _Enforced (main):_ `src/jobs/deliver.ts`; `test/delivery-post.test.ts` ("signs the activity with its author key",
  "confirms the row again right before the retry and sends the body it returns, signed by the author").
- The one activity the instance key signs is a forwarded report's `Flag`, whose actor is the instance actor
  (Mastodon's `Account.representative`): only `flagActivity` in `src/domain/activities.ts` records an intent
  `signedBy: 'instance'`, and the delivery round creates the instance key if nothing has yet. _Enforced (main):_
  `src/jobs/deliver.ts`; `test/reports.test.ts` ("posts the Flag signed with the instance actor’s key", "creates the
  instance actor’s key when no fetch has yet").
- **DATA-9: backup credentials stay out of the Store, logs and reports, and are scoped.** The S3 key is a Worker
  secret, read apart from the main config so a bad backup setting stops only the backup. Config issues name the
  variable, never its value. Failures are recorded and logged as fixed reason codes (`s3-<op>-<status|timeout>`, Store
  refusal codes), never a message, a response body, a URL or a signature. The Store keeps only keys, upload ids,
  fingerprints, sizes and digests. The documented policy (`docs/backup.md`) grants put under the prefix, delete and
  abort only under `backups/` (never `media/`), and prefix-conditioned listing. _Enforced (main):_
  `src/platform/backup-config.ts`, `src/platform/s3.ts`, `src/jobs/backup.ts`; `test/backup.test.ts` ("never logs, saves
  or reports a secret", "refuses invalid settings without naming their values", "SigV4 (independent vectors)", "a wrong
  signing region is refused").
- **DATA-10: a backup is complete only with its manifest, and restore checks the whole restore set.** The manifest is
  written last, with the size and SHA-256 (before and after encryption) of the dump and of the run's media index, and
  the schema and Kopje versions. The index lists every original the dump references, with its object and digests or why
  it is missing (`pending`, `absent`), and is exactly the dump's; retention can therefore delete older backups without
  losing the evidence for originals they copied. _Enforced (main):_ `src/jobs/backup.ts`,
  `src/platform/backup-state.ts`; `test/backup.test.ts` ("verifies the whole restore set after retention removed the
  backup that copied an original", "a restarted dump replaces the membership", "round-trips").
- Restore authenticates before it uses anything (`docs/backup.md`). Age encryption to a public key gives no
  authenticity, so the encrypted manifest's SHA-256 is recorded outside the bucket (Store state, health, Workers
  Logs). `kopje-admin backup-verify` checks the dump and the index against the manifest (the index alone before any
  media is downloaded), stops at the first mismatch, rejects an entry whose source is not exactly `originals/<18-digit
      id>` or whose object is outside its run's `media/` prefix, and exits 3 on incomplete media coverage. The runbook
  builds local paths only from validated ids, and the import re-checks the dump's trailer. _Enforced (main):_
  `verifyBackup` in `cli/lib/commands.js`; `test/backup.test.ts` ("reports incomplete media coverage", "verifies the
  index alone before any media is downloaded", "rejects index entries that name anything but originals/<id>"). _Gap:_
  comparing `manifestSha256` is a manual step of the restore runbook (DATA-8).
- **DATA-8: a restore has selected authority.** Restore uses a manifest the operator selected by digest, checks schema
  version, domain and every referenced component before use, and before leaving maintenance invalidates OAuth grants
  restored from the checkpoint and reconciles suspension and admin state. _Planned (restore):_ a restore is the runbook
  in `docs/backup.md`: the operator compares the manifest's digest by hand (DATA-10), and the import requires an empty
  Store of the same schema (DATA-3). Nothing yet invalidates restored OAuth grants or reconciles suspension and admin
  state before publication.
- **DATA-11: the conversion runs on the operator's machine and never writes the source.** `kopje-admin convert` and
  `verify-conversion` read export files only and make no network request; bridging the legacy schema runs the canonical
  migrations on a local copy, never on the legacy D1. Outputs are created exclusively under temporary names with mode
  0600 and published with `link(2)`, so no existing file or symbolic link is followed or reused. _Enforced (main):_
  `cli/lib/cutover/sql-script.js`, `cli/lib/cutover/legacy-load.js`, `cli/lib/cutover/run.js`;
  `test-node/cutover-safety.test.ts` ("the export grammar", "outputs"), `test-node/cutover-load.test.ts`.
- Nothing from the export runs as written. A strict grammar accepts only `CREATE TABLE` whose default, check and
  generated expressions equal the canonical ones (never `AS SELECT`; bookkeeping tables never get the export's DDL),
  `INSERT ... VALUES` of literal values decoded within nesting and size bounds and bound, and D1's one `DELETE FROM
      sqlite_sequence` reset, exactly so, before that table's rows, which runs nowhere. Any other statement stops with a
  fixed code.
- Columns are compared by name, and rows go into the canonical schema by name. The one variance accepted is a column
  nullable in the export where the canonical one is `NOT NULL`; a `NULL` in it stops the load
  (`null-in-not-null-column`).
- **DATA-12: a conversion is verified independently, record by record.** The expected records come from the legacy data
  by a code path that shares no mapping with the converter (`verify-expect.js`), with audiences from the addressing
  captured before the bridge; the actual records come from a Kopje dump, the converted one or one taken from the Store
  after the import (`verify-actual.js`). Any missing, changed or extra record, count or recipient FAILs, as does a
  widened visibility or HTML cut by the sanitizer unless accepted; the shared sanitizer is pinned by a hand-written
  expectation. _Enforced (main):_ `test-node/cutover-convert.test.ts` ("the check fails on damage"),
  `test-node/cutover-safety.test.ts` ("HTML is never cut silently"), `test/cutover-import.test.ts`.
  - Records are compared as exact values keyed by AP URIs: content, source, raw, edits (every `status_edits` row with
    its attachments' stored fields, an entry's id compared by the row it names and not by its digits), attachments
    (position, owner, type, URL, preview URL, description, meta, BlurHash and focus of each shown attachment), profiles,
    keys, recipients per status, reply links, remote proxy aliases, the notification counter, relationships with their
    preferences, list policies, settings and client scopes.
- **DATA-13: conversion reports carry aggregates only, on failure too.** What the commands print and the manifest holds
  are counts, fixed codes and messages, SHA-256 digests and table checksums; never rows, keys, emails, URIs, the domain
  (only its digest) or KEK values, which the CLI also redacts. An untrusted name (a table, an object type) appears only
  as a digest prefix, and a parser or database error only as its class. _Enforced (main):_
  `test-node/cutover-safety.test.ts` ("failure reports carry codes, counts and digests only"),
  `test-node/cutover-convert.test.ts` ("runs from the real CLI under Node").
- **DATA-16: cutover fingerprints and preflight reports are aggregate or configuration only.** A fingerprint holds, per
  table of an export, the row count and a SHA-256 over its rows' hashes, plus the notification counter; `fingerprint
    compare` prints table names, counts and the changed tables. `cutover-preflight` prints binding names, resource
  identifiers, variable names and types and the writers it sees, never a secret value and no instance data but the
  public `DOMAIN`. `maintenance-worker` reports counts, KEK candidate names and digests. _Enforced (main):_
  `cli/lib/cutover/fingerprint.js`, `cli/lib/cutover/preflight.js`, `cli/lib/cutover/maintenance.js`;
  `test-node/cutover-fingerprint.test.ts` ("holds table names, counts and digests only (DATA-16)", "through the real
  CLI"), `test-node/cutover-maintenance.test.ts` ("reports aggregates", "finds the resources from the bindings").
- **DATA-17: the move out of Cloudflare Images keeps its token and the originals private.** `kopje-admin images-export`
  reads its token from `CF_IMAGES_TOKEN` only, sends it only to the Images API and never with a redirect,
  redacts it, writes it to no file, and prints counts. The originals it downloads, and the copies `convert --images`
  writes, may carry EXIF and location data: they are created with mode 0600, go only to `originals/<media id>` in R2,
  which no route serves (MEDIA-2), and are served only re-encoded (MEDIA-3). Each is checked against the upload path's
  types and limits before it is recorded, and against its SHA-256 before it is copied. _Enforced (main):_
  `cli/lib/cutover/images-export.js`, `cli/lib/main.js`; `test-node/cutover-images.test.ts` ("uses the Images API with
  the token when given an account id", "runs from the CLI with the token from the environment only, and never prints
  it", "marks a 404, a wrong type, an oversized file and too many pixels missing").
- Each converted media row has a file token of its own, HMAC-SHA256 under a per-image secret only `images.json`
  holds, so a token cannot be derived from public URIs and image ids, and the per-row sweep never deletes another
  row's files of the same image. _Enforced (main):_ `test/cutover-images-lifecycle.test.ts`.
- **DATA-14: legacy keys are carried over as bytes, under one KEK.** Wrapped private keys, salts and public keys move
  unchanged (DATA-1), so the cutover's verification compares each key byte for byte with the export
  (`cli/lib/cutover/verify-expect.js`); a new KEK waits for `kopje-admin keys rewrap` after publication. The converter
  stops unless one KEK candidate (empty, `userKEK`, `USER_KEY`) unwraps every local key and verifies against its public
  key, reports which candidate by name, and flags an empty KEK; `USER_KEK` starts as that KEK. _Enforced (main):_
  `cli/lib/cutover/kek.js`; `test-node/cutover-convert.test.ts` ("checks that one KEK candidate unwraps every key",
  "keeps wrapped keys byte for byte").
- After publication `kopje-admin keys rewrap` moves the keys to a new KEK (`docs/setup.md`, "Rotating the KEK"),
  keeping the key pairs. Each key `USER_KEK_PREVIOUS` (unset: the empty KEK) unwraps and that verifies is wrapped
  again under `USER_KEK` with a fresh salt, checked again, and written only over the exact bytes read. A key already
  under `USER_KEK` is left alone, so a rerun is a no-op; any other is reported by owner with a fixed reason. The Store
  checks the Access admin where it writes, the response carries counts, owners and reason codes only (DATA-5), and an
  empty `USER_KEK` or one equal to the previous is refused. _Enforced (main):_ `src/app/key-rewrap.ts`,
  `src/domain/actors.ts`, `cli/lib/main.js`; `test/key-rewrap.test.ts`.
- The keyring has no fallback, so a key under the previous KEK cannot sign until the rewrap has run: deliveries
  retry, and a DELETE of a public or unlisted status by its account answers 503 (the procedure's
  `MAINTENANCE=readonly` refuses it first). Copies made before the rewrap keep the previous KEK (Accepted risks).
  Since a rewrap keeps the pairs, a signed `Delete` not yet delivered (VIS-3, VIS-28) still verifies after it, and in
  a restored Store; a key-pair rotation, which Kopje lacks, would have to drop or re-sign those.
- **DATA-15: the cutover never widens an audience.** A converted status is visible to exactly whom legacy Wildebeest
  let read it (its `isVisible`), from the object's own `to`/`cc` and its author's followers collection as exported,
  never from values a bridge migration filled in or rewrote (0002 and 0016 for outbox addressing, 0021 for the author).
  _Enforced (main):_ `cli/lib/cutover/convert.js`; `test-node/cutover-audience.test.ts` ("the audience never widens",
  "legacy address semantics (getApId), pinned by hand"), `test-node/cutover-convert.test.ts`.
- Addresses follow legacy's `getApId`, and the followers value is compared as legacy spells it; an address legacy
  could not read, a non-public status whose author a bridge migration changed, conflicting outbox addressing, and a
  boost with no exported audience stop the conversion instead of being guessed. A direct status's recipients are
  exactly the known accounts in its `to`; a followers-only status gets no recipient rows, so only an accepted follow,
  checked when read, grants access; a Mention tag or `cc` entry outside these sets is no recipient (kept in `raw`).
- Legacy `/ap/o/<uuid>` aliases answer only for what VIS-4 serves: a remote proxy moves to a public original, an
  image shows with a servable status. _Enforced (main):_ `getLegacyObject` in `src/domain/activities.ts`,
  `src/federation/routes.ts`; `test/cutover-import.test.ts` ("lets a follow, checked when read, decide who reads a
  migrated followers-only status", "keeps legacy /ap/o aliases without showing more than their status").

### Operations (OPS)

- **OPS-1: an accepted inbox request is never lost.** An inbox answers 202 only after the Store commits or the Queue
  accepts the spooled request; otherwise it answers an explicit failure (413 over the cap, 503 when it cannot spool). A
  body that is not ActivityStreams (415) and a personal inbox of no local account (404) are refused before anything is
  spooled; a request the Store cannot judge (its one read before verification fails as maintenance or transiently) is
  spooled, to be judged on replay. Maintenance is the maximum of the env flag and the Store flag: `readonly` admits
  reads and sessions and refuses other writes with 503; `full` also refuses reads and sessions, except always-served
  routes. _Enforced (main):_ `src/app/app.ts`, `src/app/gate.ts`, `src/federation/spool.ts`, `processInbox` in
  `src/federation/inbox.ts`; `test/gate.test.ts` ("maintenance gate", "inbox gate", "refuses a personal inbox of
  nobody").
  - A PITR restore requires env `MAINTENANCE=full`. _Enforced (main):_ `test/admin.test.ts` ("restores only under
    MAINTENANCE=full").
  - Replay verifies the signature, and judges an author proof's `expires`, against the spool time, and reads the actor's
    revision when it is replayed (ID-1): an `Update(Person)` whose document another store superseded answers 503 having
    written nothing, and takes the Queue's ordinary retry. _Enforced (main):_ `src/jobs/queue.ts`,
    `src/federation/inbound.ts`; `test/inbox.test.ts` ("OPS-1", "judges an author's own proof's expires against the
    spool time"), `test/inbox-actor-revision.test.ts`.
- **OPS-2: no upgrade step runs under a dump freeze or an import, and no dump starts while upgrade steps run.**
  Migrations and checks wait while either exists, and a deferral counts no attempt. The freeze also stops session writes
  and alarm work. `dumpStart` refuses every dump while the marker exists with no hold and the schema not diverged
  (`upgrade-in-progress`). _Enforced (main):_ `src/platform/store-kernel.ts`, `src/platform/store-flags.ts`,
  `src/platform/store-admin.ts`; `test/dump-import.test.ts`, `test/ops-authority.test.ts` ("upgrades during an import"),
  `test/upgrade-steps.test.ts` ("runs no step and counts nothing while a dump holds its lease", "refuses a dump while
  steps run").
- **OPS-3: an unknown outcome is reconciled, not assumed.** A migration failure re-reads durable bookkeeping. An upgrade
  step lost with its invocation runs again from the ledger and the marker, which it writes in one transaction; a failed
  step holds whether or not its writes committed, and an outcome that cannot be read is retried. Other operations a
  client may retry after a lost response carry a stable idempotency key. _Enforced (main)_ for migrations:
  `test/migrations.test.ts` ("re-reads bookkeeping"), `test/upgrade-steps.test.ts`, `test/upgrade-phases.test.ts`.
  _Enforced (main)_ for posts, a repeat within the hour (`Idempotency-Key`, `test/statuses.test.ts`,
  `test/scheduled-statuses.test.ts`) and for import chunks (`test/dump-import.test.ts`).
  - Deliveries and pushes: a claim or completion whose response is lost leaves the row leased until the lease ends, then
    it is claimed and sent again (a receiver deduplicates by activity id, and a client may get a push twice); a repeated
    completion is stale and records nothing twice. _Enforced (main):_ `src/domain/push.ts`; `test/deliveries.test.ts`
    ("OPS-3: a claim or completion whose response is lost"), `test/delivery-post.test.ts` ("OPS-3: a lost completion"),
    `test/push-send.test.ts` ("OPS-3: a lost completion leaves the push leased until the lease ends").
- **OPS-5: the backup never leaves the Store frozen or a recorded backup inconsistent.** _Enforced (main):_
  `src/jobs/backup.ts`, `src/platform/backup-state.ts`, `dumpAbort` in `src/platform/store-admin.ts`;
  `test/backup.test.ts` ("backup fencing", "backup resumption", "backup deadline", "backup destination and recipients",
  "ends the freeze as soon as the last chunk is read", "releases the freeze before it cleans up the upload", "restarts a
  dump whose freeze ended before its last step", "backup retention", "backup during an upgrade").
  - **Freeze.** The dump freeze ends when the last chunk is read; a dump whose freeze lease expired by the Store's clock
    is refused and taken again. On any failure the freeze is released first, even when `dumpStart`'s answer was lost; a
    dead Worker's freeze ends with the 3-minute dump lease.
  - **Fencing.** One invocation holds a run: its runner lease is checked on every save and upload step, and every object
    it writes is named `<run>/<attempt>`, so an invocation that lost the lease never writes into the backup the Store
    recorded.
  - **Bindings.** A run is bound to its bucket and recipients, and abandoned when they change. A day at or before the
    last successful backup's day never starts a run.
  - **Interruptions.** An interrupted dump is restarted (age's stream state cannot be saved) and its upload aborted;
    media, index and manifest stages resume. Every request ends by the invocation's deadline, with time kept for a
    checkpoint. Each invocation encrypts at most 512 MiB of plaintext, sized to the cron's CPU limit; a dump that cannot
    fit fails as `dump-too-large`.
  - **Retention.** Retention selects backups by manifest only, deletes only the job's names under `backups/`, only runs
    older than the newest `BACKUP_RETENTION` complete ones, manifests first, and nothing from R2 or `media/`.
  - **Upgrades.** The scheduled dump starts only on a current schema with no upgrade marker: it pauses while steps run
    and fails as `store-not-ready` while a marker is held or the schema diverged, so no manifest records a part-applied
    range of migrations. Stated limit: a Store held part way loses its daily backup until the hold clears; `kopje-admin
    dump` still exports it.
- **OPS-4: cutover never writes the source and never goes back.** Every tool reads files, and every route-changing step
  is an operator action in `docs/cutover-runbook.md`. A write barrier closes every writer of the legacy D1 before the
  final export; the preflight lists the writers it can see. Two exports taken apart must have equal fingerprints (every
  row hashed whole and bound to its key, `sqlite_sequence` included), and again before publication; the conversion
  manifest must match the fingerprinted export; publication requires DATA-12's verification on the converted dump and on
  the Store's own dump. After publication, recovery uses the Store, PITR and backups. _Enforced (main):_
  `cli/lib/cutover/fingerprint.js`, `cli/lib/cutover/preflight.js`, `docs/cutover-runbook.md`;
  `test-node/cutover-fingerprint.test.ts`. _Gap:_ closing writers outside the Pages project and reconciling the legacy
  DLQ are operator go/no-go checks the tools cannot see.
- **OPS-6: the maintenance worker accepts no write but the spool.** The cutover's Pages `_worker.js` answers actor and
  WebFinger GETs from its snapshot and spools every inbox POST to Kopje's Queue through Kopje's own code: the same
  refusals before spooling, message format and size limit, 202 only once the Queue accepted, 503 when it cannot spool.
  Every other request is 503 with `Retry-After`. It reads no legacy binding and imports no runtime module. _Enforced
  (main):_ `src/maintenance.ts`, `src/federation/inbox-request.ts`, `scripts/build-maintenance.mjs`;
  `test/maintenance-worker.test.ts` ("refuses every other write with 503 and touches no legacy binding", "refuses before
  spooling what Kopje refuses", "answers 503 rather than 202 when it cannot spool"),
  `test-node/cutover-maintenance.test.ts`, `test-node/maintenance-legacy-runtime.test.ts`.
  - Replay: the spooled request keeps its URL, headers, body and arrival time, so replay verifies against that time
    (OPS-1). _Enforced (main):_ `test/maintenance-worker.test.ts` ("spools a signed Follow … and Kopje replays it", "a
    request altered in the spool is refused on replay").
  - Admission: only requests with an HTTP signature naming an https key are spooled (401 otherwise), within an optional
    per-IP rate limit (429) and a backlog budget read from the Queue's metrics (503), which fails closed when the
    backlog cannot be read; Kopje's own maintenance spool applies the same budget. _Enforced (main):_
    `test/maintenance-worker.test.ts` ("the spool admits only signed requests, within its budget", "admission fails
    closed when the backlog cannot be read").
- **OPS-7: the maintenance snapshot serves only the real keys.** The snapshot is rendered from the converted export by
  Kopje's own Store query and Fedify dispatchers and served by Kopje's snapshot rule. `maintenance-worker` refuses
  unless one KEK unwraps every local key and verifies it (DATA-14), and every local actor's document publishes exactly
  its legacy public key, under `<actor>#main-key`, owned by that actor at its path. The snapshot holds no private key,
  no email and no instance actor (`/actor` and its WebFinger answer 503). _Enforced (main):_
  `src/maintenance-render.ts`, `cli/lib/cutover/maintenance.js`; `test/maintenance-worker.test.ts` ("serves byte for
  byte what the Store serves after the import, keys included", "answers anything it cannot tell exactly with 503"),
  `test-node/cutover-maintenance.test.ts` ("refuses a snapshot with …", "leaves a local actor out", "the snapshot is
  fresh when it is deployed").
- **OPS-8: nothing an import brought is written or delivered before publication, and a cutover is reset only before
  it.** A verified import leaves the Store unpublished, and the kernel gate refuses every write operation as in
  readonly, whatever env `MAINTENANCE` says: replayed inbox requests stay in the Queue, deliveries and jobs wait, HTTP
  writes get 503. The scheduled backup's runner lease is refused, so cron makes no S3 call and takes no freeze. Reads
  and sessions pass, so the owner can check the import before publication. _Enforced (main):_
  `src/platform/store-flags.ts`, `src/platform/store-admin.ts`, `src/store.ts`, `src/app/admin.ts`;
  `test/cutover-rollback.test.ts` ("an import stays readonly until it is published"), `test/backup.test.ts` ("starts
  nothing while a verified import is unpublished").
  - An inbound request, live or replayed, is checked against write admission before any loader is made or anything
    fetched, and held as in maintenance, so nothing is signed with an imported key; the Store's gates (inbox, search
    resolution, mentions) hand over no key while writes are refused (NET-4), and the write's own transaction checks
    again. A post's address resolution goes on in readonly, since its reads are admitted, and the write answers 503;
    once a Store call is refused (the instance key's creation, `full` maintenance), the current address may finish its
    requests and no later one starts.
    _Enforced (main):_ `processInbox` in `src/federation/inbox.ts`, `executeProbing` in `src/platform/store-kernel.ts`;
    `test/mention-resolution-races.test.ts`, `test/mention-resolution.test.ts` ("stops at a Store refusal").
  - `publish` (an Access admin, or `IMPORT_TOKEN` while the Store has no usable admin access) clears that state and sets
    the published mark in one transaction, recording the `Update(Person)` of each local profile the conversion changed
    (at most 100, once). It is refused during a dump freeze, a drain's lease, with journaled requests, or without a
    verified import; an import never begins into a published Store, so the two marks never coexist. _Enforced (main):_
    `test/cutover-profile-updates.test.ts`, `test/cutover-rollback.test.ts` ("a rollback in progress blocks
    publication").
  - `cutover reset` returns an unpublished imported Store to empty through the bounded import reset, keeping its
    configuration: only an Access admin, under env `MAINTENANCE=full`, never once published or for a Store with no
    import, never during an import or dump, never with journaled requests. Once published every rollback command is
    refused. _Enforced (main):_ `test/cutover-rollback.test.ts` ("the cutover reset after a completed import").
  - One exemption (`src/platform/store-kernel.ts`): the media rebuild's writes pass readonly maintenance and an
    unpublished import, so images are served at publication. They federate and enqueue nothing, are refused during an
    import or dump, recheck the Access admin in their transaction, and run under a lease at the Store's clock; while it
    is live the Store refuses import, reset, publication, leaving maintenance (`rebuild-in-progress`) and every
    media-deleting write. _Enforced (main):_ `test/media-rebuild.test.ts` ("admits only the rebuild", "is refused while
    a dump holds the Store", "has the Store check the admin again", "keeps its lease by the Store clock", "fences
    imports, resets and publication while the lease is held").
- **OPS-9: a rollback hands every spooled request to the legacy instance, in order, and leaves none to replay.** With
  `CUTOVER_ROLLBACK=journal` the Queue consumer keeps spooled requests in the Store's journal, within count and byte
  quotas (when full, the request stays in the Queue; refused once published or during an import). _Enforced (main):_
  `src/app/cutover.ts`, `src/federation/legacy-inbox.ts`, `src/platform/store-admin.ts`, `verifySpooledRequest` in
  `src/federation/inbound.ts`; `test/cutover-rollback.test.ts` ("the rollback drain", "Rollback A from the first
  attempt", "handoff receipts outlive the journal, an import and a reset", "the drain lane holds under timing faults",
  "a Queue holding only delayed messages is not empty"), `test/queue-sim.ts`.
  - Order: `cutover drain` sends nothing while Kopje's Queue holds any message, and the next request only once the
    legacy Queue's backlog is 0; a message in the legacy DLQ stops it. A backlog is empty only when its message and byte
    counts are both 0 (Queues leaves delayed messages out of the count), and every reading fails closed, a missing or
    malformed field included.
  - Each request is verified against its spool time without the Store (ID-1) and goes to a legacy local account from the
    operator's snapshot, never one the request alone names; one that fails for good, or has no legacy recipient, is kept
    until the operator discards it. The drain hands on only the shared activity envelope (context, id, type, actor).
  - The drain runs alone under a Store lease; every awaited call of a round is given up at the round's deadline, after
    which it sends nothing, and a send is given up after 10 seconds, the lease kept until it expires. A handed-off
    request leaves a receipt in `kopje_state`, outside dumped, imported and reset data, consulted before journaling and
    replay until the operator closes the rollback with Kopje's Queue and DLQ empty.
  - Residuals: the legacy consumer's acceptance has no test here; delivery is at least once, and a send given up at its
    timeout may still arrive after a later drain's send, which the legacy consumer does not deduplicate; while the
    legacy routes return, spooled and direct requests can interleave; the order relies on the legacy backlog showing a
    message until it is acknowledged.
  - _Gap:_ valid requests alone can exceed the journal's quota while the barrier waits; the drain then stops with
    `journal-full`, and the operator raises `CUTOVER_JOURNAL_MAX_*` (up to the Store's ceilings) or discards kept
    requests. Failing that, `cutover drain --unordered --yes`, accepted only after a recorded `journal-full` stop with
    the journal unchanged since, sends the head past the barrier at the cost of reordering.
- **OPS-10: no accepted message is dropped by Kopje's Queue.** The consumer has a dead-letter queue in the package's and
  the template's configuration; the runbook inspects, reconciles and redrives it. _Enforced (main):_ `wrangler.jsonc`,
  `/deploy/wrangler.jsonc`, `/scripts/check-kopje-package.mjs`.

## Negative cases by area

The negative cases each area requires, in tests named with the invariant IDs; an entry notes the cases still planned.

- **Inbound:** wrong signer or actor; foreign activity id; same-origin different actor; unauthorized Undo, Accept,
  Update, Delete; duplicate and reordered Delete and Create; non-AS media type; private and unlisted object fetches.
- **Delivery:** redirect of a private activity; recipient outside the audience; duplicate inbox; expired lease; stale
  completion; commit followed by response loss (`test/deliveries.test.ts`, `test/delivery-post.test.ts`).
- **Statuses, media, search:** edit, source or history of another's status; history seen by a recipient added later;
  private boost in `reblogged_by`; hidden parent in reply fields; DM moving `last_status_at`; unbounded edits or reply
  tree; boost or quote of an invisible status; foreign attachment; unsafe R2 key; retained EXIF; failed transform;
  active media type; private status in search.
- **UI and setup:** missing, `null` and foreign Origin; framing headers; unsafe return path; session fixation and reuse
  after logout (`test/web-session.test.ts`, `test/web-images.test.ts`, `test/web-pages.test.ts`); reused setup token,
  concurrent bootstrap, missing, `null` and foreign Origin on `/setup` (`test/setup.test.ts`).
- **Backup and restore:** plaintext dump, media or manifest egress; interrupted upload; missing component; unselected
  manifest; restored obsolete credentials. `test/backup.test.ts` covers egress, interrupted uploads and changed
  components; selection and credential invalidation are DATA-8, planned.
- **Cutover:** wrong target resources, domain or keys; writes to the source; an alternate Pages route still writable;
  unreconciled Queue or DLQ. The conversion, maintenance worker, rollback and publication cases are under DATA-11 to
  DATA-17 and OPS-4 to OPS-9, in `test-node/cutover-*.test.ts`, `test/cutover-import.test.ts`,
  `test/maintenance-worker.test.ts`, `test/cutover-token.test.ts` and `test/cutover-rollback.test.ts`.

## IDs to check by change type

- **Mastodon API endpoint:** AUTH-1, AUTH-2, AUTH-6, VIS-1, VIS-5, VIS-12, RES-1, RES-3, RES-7, DATA-6, WEB-7 (its
  caching declaration). Test a wrong scope, a revoked token, another account's resource, and a status the viewer may
  not see.
- **API middleware or gate:** WEB-5, WEB-6, WEB-7.
- **Inbound activity handler:** ID-1, ID-3, ID-6, ID-7, ID-8, ID-9, VIS-2, HTML-1, RES-1, RES-2, RES-6, OPS-1; the inbox
  precheck and the spool also OPS-6 (the cutover's maintenance worker shares them).
- **Outbound activity or delivery:** VIS-3, VIS-30, NET-2, NET-3, DATA-1, DATA-7, RES-5, RES-6.
- **Forwarded activity:** ID-1, ID-7, VIS-3, VIS-28, NET-2, RES-6, RES-7, DATA-5, DATA-6.
- **Fetch of a remote URL:** NET-1, NET-3, NET-4, ID-2, ID-8. Use a sink client, never `fetch` directly.
- **Rendered field or HTML page:** HTML-1, HTML-2, HTML-3, WEB-2, WEB-5. Run the vector suites.
- **Web UI, consent or setup:** WEB-1 to WEB-6, AUTH-8, VIS-4, HTML-1 to HTML-3, SETUP-1 to SETUP-4.
- **Media:** MEDIA-1 to MEDIA-4, NET-3, VIS-1, RES-1, RES-6.
- **Web Push:** PUSH-1 to PUSH-3, AUTH-7, DATA-2, NET-3, VIS-10.
- **Store operation or migration:** AUTH-1, OPS-2, OPS-3, DATA-6, ID-9 (a delete of collection rows); the migration
  rules are in `/AGENTS.md`.
- **Admin, dump, import, backup or CLI:** AUTH-4, AUTH-5, DATA-3, DATA-4, DATA-5, DATA-8, DATA-9, DATA-10, DATA-11 to
  DATA-17 (cutover), OPS-2, OPS-4 to OPS-10 (cutover), OPS-5.
- **New dependency:** prefer a maintained, widely used library over custom security code. Record its version, age (at
  least 3 days, per `minimumReleaseAge`), license and bundle size in the PR.

## Verification sources

Custom code is cross-checked against external vectors: RFC 7636 Appendix B and the RFC 6749 and RFC 7009 examples
(`test/vectors.test.ts`); Fedify's draft-cavage vector and a pinned Mastodon-shaped signature
(`test/http-signature.test.ts`); NIST SHA-256 vectors (`test/dump-format.test.ts`); the DOMPurify,
OWASP, html5sec and sanitize-html vectors in `test/fixtures/` (`test/html.test.ts`); Mastodon's `StatusPolicy`,
`StatusFilter` and inbound activity specs, cited in test names.

## Accepted risks

Each risk states why it is accepted and, where one applies, what reopens it.

### Link cards, trends and announcements

- A claim of a status's card whose author is suspended and restored within one round attaches the card it fetched.
  **Why:** nothing suspended is presented, and the request had been made; a suspension that is not lifted drops the
  record (VIS-32).
- Whoever controls a page on a host chooses, for 24 hours, the oEmbed endpoint the cards of every link on that host are
  fetched from, as in Mastodon. **Why:** the endpoint still passes every NET-3 hop rule and the domain policy, and
  changes only a card's texts and its video's iframe src (HTML-3). **Revisit:** an operator asks to turn oEmbed off.
- A client that plays a card's video loads the third-party page its iframe src names (Mastodon's web client only after a
  click). **Why:** the src is a bounded http(s) URL in Kopje's fixed, sandboxed template, never remote markup (HTML-3);
  `embed_url` is never shown.
- The instance requests a public or unlisted status's first link, telling the linked site that it holds the status.
  **Why:** a reader would follow the same link; private, direct and limited statuses are never fetched (VIS-32).
  **Revisit:** an operator asks to turn link cards off.
- An announcement whose rendering passes 64 KiB after it was written (a mentioned account's URL grew) is shown with no
  link. **Why:** the text is still shown in full, escaped, and a write past the budget is refused (MD-4). **Revisit:**
  announcements need richer rendering.
- An announcement's mentions follow the accounts as they are when read. **Why:** Mastodon resolves them live too;
  unavailable accounts are never linked (R1).
- An announcement taken down by its end time sends no `announcement.delete`, and a scheduled one is published up to 5
  minutes late. **Why:** Mastodon takes one down without an event too (MD-4); REST is authoritative. **Revisit:**
  clients rely on the event.
- Trends count only the newest 4,000 public originals of the last two days, so past that the oldest go uncounted, which
  can raise scores (MD-5). **Why:** the window keeps the round's cost flat. **Revisit:** an instance receives more than
  4,000 public posts in two days.
- Spam can fill the 50-row review pool and hide newer candidates from review. **Why:** it cannot push out allowed trends
  (separate pools). **Revisit:** the review pool stays full of spam.
- A listed hashtag's `history` counts at most its newest public entries of the 7 days: 20 in v2 search, `followed_tags`
  and `featured_tags/suggestions`, 200 in the trends lists (MD-5), so it can undercount. **Why:** it bounds the lists'
  reads (RES-7); `GET /api/v1/tags/:id` keeps the full history. **Revisit:** a client needs the full counts in a list.
- A trending link's `history` counts at most its newest 200 public copies of the 7 days and 200 of their public boosts
  (20 of each in a list, MD-5). A link is identified by its card's final URL, so a card fetched before 0071, or one
  whose final URL the stored rule refuses, never trends. **Why:** it bounds the reads (RES-7), and an identity that
  cannot be stored fails closed. **Revisit:** a client needs the full counts, or an instance relies on older cards
  trending.
- A link whose cards' texts were imported malformed can take one of the 400 candidate places and then not be shown.
  **Why:** only an imported dump holds such text (RES-2), and the candidate read stays one bounded statement (RES-7).
  **Revisit:** such an import is seen to starve link trends.

### Instance API, reports and lists

- On a small instance, `GET /api/v1/instance/activity` tells anyone in which weeks of the last 12 its accounts were
  active and when the instance was set up, by default; NodeInfo's `activeMonth` and `activeHalfyear` tell the month and
  whether anyone signed in within 24 weeks. **Why:** Mastodon answers the same by default (`activity_api_enabled`); the
  answer is kept a UTC day, so repeated reads cannot time a first login, except right after a setting or publication
  change or during a dump freeze; `kopje-admin instance activity_api_enabled=false` turns it off (`docs/setup.md`).
  **Revisit:** an operator asks for it off by default, or Mastodon changes its default.
- `GET /api/v1/instance/peers` lists the domain of every known remote account, including one known only from a direct or
  limited status, a follow or a search. **Why:** Mastodon parity (`Instance.searchable`); `domain_count` counts the same
  set. **Revisit:** peers must hide how a domain became known.
- Aggregate counters (`reblogs_count`, `favourites_count`, `replies_count`) include interactions the viewer cannot see.
  **Why:** Mastodon parity; clients rely on the counts. **Revisit:** counters must hide private interactions.
- A remote status's `favourites_count` and `reblogs_count` are the counts its server gives (`likes` and `shares`
  `totalItems`, 0 to 100,000,000), so that server decides what they show. **Why:** Mastodon parity; they are only shown,
  never rank or gate anything. **Revisit:** counts shown must be what Kopje counted.
- An inbound `Flag` differs from Mastodon's: one whose id is not on its actor's server is ignored; a redelivery files
  nothing; a status's own mention admits it, where Mastodon admits any mention of the domain (`report_service.rb:89`);
  only originals are attached; at most 151 objects are read. **Why:** each keeps a report tied to one signed activity of
  its server. **Revisit:** Mastodon changes its `Flag` handling.
- One remote actor, not one server, may have at most 100 unresolved reports. **Why:** Mastodon and Misskey send Flags
  from one actor; a server-wide quota needs its own counter. **Revisit:** a server is seen spreading reports over
  actors.
- The follower probe (two windows of 1,000 rows) can leave a private status out of a report when neither window holds a
  follower on the reporter's server. **Why:** it bounds a Flag's work (RES-7); the report keeps its other statuses.
  **Revisit:** such reports are seen missing statuses.
- The admin sees a report's statuses only while its reporter may still see them, and a remote report's `status_ids` keep
  the ids admitted when filed; its comment (which may hold a NUL) is kept until its reporter's or target's purge.
  **Why:** the rule the report was made under (R37); the comment is plain text only the admin reads. **Revisit:**
  Mastodon changes what it shows.
- `GET /api/v1/accounts/familiar_followers` shows no match past the viewer's first 10,000 accepted follows (in account
  id order). **Why:** above Mastodon's default follow limit (7,500); a complete intersection needs maintained overlap
  data. **Revisit:** a viewer follows more than 10,000 accounts.
- `GET /api/v1/lists/:id/accounts?limit=0`, which Mastodon answers with every member, answers the newest 1,000 and at
  most 8 MiB of accounts, linking `next` to the rest. **Why:** 1,000 and 8 MiB keep it well within the isolate's 128 MB
  (RES-3). **Revisit:** a list holds more than 1,000 members and a client relies on `limit=0`.
- An imported account whose stored `followers_count` or `following_count` disagrees with its follows keeps the
  disagreement, and the follow limit (`followLimitError`: 7,500 or 1.1 times the stored `followers_count`) reads the
  stored value, refusing or allowing follows the real count would not. **Why:** every Kopje writer keeps counts with
  their edges and the converter recounts; only an edited or foreign dump restores such a row. **Revisit:** the import
  recounts these counts, or refuses a dump whose counts disagree.

### Keys, OAuth, apps and sessions

- Backups, dumps and cutover exports made before a KEK rewrap hold the local keys under the previous KEK (unprotected
  when it was empty), so R5 with one of them and that KEK can unwrap the keys. **Why:** the rewrap cannot change copies
  outside the Store; the rotation procedure tells the operator to delete them or accept this (DATA-14), and health warns
  on an empty KEK. **Revisit:** a key leak, or backups are re-encrypted per key.
- Fedify 2.4.5 signs draft-cavage `(request-target)` without the query string. **Why:** Mastodon accepts it; reported
  upstream. **Revisit:** a peer rejects signed GETs to URLs with a query.
- Signed-fetch cache entries may outlive a remote block or key change by up to 5 minutes. **Why:** measured CPU savings
  on personal inboxes. **Revisit:** blocks must apply at once.
- Duplicate keys in a JSON OAuth body are not rejected; the last one wins. **Why:** RFC 6749 defines form bodies only,
  and Doorkeeper behaves the same. **Revisit:** a client depends on JSON bodies.
- OAuth client secrets are stored in plaintext, so R5 can act as any registered app (no user scopes). **Why:** Mastodon
  parity; app tokens carry no user authority. **Revisit:** app tokens gain user-level powers.
- Service tokens are recognized by Access's claim shape (no email, an empty or absent `sub`, `common_name`); that an
  mTLS certificate's token carries its name in `sub` is reported, not documented. **Why:** the admin application's
  policy decides who reaches it, and the policies setup creates admit no certificate. **Revisit:** the admin application
  admits mTLS, or Access changes the claims.
- The app registration limit is approximate: the Rate Limiting binding counts per Cloudflare location and is eventually
  consistent, so many addresses together can fill the 500 never-authorized slots, evicting such apps older than an hour
  or refusing registration for at most an hour. **Why:** the Store's bound holds exactly whatever passes, every refusal
  is a visible 429, and Workers has no exact global limiter without a paid product. **Revisit:** registrations are seen
  refused or evicted in practice.
- Apps removed under registration pressure: at a full budget of 500 never-authorized apps, a registration removes the
  oldest unused app older than a day, else the oldest older than an hour, with its app tokens, which stop working. With
  no cron removal, the app taken can differ from the one the cron used to take, and can be one that has since got an app
  token (app tokens under registration pressure). **Why:** letting app tokens protect an app would let them fill the
  budget for good; such a client registers again, and Mastodon v4.7.5 bounds registration by its throttle alone.
  **Revisit:** logged-out clients are seen losing registrations or app tokens.
- Two overlapping first sign-ins of one browser leave two sessions, and signing out ends only the one in the cookie.
  **Why:** both are the same person's, the other token is in no cookie or response, and it expires with its 7-day
  lifetime. **Revisit:** a session token is seen to leak this way.
- A web session lasts its 7 days even if the person's Access session ends or the Access policy changes. **Why:** Access
  checks the person at sign-in only; suspension, sign-out and "sign out other sessions" end sessions at once.
  **Revisit:** sessions must follow Access policy changes.

### Media and emoji

- Non-public media is readable by anyone who holds its unguessable URL, and cached copies outlive deletion. **Why:**
  clients and peers fetch media without credentials; URLs appear only under VIS-1. **Revisit:** authenticated media
  fetch becomes interoperable.
- A write of a failed upload that lands after the sweep stays a day; one landing after its tombstone stays for good.
  **Why:** an HTTP Worker has no fixed wall-time limit, and deleting unrecorded objects would destroy media after a
  restore. **Revisit:** R2 offers conditional writes bound to a Store record.
- R2 originals keep the uploaded bytes, EXIF and location included. **Why:** never served (MEDIA-2); backups restore
  from them; they are A8. **Revisit:** backups can be rebuilt from re-encoded files.
- Remote copies of statuses from before the cutover lose their images once the legacy images are deleted from Cloudflare
  Images. **Why:** an `Update` for old statuses would mark them edited in Mastodon; the runbook keeps the images 30 days
  first. **Revisit:** Kopje sends `Update` for the old statuses.
- Clients, and browsers viewing a public page or the embed, load from the remote hosts, which see the viewer's address
  (a page sends no referrer): a custom emoji not yet cached, refused by the cache, or past a snapshot's first 16 entries
  (edit history included); a remote attachment's file or icon not yet cached, refused (by type, size, host or policy),
  older than the retention, and every attachment of the edit history; posters; uncached or refused avatars and headers;
  a page's video and audio only once played; none of an account whose domain a `reject_media` block rules (VIS-30).
  **Why:** the remote URL is the fallback where Mastodon would proxy; the cache's retention (NET-3, MEDIA-7) and memory
  bound (RES-3) limit what it holds; the URLs are bounded http(s) (HTML-3, RES-2); players ask for nothing before play
  (WEB-2). **Revisit:** more emoji entries fit the memory bound, the edit history shows cached files, or a remote URL
  must never be shown.
- An emoji snapshot goes stale until its object is delivered again. **Why:** each object keeps what it tagged; no global
  (shortcode, domain) registry is stored, as Mastodon keeps. **Revisit:** emoji are kept in a registry.
- An uncached emoji's `static_url` equals `url`, as does a cached one's when no still fits 256 KiB. A remote account's
  `avatar_static` and `header_static` equal `avatar` and `header` until its image is cached, and after when no still
  fits the still cap; so do a local account's for images uploaded before still renditions were made. Such animated
  images stay animated where a client asked for stills. **Why:** stills are remuxed, never decoded (MEDIA-6), and a
  rebuild never changes an account. **Revisit:** clients need stills of every image.
- Local emoji too have `static_url` equal to `url`, and a status's snapshot shows `visible_in_picker: true` for an
  unlisted local emoji. **Why:** no still of a local emoji is made yet, though a cached remote one gets a remuxed still
  (MEDIA-6); the snapshot keeps two elements. **Revisit:** a client needs a still of a local emoji.
- Rows stored before `0053_custom_emoji_snapshots`, and converted ones, show no emoji until the account's next refresh
  or the status's next Update. **Why:** a backfill would put the upgrade's time budget at risk. **Revisit:** a backfill
  fits the upgrade budget.
- A disabled local emoji keeps showing in the posts and profiles that used it, and in their Notes and actors, where
  Mastodon hides it. **Why:** a snapshot shows what was posted; the image is never deleted (MEDIA-5). **Revisit:**
  disabling must withdraw an emoji.
- Replacing an emoji changes the image peers show on earlier posts (they key emoji by shortcode), and a delayed Create
  of an old post switches it back until a newer object arrives. **Why:** nothing is re-delivered on disable, enable or
  replace, as in Mastodon. **Revisit:** peers key emoji by id or url.
- Disabled emoji versions' files, backup copies and rebuild transformations are kept and paid indefinitely. **Why:**
  emoji are never deleted, since earlier posts here and on peers name their images (MEDIA-5); the cost is documented
  in `docs/backup.md`. **Revisit:** the cost matters.
- An imported emoji whose `full` is 256 KiB or more, or whose actual edges pass 1,024 while its recorded ones do not, is
  served until `kopje-admin media-rebuild` reports it. **Why:** the Store never sees file bytes, and a restore always
  runs the rebuild. **Revisit:** imports come from untrusted dumps.
- A cached file is served with a one-year immutable `Cache-Control`, so a client or cache may keep it after the cache
  deleted it. **Why:** its capability URL is never shown again once its slot changes (MEDIA-7). **Revisit:** deleted
  profile images must be withdrawn from clients.
- After a PITR restore, a cached URL or remote still the restored Store shows may answer 404 until validation reaches it
  (at most 100 a round), which fetches the file again, or shows the poster and queues the still again. **Why:** the
  presenter cannot check R2. **Revisit:** restores happen while users browse.
- After a PITR restore that forgot a recorded remote still, its URL answers 404 once the sweep deletes it, and a new
  still is made under a new URL. **Why:** a key per attempt (F9-A) leaves no stable key to adopt; the video is
  unaffected. **Revisit:** operators restore often.
- After a PITR restore, a video or audio upload reserved entirely after the bookmark keeps its objects; one reserved
  before it and completed after is deleted with its restored row. **Why:** image uploads behave the same (MEDIA-2).
  **Revisit:** a restore-aware ledger outside the Store (DATA-8).
- Video and audio payload bits (slice data, AAC raw data blocks, MP3 frame data) are not proven free of hidden data.
  **Why:** every container and codec-configuration field is checked (MEDIA-9); data hides in the payload only if the
  input exploits ffmpeg, whose process sees only that input (MEDIA-8), so it carries only bytes the uploader chose to
  publish.
- A hostile but allowlisted MP4 an exploited encoder shaped can reach viewers' native decoders. **Why:** a remote server
  can already serve any MP4 to them through the cache (MEDIA-6); files are served `nosniff` with a `sandbox` CSP
  (MEDIA-4, WEB-5).
- A video or audio upload's raw bytes sit in `incoming/<id>` while it is processed. **Why:** needed to answer v2 before
  processing; never served or backed up, and deleted at the end of its attempt, by the sweep, or after a restore
  (MEDIA-2).
- A processed video's rotation and tone mapping are checked by tests, not at runtime. **Why:** a wrong rendering is a
  correctness defect, not a disclosure.
- One account can spend the month's video and audio budget (`MEDIA_UPLOAD_MONTHLY_JOBS`) for the others. **Why:**
  instances are small invitation-only groups, and the cost stays bounded (RES-6). **Revisit:** a group asks for
  per-account shares.

### Quotes and collections

- A `QuoteRequest` that reaches a Mastodon server more than once (sent again after a lost POST result, NET-2) is
  answered from that server's state each time: Mastodon accepts in any state under the same stamp and refuses without
  changing its copy (`quote_request.rb`), while Kopje applies an `Accept` only to a pending quote. So after a revoke or
  policy change between copies, the quoted server may serve the stamp while Kopje shows the quote revoked (VIS-28).
  **Why:** Mastodon parity (`accept.rb`, `reject.rb`, `delivery_worker.rb`); `test/quote-lifecycle.test.ts` allows
  exactly this (W10a-c). **Revisit:** Mastodon answers a request id once, or stops accepting a quote it revoked.
- A Mastodon author who revokes a pending quote sends its stamp's `Delete`, then accepts the first `QuoteRequest` under
  that stamp, serving it (VIS-28). Kopje ends revoked if the `Accept` comes first; if the `Delete` does, it refuses the
  `Accept` while the retraction lasts (30 days, ID-7), and a later one applies. A member's early `Delete` of a feature
  authorization works likewise. **Why:** `Accept` first is Mastodon parity; `Delete` first departs from Mastodon
  (docs/mastodon-deviations.md, quote approvals) so a forged or replayed `Accept` of a retracted stamp has no effect;
  the lifecycle models allow both (W17, W18). **Revisit:** Mastodon stops accepting a quote it revoked.
- `check-gave-up` (F4, ID-6): a remote collection's item whose revision's five check claims each expired or failed
  transiently stays pending and unshown until the owner changes the authorization or lists the item anew; a remote
  member's item in a local collection whose `Accept` check ran out likewise stays until the owner re-adds it. **Why:**
  each revision is checked within bounded fetches (RES-6), where Mastodon checks on every processing;
  `test/feature-lifecycle.test.ts` allows exactly this (`checkGaveUp`, `memberCheckGaveUp` in `test/feature-model.ts`).
  **Revisit:** members' servers are seen unreachable longer than a revision's 21 hours of retries.
- F1 `remove-overtook-add`: a Mastodon member whose server processes Kopje's `Remove` of its item before the `Add` holds
  the membership accepted, and serves its authorization, while Kopje holds no item. **Why:** Mastodon parity
  (`remove.rb`, `process_featured_item_service.rb`); Kopje sends both in order; `test/feature-lifecycle.test.ts` allows
  exactly this. **Revisit:** Mastodon removes an item whose `Add` it has not processed.
- F2 `unnamed-orphan`: a Mastodon member that accepted a request Kopje no longer holds pending holds an accepted item no
  `Add` names; Kopje ignores its `Accept`, and that server answers later requests of the collection for the member with
  nothing, so a re-added member stays pending until that item is revoked and cleaned up. **Why:** Mastodon parity
  (`activity.rb`, `collection_item.rb`); `test/feature-lifecycle.test.ts` allows exactly this. **Revisit:** Mastodon
  names a member's item by its request, or answers a repeated request.
- F3 `replayed-request`: a `FeatureRequest` that reaches a Mastodon member more than once (NET-2) is answered from its
  state each time, so after a policy change or block between copies it may serve the authorization while Kopje shows the
  item rejected. A local member answering two copies of a remote owner's request differently leaves the owner in
  whichever it processed last. **Why:** Mastodon parity (`reject.rb`), as for quote requests;
  `test/feature-lifecycle.test.ts` and `spec/collection-consent/` allow exactly this. **Revisit:** Mastodon answers a
  request id once.
- F5 `stale-add`: a late copy of an earlier membership's `Add` reaching a Mastodon member after it accepted a newer
  request names the newer item, whatever authorization it carries, so the two servers differ until the owner removes or
  re-adds the member. **Why:** Mastodon parity (`process_featured_item_service.rb`); `test/feature-lifecycle.test.ts`
  allows exactly this. **Revisit:** Mastodon matches an `Add` by its authorization.
- An owner's removal of a local member that never reaches Kopje is seen only when a read of the owner's collections
  covers it, with no time bound; past the 10 collections a read applies, or in a listing past 25 items, others see the
  membership as last observed (ID-6). **Why:** a Mastodon member never sees such a removal; the member always sees its
  own row and can revoke it (`test/collection-sync.test.ts`). **Revisit:** owners are seen removing members whose reads
  are rare.
- F7 `uncorrected`: a local member's authorization a Mastodon owner holds accepted after Kopje stopped serving it is
  answered with the member's `Delete` at each `Add` and covering read; when none reaches the owner (F8) and the item is
  past what a read covers, the owner shows the member with no time limit. **Why:** Kopje serves no authorization for it,
  so a verifying server drops it, and the item is past what Kopje shows (D4); a Mastodon member sends no such `Delete`
  at all. **Revisit:** owners are seen listing revoked members past what a read covers.
- F8 `answer-refused`: an answering `Delete` of an authorization whose row is gone is an ordinary delivery, refused at a
  full backlog, leaving the owner showing the member until a later `Add` or covering read, else F7; a held (revoked)
  row's answer is a retraction, never refused. **Why:** Kopje cannot tell an authorization it never issued from one
  whose row is gone, so only a held row's answer is exempt from RES-4's caps
  (`test/federation-feature-requests.test.ts`). **Revisit:** backlogs are seen full while owners list ended memberships.
- A local member's grant stays after the owner removes or stops listing its item: it stays featured to the member,
  served and usable, and that owner's requests for the collection are accepted even after the member's policy stops
  consenting, until the member revokes or blocks, or the collection or an account goes. **Why:** Mastodon applies an
  `Accept` to that exact request's item whatever it lists (`activity.rb`), so ending the grant could leave the owner
  showing a membership Kopje refused (ID-9); the member can revoke (`test/collection-sync.test.ts`). **Revisit:**
  members are seen keeping memberships they no longer want.
- A collection the owner deleted while a local member was in it stays until the owner's `Remove` arrives, the member
  revokes and a complete read follows, or the owner is gone; an owner cycling collections can fill the 50 Kopje holds,
  refusing new ones until the member revokes stale memberships (listed in `in_collections`). **Why:** Mastodon keeps
  every collection a listing omits until its `Remove`, sent only to the owner's reach, and a read is no evidence a grant
  ended (ID-9). **Revisit:** owners are seen deleting collections that hold local members.

### Follows, blocks, retractions and deliveries

- Misskey with several silent recipients of one status on one server: only the first copy Misskey processes sets the
  note's audience, so the others there cannot see it. Supported: one silent recipient per Misskey server. **Why:**
  Misskey keeps a note's first `Create`; a combined copy would name the recipients to each other, and per-recipient
  object ids would split the status. **Revisit:** Misskey honours a later copy, or a peer needs it.
- A delivery whose completion was lost is POSTed again after its lease (at-least-once); a Mastodon server that processes
  a repeated `Follow` after the `Undo` behind it follows again while Kopje ended the follow. **Why:** receivers
  deduplicate by activity id, exactly-once needs the receiver, and Mastodon repeats lost deliveries the same way.
  **Revisit:** a receiver is seen to apply a repeat.
- A lease taken just before maintenance and not completed counts one attempt when it expires. **Why:** bounded by one
  attempt per lease; maintenance itself claims nothing (RES-5). **Revisit:** maintenance windows become frequent.
- A retraction staged over several batches (a job's Undo of a boost, a status's `Delete`, a forward) misses a follow
  made after its staging began, and a delivery row moved to a personal inbox behind the walk's cursor. **Why:** each
  source is read once from its own cursor (RES-6). **Revisit:** such follows or moves are seen to lose a retraction.
- A boost again after an unboost may reach a Mastodon server before the earlier boost's `Undo`, which then removes the
  new boost there. **Why:** Mastodon's own workers race the same way; the unreblog asks for the job's round at once.
  **Revisit:** receivers are seen to lose boosts this way.
- Activities signed by someone other than their actor (forwarded, with LD signatures) are refused, but for a `Delete` of
  a status or a stamp its actor proved (ID-1). **Why:** ID-1; replies that arrive only by forwarding and relayed
  deliveries are missed. **Revisit:** relays or forwarded replies must be supported.
- An untyped `Undo` of a pair-shaped id (`/follows/<a>/<b>`) that matches nothing is not recorded as retracted, so a
  `Block` with that id arriving after it applies. **Why:** such an id names every generation of a Misskey follow;
  Misskey's Block ids are `/blocks/<id>`. **Revisit:** a server is seen to send pair-shaped Block ids.
- A typed `Undo` whose undone id has no live retraction (never received, expired after `RETRACTION_TTL_MS`, or not
  recorded under ID-7's exceptions), delivered after a newer `Follow` or `Block` of the pair, ends the newer one.
  **Why:** Mastodon's `Undo` matches by the account pair and keeps no tombstone (`undo.rb`); matching by id left id-less
  edges, such as converted ones, after their follower's real `Undo`. An id with a live retraction still refuses its
  `Undo`, and only the sender's own edge ends. **Revisit:** a sender is seen to send such an `Undo`.
- An id-less `Reject` of a follow request stored without an id stays after the follower's typed `Undo` of that request
  (but for a Misskey pair id, which cancels every answer of the pair). **Why:** the edge is gone before the `Reject` is
  recorded, so nothing ties the two; Mastodon's `Undo` of a pair with no follow ends no answer either; the `Reject`
  grants nothing. **Revisit:** a sender acts on such a `Reject` other than as a refused follow.
- A typed `Undo` ending an edge whose stored id is past `ACTIVITY_ID_LIMIT` raw bytes never copies that id from the
  stored row into a retraction; the id the `Undo` names is recorded under the usual rule (none for a Follow's Misskey
  pair id), so the stored id is recorded only when the `Undo` names it. The sender's `Follow` or `Block` sent again
  under the stored id is refused: the inbox parser takes it as unsupported, and the Store's own check answers
  `id-past-bound` (ID-7). **Why:** an edge's id is read for this only within the stored bound; RES-3 ("a stored Follow
  or Block id") says who holds a longer one. **Revisit:** such an id is seen.
- A local block of a remote actor at its retraction cap does not record the ended Follow as retracted, so after an
  unblock a redelivery of it is accepted as new. **Why:** the block must apply whatever the actor did to its own cap;
  while it lasts its Follows are refused (VIS-13). **Revisit:** redelivered Follows are seen after unblocks.
- Notifications written before a block, mute or domain block are hidden while it lasts, not deleted as in Mastodon, so
  they show again after it; the `follow` and `follow_request` notifications of a follow the block ends are deleted.
  **Why:** one read-time rule hides them (VIS-13 to VIS-15); deleting them would be unbounded work in the request.
  **Revisit:** a user expects them gone after an unblock.
- Deliveries queued before a block or domain block, retries included, are still sent as queued, to the blocked account's
  inboxes too. **Why:** Mastodon does not rewrite queued deliveries either; a re-check at claim cannot tell whom a
  shared inbox serves (VIS-13, VIS-15). **Revisit:** deliveries keep their recipients.
- A follow answer whose delivery was confirmed before the follower's new `Follow` or `Undo` committed is still POSTed,
  once per lane, and a server matching answers by account pair may apply it to the new request (NET-2); Misskey
  2026.10.0 retries an `Accept` that finds no request, so a locked account's pending renewal may be accepted there. A
  `Reject` of a `Follow` refused because the target blocks the follower cancels nothing. **Why:** a server's processing
  of a POSTed answer cannot be observed; `kopje.delivery.stale_follow_answer` with `sent_in_flight` logs a possible
  overlap. Recovery: follow again. **Revisit:** a server offers answer correlation, or a disagreement is seen.
- A block and unblock racing a new remote `Follow`: one that arrives after the unblock but before the follower's server
  processed the `Block` is accepted, and the `Block` there drops the pending request, so Kopje keeps a follower whose
  server does not follow (VIS-13). **Why:** a Mastodon sender behaves the same (independent block and unblock
  deliveries). Recovery: follow again. **Revisit:** such a disagreement is seen.
- A remote `Follow` that arrives after a newer one of the same follower is taken as the next generation, so the older
  one's `Undo` ends the follow at Kopje while the follower's server holds the newer (ID-7). **Why:** the generations'
  order cannot be told from their ids, and Mastodon takes the older `Follow` the same way (`follow.rb`). Recovery:
  follow again. **Revisit:** a server orders its `Follow`s.
- A Mastodon server matches a typed `Undo` of a `Follow` or `Block` by account pair, so an earlier `Undo` processed
  after the newer activity ends it there, and a newer one processed early ends the earlier and lets the newer apply, and
  the sides disagree (VIS-13). **Why:** Kopje sends in order but cannot order the receiver's jobs, and a Mastodon sender
  races alike. Recovery: follow, block or undo again. **Revisit:** Mastodon matches the `Undo` by its id.
- A kept `Reject`: a `Reject` of a generation Kopje no longer holds stays queued when a later `Follow` of the pair
  arrives, so a server matching by account pair may end the new follow while Kopje holds it (NET-2); a held `Reject`
  (VIS-30) behaves alike (`test/reject-replays.test.ts`). **Why:** Mastodon parity (its removal or block `Reject` is a
  job nothing cancels); cancelling it would strand the ended generation when the late `Follow` is older. Recovery:
  follow again. **Revisit:** a server offers answer correlation, or a disagreement is seen.
- A refused refollow: a remote account that blocks a local one and follows it drops the follow on its server when
  Mastodon refollows (`RefollowWorker` sends no `Undo`) and refuses the new `Follow`, so Kopje keeps a follower whose
  server no longer follows. **Why:** Kopje cannot learn of a silently dropped follow; a Mastodon receiver keeps it too.
  Recovery: remove the follower. **Revisit:** the follower's server sends an `Undo` for a refused refollow.
- A remote `Follow` that arrives while its account is suspended or under a `suspend` block is ignored without an answer,
  so its server keeps it pending, where a late earlier answer may apply by the pair (VIS-30). An `Accept` of a local
  follow arriving while the followed account is unavailable is ignored too, leaving the local follow pending. **Why:**
  Mastodon parity (`process_collection_service.rb`); an unavailable actor's activity applies only where it removes
  state. Recovery: follow again. **Revisit:** such requests or disagreements are seen.
- A remote status's `Update` that arrives before its `Create` more than 24 hours after publication is dropped, so the
  `Create` stores the earlier version until the next edit (ID-7). **Why:** a Mastodon receiver does the same
  (`update.rb`'s `object_too_old?`). **Revisit:** such a disagreement is seen.
- A `Delete` or `Undo` is recorded for 30 days (ID-7), so a `Create`, `Like` or `Announce` of its object replayed later
  is accepted again, where Mastodon's `Tombstone` never expires (docs/mastodon-deviations.md). **Why:** permanent
  retractions would grow without bound; senders' retries end within days. **Revisit:** a server replays old objects
  after 30 days.
- An actor at its retraction cap (ID-7): its `Delete` of an object Kopje does not hold is not recorded, so a later
  `Create` of it is stored; a member's `Delete` of a feature authorization at the cap that names no pending item, or
  that revokes an item, is not recorded, so a cached authorization may be accepted again; one naming a pending item with
  an earlier deletion recorded ends that item revoked. **Why:** the cap bounds what one actor makes the Store keep; a
  `Delete` of a stored status at the cap answers 503 and is redelivered. **Revisit:** an actor is seen reaching the cap.
- After a remote status is deleted, a still-queued `Like` of it is sent, and no `Undo(Like)` follows the removal; an
  unfavourite sends its `Undo(Like)` only while the favourite and status rows remain. **Why:** Mastodon does the same,
  and the author's server has deleted the status. **Revisit:** a server keeps such favourites.
- A held `Follow`, `Accept` or `Reject` (VIS-30) goes out only at its next check after its recipient is available again,
  about 5 to 10 minutes on an unloaded queue (an estimate, not a bound); one dropped before `0088_handshake_replays` or
  `0092_reject_replays` is not sent. **Why:** Kopje sends nothing to an unavailable recipient and owes only a follow's
  handshake and a pair's newest `Reject`. Recovery: follow again. **Revisit:** a hold waits long after its recipient is
  available.
- Past `HELD_REJECTS_PER_ACCOUNT` held `Reject`s, a local account's further refused `Reject`s of new pairs are dropped
  and logged (`kopje.delivery.reject_hold_capped`), the owner's own included. **Why:** storage and recheck load bound
  the table (docs/visibility.md, "Held handshakes"). **Revisit:** the log line is seen.
- A pair keeps only its newest held `Reject`; a newer `Reject` delivered while an older one is held leaves both to be
  sent. **Why:** a receiver applies a `Reject` by its pair when its id names nothing it holds, so the newest is enough
  and a second is harmless. **Revisit:** a peer treats a second `Reject` otherwise.
- A held `Reject` whose stored `Follow` id or actor uri is not valid UTF-8 (only an import stores one) is never sent;
  its item parks (`kopje.jobs.reject_replay.invalid_identity`). **Why:** hashing or signing a decoded identity would
  name another `Follow`; the operator repairs it and runs `kopje-admin jobs retry`. **Revisit:** the log line is seen.
- After an unlock, a request from an unavailable or blocked requester, or one whose domain the account blocks, stays
  pending. **Why:** accepting it would make a follower R1 or R21 refuses; the account can still reject it. **Revisit:**
  Mastodon's handling of such requests is matched.
- A remote account stored by an earlier release keeps the `locked`, `discoverable` and `indexable` it was read with
  until its actor document is stored again (a fetch, its `Update(Person)`, or a status fetched once its document is
  `ACCOUNT_STALE_MS` old); a stale `indexable` keeps its statuses out of a search with `account_id`, the safe side.
  **Why:** re-reading `accounts.raw` in a migration needs SQLite's JSON parsing shown to match `JSON.parse` within the
  upgrade budget. **Revisit:** such a backfill fits the upgrade budget.
- Which new emoji a reaction may name is decided by workerd's ICU (`\p{RGI_Emoji}`). **Why:** stored names are
  unaffected, and every name of Mastodon's emoji map passes. **Revisit:** the runtime's ICU lags Mastodon's map.

### Logs, sanitizing and backups

- With Workers invocation logs turned on (off as shipped, `docs/observability.md`), entries record request headers
  verbatim but a few the platform masks, so a streaming subprotocol token (VIS-26) and paths such as
  `/media/<token>/<file>` are readable for 7 days by every member and API token with Workers Observability access, a
  wider audience than VIS-1's; copies outlive retention. **Why:** taken only by an operator who opts in, trusting every
  such principal (members and API tokens with Workers Observability or broader permission) with users' tokens and media
  capabilities; account membership or holding the Worker's secrets is not enough (DATA-5). **Revisit:** Cloudflare
  offers header and path redaction.
- With Workers traces turned on (off as shipped), spans record every SQL statement's text (the admin SQL route's queries
  verbatim), R2 keys (media capability tokens), Web Push endpoint URLs (capabilities, RFC 8030 section 8) and outbound
  URLs, readable alike for 7 days. **Why:** taken only by an operator who opts in, trusting every such principal with
  that data, on the same condition (DATA-5). **Revisit:** Cloudflare offers span attribute redaction.
- Fedify's own fetch-failure logs include response headers, silent only because logtape is unconfigured. **Why:** Kopje
  configures no logtape sink (DATA-5), and a sink without redaction must not be added. **Revisit:** Kopje configures
  logtape.
- Remote HTML is sanitized by sanitize-html, whose htmlparser2 is a tokenizer, not an HTML5 tree builder. **Why:** it
  emits only allowlisted tags with quoted, escaped attributes and escapes all other text; the parse5-checked vector
  suites pass. **Revisit:** a vector fails, or a maintained tree-based sanitizer fits the budget.
- Backup media copies are never pruned, so an original deleted from R2 stays in the bucket, as do copies from abandoned
  attempts; served `files/` variants are not backed up. **Why:** copies are reused across backups and the kept indexes
  refer to them; variants are rebuilt from originals (MEDIA-2). **Revisit:** a restore tool re-encodes variants, or
  backups track deletions.
- The backup's S3 credentials can delete backups under `backups/` (not `media/`). **Why:** retention needs delete;
  versioning or object lock on the bucket is the documented protection. **Revisit:** the job can work with put-only
  credentials.

## How to use

- **PRs** list the invariant IDs they touch, and the status changes they make to this file.
- **Reviews:** the security lens of a Codex or human review checks the IDs listed for the change type above, plus
  anything this model is missing.
- **Tests** name the invariant in the test name or a comment where practical (for example `// VIS-4`), so `grep -rn
  'VIS-4' packages/kopje/test` shows its coverage.

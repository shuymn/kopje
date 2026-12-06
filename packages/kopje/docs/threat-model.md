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

`test-node/threat-model.test.ts` holds the document to this contract:

- `_..._` emphasis is reserved for a status (`_Enforced (main)_`, `_Planned (topic)_`, `_Retired_`, each optionally
  followed by `:` or `.`) and for Gap notes; every invariant has a status, and no text names a branch.
- A status runs from its mark to the next status mark of the same invariant. Every _Enforced (main)_ part cites at
  least one file that exists: a path in a code span, relative to `packages/kopje` (from the repository root when it
  starts with `packages/` or `/`), a bare configuration file of the package (`wrangler.jsonc`, `package.json`,
  `vitest.config.ts`), or a migration by name (`0011_scheduled_statuses`). A part kept by configuration alone cites
  that file.
- Test names follow their file in parentheses: `test/a.test.ts` ("name", "other name"). Each name is a contiguous part
  of one title the file declares (the literal first argument of `it`, `test` or `describe`, after any `.each(...)` or
  other chain), so a name may shorten a title but never joins two. `…` stands for text a parameter or interpolation
  supplies: the parts around it appear in that order within one title. A name that is empty or only `…` is refused.
- In the entry-point table, each status is `main: <paths>` with at least one path, or exactly `Planned (topic)`.

Planned topics: the KV sweep (expired signed-fetch cache rows: NET-4, RES-4) and restore (DATA-8).

## Deployment assumptions

- One operator, one Cloudflare account and domain, up to about 10 local accounts (which does not bound remote traffic,
  RES-6).
- One Worker does HTTP, Access and signature verification, fetching, sanitizing, delivery and the Queue. One SQLite
  Durable Object, the Store, holds all state; each operation runs in `transactionSync` with no external I/O.
- A request, a Queue batch and a Store invocation (a call or an alarm) may each use up to 60 s of CPU: the shipped
  configs set `limits.cpu_ms` to 60,000, twice the platform's default, so that each step of the Store's upgrade fits
  in one invocation (`test-node/wrangler-configs.test.ts`). Before a release that adds migrations is tagged, each
  step of its upgrade is timed on the Migration bench, on a benchmark Store at its full size and at a tenth of it;
  when a trigger in `RELEASING.md` holds, each step also runs on Cloudflare at a tenth of the size, and must stay
  under a threshold that assumes its cost grows at most forty times to the full size. A step that grows faster than
  measured, a Store larger or shaped differently, or rows in tables the benchmark leaves empty are not covered, so a
  step past the limit on an operator's Store is not excluded. Cloudflare lists the cron's CPU limit apart, at 30 s,
  and the backup is sized to that (OPS-5). The bounds below are stated in rows, bytes, calls and turns and do not
  grow with the limit; what it sets is how long one Store call within them may hold the Store before the platform
  stops it (A11).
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
  answers 401. A signature that does not cover the request does not verify: a draft-cavage signature covers
  `(request-target)`, `date`, and `digest` when there is a body (Fedify's check); an RFC 9421 signature covers
  `@method`, `@target-uri`, and `content-digest` unless the method is GET or HEAD, each without parameters (Mastodon
  4.7), besides Fedify's `keyid` and `created`. Of at most three RFC 9421 signatures, the first that verifies is the one
  checked (`verifyHttpSignature`; Mastodon refuses more than one, `docs/mastodon-deviations.md`). A covered digest is
  compared with the body. The rollback drain (`verifySpooledRequest`, OPS-9) holds to the same rule. An activity
  carrying a Linked Data signature is read only where nothing Kopje reads from it has another meaning in Mastodon's
  reading (its compaction under `full_context`, patched back), and only in the shapes Mastodon and Fedify write
  (`senderShaped`, the primary guard, checked before any context is read); any other is ignored before the gate, on the
  inbox, its replay and the rollback drain alike, and logged once as `kopje.inbox.refused` with reason `ld-context` and
  nothing of the body (DATA-5). The rules, their second layer and the names read as the compaction writes them: the
  header of `src/federation/ld-signed-body.ts`. The JSON-LD expansion and compaction they run before any signature is
  verified stay within Mastodon's 1,000 values and 32 contexts (`PROOF_CONTEXT_LIMIT`, RES-6); a body past them is read
  as named. This keeps meanings and does not make the readings equal: no difference lets Kopje grant an access
  Mastodon's reading would not (a follow, a status's audience, a lifted block, a quote's approval); those that keep one
  Mastodon's reading would withdraw, and every other, are listed in `docs/mastodon-deviations.md` ("Reading inbound
  activities"). A retraction (`RETRACTIONS`) is read as the compaction writes it only where Kopje shows the compaction
  succeeds (`referencesAsIris`, `patchedAsMastodon`); a member Kopje reads (`id`, `type`, `actor`, `object`) that it
  cannot read as Mastodon does refuses the activity. An applied `Undo` ends only what an unsigned one would (ID-6): what
  its signer did or holds, or its own block. The owner is the actor whose document lists the key, by id and key
  material, and the key names no other owner. An actor's keys are the RSA or Ed25519 keys its document embeds among the
  first `MAX_PUBLIC_KEYS` entries of `publicKey` and of `assertionMethod` (FEP-521a `Multikey`), each with an id on its
  origin (`ownKeys`); a key referenced from `assertionMethod` is not fetched. Fedify parses only `actorProjection`'s
  view of an actor or key document (`src/federation/remote-actor.ts`), also for the documents it loads while verifying a
  signature, live, on replay and in the rollback drain (`actorViewLoader`); leaving members out never adds a key or
  changes the id. An RFC 9421 signature verifies with an RSA or Ed25519 key; a draft-cavage signature only with an RSA
  key, any other answered 401. A stored key (`remote_keys`, per key id with its owner) is trusted for 24 hours after its
  document was fetched; after that, or when its signature fails, key and document are fetched anew, bypassing the
  document cache. The one exception is an actor's own `Delete` when its key and actor document both answer 404 or 410:
  it is verified with its stored key at any age; another account's stale key, gone too, is refused (401) and not taken
  for a relay. A live actor is never deleted with a key its current document does not list (401), and a transient
  failure answers 503. _Enforced (main):_ `receiveInbound`, `verifyHttpSignature` and `verifySpooledRequest` in
  `src/federation/inbound.ts`; `test/inbox.test.ts` ("ID-1: an inbound activity acts only for its signer", "refuses a
  draft-cavage signature without", "refuses an RFC 9421 signature without", "accepts RFC 9421 signatures as Mastodon 4.7
  and Fedify make them", "RFC 9421 signature leaves out a required component", "holds the rollback drain's check of a
  spooled request to the same rule"), `test-node/fedify-usage.test.ts` ("reads Signature-Input with the one
  structured-field-values Fedify resolves"), `test/inbox-regressions.test.ts` ("stored keys, rotation and ownership",
  "refuses a gone actor's Delete signed with another account's stale stored key"); `ownKeys`, `actorProjection` and
  `actorViewLoader` in `src/federation/remote-actor.ts`; `test/remote-actor-images.test.ts` ("verifies a signature by an
  actor whose icon is not an Image", "verifies a key Fedify fetches itself, by an actor whose icon is not an Image",
  "verifies a signature by an actor whose … is unreadable, its key at the actor's URL", "verifies a key document served
  at the key's URL"), `test/remote-actor-view.test.ts` ("hands Fedify only the inventory"),
  `test/remote-actor-url.test.ts` ("verifies such an actor's signature by its key alone, and applies only its own
  document"), `test/inbox-key-forms.test.ts` ("a draft-cavage signature naming a key that is not RSA", "the keys of an
  actor's document", "the keys read per actor", "a document whose context gives publicKey another meaning", "RFC 9421
  signatures by an Ed25519 key", "a key replaced under the same id", "a draft-cavage signature naming an Ed25519 key
  Kopje serves"), `test/remote-actor-view.test.ts` ("reads the members as spelled", "reads a standalone legacy key as
  Mastodon admits it"), `test/inbox.test.ts` ("hands on through the rollback drain's check an Ed25519 RFC 9421 request",
  "answers the rollback drain's check of a draft-cavage request naming a key that is not RSA as unverified"),
  `test/cutover-rollback.test.ts` ("sets aside a draft-cavage request naming a key that is not RSA", "does not hand on
  an LD-signed activity Kopje's inbox ignores"), `test/inbox-signed-forms.test.ts` ("ignores an LD-signed activity whose
  context rebases its IRIs", "ignores an LD-signed activity that aliases a keyword or a member beside the literal one",
  "a spooled LD-signed activity outside the vocabulary is ignored on replay", "reads an LD-signed activity in a real
  sender's vocabulary", "rule (5): an LD-signed activity outside what real senders write is ignored", "#1717: LD-signed
  retractions in the forms Mastodon compacts", "bounds the values of Mastodon's compaction of each captured
  retraction"), `test/ld-written-values.test.ts` ("are at most the bound mastodonCompacts takes, for any body jsonld.js
  compacts"), `test/ld-signed-vocabulary.test.ts` ("the vocabulary is jsonld.js's processing", "the allowed context URLs
  are the preloaded ones", "FEDIFY_CONTEXT_TERMS is every inline definition @fedify/vocab writes, by name", "every
  inline definition Mastodon 3.5 to 4.3 writes is one rule (5) admits"), `test/ld-signed-proof-shapes.test.ts` ("… reads
  as received no body Mastodon compacts, and as named none whose proof it keeps but those listed", "… refuses each but a
  proof as Fedify writes one, and reads more than Mastodon nowhere", "… reads as received no body Mastodon compacts, and
  refuses each whose job raises") . A stored key list and inboxes are replaced only by a document fetched after the last
  one stored; the profile, handle and `movedTo` also by the actor's own `Update(Person)` embedding its document
  (`readEmbeddedActor`, `upsertEmbeddedActor`), which never writes keys, inboxes or a key's freshness, so a key's trust
  still runs from the last fetched document. Every store of a remote actor's document issues a new
  `accounts.document_revision`, and every writer that fetches a whole document reads the revision before the fetch and
  stores only while it still holds, compared in the storing transaction; no response cached before the read is stored
  under it (`afterRevisionRead` in `src/federation/federation.ts`). A superseded document stores nothing: an
  `Update(Person)` or a `Move` target answers 503, search and the author refresh use the stored row. Writers that store
  an author only while no row of it exists keep that absence check in the same transaction instead, and issue a revision
  too. The same fence guards deletion: a stored remote actor whose own URI answers 410, with no redirect (ID-2), to one
  of those fetches is deleted as by its `Delete` (ID-7) only while the revision read before that fetch holds; a 404, a
  redirected 410, a 410 fetched before another store committed or with no revision read, and a 410 for a local or
  never-stored actor delete nothing. A key-gone signature by the actor's own stored key fetches the document, so its 410
  deletes too, answered 202. _Enforced (main):_ `upsertRemoteActor`, `applyRefresh`, `receive`, `inboxGate` and
  `actorGone` in `src/domain/inbox.ts`, `quoteWork` in `src/domain/quotes.ts`, `resolveSearch` in
  `src/domain/remote-statuses.ts`, `src/federation/resolve.ts`, `src/federation/actor-gone.ts`, `refetchDocument` in
  `src/federation/collections.ts`, `completeDocumentRefresh` in `src/domain/remote-collections.ts`, `readMoved` in
  `src/federation/collections.ts` and `completeCollectionRead` in `src/domain/remote-collections.ts`, `walkTurn` in
  `src/federation/replies.ts`, `upsertEmbeddedActor` in `src/domain/remote-actors.ts`, `readEmbeddedActor` in
  `src/federation/remote-actor.ts`; `test/inbox-actor-revision.test.ts`, `test/inbox-actor-update.test.ts`,
  `test/inbox-gone.test.ts`, `test/quotes.test.ts` ("keeps a Move committed during a stale-author stage’s fetch"),
  `test/remote-collections.test.ts` ("the document part of a refresh (D9)"), `test/collection-move-fetch.test.ts` ("the
  move part's fences"), `test/reply-walk-rounds.test.ts` ("a walk's author whose URI answers 410"). A second exception:
  a `Delete` another server relays, signed with its own key (Mastodon forwards an author's status `Delete` and a quoted
  author's stamp revocation). Its signer must own its key; the `Delete` applies as its `actor`'s only with that actor's
  own proof, an RsaSignature2017 Linked Data Signature or an FEP-8b32 proof, which Fedify verifies in the Worker before
  the Store is called, against a key the actor's current document embeds (within `MAX_PUBLIC_KEYS` of each property),
  fetched anew in the request in the same `actorProjection` view, never from a cache. A proof is considered only on a
  body in one of the sender profiles (`PROFILES`); the profiles, the forwarded forms, the dual-signed Fedify form proven
  by its proof alone, and the checks before any verifier runs: the header of `src/federation/author-proof.ts`. In a
  profile the body's JSON-LD meaning is its literal JSON and contexts come only from Fedify's preloaded set. An
  `mldsa44-jcs-2024` proof is in no profile. The proven `Delete` has exactly the literal id, one actor (the author) and
  one object. Any other form is answered as a proof that does not verify: a relayed `Delete` from Misskey or from a
  Mastodon release whose context differs is dropped (202), and an author's own `Delete` in such a form applies but
  forwards nothing. A Mastodon signature's `expires` is judged at the time the request reached the inbox (its spool time
  on replay, OPS-1). Applied, it reaches one handler, which decides again in the Store's transaction what it may act on:
  never an actor; a stored status only with the proof, only a public or unlisted original (never a boost) whose author
  is the actor and whose uri has the actor's origin, then exactly as the actor's own `Delete` of it (VIS-3, its forward
  included); a feature authorization (the `mastodonFeature` profile) only with the proof, as the member's own `Delete`
  of it (ID-6); anything else of the actor's origin as at most a stamp. A relay without a proof changes no status and
  only makes Kopje verify the actor's accepted quote naming the stamp again. A proof that does not verify, or whose
  author's document is gone or unusable, is answered 202, changes nothing and is logged, as Mastodon drops a relay whose
  signature does not verify; any other relay by a signer that owns its key is answered 202, applies nothing and is
  logged; a signer that does not own its key is answered 401. Fedify 2.4.5 refuses `@graph`, `@included` and `@reverse`
  before and after compacting a signed document and verifies the compacted form, the Linked Data Signature bypass
  Mastodon fixed in 4.5.10 (GHSA-53m7-2wrh-q839). _Enforced (main):_ `relayed` in `src/federation/inbound.ts`,
  `src/federation/author-proof.ts`, `relayedDelete` in `src/domain/inbox.ts`; `test/relayed-delete.test.ts` ("a relayed
  Delete Fedify signs with both a proof and an LD signature") , `test/author-proof.test.ts` ("a Delete Fedify signs with
  both a proof and an LD signature", "proves a Delete by an actor whose icon is a Document, in both proof forms",
  "refuses a proof by a key the actor does not embed") , `test/quotes.test.ts` ("relayed revocations (ID-1’s
  exception)", "applies a stamp's Delete as a Mastodon forwards it", "drops a forwarded stamp Delete whose proof does
  not hold", "judges a forwarded stamp Delete's expires at its spool time") , `test/forward-delete.test.ts` ("a stamp's
  Delete forwarded by a Mastodon revokes the local quote and forwards the body as received"), `test/inbox.test.ts`
  ("records no retraction for input that fails ID-1", "judges a relayed author proof's expires against the spool time").
  Kopje's own stamp `Delete`s (VIS-28) and its `Delete`s of public or unlisted statuses (VIS-3) carry an
  RsaSignature2017 signature by the author's `#main-key`. A remote author's own `Delete` of a status local accounts
  boosted or quoted is forwarded (VIS-3) only once that proof verifies the same way; otherwise it applies as its actor's
  and forwards nothing (`test/forward-delete.test.ts` ("an invalid proof deletes and forwards nothing", "an expired
  proof deletes and forwards nothing", "an FEP-8b32 proof forwards too", "a Mastodon 4.7 signature with expires
  forwards", "the author's own Delete Fedify signs with both a proof and an LD signature") ). See
  `src/federation/ld-sign.ts`, `test/quote-requests.test.ts` and the fedify-usage lint rule
  (`packages/kopje/lint/fedify-usage.js`).
- **ID-2: a fetched document is trusted only for its own origin.** The identity of a fetched object is its parsed `id`
  after JSON-LD processing, and it must have the origin of the final response URL. The loader's literal `id` check is a
  pre-filter. Cross-origin redirects are refused. An actor's `id` is checked on the view of its document Fedify parses
  (`actorProjection`, ID-1), which keeps the document's own `id` as written, or holds none. _Enforced (main):_
  `src/federation/loader.ts`; `test/remote-identity.test.ts`, `test/loader.test.ts`. A search resolution's alternate
  (NET-4) may be on another origin than the page, as Mastodon's `FetchResourceService` allows; its request follows no
  redirect, and its document is taken only when its `id` is both the href and the URL requested. _Enforced (main):_
  `fetchAlternate` in `src/federation/resolve.ts`; `test/resolve-alternate.test.ts` ("takes an alternate on another
  origin whose id is the href, and none whose id is not", "makes no second hop: an alternate answering HTML that names
  its own alternate resolves nothing"). The probe's own document is held to the same check
  (`fetch_resource_service.rb:54-59`): one whose `id` is not both the URL searched and the URL that answered is taken
  only as its `id` answers a fetch of it, so no other URL of a status's origin updates that status (ID-7). _Enforced
  (main):_ `ownDocument` in `src/federation/resolve.ts`; `test/search-refetch.test.ts` ("updates nothing from another
  URL of the origin whose document names a stored status's id", "updates nothing from a document its id redirects to"),
  `test/interaction.test.ts` ("updates nothing from another URL naming a stored status's id"). A replies walk takes a
  collection's items as ids only, an embedded object never as a status, and fetches a collection or page only on its
  status's origin (Mastodon's `non_matching_uri_hosts?`); it stores only replies its stored rows link to its root,
  judging a stored status by its stored parent, never by a fetched one. _Enforced (main):_ `src/domain/reply-walks.ts`,
  `src/federation/replies.ts`; `test/reply-walk-rounds.test.ts` ("takes only the ids of embedded items", "fetches no
  collection or page of another origin", "stores no self-parent, no two-node cycle", "judges a stored status by its
  stored row", "leaves a stored cycle invalid").
- **ID-3: remote input never changes local actors or local objects.** No inbound activity updates, deletes, moves or
  attributes anything to a local account or local status. _Enforced (main)_ for actors and relationships:
  `upsertRemoteActor` and `localAccount` in `src/domain/inbox.ts`; `test/inbox.test.ts` ("a local actor URI is never
  written", "an actor updates only itself"). An actor document on the instance's origin, the instance actor's included,
  is never stored as a remote account, even when another server's WebFinger names it, and search resolution fetches
  nothing for an address or URL on the instance's domain (`upsertRemoteActor`, `resolutionTarget` in
  `src/domain/remote-statuses.ts`); `test/instance-actor-handle.test.ts`. _Enforced (main)_ for statuses, favourites and
  boosts: a remote object must have its actor's origin and name no other author, and only its stored author updates or
  deletes it, except that a 404 at a remote original's own URI to a pin sync's or a replies walk's fetch (ID-2) removes
  it, as Mastodon's `fetch_status` does; so a local status is never created, updated or deleted from outside
  (`storeRemoteStatus` and `updateRemoteStatus` in `src/domain/remote-statuses.ts`, `deleteObject` in
  `src/domain/inbox.ts`, `removeGone` in `src/domain/remote-removal.ts`, which skips a local author's row);
  `test/inbox-statuses.test.ts` ("nobody remote updates a local one (ID-3)", "nothing of anyone else’s (ID-6, ID-3)"). A
  status matched by an object's `atomUri` (as Mastodon's `Create`, `Update`, `Delete` and `Undo` match one) keeps the
  rule: a `Create` or an `Update` whose `atomUri` names another author's status, a local one included, is refused, and a
  `Delete` or an `Undo` takes the actor's own status or boost by the object's id, else by its `atomUri`, and only then
  finds another author's status under the id, which it refuses (`namedStatus` in `src/domain/inbox.ts`);
  `test/inbox-atom-uri.test.ts`.
- **ID-4: `Move` requires the alias.** A `Move` is honoured only if the freshly fetched target lists the source in
  `alsoKnownAs`. _Enforced (main):_ `prepare` in `src/federation/inbound.ts`, `move` in `src/domain/inbox.ts`;
  `test/inbox.test.ts` ("ignores a Move whose target does not list the actor"). The stored move
  (`accounts.moved_to_account_id`) is the source's own claim, as in Mastodon, and changes only its display, whether it
  may be followed (R21 in `docs/visibility.md`), suggested (R39), listed by account search other than by its exact
  address (R14) or by the profile directory (R12), and whether its posts appear in a link timeline (R8), each counting a
  move as `movedTargetShownSql` and `movedRowSql` in `src/domain/audience.ts` do. An actor document's `movedTo`
  (`namedMove` in `src/domain/collection-requests.ts`) may name any stored account or one the account's collection sync
  fetches one hop and stores; `accounts.move_pending` holds the account, and a follow of it answers 503, while that
  fetch is due. A verified `Move` sets it and ends a pending one. Followers move only on a verified `Move` whose target
  has neither moved nor a pending move, checked at admission and before each batch (`moveTargetHeldSql` in
  `src/domain/audience.ts`), each judged by R21 (`upsertRemoteActor` in `src/domain/remote-actors.ts` and `move` in
  `src/domain/inbox.ts`; `test/inbox.test.ts` ("account moves")). Setting it issues a new revision of the source (ID-1),
  so a document of the source fetched before the `Move` committed never clears it, a stale-author refresh included; a
  target stored after its revision was read answers 503, having written nothing (`test/inbox-actor-revision.test.ts`).
  Resolving the document's own destination issues no revision: the stored document already names it
  (`test/collection-move-fetch.test.ts`).
- **ID-5: local documents come from stored data only.** Actor ids derive from the domain fixed at setup and the stored
  username's exact spelling; public keys come from `local_accounts.pubkey`. Another spelling or host answers 404 and has
  no key pair. An actor's `webfinger` handle names the host of the actor id its document declares, on the actor endpoint
  and in a profile `Update`. The instance actor is served at `/actor` only, and WebFinger answers it for that URI and
  for its handle, `acct:<domain>@<domain>` with the domain exactly as the username (`isInstanceHandle`); it has no
  `accounts` row, so it is no account to lookup, search, mentions or the public pages. No local username is the domain
  in any case (`localUsernameIsDomain` in `src/platform/identity-bounds.ts`): the cutover's conversion and verification,
  the import verification and the domain's configuration refuse one, and invitations and `/setup` take only
  `LOCAL_USERNAME`, which has no `.`. A Store that already holds one answers WebFinger for that handle with the account,
  and its instance actor only by URI. _Enforced (main):_ `src/federation/federation.ts`, `documentOf` in
  `src/domain/actor-update.ts`; `test/federation.test.ts` ("differently cased path", "another host, an unknown user, and
  the request host", "by its handle, the domain at the domain", "no other handle at the domain", "never answers its
  handle for a local account whose username is the domain"), `test/signed-fetch.test.ts` ("no key pairs for a
  spelling"), `test/actor-update.test.ts` ("names the handle at its actor id's host"),
  `test/instance-actor-handle.test.ts` ("names no account in lookup, mentions or the public pages"),
  `test-node/cutover-safety.test.ts` ("a local username that is the instance domain"), `test/dump-import.test.ts` ("a
  local username that is the instance domain").
- **ID-6: each activity type has a fixed authorization rule** (Mastodon 4.5.11's table, pinned by one negative test per
  row). The activity `id`, when it has one, has the actor's origin before any idempotency key is reserved; only an `Add`
  or `Remove` may have none (Mastodon sends them so), held to the rules of one with an id and keyed by nature (ID-7).
  Only a `FeatureRequest` may name no actor (Mastodon 4.7.5 sends it so): its actor is then the one its signature's key
  id names, which ID-1 requires to own the key, on the inbox, on replay and in the rollback drain (`activityEnvelope`,
  `receiveInbound`, `verifySpooledRequest`; `test/federation-feature-requests.test.ts` ("takes Mastodon's actor-less
  FeatureRequest as its verified signer's"), `test/cutover-rollback.test.ts` ("hands on Mastodon's actor-less
  FeatureRequest as its signer's, and keeps one whose key another actor owns")). `Undo` requires the actor of the undone
  activity. An undone `Follow` or `Block` named by its type requires its `object` to be a single IRI of a local account,
  and ends the edge from the verified sender to that account whatever id the edge carries; an undone `Like` named by its
  type requires a single IRI and ends only the sender's favourite of that status; an undone `Announce` ends the sender's
  boost its id, or else its `atomUri`, names; an undone `Accept` turns a local account's accepted follow of the sender
  whose id its `object` names byte for byte back into a request, as Mastodon's `undo_accept` does but for a follower at
  its follow limit ([mastodon-deviations.md](mastodon-deviations.md)), ending the follower's list membership of the
  sender and endorsement of it; an undone activity without a type is sought by its id; any other typed one changes
  nothing, as does a malformed `object`, recording nothing. `Accept` and `Reject` require the target of the matching
  `Follow`; `Update` and `Delete` require the object's current author, and an update never changes the author. A
  same-origin but different actor is refused like a cross-origin one. _Enforced (main)_ for the id: `activityEnvelope`
  (`ID_LESS`) in `src/federation/inbound.ts` reads a missing or non-string id of an `Add` or `Remove` as none and
  refuses any other type without a string id; the origin checks skip only an id read as none;
  `test/remote-collections.test.ts` ("Mastodon's Add and Remove without an id"), `test/inbox-signed-forms.test.ts`
  ("reads Mastodon's Add and Remove, and FeatureRequest (no actor) only as its signer's, in both forms"),
  `test/cutover-rollback.test.ts` ("hands on an Add without an id, as Mastodon sends it"). _Enforced (main)_ for Follow,
  Accept, Reject, Undo, Block, Move and Update and Delete of actors: the table in `src/domain/inbox.ts`;
  `test/inbox.test.ts` ("ID-6: the authorization table"), `test/inbox-undo-target.test.ts` ("ID-6: an Undo ends what its
  undone activity's object names", "ID-6: another actor's Undo ends nothing of the pair it names"),
  `test/inbox-undo-accept.test.ts` ("ID-6: an Undo of an Accept turns the local account's follow back into a request").
  _Enforced (main)_ for Create, Update and Delete of statuses, Like and Announce (the rows of the same table): `Create`
  needs the actor's origin and no other `attributedTo`; `Update` and `Delete` the stored status's author (a refused
  `Delete` records no retraction); `Like` a local status the actor may see (VIS-1, which Mastodon does not check),
  spelled `Like`, `EmojiReact` or `EmojiReaction` (`LIKE_TYPES` in `src/federation/inbound.ts`); `Announce` an original
  that is public, unlisted or the actor's own (VIS-6); `Undo` of a `Like` or `Announce` only the actor's own;
  `test/inbox-undo-target.test.ts` ("ID-6: a typed Undo of a Like ends only the favourite of the status its object
  names"), `test/inbox-statuses.test.ts` ("ID-6: another actor of the same origin cannot update a status", "deletes the
  author’s status with its children, and nothing of anyone else’s (ID-6, ID-3)", "ID-6, ID-7: keeps an Undo that arrived
  before its Like", "ID-6, VIS-6: a boost of a private, direct or unfetchable object stores nothing"). _Enforced (main)_
  for the `Delete` of a quote's stamp (FEP-044f's `QuoteAuthorization`): only the quoted status's author revokes, and
  only the quotes of that author's statuses that name the stamp; the revocation is recorded for good under the stamp and
  that author (`quote_revocations`), another actor's `Delete` of the same URI revokes nothing, and a `Delete` that
  arrived before the quote wins (ID-7). A received quote is accepted only as a self-quote or by a stamp fetched from its
  own id that passes every check (the quoted author's, on that author's origin, naming exactly this quote of exactly
  that status); a local quoted status is never accepted from outside. A quoted Note embedded in a status is taken only
  when it is that status's author's own. `revokeStamp` and `verifyQuote` in `src/domain/quotes.ts`;
  `test/quotes.test.ts` ("is not taken from anyone but the quoted author", "leaves a quote pending when its stamp is …",
  "wins over a quote that arrives after it"). For locally authored quotes of remote statuses, `Accept`/`Reject` must
  come from the quoted author and name our request by its id, as a string or as an inlined `QuoteRequest`'s id (Mastodon
  4.7's `quote_request_from_object`); a `QuoteRequest` inlined under another id changes nothing, whatever its instrument
  and object. An `Accept`'s `result` must share their origin; `test/quote-authoring.test.ts` ("7: Accept and Reject are
  each one compare-and-set"). _Enforced (main)_ for `Flag`: the actor is the reporter, available and not covered by a
  domain block, and a domain block with `reject_reports` on its stored domain refuses it; the reported accounts are
  local ones named by exact actor id, or available stored remote ones only with a named status of theirs replying to a
  local account (Mastodon's `flag.rb:15-17`, R1); a named status is attached only when it is the reported account's
  original and passes R34 (`remoteReportableSql`), and a named collection only when it is the reported account's.
  Nothing is fetched. `fileRemoteReports` in `src/domain/reports.ts`; `test/inbox.test.ts` ("Flag: the actor is the
  reporter"), `test/inbox-flag.test.ts`. _Enforced (main)_ for FEP-7aa9 remote collections: an `Add` or `Remove` acts
  only on the actor's own collections (its `featuredCollections` or a stored remote collection of the actor's, on the
  actor's origin with `attributedTo` the actor, an item on its collection's origin and its authorization on its
  member's); an `Update` stores or changes a collection as an `Add` does; a `Delete` of a `FeatureAuthorization` is the
  member's alone, revokes the member's item only while it names the item's current authorization, and is kept as the
  member's retraction (ID-7) either way. A search with `resolve=true` stores a fetched `FeaturedCollection` only for the
  stored account it is attributed to, by the same rules. A sync's read applies its listing only when no such change
  committed after its round's claim (`collections_changed`), so an older listing never undoes a later one
  (`test/collection-sync.test.ts` ("applies no listing read before …, and reads the collections again", "applies a read
  claimed after the owner's change")). An item's revision is its member and listed authorization: an unchanged one
  changes nothing; a new item or changed revision is pending, unverified, and queued for a check. A check accepts it
  only when the fetch under its claim found the authorization served for the collection and the member and no other item
  of the member holds that authorization verified (only the member's server can have said so); one whose authorization
  the member retracted by its completion is revoked whatever the fetch found, since a Mastodon server serves a withdrawn
  authorization from its cache for up to 30 seconds (`feature_authorizations_controller.rb:12`;
  `test/remote-featured-collections.test.ts` ("revokes an item whose authorization its member deleted before the owner
  listed it, though still served", "keeps revoked an item whose owner lists its deleted authorization again, though
  still served")); a 4xx other than 401, 408 and 429 rejects it (`test/remote-featured-collections.test.ts` ("rejects on
  a 4xx other than 401, 408 and 429, and retries those and a 5xx")), a transient failure retries, and any other outcome
  leaves it pending and unqueued. A completion applies only to a pending item under the token its claim set, so another
  owner's item listing the same authorization never prevents acceptance and a late completion changes nothing. A
  rejected or revoked item is deleted 24 hours after its last change; a later listing of it is a new item
  (`src/domain/remote-featured-collections.ts`, `src/domain/collection-checks.ts`); `test/inbox-collections.test.ts`,
  `test/collection-sync.test.ts` ("refuses a collection of another host or another owner, and cuts a long name and
  description"), `test/remote-featured-collections.test.ts` ("leaves pending, without an error, a match whose
  authorization the member holds in another row", "accepts only an authorization naming the item's member as its target,
  on that member's server", "claims no restored revoked row back to accepted while its member's server serves the
  authorization"), `test/feature-lifecycle.test.ts` ("agrees with the policy after every step, and accepts a served
  candidate once settled", "accepts O's item whose authorization X's item lists first", "changes nothing at a delayed
  Delete of A after O's change to B", "revokes at the check of A listed again after A's Delete revoked O's item") ,
  `test/remote-collections-api.test.ts` ("stores nothing for a collection whose owner Kopje does not store, or that its
  owner does not attribute"). A change to these rules changes `test/feature-model.ts` with it. _Enforced (main)_ for a
  remote member of a local collection: its item is added pending and its `FeatureRequest` names the item's request
  (`activity_uri`). An `Accept` or `Reject` applies only from the item's own account, an `Accept`'s `result` only when
  it is a URL on the member's origin; a request id held by more than one item (only an import writes one) answers no
  request (`test/federation-feature-requests.test.ts` ("reads at most two rows holding a request's id, and answers none
  that several rows hold")). A received `Delete` of an authorization is never overridden by a later positive answer for
  it, though the member's server may serve it from cache for 30 seconds. An `Accept` changes only a pending item
  awaiting no check: a `Delete` of the result that came first revokes the item; with no deletion recorded the item is
  accepted and its `Add` sent; with another authorization's deletion recorded, the result is checked as above. A result
  the member already holds as another item's authorization changes nothing. A `Reject` ends a pending or accepted item
  as rejected and clears any check. A `Delete` of a `FeatureAuthorization` revokes the item only while it names its
  current authorization or candidate (sending `Remove` when it was accepted), and is otherwise recorded as the item's
  first deletion or kept as the member's retraction; at the member's retraction cap (ID-7) the item ends revoked
  instead. A pending item is removed without a `Remove` (`src/domain/feature-requests.ts`,
  `src/domain/remote-featured-collections.ts` `revokeFeatureAuthorization`, `src/domain/collection-checks.ts`);
  `test/federation-feature-requests.test.ts` ("revokes the item by its current authorization, embedded or bare, and
  sends its Remove", "revokes an accepted item at the member's retraction cap, keeping no retraction", "decides the
  Accept by the deletions that came before it, in every order", "revokes at an Accept or a check of an authorization
  whose bare Delete came before it", "ends a pending item revoked at a later deletion it cannot keep, at the member's
  retraction cap"), `test/feature-lifecycle.test.ts` ("agrees with the policy after every step, and with the member once
  settled outside F1-F5", "changes nothing at a delayed Delete of A after a re-add accepted with B", "ends a membership
  revoked in the order …", "never accepts B, served from R's cache, at Delete(A), Delete(B) and then Accept(B)",
  "rejects at a Reject between a check's claim and its completion, and excuses R's copy refused (F3)") . Agreement with
  the member's server at quiescence has the exceptions F1-F5 (Accepted risks). _Enforced (main)_ for a local member of a
  remote collection: a `FeatureRequest` is answered only when its object is a local account available to every read by
  exact actor id (a suspended member's is ignored, R38), its id is on its actor's origin, and its instrument is the
  actor's own collection, stored, or fetched once on the actor's origin under `COLLECTIONS_CAPS`. A fetched instrument
  is applied only while no collection of that uri is stored, the owner has not retracted it (ID-7), and the owner holds
  fewer than `MAX_STORED_COLLECTIONS` (else a `Reject`). The member's row decides: none, the consent rule (R45) gives an
  accepted row in a live slot (25, local members' rows first), its notification and an `Accept`, else a `Reject`; an
  accepted row, an `Accept` with no new policy check (the row is the consent, ID-9; Mastodon re-checks,
  `feature_request.rb:14-18`), replacing the row's request for another id; a revoked row, a `Reject`. Every answer names
  the request it answers and goes to the owner's personal inbox (RES-4) `src/domain/feature-answers.ts`;
  `test/federation-feature-requests.test.ts` ("answers each request by the row's state, naming the request it answers,
  an accepted row with no policy check", "refuses a request by consent, and ignores a foreign id or an instrument not
  the actor's", "fetches the instrument once and applies it, its remote members' items queued for their checks", "leaves
  a collection stored while its instrument was fetched as it is, the fetched listing unused", "refuses a request whose
  new instrument the owner's held collections leave no room for"), `test/collection-sync.test.ts` ("refuses a request
  when local members' rows hold every live slot", "applies a listing into the slots local members' rows leave, and gives
  a request a slot")). Who else sees the row follows the owner's listings (R45): an `Add`, a read's listing or an
  embedded listing shows it; only an untruncated read that does not name it (unless the row changed at or after the
  read's claim), or the owner's `Remove` of its item, hides it. Visibility is eventual: no read is scheduled for it, so
  a lost `Add` or `Remove` stands until a read covers the item, and a collection past the 10 a read applies, or a
  truncated listing, keeps what was last observed (docs/mastodon-deviations.md, "Collections";
  `test/collection-sync.test.ts` ("shows the row on a read that lists it, and hides it, never deletes it, on one that
  omits it", "keeps a row changed at or after the read's claim shown, and leaves a revoked row to the cleanup", "hides
  nothing on a truncated listing", "keeps a row an owner's … of the collection leaves out shown"),
  `test/federation-feature-requests.test.ts` ("keeps an accepted row through Add(I1), Remove(I1) and Add(I2), and a read
  lists I1 its retraction blocked", "shows an unlisted row to its member alone, and to everyone once the owner lists
  it")). An owner's `Add`, or a read's listing, naming an authorization of the member that Kopje serves in no collection
  is answered with the member's `Delete` of it to that owner's personal inbox alone; another owner's listing of an
  authorization Kopje serves is not answered, since Mastodon applies such a `Delete` to whichever of its collections
  holds it (`delete.rb:80`; `test/federation-feature-requests.test.ts` ("sends no Delete for another owner's … listing
  an authorization served in this owner's collection")). The member's revoke sends its `Delete` LD-signed by the
  member's key to the owner's personal inbox and the member's followers; a block's revocation and the answers are the
  unsigned body to the owner's personal inbox alone, since Mastodon owner applies a `Delete` of a feature authorization
  from its HTTP signer (`delete.rb:6`, `:68-81`) and only `RevokeCollectionItemService` LD-signs it
  (`test/federation-feature-requests.test.ts` ("revokes with the member's LD-signed Delete to the owner and the member's
  followers", "answers an Add of an authorization not served with the member's Delete to the owner alone", "sends the
  block's Delete to the owner's personal inbox alone")). Against a Mastodon v4.7.5 owner, grant preservation (ID-9), no
  unilateral end, corrective revocation and observed visibility hold with the exceptions F3, F7 and F8 (Accepted risks):
  `spec/collection-consent/` checks them in every order of its scenarios (`test-node/collection-consent-spec/`), and its
  fixtures are replayed against the Store (`test/collection-consent-replay.test.ts`).
- **ID-7: replay changes nothing twice.** A repeated activity creates no second relationship, counter change,
  notification, push or outbound intent (natural keys), except the answers each copy is owed: a repeated
  `FeatureRequest` is answered again by the row's state (ID-6), and each listing of an authorization Kopje does not
  serve again with the member's `Delete` (at most one waiting for a held row, RES-4). A valid `Delete` or `Undo` that
  arrives before its target is recorded for 30 days and prevents the target from appearing later; so is a collection
  owner's `Remove` of an item Kopje does not hold, which refuses the item's `Add` processed after it (#1589;
  `test/inbox-collections.test.ts` ("records the Remove of an item it does not hold, refusing the Add processed after
  it")), and so is its `Remove` of a collection, held or not, before the collection is deleted: no path stores that
  collection again while the retraction lives, so a request's instrument fetched before the `Remove` and applied after
  it stores nothing and grants nothing; at the owner's cap the `Remove` is answered 503 with nothing written, held or
  not (#1589's D21, ID-9; `test/federation-feature-requests.test.ts` ("stores nothing from an instrument fetched before
  the owner's Remove of its collection", "answers a held collection's Remove 503 at the owner's retraction cap, leaving
  it stored, and deletes it on a retry")); and a member's `Delete` of a `FeatureAuthorization`, whether or not it
  revokes an item, which revokes the item an `Accept` or a check of that authorization would accept (#1589, ID-6). Input
  that fails ID-1 or ID-6 reserves no key and records no retraction. _Enforced (main):_ natural keys, `retract` and
  `isRetracted` in `src/domain/retractions.ts`. A repeated `Add` or `Remove` of a post or a hashtag, with or without an
  id, pins, features or removes once (`pinRemote` and `featureRemote` in `src/domain/remote-collections.ts`;
  `test/remote-collections.test.ts` ("pins and features once at a repeated Add, and changes nothing at a repeated
  Remove")). A `Flag` files one report per Flag id and reported account (`UNIQUE (uri, target_account_id)`, migration
  `0054_remote_reports`): a redelivery writes nothing, and a Flag id past `ACTIVITY_ID_LIMIT` (4,096 JSON-escaped UTF-8
  bytes) is ignored by the Worker and by the Store before any write, which the column's CHECK holds for dumps too
  (`test/inbox-flag.test.ts`). A `Follow` or `Block` id past it is ignored the same way, so no edge, answer or
  retraction is written for it; `follows.uri` and `blocks.uri` have no CHECK and keep what a dump or the cutover holds
  (RES-2; `test/inbox-follow-ids.test.ts`). Report ids are never reused and remain within 18 digits. Migration 0054
  starts the counter above retained references and holds the upgrade before writing when that start would pass 18
  digits; exhaustion aborts the writer's whole transaction. See the migration header and `test/migrations.test.ts` . A
  Follow has generations: a superseded, undone, refused or blocked Follow id is recorded as retracted, so no late Undo,
  Accept, Reject or replay reaches a newer generation, and no Accept or Reject is recorded twice, except that a held
  handshake or a held `Reject` is recorded once more per hold, with its original id, and one whose stored identity is
  not valid UTF-8 is never sent (VIS-30); an answer's id derives from the Follow it answers; a new generation cancels
  the answers it replaces that are not leased and supersedes a leased one, and an `Undo` those of the generation it
  undoes: the answers naming its id or the ended edge's, and, for an edge stored without an id, that edge's own Accept,
  which names no Follow (NET-2). A `Follow` or a `Block` named by its type in an `Undo` ends the sender's edge to the
  local account its `object` names whatever id the edge carries, as Mastodon's `Undo` does (`undo.rb`), unless the
  undone id has a live retraction, and both ids are recorded (a Follow's pair id excepted, and an edge's id past
  `ACTIVITY_ID_LIMIT` bytes); so an `Undo` whose id has none ends the current generation (see the accepted risks). An
  `Undo` of an `Accept` keeps the generation (the follow keeps its id) and records nothing, as Mastodon's: the `Accept`
  delivered again accepts the follow again, and the `Follow` is retired, so no handshake replay or operator retry sends
  it again; a copy already queued is still sent once (VIS-30's held handshakes). A Move is a job keyed by its id that
  never moves a follow made after it. The Store rounds of one request carry the same actor document and revision, and
  only the first round that finds the revision stores the document (ID-1). An actor's deletion is a tombstone
  (`inbound_jobs`) independent of the retraction cap and TTL, honoured by every upsert and by every Move batch, and
  recorded even for a verified Delete of an actor never stored. A 410 at a stored actor's own URI starts the same
  deletion and tombstone under ID-1's revision fence; one for an actor never stored records nothing (`actorGone` in
  `src/domain/inbox.ts`, `test/inbox-gone.test.ts`). A generation change whose retraction cannot be recorded (the
  per-actor cap) is not made: a Block, and a local reject of a request (which records the remote Follow as retracted and
  answers 503 if it cannot), change nothing then. Misskey's pair-shaped Follow id (`/follows/<a>/<b>`) is never recorded
  as retracted, whether the Undo or the stored edge carries it, so the same pair can undo a later generation; the
  exception applies only to a Follow: an Undo decides the undone type first (embedded, or a stored block with that id),
  and a Block id is always recorded whatever its shape (an untyped pair-shaped id that matches nothing is not: see the
  accepted risks); a `Reject` with a pair id matches our follow whatever its uri. Every Follow retraction (Undo, Block,
  a refused or superseded Follow, a local reject, and R38's severing of a remote follower's follow or request) goes
  through one helper (`retractFollow`) that never records a pair id, so on the reject path too a redelivered pair Follow
  asks again. A redelivered generation id is refused only while its recorded retraction lives: never a pair id, and not
  an id that severing could not newly record at the per-actor cap, since severing ends the follow all the same (an id
  already recorded is renewed at the cap). A Block that takes a new id records its old id as retracted first (and
  changes nothing if it cannot), so a redelivered old Block does not come back after an Undo of the new one (and at the
  retraction cap the Block keeps its id, edges and deliveries). The limit is that a redelivered pair Undo or Reject
  after a new Follow cannot be told from a new one. `test/inbox.test.ts` ("ID-7: replay changes nothing twice",
  "OPS-1"), `test/inbox-regressions.test.ts`, `test/inbox-verify4.test.ts` ("keeps a Block with a pair-shaped id
  undone", "changes nothing when a Block takes a new id at the retraction cap"), `test/follow-lifecycle.test.ts` . A
  change to a follow-lifecycle rule here changes `test/follow-model.ts` with it. _Enforced (main)_ for statuses,
  favourites and boosts: a status, favourite or boost exists once per natural key (its uri; one favourite and one boost
  per account and status), so a repeated `Create`, `Like` or `Announce` adds no row or notification; a `Delete` or
  `Undo` that arrives first is recorded and keeps the object, favourite or boost from appearing, and a replay after it
  changes nothing; an `Update` replaces the content only if its `updated` is newer than the last accepted version
  (`statuses.remote_version`, kept as the remote wrote it whether or not the change wrote history, and compared
  unclamped), so a reordered or repeated one changes no content whenever it arrives; one whose version equals the stored
  one, or names none for a status never edited (no `edited_at`), still refreshes the status's poll (counts, end, voters)
  and its quote policy, records a changed stamp of the same remote quoted status (not for an accepted self-quote), and
  lets the job rounds verify again a kept pending or accepted quote of the same remote quoted status, work already under
  way continuing as it is (`refreshQuote` in `src/domain/quotes.ts`; Mastodon's counterpart is
  `handle_implicit_update!`, `process_status_update_service.rb:73-83`); an older one, or one that names none for an
  edited status, changes nothing (Mastodon's `process_status_update_service.rb:32-34`), so a peer's cached copy from
  before an edit rolls nothing back; an `Update` dated more than 5 minutes ahead of the Worker's clock when the delivery
  is processed (on replay, the replay's time) is ignored (no change, history or notification) and answered 202, which
  Mastodon's delivery worker takes as delivered (mastodon-deviations.md, "Retractions and edits of remote statuses"); a
  status whose `Delete` was recorded takes no `Update`. A status Kopje fetches again that it stores under the document's
  id, by its author (search, `/authorize_interaction`, a signed-in poll read, a pin sync, which fetches every status its
  account's featured collection lists on the account's origin, stored or not, and a replies walk, which fetches every
  node it records, its root included, stored or not: `storeFetchedStatus` in `src/domain/remote-statuses.ts`), is
  applied as that author's `Update` under these rules, as Mastodon's `FetchRemoteStatusService` turns it into one, and
  one it does not store is its `Create`, its document taken only from its `id` (ID-2); a pin sync applies only its
  account's own (Mastodon's `expected_actor_uri`), so another author's listed status is fetched and left as stored. A
  404 or 410 to a search's or an interaction's fetch removes nothing; a failed fetch answers a stored status only after
  a 401, 403 or 404 and a stored account only after a 5xx or no answer (`resolve_url_service.rb:38-63`), and the
  interaction page never a stored status (`test/search-refetch.test.ts`, `test/search-fallback.test.ts`,
  `test/interaction.test.ts` ("applies a newer version of a stored status it finds again", "finds nothing for a stored
  status whose fetch answers 410, and keeps it", "shows no stored status after a failed fetch")). A 404 to a pin sync's
  fetch or to a replies walk's fetch of a node other than its root (the root's 404 removes nothing, as Mastodon hands
  the root's body to `FetchReplyWorker`), answered by the status's own URI with no redirect, removes the status stored
  under that URI when the fetch completes, judged on the row stored then (a status whose `Create` arrived after the
  sync's read or the node's hand-out included), when it is a remote original, public or unlisted, and not withdrawn,
  whoever its author, as Mastodon's `fetch_status` (`fetch_remote_status_service.rb:86-98`): its removal starts as a
  `Delete`'s does but records no retraction and no deleted object and forwards nothing, as Mastodon's
  `RemoveStatusService` keeps no tombstone, so a later `Create` of the uri stores it again once the removal ended, and
  the hidden reply leaves its parent's `replies_count` at once (one key write; the removal's last batch recounts the
  parent to the same value), as `RemoveStatusService` decrements it; a 410, a 404 after a redirect, and a private
  status's 404 remove nothing (`removeGone` in `src/domain/remote-removal.ts`, `goneAt` in
  `src/federation/actor-gone.ts`; `test/remote-collections.test.ts` ("a sync's fetch of every listed status"),
  `test/reply-walk-refetch.test.ts`, `test/status-delete.test.ts` ("a pin sync's 404 of a stored reply counts it off its
  parent at once", "a walk applies its root's edit, and its root's 404 removes nothing", "a walk's 404 of a stored reply
  before its Delete and a Create retry")). An `Update` whose poll is accepted, its values changed or not, records the
  Store's time as the poll's last fetch (`polls.fetched_at`); a refused or removed poll and a `Create` record none
  (`test/polls-federation.test.ts` ("marks the poll fetched on an accepted Update, not on a Create or a refused one")).
  A poll read's refresh applies its document only while the poll's revision is still the one its reservation took: every
  write of the poll moves it to another value within 0 to 2^53 − 1 (the `polls_revision` trigger, the reservation
  included), so a refresh never overwrites a vote, an `Update` or a newer reservation committed during its fetch
  (`refreshPoll` in `src/domain/remote-statuses.ts`; `test/poll-refresh.test.ts` ("keeps what commits during the fetch",
  "only the reservation's own refresh applies", "revisions from the maximum")). A stored status is also known by an
  object's `atomUri` when no status has the object's id (an http(s) URI within `STATUS_URI_LIMIT`, `statusIdentity` in
  `src/federation/remote-status.ts`): a `Create` or `Update` whose id or `atomUri` was retracted or deleted is not
  applied, an `Update` found by `atomUri` edits the stored status under these version rules and its own uri, and a
  `Delete` or `Undo` that found its status by `atomUri` records both ids as the actor's retractions, both or neither
  within the cap (`retractMatched` in `src/domain/retractions.ts`), so neither id brings it back; such a `Delete`
  records the stored status's own uri as deleted for every actor, and the object's id, never shown to be the actor's,
  only as the actor's retraction, as an unknown object's (`test/inbox-atom-uri.test.ts`). A `Delete` of an unknown
  object of the actor's origin is recorded for that actor only, so it cannot suppress another actor's objects never seen
  here; the `Delete` of a stored status or boost is also recorded for every actor (`ANY_ACTOR`), so nobody, another
  actor of the same origin included, creates or updates that uri again (bounded by the authors' caps: it is written only
  with the author's own retraction of the uri, which counts against the author's cap). The wildcard's deadline is the
  one the last `Delete` that found the author's stored row gave it: a `Delete` delivered again after the removal
  finished finds no row and renews only the author's own retraction (`retractUnknown`), so the two can expire apart;
  renewing the wildcard there would let another actor on the author's origin prolong it. A change whose retraction
  cannot be recorded (the per-actor cap) is not made: the `Delete` of a stored status or boost, and an `Undo` of a
  `Like` or `Announce`, answer 503 and the whole receive transaction rolls back, the actor document and keys refreshed
  for it included (`RetryLater`, turned into the answer by the Store's RPC); a `Delete` of an unknown object at the cap
  is not recorded and answers 202, and an untyped `Undo` that matches nothing stored answers 503 (it may name a `Like`
  or `Announce` on its way), while one naming a stored follow or block keeps its answer. A remote favourite (one per
  actor and status) tracks the ids of the actor's `Like`s of it whose `Undo` has not arrived (`favourite_likes`,
  migration `0052_favourite_likes`) and exists while it tracks one: a server that replaces a reaction undoes the old
  `Like` and sends a new one, and they arrive in any order, so an `Undo` removes only its own id and records only it; a
  `Like` id is tracked once in the instance (`favourite_likes_uri` is unique, for imports too, so another actor's `Like`
  under it is ignored and its `Undo` reaches only its own), and one past `ACTIVITY_ID_LIMIT` (4,096 JSON-escaped UTF-8
  bytes, a CHECK for imports) is not stored. An `Undo` naming a status the actor holds a legacy favourite of (one with
  no id at all: the cutover keeps none for a remote favourite) removes it, as Mastodon's `undo_like` finds the favourite
  by its object; a `Like` of it makes it tracked. A favourite stored before that migration retains its `Like` id in
  `favourites.uri` as one of its outstanding ids, counted under the cap, never retired, held instance-wide like a
  tracked one, and cleared only by its own `Undo`, typed or not, even after a `Delete` of the id tombstoned it; the
  favourite goes when no outstanding id remains. A favourite with an id of its own, tracked or retained, goes only by an
  `Undo` of one of its ids; the fallback by object applies only to an id-less (converted) one, so an `Undo` that
  overtakes its `Like` never removes it. Accepted limits: old data holding the same id on several of one actor's
  favourites has only one of them ended by that id's `Undo`, and a retained id whose `Undo` was lost for good keeps one
  of its favourite's 4 slots (the tracked ones still retire by age). These stored matches come first; then an `Undo` of
  a `Like` naming anything but a local original records nothing (Mastodon's `undo_like`), so a server's Undos of
  reactions to other servers' notes, which it also sends to the reactor's followers, spend no tombstone. A favourite
  tracks at most `MAX_TRACKED_LIKES` (4) ids (a trigger holds it for imports too); at the cap a further `Like` answers
  503 with nothing written, and the `Undo`s it waits for make room, except that the earliest id the Store received
  `LIKE_RETIRE_AFTER_MS` (7 days, above Mastodon's and Misskey's delivery retry windows) before, by its own clock (never
  the Worker's), is retired for it and recorded as retracted, so ids whose `Undo` was lost for good never strand the
  pair and a replay of a retired `Like` does not come back; a younger id never is, and without room for the retraction
  nothing is written (503). A local boost of a status that is deleted while its author is purged is withdrawn once: the
  boost row's own marker (`statuses.withdrawn`) records that its Undo was recorded, whichever job did it, and lives
  until the boost is deleted, however soon the intent itself goes once its deliveries settle; both jobs wait for the
  intent's staging before they delete the boost. A local user's unboost (unreblog, or the `DELETE` of a boost) sets the
  same marker in one compare-and-set, in the transaction that finds the kept boost: a second unboost finds none and
  writes nothing, a second `DELETE` of the boost answers 404, and an unreblog, unfavourite or unbookmark by a withdrawn
  boost's id answers 404 before its original is read (Mastodon's kept scope), so a retry cannot reach a newer boost; a
  new boost of the original is a new kept key (`statuses_account_reblogs_kept`, migration 0075, unique), and the
  original's removal continues the withdrawn boost's `Undo` instead of recording another (`test/unboost.test.ts`). While
  an original's removal runs (its hide, which marks `statuses.withdrawn`, is done: by a local status's `DELETE`, or by a
  remote status's `Delete` in its own transaction, or by a 404 at its own URI to a pin sync's or a walk's fetch, judged
  on the row stored when the fetch completes, which records no retraction; or its author's purge started:
  `removalBegunSql` in `src/domain/audience.ts`), its local boosters cannot undo their boosts: an unreblog of it and a
  `DELETE` of a boost of it answer 404 before any write (as Mastodon's unreblog of a discarded status does), so no
  second `Undo` is recorded and no receipt is deleted before the removal's own `Undo` has taken it as a target
  (`test/remote-delete-cleanup.test.ts`). `test/inbox-statuses.test.ts` ("ID-7: duplicate and reordered Create and
  Delete", "ignores an Update that is not newer"), `test/inbox-statuses-edge.test.ts` ("ID-7: the Update watermark",
  "leaves nothing for every order of Create, Update and Delete", "ID-7: an Update that names no version, of an edited
  status", "ID-7: retractions at the per-actor cap", "removes only its own id", "withdraws a local boost once", "ID-7: a
  retryable refusal commits nothing", "ID-6, ID-7: a deleted status is not created again by anyone", "after its
  deliveries are done"), `test/inbox-reactions.test.ts` ("is retired by the Store’s clock", "Like ids are unique
  instance-wide, and bounded", "Undos at the retraction cap", "records no tombstone, unless a stored favourite needs it
  removed", "a legacy favourite of a local status") . `test/status-delete.test.ts` . A change to a status `Create`,
  `Update` or `Delete` rule here changes `test/status-delete-model.ts` with it. A proven `Delete` of a status delivered
  again records no second forward (VIS-3): the job's key, read before the proof is asked for, fences it, and two
  deliveries held at their proofs record one set (`test/forward-delete.test.ts` ("mid-job ask for no proof", "two proven
  requests held at their proof record one set", "asks for the proof once for a quote-only original")).
- **ID-8: only ActivityStreams media types become objects.** A fetched document is used as an actor, key or object only
  if served as `application/activity+json` or `application/ld+json` with the ActivityStreams profile, as Mastodon
  requires, and only if its root is a JSON object (JSON-LD would fetch a string root through the context loader). Other
  JSON (an uploaded file, for example) is refused, and a combined or malformed Content-Type is refused. Signed-document
  cache entries live under a versioned namespace that is bumped whenever this policy, or the reading of an actor's key
  entries (ID-1), is tightened. _Enforced (main):_ `createSafeLoader` and `requireObjectRoot` in
  `src/federation/loader.ts` (Fedify's document loaders, around their caches too) with `isActivityPubMediaType` in
  `src/platform/media-type.ts`; JSON-LD contexts go through `createContextLoader`, which never yields an object;
  `SIGNED_DOCUMENT_PREFIX` in `src/federation/federation.ts`; `test/loader.test.ts`, `test/media-type.test.ts`,
  `test/document-root.test.ts`, `test/signed-fetch.test.ts` ("plain JSON-LD on the context loader only", "ignores
  signed documents cached under").
- **ID-9: a local member's grant in a remote collection ends only with evidence.** A local member's accepted row in a
  remote collection, the consent its `Accept` granted, is deleted, by any path an import or a later release adds too,
  only on evidence that the grant ended (#1589's D21 and D24): the member's revoke or block (the row retired first,
  then deleted by the cleanup or as the oldest retired row at the stored bound; a block a `Move` carries to the owner
  severs it as one the member makes), the owner's deletion (its purge), the owner's `Remove` of the collection, the
  reset of an import not yet published, or the member's or the owner's account row gone. An omission is no evidence: a
  read that does not list the row hides it (ID-6), a read that does not list the collection keeps it whole while it
  holds a local member's row, in any state, and the owner's `Remove` of the row's item hides it, since Mastodon applies
  an `Accept` to the item of that exact request whatever it listed (`activity.rb:163`) and a re-accept may have replaced
  the item while the authorization stands. Capacity evicts no local member's accepted row: a request's live slot never
  takes one, and the stored bound evicts only the oldest retired row, a local member's among them (F8). So an `Accept`
  the owner processes late, by any amount, finds the row it answers. _Enforced (main):_ migration
  `0118_feature_grant_guard`'s triggers refuse a delete of such a row, or of the collection holding one, without that
  evidence: the row's state, the owner's `deleted_at`, or a `kopje_state` mark that the `Remove`'s delete
  (`removeFeaturedCollection`, naming the collection) or a reset step (`src/platform/store-admin.ts`) writes and removes
  inside its own transaction, so no committed state admits another delete; each probe names its index, so statistics
  taken before the accounts grew do not widen it (RES-7). `deleteUnlisted` keeps the collection; the cleanup of a
  member's last retired row in it requests the read that reclaims it (`src/domain/remote-featured-collections.ts`,
  `src/domain/collections.ts` `pruneCollectionItems`); `test/feature-grant-guard.test.ts` ("refuses a delete of a local
  member's accepted row in a remote collection with no evidence", "refuses a delete of the collection holding it, whose
  cascade the item trigger cannot see", "lets a retired row go, and the collection that holds only retired local rows",
  "lets the rows and the collection go once the owner's deletion has begun", "lets the collection go under its Remove's
  mark for its uri, and no retraction or other mark", "lets the rows and the collection go under an import reset's
  mark", "lets the cascade of the member's or the owner's account row through", "reads as many rows at each delete with
  1,000 unrelated local members joined after the statistics as with 25"), `test/ops-reset-bound.test.ts` ("deletes a
  local member's accepted row in a remote collection across repeated calls, leaving no mark"),
  `test/collection-sync.test.ts` ("keeps a collection holding a local member's row that a complete read omits, until the
  cleanup of the row", "shows the row on a read that lists it, and hides it, never deletes it, on one that omits it"),
  `test/federation-feature-requests.test.ts` ("stores nothing from an instrument fetched before the owner's Remove of
  its collection", "answers a held collection's Remove 503 at the owner's retraction cap, leaving it stored, and deletes
  it on a retry", "deletes a held collection on its Remove whatever its stored creation time, leaving no mark", "ends
  alice's membership of the Move target's collection when the Move carries her block to it"), and the replay of
  `spec/collection-consent/`'s fixtures (`test/collection-consent-replay.test.ts`).

### Visibility (VIS)

Content authorization (may this viewer see this status at all) is separate from filtering (does this viewer want it in a
list). VIS-1 to VIS-4 are authorization; VIS-5 is filtering.

- **VIS-1: one rule decides who may see a status**, Mastodon's `StatusPolicy#show?`: the statuses of an unavailable
  author (a suspended local account, or a remote account whose deletion has started) are seen by nobody; nor is a
  withdrawn status (`statuses.withdrawn`: its removal runs in a job, its `Delete` or `Undo` recorded, or its own URI
  answered 404 to a pin sync's or a replies walk's fetch (ID-7), or, for an identity past its stored bound, skipped),
  its author included (it stays a candidate of its author's reads, where the rule hides it: the cursor rule in
  `docs/visibility.md`); the author sees all else of their own; an author who blocks the viewer hides everything from
  them; `public` and `unlisted` are seen by everyone else; `private` by accepted followers and the mentioned (silent
  included); `direct` and `limited` by the mentioned (silent included) only. Every read path uses the same SQL rule,
  from the one policy module (`docs/visibility.md`; `test-node/policy-boundary.test.ts` keeps the rule out of other
  modules). A remote account is unavailable from the first transaction of its purge (`accounts.deleted_at`), so nothing
  of it is shown while the purge's batches remove its relationships and statuses (`test/inbox-regressions.test.ts`
  ("shows nothing of the actor from the Delete on")). A remote status its author deletes is hidden in the `Delete`'s own
  transaction, before any batch removes a mention, so no read and no new local boost sees it from then on
  (`test/forward-delete.test.ts` ("hides an imported status with 500 mentions at once")). _Enforced (main):_
  `src/domain/audience.ts` (`visibleSql`, `canView`); `test/audience.test.ts`, `test/visibility.test.ts` . _Enforced
  (main)_ for search: `src/domain/search.ts`; `test/search.test.ts` ("never returns a status the viewer may not see",
  "drops a boosted status that became inaccessible", "drops a private status found through the viewer's vote once they
  may no longer see it", "returns only the account's statuses the viewer interacted with while it is not indexable",
  "adds the account's public statuses while it is indexable, and no other status the viewer may see", "returns every
  status of the viewer's own account whatever its indexable") , `test/search-edge.test.ts` . Hashtag search is recent
  autocomplete over the viewer's own library windows and the newest public statuses, not a catalogue: a tag outside the
  windows is not found. _Gap:_ a status the viewer saved that later became hidden still takes a slot of the viewer's own
  window, which reveals that something changed, not what. Media URLs appear only in statuses that pass the rule (see the
  capability URL accepted risk). The object endpoint serves only what VIS-4 allows. The web UI's public pages apply the
  rule with no viewer: _Enforced (main):_ `src/domain/web-pages/profile.ts`, `src/domain/web-pages/status.ts`;
  `test/web-pages.test.ts`. oEmbed (`GET /api/oembed`) and the embed page take the status page's read:
  `test/oembed.test.ts`.
- **VIS-2: limited stays limited.** A direct status with silent recipients (Misskey `specified`) is `limited`: shown
  only to its addressed recipients, presented as `private` by the API, never widened by an edit. _Enforced (main):_
  `interpretAddressing` in `src/domain/audience.ts`; `test/audience.test.ts` ("reads Misskey specified"). _Enforced
  (main)_ for inbound statuses: addressing goes through `interpretAddressing`, including the owner of the personal inbox
  a status came to, by a `Create` or by an `Update` that finds the stored status only by its `atomUri` (Mastodon's
  `postprocess_audience_and_deliver`, which makes a direct status limited), and an edit itself never changes the
  visibility or adds a recipient to a private, direct or limited status; `test/inbox-statuses.test.ts` ("VIS-2: a
  Misskey specified note is limited", "never widens a private audience"), `test/inbox-atom-uri.test.ts`.
  Outbound: each silent recipient gets a copy of its own at its personal inbox naming only itself in `to` (no Mention),
  because Misskey derives `visibleUsers` from `to` and `cc` only; the copy everyone else gets never names a silent
  recipient. So a silent recipient learns that it is addressed, and nothing about other silent recipients. A personal
  copy goes only to its recipient's personal inbox: if there is none, nothing is sent to them, never a substitute at a
  shared inbox, and the copy is kept as `gave_up` `no personal inbox` for the operator (it cannot be retried) and logged
  without identifiers. A personal copy never replaces the neutral copy for an inbox. The exception is an immutable
  activity, whose body its author's proof covers: the signed `Delete` of a public or unlisted status (VIS-3) is sent
  neutral, byte for byte, to every target, a personal copy included, and it names no recipient at all (`to` is Public
  alone), so a silent recipient is still never named where anyone else reads it; such an inbox may get the same bytes
  more than once (one POST per personal copy and one for the neutral copy), which a receiver applies once. _Enforced
  (main):_ `audienceTargets` and `bodyFor` in `src/domain/deliveries.ts`; `test/delivery-regressions.test.ts` ("sends
  each silent recipient a copy addressed to them alone", "never names a silent recipient in the copy for the
  followers"), `test/delivery-verify.test.ts` ("sends nothing to a silent recipient without a personal inbox", "POSTs
  each silent recipient a copy naming only them"), `test/signed-delete.test.ts` ("sends the stored bytes to every
  target, a silent recipient's own copy included"). A limited status is never sent by reference after a 413 (NET-2):
  its object stays inline, and an inbox that refuses it as too large gets nothing; `test/delivery-reference.test.ts`
  ("R5: gives a … post up with 413").
- **VIS-3: changes reach only the original audience.** `Update` and `Delete` are addressed to the audience the status
  already had; `Delete` carries a `Tombstone`, not the content. A change to a host marked unavailable is given up unsent
  (RES-5), as Mastodon skips it, and the operator may retry it once the host is back. The `Delete` of a local public or
  unlisted original
  is LD-signed with its author's key (RsaSignature2017, `#main-key`; Mastodon's `always_sign` with `Status#sign?`) and
  addressed as Mastodon's `DeleteSerializer` addresses it, `to` Public alone with no `cc`, so it names no recipient and
  a booster or quoter may forward it with the author's proof. It is signed once, in the Worker, between a read that
  prepares it (`prepareDelete`) and the record (`deleteStatus`), which takes it only if, without its `signature`, it
  is exactly the activity the Store builds from its own snapshot then, with an RsaSignature2017 signature by
  `<actor>#main-key` of the form `ld-sign.ts` writes; otherwise nothing is written and the Worker prepares again, at
  most three times, then answers 503. Each Store call takes the credential and its time anew, so a token that expires
  while the `Delete` is signed records nothing. It is recorded immutable and sent byte for byte on every attempt
  (VIS-2's exception); its targets are chosen as the unsigned `Delete`'s would be, from the addressing the status had
  (the envelope's `addressing`), never from the signed body. Staging reads that `addressing` only on an immutable
  intent and only as `stagedAddressing` validates it: two arrays of strings, at most 202 entries of at most
  `ACTOR_URI_LIMIT` + 10 bytes, each Public, the signer's followers collection or the stored actor id of a mention of
  the status that is not silent, exactly what the unsigned `Delete` may name; anything else (an import's, a wrong type,
  a silent recipient named) places every addressed account by a copy of its own at its personal inbox, which never
  names or reaches anyone VIS-2 keeps out, and nothing throws. `to` and `cc` are checked and listed at the same path
  (a repeated key is never read past the one checked), and copies are placed by the ids of the accounts the entries
  match, never by a decoded uri, so two stored ids that decode alike stay apart. When it cannot be signed for a reason
  that may pass (the key does not unwrap, signing throws, no signer, no key), the DELETE answers 503 and writes
  nothing: no intent, no job, no streaming delete, no hide, so the status stays and a later DELETE can still send a
  proven `Delete`. A private, direct or limited status's `Delete` is never signed (a proof would make a portable,
  authentic record of its addressees), nor is a boost's `Undo`. An imported status whose uri or author's actor id can
  never be signed (not an http or https URL in the spelling URL serializing gives it, with no fragment, nor an absolute
  IRI to jsonld: the creator Fedify writes would never match, or safe canonicalization refuses it) is deleted with its
  `Delete` unsigned and addressed as the status was, and `kopje.delivery.delete_unsigned` logs the reason (`actor_id`,
  `status_uri`): a 503 there would leave a status its author can never delete. A `Delete` recorded unsigned by an
  earlier release stays unsigned.
  _Enforced (main):_ `deleteSigning` and `signedAs` in `src/domain/activities.ts`, `prepareDelete` and
  `deleteStatus` in `src/domain/statuses.ts`, `stagedAddressing` in `src/domain/deliveries.ts`, `deleteStatus` in
  `src/mastodon/statuses.ts`; `test/signed-delete.test.ts`. _Enforced (main):_
  `src/domain/activities.ts`; `test/statuses.test.ts` ("records Create, Update and Delete for the original audience
  only"). Delivery: _Enforced (main):_ silent recipients get the activity as VIS-2 says and
  are never named in the shared copy; a `Delete` or `Undo` also reaches every inbox that received the object or may
  still receive it (receipts, and the rows and unexpanded targets of earlier activities about it, leased ones
  included), and never any other. A local original's `DELETE` records its `Delete` over a snapshot read before the
  hide (its visibility, whether it was public or unlisted, its first `MAX_DELETE_NAMED` named mentions within
  `ACTOR_URI_LIMIT`), its audience naming the status, whose accounts are read when its job stages the targets: every
  mention (silent included), and only for a status public or unlisted before the hide its remote boosters, accepted
  quoters, parent's remote author and its poll's voters (removed and earlier generations excluded). Its job keeps
  those rows, the receipts and the earlier activities' rows until the `Delete` is staged, then records an
  `Undo(Announce)` for each local boost of it, with the targets of the boost (a booster's followers may never have
  received the original, so its `Delete` would not reach them), before it deletes the boosts and their receipts.
  No producer records content about a withdrawn status (edits, policies and pins through `ownStatus` and the read rule,
  poll rounds, quote answers), and a delivery of any activity but a retraction about a withdrawn status records a
  receipt, so the `Delete` targets every inbox with delivery evidence of the status when its staging reads it
  (receipts, earlier activities' rows in any state and their unexpanded targets) and the reach rows (mentions, boosts,
  accepted quotes, votes, the parent) that exist then; in each lane (signer, origin) the earlier content goes before
  the `Delete`, the intents' rows being claimed in id order. _Gap (accepted):_ a reach row removed before the
  staging reads it (a remote booster's `Undo`, a remote quote's retirement, a purge) leaves its inbox without the
  `Delete` when no other reach row or delivery evidence names that inbox; Mastodon's `RemovalWorker` computes its
  reach in the worker too, but discards the boosts in the request, finds an `Undo`'s boost through the kept scope and
  counts the discarded boosts in its reach (`status_reach_finder.rb:70`), so its race is narrower. A server that only
  fetched the status is never reached either, and an imported status whose uri, or whose author's actor id, is past
  its stored bound records no `Delete`, so a server that received it under that id keeps it. _Gap:_ a claim that drops
  an exposed row through the send-time refusals loses that inbox's evidence. `test/local-delete.test.ts`. Receipts
  belong to their status, and none is written once the status is gone or a retraction is pending (a retraction still
  staging its targets over a purge's batches reads them from the receipts, so they are still written until it is
  staged). An edit goes as an `Update` only to servers that have the object (a receipt or a `Create` in flight there);
  any other server gets a `Create` of the current version, which
  replaces a `Create` or `Update` still waiting for it. An `Update` supersedes earlier `Update`s only.
  `src/domain/deliveries.ts`; `test/deliveries.test.ts` ("VIS-3, VIS-7: a silent recipient", "VIS-3: a Delete reaches
  the inboxes that received the status"), `test/delivery-regressions.test.ts` ("sends a Delete to inboxes whose Create
  is still leased", "retires the receipts of local boosts"), `test/delivery-verify.test.ts` ("boosts that cascade with
  their original", "a destination that never received the Create", "retraction targets in every state"). Peer
  limitation: Misskey ignores `Update` of a Note, so edits do not reach Misskey users. A local boost's unboost records
  its `Undo` with no targets and hides the boost; its job stages the targets (the receipts, kept until then, the earlier
  activities' rows in any state and their unexpanded targets, and the booster's followers at that time), then deletes
  the receipts and the boost (`test/unboost.test.ts`). _Gap (accepted):_ as for a local status's `Delete`, a follower
  who unfollows, or whose inbox changes, between the unboost and the staging, and who has no delivery evidence of the
  boost, misses the `Undo`; so does a server that learned of the boost only from the outbox.
  A remote author's `Delete` of its own public or unlisted original, its author proof verified (ID-1), whether it
  comes from the author's server or another server relays it, is forwarded as received (a relayed one in a
  `fedifyBoth*` profile less its `signature`, which its verified proof does not cover and the relaying server could have
  altered, `relayedOnward` in `src/federation/author-proof.ts`; the author's own keeps it, covered by the author's HTTP
  signature) by each local account holding a
  kept boost of it that is not direct or limited (a converted one, which its booster's followers may not see, forwards
  nothing) or a local quote of it in any state whose quoting status is
  not withdrawn (`quotes.withdrawn`, migration `0091_live_local_quotes`, a copy its triggers keep: a withdrawn one is
  skipped and counts against no cap), for a body of at most `FORWARD_BODY_MAX` (65,536) UTF-8 bytes as serialized
  holding no number JSON cannot carry: one immutable intent per owner, at most `MAX_FORWARD_OWNERS` (16: the boosters
  first by account id, then the owners of the first `MAX_FORWARD_QUOTES` quoting statuses by id (64 across all owners,
  one owner may hold them all; a policy cap, decided on the raw candidates) by account id, so a quote never takes a
  booster's place; a suspended owner's too), signed by it in its own lanes (NET-2), recorded in the
  `Delete`'s first transaction, whose hide fixes the kept boosts (VIS-1). Its audience is its references:
  `Audience.shares`, the boost and the public, unlisted or private quoting statuses, and `receiptShares`, the direct or
  limited ones, each class fixed then (a quoting status's own deletion rewrites its visibility). The forward is staged
  before any of its evidence goes, by three barriers that each stop their batch while it is unstaged: the original's
  job before its boosts are withdrawn or it is removed, its author's purge before each of its statuses is deleted, and a
  quoting status's own deletion before its `Delete` supersedes or stages anything (once that `Delete` has finished
  staging, a `Create` completed later records no receipt, and the forward's evidence walk skips the `Delete`'s
  targets); each boost's withdrawal stages it too. It reaches every share's receipts and the rows and unexpanded
  targets of its earlier activities, and, when a share resolves, the owner's followers by shared inbox as its
  `Announce` or `Create` went, whatever the forwarded `to` says; a direct or limited quote reaches its receipts alone,
  the inboxes its `Create` was delivered to, never a row or target of it in any state (one may never have been sent:
  a delivery that gave up before its POST), so no server that never received such a quote learns of it
  (`test/forward-delete.test.ts` ("sends nothing to an inbox of a Create that gave up, is in flight or is
  unexpanded")).
  In each lane the `Announce` or `Create` goes before the forward, and the forward before the boost's `Undo` (an
  `Announce` still unsent may be dropped once the original is gone). A forward has a subject of its own: it neither
  supersedes nor is superseded by another activity, the stamp's forward (VIS-28), a quoting status's `Update` or
  `Delete` and a withdrawing `Reject` of a `Follow` with the same id included. Its shared-inbox fallback (NET-2) moves
  a row only when the row's provenance names exactly one recipient with a personal inbox on the same origin, whatever
  shared inbox it names since; a row serving several recipients, more than 16, or unknown ones (an inbox a reference
  reached already, or whose delivery of it gave up and is kept) gives up visibly. _Gap (accepted):_ a server that has
  the boost or the
  quote only from the outbox or a fetch is not reached, nor are a quoting status's poll voters or wider reach; an
  inbox whose `Create` of a direct or limited quote is still in flight when the forward stages is not reached (it may
  get the quote and later find the original gone). The staging resolves the references one at a time, the shares then
  the receiptShares, and reads the followers once after them (RES-6).
  _Enforced (main):_ `deleteObject`, `recordForwards`, `stageForwards`, `deleteStatusBatch`, `purgeBatch`,
  `deleteLocalStatusBatch` and `withdrawLocalBoosts` in `src/domain/inbox.ts`, `shareReaches`, `stagedList` and
  `stagedShare` in `src/domain/audience.ts`, `targetsOf`, `stageRetraction` and `forwardFallback` in
  `src/domain/deliveries.ts`; `test/forward-delete.test.ts` ("one intent by the booster", "stages every forward before
  its boost is withdrawn", "moves a row in place only for one recipient", "both forwards deliver in full", "forwards
  nothing through a converted limited boost", "forwards through a local quote in every state", "a direct quote's
  forward reaches its receipts and no follower inbox", "skips a withdrawn quoting status", "the barriers before a
  quote's evidence goes"), `test/migrations.test.ts` ("0091_live_local_quotes").
  A profile change (API or settings page, images, their descriptions and fields included) records an `Update` of the
  actor to Public for the followers, only when the published document changed (a description is published only while
  its image exists); it replaces the earlier actor Updates still waiting, and
  is never turned into a Create. A suspended actor sends none. Publication of a cutover records the same Update for
  each local profile whose images the conversion changed (OPS-8). _Enforced (main):_
  `src/domain/actor-update.ts`, `enqueueActivity` in `src/domain/deliveries.ts`; `test/actor-update.test.ts`.
- **VIS-4: the object endpoint serves public and unlisted local statuses only.** `/ap/o/:uuid` and status documents
  answer for local `public` and `unlisted` statuses, as Mastodon does for an unauthenticated fetch. `private`, `direct`,
  `limited`, remote objects and statuses of suspended accounts answer 404, whether or not the request is signed. The
  Note is built by `noteOf`, the presenter of the outbound `Create`; the outbox lists the same statuses and boosts of
  public or unlisted originals. _Enforced (main):_ `getLocalNote` and `getOutbox` in `src/domain/local-notes.ts`, the
  object and outbox dispatchers in `src/federation/federation.ts`; `test/object-endpoint.test.ts`. A Create or Update of
  a public or unlisted Note sent by reference after an inbox's 413 (NET-2) is fetched here, so this rule and VIS-30
  decide what the receiver gets when it fetches, not when Kopje sends: a status deleted, made unavailable or of a
  suspended author by then answers 404 (`test/delivery-reference.test.ts` ("sends the reference of a status deleted
  meanwhile", "as the Note the inline Create carried")). Legacy aliases the cutover kept answer by the same rule
  (DATA-15): a remote proxy moves to a public original, a legacy image shows only with a servable status. Boosts
  (`Announce` ids) answer 404; Mastodon serves them. The permalink `/@user/:id` shows the same set as HTML, and answers
  every other case (private, direct, limited, a boost, a remote status, another author, a suspended author, no status)
  with the same 404 page; with an ActivityPub `Accept` it serves the object endpoint's Note. A profile page lists only
  the account's public and unlisted statuses. _Enforced (main):_ `webStatusPage` and `webProfilePage` in
  `src/domain/web-pages/`; `test/web-pages.test.ts` ("answers the same 404 for private, direct, limited, boosts, remote,
  another author and nothing", "hides the statuses of a suspended account"). Public pages: _Enforced (main):_ every
  public page reads as an anonymous viewer, whatever session the browser holds: its one Store call is a page read whose
  input has no credential, and its routes read no cookie, so a page is the same with and without a session. A reply's
  parent is linked only when an anonymous viewer may see it, and a hidden parent leaves nothing in the page. Every path
  of a page's shape that no page serves answers the same 404 page as a hidden case. The 404 page carries `noindex` where
  Mastodon serves its web app's shell at the URL, which the path alone decides (`mastodonShell`,
  [web-pages.md](web-pages.md), "Robots"), so a hidden case answers the same bytes as an unknown one at a URL of the
  same shape. The profile's posts tab leaves out replies to others and lists the account's boosts whose boost and
  original an anonymous viewer may see (VIS-6), its first page led by the pins an anonymous viewer may see; its
  posts-and-replies tab lists replies but no boosts, its media tab posts with media, and its tagged tab includes
  replies. Each tab pages both ways by the ids of the read's candidates or by a boundary derived from the request alone
  ([visibility.md](visibility.md), "Read bounds"), so a status hidden by its visibility never supplies a cursor.
  `/tags/:name` lists the hashtag's local public statuses only, replies included and boosts not, by the hashtag
  timeline's rule for an anonymous viewer, paged the same way. A hashtag whose posts are all hidden shows none of them:
  no hidden post, its text or its author's name appears, though its pager may move on by the id of a public post whose
  author is unavailable, as any window does (RES-7). The followers and following pages are listed under VIS-8 and page
  both ways by follow id. The Featured tab (`/@user/featured`) shows the account's featured hashtags as the API lists
  them, at most ten, and the accounts it endorses that R28 lists (VIS-19), paged both ways by account id as the API
  pages them; its pager may move on by the id of an endorsed account that is unavailable, as the API's `Link` header
  does (RES-7), and shows nothing else of it. A local collection's page (`/collections/:id`) shows the collection as R45
  shows it to an anonymous viewer (VIS-33), discoverable or not: its name, owner, description and hashtag, and its
  accepted members that are available, in their order, as many as the page budget admits (RES-3); an unknown id or a
  remote collection's answers the same 404 page, and a suspended owner's 410 as its profile does
  (`src/domain/web-pages/collection.ts`; `test/web-collection-page.test.ts`). A status page shows its thread: the
  ancestors an anonymous viewer may see among the 40 nearest (the walk goes on past those it hides, and a hidden one
  leaves no id, URL or text in the page), and its direct replies that are public or unlisted and that the rule passes,
  oldest first, paged both ways by the ids of the replies' candidates (never a private, direct or limited reply's) or by
  a boundary derived from the request alone. Its other tabs read as the API's lists read for an anonymous client, by the
  same bodies: who boosted it, of its public and unlisted boosts that are not withdrawn (VIS-6), and who favourited it,
  each of the accounts R12 lists; and its accepted quotes whose quoting status is public or unlisted and passes the list
  rule (VIS-27, VIS-28), a quote's reply-to line only when its parent is visible. Each pages both ways by the API's own
  cursor (the boost's status id, the favourite's id, the quoting status's id), or by a boundary derived from the request
  alone, so its pager may move on by the cursor of a row the rule hides, as the API's `Link` header does (RES-7), and
  shows nothing else of it; a private, direct or limited boost, a quote in another state or by a status the anonymous
  audience does not reach is never a candidate, and leaves no id in the page. `src/domain/web-pages/`,
  `src/app/public-pages.tsx`; `test-node/web-pages-boundary.test.ts` ("keeps the page reads anonymous and the web layer
  off the Store"), `test/web-read-seam.test.ts` ("serves the same page with and without a session", "links only the
  parents an anonymous viewer may see", "answers the same 404 bytes for every hidden or unknown page"),
  `test/web-profile-tabs.test.ts` ("walks every tab to both ends, each in the order seeded, past hidden ranges longer
  than a window"), `test/web-tag-page.test.ts` ("walks to both ends in the order seeded, and names nothing hidden",
  "shows nothing of a hashtag whose posts are all hidden"), `test/web-thread.test.ts` ("walks to both ends in the order
  seeded, and names nothing hidden", "shows the visible among the 40 nearest, and each one’s page goes on up", "leaves
  out a hidden parent, and links nothing of it"), `test/web-interaction-tabs.test.ts` ("walk to both ends in the order
  seeded, past runs of left-out accounts longer than two windows, naming nothing hidden", "leave out a withdrawn boost,
  as the API does", "walks to both ends in the order seeded, and names nothing hidden"), `test/web-follow-lists.test.ts`
  ("walk both lists to both ends in follow order, past runs of left-out members longer than two windows"),
  `test/web-featured-page.test.ts` ("walk to both ends in account id order, past runs of left-out accounts longer than
  two windows"), `test/policy-endpoints.test.ts` . The remote-interaction look-up (`/authorize_interaction`) shows a
  remote account only while it is available, and a status only when an anonymous viewer may see it, whatever the
  instance actor was answered with: `resolveInteraction` in `src/domain/interaction.ts`; `test/interaction.test.ts`
  ("shows a status only when an anonymous viewer may see it"). A post's quote (R35) is shown as the presenter shows it
  to an anonymous viewer: the quoted post nested only for an accepted quote of a post the viewer may see by itself, and
  otherwise only its state as text (pending, removed by its author, or not available), so no hidden post's text, author
  or id reaches a page. `src/web/view/post.ts`; `test/web-status-content.test.ts` ("never shows a post the anonymous
  viewer may not see, on the status page, the profile or the embed"). A status page's edit history shows the recorded
  versions of the status the page itself shows (VIS-11: its audience is the status's), newest first, each with its own
  content warning, sensitive flag and emoji and sanitized at the sink (HTML-1); the embed shows none. Which versions fit
  is the page budget's ([response-inventory.md](response-inventory.md), the status page's edit history), and the page
  says how many older ones are left out. `webStatusPage` in `src/domain/web-pages/status.ts`, `src/web/view/history.ts`;
  `test/web-edit-history.test.ts` ("shows the versions only of a status an anonymous viewer may see, and nothing of any
  other", "shows no history on the embed, and reads none for it", "sanitizes each version at the sink, with its own
  emoji"), `test/web-page-maxima.test.ts` ("the edit history at the maxima"). Home, notifications, compose, personal
  lists and the federated timeline stay in clients, as do private, direct and limited posts. No page browses remote
  accounts or posts; remote items link to their origin.
- **VIS-5: lists also apply the viewer's filters**, Mastodon's `StatusFilter`. Feeds, context, notifications, bookmarks,
  favourites, `favourited_by` and `reblogged_by` drop authors the viewer blocks, mutes or domain-blocks. A single status
  by id is not filtered. A mute counts only until it expires (VIS-14), and home also drops a status or boosted
  original that mentions an account the viewer blocks or mutes (`FeedManager#filter_from_home`; VIS-13, VIS-14).
  _Enforced (main):_ `filteredForSql`, `listableSql` and `homeFilterSql` in `src/domain/audience.ts`;
  `test/audience.test.ts`, `test/visibility.test.ts` ("blocked and muted accounts stay out of lists"). _Enforced
  (main):_ a domain block matches an account by its stored domain and by the host of its actor id, the account's side
  normalized (lowercase, no port, no trailing dots) and compared with the block's stored, normalized domain through its
  index (`inDomainSql`, `domainBlocksSql`), everywhere a domain block applies (lists, notifications, relationships,
  inbound Follows and Moves, account search and search resolution), so an account confirmed under another WebFinger
  domain cannot escape a block of the server it lives on; `test/inbox-canonical-address.test.ts` ("applies a block of
  the actor’s host on every path", "never lets a third-party alias replace a confirmed domain or evade a block on it").
  Account search finds an account that is available and not on a domain the viewer blocks (`findableBySql`), and among
  its own results leaves out one that has moved unless the query is its exact address (`accountSearchListedSql`). Search
  resolution answers an account when the viewer may find it (`findableBySql`), a moved one included, and a status by the
  rule of a single status
  (VIS-1, `canView`, as Mastodon's `ResolveURLService` authorizes `show?`) unless the viewer blocks its author's domain,
  a URL of this instance included, which it finds on Kopje's routes with nothing fetched (`localSearchTarget`).
  _Enforced (main):_ `findAccountIds` and `searchAccountIds` in `src/domain/accounts.ts`, `resolveSearch` in
  `src/domain/remote-statuses.ts`; `test/inbox-statuses.test.ts` ("answers a status by the single-status rule"),
  `test/search-local-urls.test.ts` ("answers only what the viewer may see"), `test/policy-endpoints.test.ts`.
- **VIS-6: a wrapper reveals nothing its target hides.** A boost is visible only if its original is; boosting is limited
  to `public` and `unlisted` statuses and one's own `private` ones (`StatusPolicy#reblog?`). _Enforced (main):_
  `viewableSql`; `test/visibility.test.ts` ("a boost of an original the viewer may not see is hidden with it"),
  `test/statuses.test.ts` ("refuses to boost direct and others’ private statuses"). A profile's posts tab shows a boost
  only while an anonymous viewer may see the boost and its original, never one of a private original or of an
  unavailable author's post, and a boost's card or stub names its original (VIS-4): _Enforced (main):_ `webProfilePage`
  in `src/domain/web-pages/profile.ts` (accountStatuses, R11); `test/web-profile-tabs.test.ts`,
  `test/web-read-seam.test.ts` ("stubs a boost by its original, local or remote"). A quote embeds its quoted status only
  as VIS-27 allows. _Enforced (main)_ for inbound boosts: an `Announce` is stored only for an original that is public,
  unlisted or the booster's own, decided before anything is stored, so a boost of a private, direct, limited or
  unfetchable object stores nothing (neither the boost nor the fetched original); a stale stored author is refreshed
  first; a refresh is not content; a gone author refuses the original; an embedded copy of someone else's object is
  never trusted (it is fetched); a boost of an unlisted original stays out of the public timelines. The boost's own
  audience is kept: the known accounts its `to` and `cc` address are its silent recipients (bounded like a status's), so
  the audience rule decides who sees the wrapper, and a reblog notification is written and shown only while its
  recipient may see the sender's boost as well as the original (`shownSql` in `src/domain/audience.ts`, for local boosts
  too); `test/inbox-statuses.test.ts` ("VIS-6: a boost of a private, direct or unfetchable object stores nothing",
  "VIS-6: a boost of an unlisted object stays out of the public timelines"), `test/inbox-stale-authors.test.ts` ("VIS-6:
  a private original by a stale author stores no status or boost; the author is refreshed"),
  `test/inbox-statuses-edge.test.ts` ("notifies a
  local author of a private boost only if they may see the boost", "hides an already written notification once its
  recipient may no longer see the boost").
- **VIS-7: silent recipients see, but are not mentioned.** A silent mention grants VIS-1 access only. It never appears
  in `mentions` and never produces a mention notification. _Enforced (main):_
  `src/domain/status-presenter.ts`, `src/domain/notifications.ts`; `test/visibility.test.ts` ("none for a silent
  recipient").
- **VIS-8: a pending follow grants nothing.** A follow of a locked local account or of any remote account starts
  `pending`; only `accepted` follows count, appear in follower lists, or grant `private` access. _Enforced (main):_
  `follow` in `src/domain/account-actions.ts`; `test/accounts.test.ts` ("requests a locked or remote account", "lists
  following without pending requests"). `GET /api/v1/accounts/familiar_followers` reads accepted follows on both sides
  only, leaves out suspended accounts and the followers the viewer filters out of lists (VIS-5, VIS-14, VIS-15: blocks,
  mutes while they apply, domain blocks; `filteredForSql`), and shows no follow that the followers and following lists
  would not show the same viewer: _Enforced (main):_ `familiarFollowers` in
  `src/domain/accounts.ts`; `test/account-reads.test.ts` ("counts accepted follows only (VIS-8)", "leaves out
  accounts the viewer blocks or mutes", "shows a follower whose mute has expired, and hides one on a domain the viewer
  blocks", "shows no more than the followers and following lists show"). The followers and following lists
  (`GET /api/v1/accounts/:id/followers` and `/following`, Mastodon 4.5's `FollowerAccountsController` and
  `FollowingAccountsController`) read the viewer from an optional token and list nothing when the account is suspended,
  or, to anyone but the account itself, when it hides its network (`hide_collections`, set through `update_credentials`
  or the profile update) or blocks the viewer; other viewers do not see the accounts they block, mute (while the mute
  applies) or are blocked by. The public followers and following pages read the same lists as an anonymous viewer and
  leave out an unavailable member, which the API lists redacted; an account that hides its network, which its settings
  page sets too (WEB-4), shows its counts and no list: _Enforced (main):_ `webFollowsPage` in
  `src/domain/web-pages/follows.ts` (`listFollowsWithin`); `test/web-follow-lists.test.ts` ("is set from the settings
  page, with its anti-forgery token, and then the lists show only their counts"). Familiar followers show no followers
  of an account that hides its network, to anyone, the account itself included, and leave out a follower that hides its
  own (Mastodon's `FamiliarFollowersPresenter`). The ActivityPub followers and following collections of a suspended
  actor answer 404, and those of an actor that hides its network show `totalItems` only and answer a page with 403. A
  remote account's setting is learned as Mastodon's ProcessAccountService learns it (its followers or following
  collection shows no first page) and hides its lists the same way; one Kopje has not learned yet hides nothing, and a
  collection that cannot be read for now leaves what was learned unless the other one is known to hide its items. Both
  collections are fetched in every sync, the followers even once the following hides (for their counts, as Mastodon
  fetches them); one past the network part's caps (`NETWORK_CAPS`, RES-6) is unreadable and hides, as any collection
  that cannot be read does (`src/federation/collections.ts`, `accounts.hide_collections`;
  `test/remote-collections.test.ts`). _Enforced (main):_ `followListsShownSql` and `followListedSql` in
  `src/domain/audience.ts`, `listFollows` and `familiarFollowers` in `src/domain/accounts.ts`, `getCollection` in
  `src/domain/actors.ts`; `test/accounts.test.ts` ("follower lists for the viewer (R13)"), `test/account-reads.test.ts`
  ("shows no followers of an account that hides its network"), `test/federation.test.ts` ("shows only the size of the
  collections of an actor that hides its network"), `test/policy-oracle.test.ts`, `test/policy-endpoints.test.ts`.
  Suggestions count only accepted edges readable under R13 and R12 (R39). Mastodon does not apply all of Kopje's
  source checks. Accepted inference from the raw edge window is described in
  [Suggestions](visibility.md#suggestions-r39). _Enforced (main):_
  `suggestionSourceSql` and `suggestionCandidateSql` in `src/domain/audience.ts`, `suggestions` in
  `src/domain/suggestions.ts`; `test/suggestions.test.ts`, `test/policy-endpoints.test.ts`.
- **VIS-9: only the followed side accepts.** A pending follow of a local account becomes `accepted` only by that
  account's own authorize call, or by the unlock job its own unlocking starts (`unlock-accepts.ts`); a pending remote
  follow only by an `Accept` that passes ID-6. _Enforced (main):_
  `answerFollowRequest` in `src/domain/account-actions.ts` (`POST /api/v1/follow_requests/:id/authorize` and
  `/reject`, the viewer from the credential; a remote requester gets the Accept or Reject at its shared inbox, or its
  personal inbox without one), and the inbound `Accept`, matched first by the `follows.uri` of our Follow;
  `test/inbox.test.ts` ("Accept: only the target of our Follow accepts it"), `test/inbox-regressions.test.ts` ("with
  outbound delivery").
- **VIS-10: a notification is emitted once.** It is written only if the recipient is local and may see the status, and
  only when new under its natural key; a repeat inserts nothing (`update` replaces the previous one). The update fan-out
  notifies the quoted account of an accepted quote and each active mention, each without a kept notification, as
  Mastodon's does (`fan_out_on_write_service.rb:62-75`, `local_notification_worker.rb:15-16`): a `quote` or `mention`
  notification its recipient dismissed or cleared is written and pushed again at the author's next significant edit,
  reset of an accepted quote by a new stamp or policy-only edit, and at a quote state change Mastodon broadcasts (a
  stamp's `Delete` that revokes the accepted quote it approved, the `Delete` of a local quote's stamp, the revoke API,
  an `Accept` of a local quote's request, and a round's decision that moves the state of a work whose first
  verification is a same-version `Update`'s that reset nothing or a relayed `Delete`'s recheck, or that follows a
  failure that may pass: `quotes.broadcast`; `fanOutQuoteChange` in `src/domain/quotes.ts`); a kept one is a repeat.
  Its push is sent only for a newly inserted row. A
  remote favourite notifies when it is created and its notification goes with it, as Mastodon's does: a further `Like`
  it tracks notifies nothing, and an `Undo` followed by the next reaction's `Like` notifies (and pushes) again, while
  the reverse order does not;
  `test/inbox-reactions.test.ts` ("VIS-10: the favourite notification follows the aggregate"). _Enforced (main):_
  `notify` in `src/domain/notifications.ts`; `test/statuses.test.ts` ("a retry has no second side effect"),
  `test/timelines.test.ts` ("notifies followers who asked to be notified, once"), `test/follow-answers.test.ts`
  ("authorizing a request through the API notifies the new follower"); the update fan-out: `notifyEdited` in
  `src/domain/update-fan-out.ts`, `test/edit-fan-out.test.ts` ("…but not one alice holds: the same row, no new
  push", "…but not a kept one: the same row, no new push", "a local quote's stamp Delete fans out its status once; a
  repeated Delete none", "an approval Update notifies when the round accepts the quote, not before", "a new stamp on
  an accepted quote notifies at the Update; its acceptance by the round notifies no more", "…and from a same-version
  Update's work whose fetch it raced: its acceptance notifies"). Push: _Enforced (main):_ `notify` records pushes for
  the row it inserted only, never for a repeat (`queuePushes` in `src/domain/notifications.ts`);
  `test/push-send.test.ts` ("pushes every notification type Kopje emits, once each (VIS-10)").
- **VIS-11: earlier versions keep the original audience.** Edit history and earlier versions are visible only to the
  status's original audience, and an edit of a non-public status never widens that audience (a recipient added by an
  edit does not see earlier versions). This differs from Mastodon on purpose. _Enforced (main):_
  `editStatus` in `src/domain/statuses.ts`; `test/statuses.test.ts` ("a mention added by editing a direct status adds no
  recipient").
- **VIS-12: metadata reveals no hidden status.** Presenter fields never disclose a status the viewer may not see:
  `last_status_at` ignores `direct` and `limited` statuses; `in_reply_to_id` and `in_reply_to_account_id` follow an
  explicit rule for a parent the viewer may not see; `reblogged_by` lists only `public` and `unlisted` boosts and both
  interactor lists only accounts the viewer may see; a write response (such as deleting a boost) applies VIS-1 to every
  status it embeds, and `source` appears only on the viewer's own status. Aggregate counters are excepted (see accepted
  risks), and so is a replies refresh's `result_count`, which counts the statuses the refresh created whoever may see
  them, as Mastodon's (`test/async-refreshes.test.ts`, "starts for a signed-in reader and is named, while it runs, to
  any reader"). Parent references follow Mastodon: `in_reply_to_id` and `in_reply_to_account_id` are shown even when the
  parent is hidden, because they belong to the reply (its ActivityPub object carries `inReplyTo` to every recipient);
  the parent itself stays behind VIS-1. _Enforced (main):_ `src/domain/status-presenter.ts`, `src/domain/statuses.ts`,
  `ACCOUNT_COLUMN_MAP` in `src/domain/account-columns.ts`; `test/statuses.test.ts` ("review regressions"). A tag's
  `history` is an anonymous public aggregate: it counts only public originals (as Mastodon's `Trends::Tags`) of
  available accounts, the same for every viewer whatever they block or mute (an author the caller blocks still counts),
  so it counts no status the caller may not see. `GET /api/v1/tags/:id` and the writes on one hashtag apply the rule in
  the query with no row limit, so hidden statuses cannot change the public counts. The lists (v2 search hashtags,
  `followed_tags`, `featured_tags/suggestions`) count the newest 20 entries of the hashtag's public range of the 7 days,
  raw, before the rule (`LISTED_HISTORY_ROWS`), and the trends lists the newest 200 (`TREND_HISTORY_ROWS`): newer public
  boosts and public statuses of unavailable authors take slots and make a list undercount (one counted status behind
  more than the cap of those lists 0, the single hashtag 1), never count what is hidden. _Enforced (main):_ `tagHistory`
  in `src/domain/tags.ts`; `test/tags.test.ts` ("shows a tag with seven days of history", "leaves out the statuses of a
  suspended account", "keeps the public history whatever hidden statuses the window holds", "counts public statuses
  only"), `test/tag-history.test.ts` , `test/policy-endpoints.test.ts` . The trends lists (R41) are bounded the same
  way: hashtag trends are counted by the cron's round from public originals of available accounts only, and a trending
  status passes the anonymous public timeline's rule (`trendableStatusSql`) and then R8 for the viewer. Link trends
  count plain public originals of available authors and their public boosts by available boosters, by publication day,
  and a link's `history` the newest 200 public copies of the 7 days and 20 public boosts of each, 200 in all, raw,
  before the rule (MD-5); every walk of a link's copies and of an original's boosts reads a public-only index
  (`status_cards_public_link`, `statuses_public_boosts`), so unlisted, private, direct and limited activity changes no
  score, admission, history or card shown, and newer unlisted rows never take a raw slot. `status_cards.public` is 1
  only on an attached card with a final URL whose status is public (migration `0071_link_trends`'s triggers, imports
  included); every walk also checks `visibility = 'public'` and `reblog_of_id IS NULL` live, since an import links
  `reblog_of_id` after its rows. A listed link shows its qualifying public copy's card, the same for everyone. Its
  timeline answers only while trends are on and the link is listed and allowed now, and reads a window of its public
  copies through the same index, then R8 (R2 with no viewer) and public originals by discoverable authors who have not
  moved. _Enforced (main):_ `src/domain/trends.ts` (`trendsRound`, `trendingStatuses`, `trendingLinks`, `linkHistory`,
  `listedTrendLinkSql`), `linkTimeline` in `src/domain/timelines.ts`; `test/link-timeline.test.ts`;
  `test/trends-round.test.ts`, `test/trend-links-round.test.ts` ("who counts", "what unlisted activity cannot change",
  "a remote delete’s hide step"), `test/trend-dump.test.ts` ("link trends in dumps"), `test/policy-endpoints.test.ts`
  ("shows no viewer a status the model does not allow, and lists exactly what it allows") . The instance activity
  (`GET /api/v1/instance/activity`) is an anonymous public aggregate too, the same answer for every caller: `statuses`
  counts each local public or unlisted status and boost when it is created (Mastodon's `Status#distributable?`), never a
  private, direct or limited one, and a later deletion takes nothing back; `logins` and `registrations` count local
  accounts per window and name none (`activity_logins` holds account ids and is never presented). What weekly logins
  tell of a small instance is an accepted risk. _Enforced (main):_ `src/domain/instance-activity.ts`;
  `test/instance-activity.test.ts` ("counts local public and unlisted statuses and boosts once, at creation, and nothing
  else"), `test/setup.test.ts` ("records the account's registration and its first login with the bootstrap", "a failure
  at the first login's insert, after the registration is counted, rolls it back"); `test-node/activity-writers.test.ts`
  is the inventory of the writers of local statuses and accounts, so a new one needs a witness of its own. An annual
  report's top status is a stored id: the presenter shows it, and the status, only when `viewableStatusIds` admits it
  for the owner (R3), so one deleted or withdrawn since, or an imported row naming a status the owner may not see,
  discloses nothing (R44). _Enforced (main):_ `src/domain/annual-reports.ts`; `test/annual-reports.test.ts` ("presents
  the report as REST::AnnualReportSerializer, its top status only while the owner may view it").
- **VIS-13: a block cuts both ways, as Mastodon's does.** A local block ends the follows between the two accounts in
  both directions and in either state. A remote `Block` (one that passes ID-6) does what Mastodon's
  `ActivityPub::Activity::Block` does (`block.rb:14-16`): it ends the blocker's accepted follow with a `Reject` that
  withdraws it (`UnfollowService`, `unfollow_service.rb:35-36`) and the local account's follow and request of the
  blocker, and keeps the blocker's pending request; if the ended follow's id cannot be recorded as retracted (ID-7), the
  `Block` changes nothing. An `Accept` of the withdrawn follow not yet sent is superseded and never sent (NET-2), except
  for a follow stored without an id, as an import may leave it: its `Accept`, like a local block's, is not superseded,
  so one waiting in the `Reject`'s lane goes before it and one given up may still be retried by the operator. While a
  block lasts the blocked account may not start a follow of the blocker (a remote `Follow` from it is answered with a
  `Reject`). The blocker's kept request may still be authorized or rejected by the local owner, and unlocking authorizes
  it, as Mastodon's `AuthorizeFollowService` and `FollowRequest#authorize!` check no block; a `Follow` from a remote
  blocker is taken as any other, since it may arrive after its `Block` and Mastodon's `follow.rb:18` refuses only a
  follower the target blocks. Once such a follow is accepted, the local account's statuses reach the blocker as any
  follower's, and the blocker's still do not reach the local account. The blocked account sees nothing of the blocker
  (VIS-1) and cannot favourite or boost the blocker's statuses (an inbound `Like` or `Announce` of one is ignored, where
  Mastodon stores it and only filters its notification), and nothing from the blocked account reaches a local blocker:
  no list shows it (VIS-5), and no notification of it is written or shown, including a mention or reply that mentions or
  answers it and a post notification (`notify`) of a status that mentions it. Relationships show `blocking` and
  `blocked_by`. A local block of a remote account sends, in order, the `Undo` of our follow, a `Reject` of theirs (one
  that withdraws it if it was accepted) and the `Block`; an unblock sends the `Block`'s `Undo`. A `Block` still waiting
  is sent all the same, ahead of its `Undo` in the lane: the `Undo` supersedes it only so that an operator's retry of it
  is refused. All go to the blocked account only (NET-2). After the block, the blocked account is no recipient of the
  blocker's statuses: a new status or an edit does not mention it (the name stays text, as Mastodon's
  `ProcessMentionsService` drops the mention), and an activity that carries content (`Create`, an `Update` of a status,
  `Announce`) recorded after the block is neither addressed nor delivered to it; a `Block`, `Reject`, `Undo` or `Delete`
  still reaches it and names it in `to` or `cc` as it would anyone (`recipientsFor` and `outboundKind` in
  `src/domain/audience.ts`). Deliveries queued before the block are sent as queued, as in Mastodon (see the accepted
  risks). A local block always applies: the ended remote `Follow` is recorded as retracted (ID-7) only within that
  actor's retraction cap, since the block itself refuses the actor's Follows while it lasts. _Enforced (main):_ `block`
  and `unblock` in `src/domain/blocks.ts`, the inbound `block` in `src/domain/inbox.ts`, `resolveMentions` and
  `editStatus` in `src/domain/statuses.ts`, `audienceTargets` in `src/domain/deliveries.ts`, `shownSql` and
  `homeFilterSql` in `src/domain/audience.ts`, `homeTimeline` in `src/domain/timelines.ts`, `mayInteract` in
  `src/domain/inbox.ts`; `test/blocks.test.ts` ("blocks a local account", "sends a remote account Undo Follow, Reject
  and Block", "applies an inbound Block and its Undo", "an inbound Block by a follower", "blocked recipients", "mentions
  of blocked and muted accounts", "names and reaches the author in the Undo of a boost"), `test/inbox.test.ts` ("records
  a Block, ends both follows"), `test/follow-answers.test.ts` ("an inbound Block by an accepted follower sends one
  withdrawing Reject and no Accept of it"), `test/policy-writes.test.ts` , `test/inbox-statuses.test.ts` ("ignores a
  Like by an actor the author blocks", "ignores a boost by an actor the author blocks"), `test/follow-lifecycle.test.ts`
  .
- **VIS-14: a mute hides only for the muter, and only while it lasts.** A mute is never federated and changes nothing
  the muted account sees or may do. It keeps the muted account out of the muter's lists (VIS-5) and home, including
  others' statuses that mention it, and, unless created with `notifications=false`, out of the muter's notifications
  (a mention or reply that mentions or answers it included); a post notification (`notify`) of a status that
  mentions it, or that the muted account wrote, is left out whether or not the mute hides notifications, as home leaves
  the status out (Mastodon's `FeedInsertWorker`), and so is its push. A mute with a duration applies until its
  `expires_at`, judged at the time of each request or write (the credential's time, or the activity's), so it stops
  applying at its time whether or not the sweep has removed it; the inbound sweep removes 100 expired mutes per call
  (RES-4). A `Move` carries the muter's active mutes to the target with their expiry, replacing an expired mute of the
  target but never an active one (`move` in `src/domain/inbox.ts`; `test/inbox.test.ts` ("carries an active mute over an
  expired one")). _Enforced (main):_ `activeMuteSql`, `filteredForSql`, `homeFilterSql` and `shownSql` in
  `src/domain/audience.ts`, `mute` in `src/domain/blocks.ts`; `test/blocks.test.ts` ("hides the muted account from
  timelines and search", "stops applying an expired mute at its time", "keeps the viewer's own statuses in home",
  "leaves out post notifications from a sender the recipient mutes"), `test/push-send.test.ts` ("PUSH-3: pushes no post
  notification of a sender the recipient mutes").
- **VIS-15: a domain block hides the domain and ends the relationships with it.** A user's domain block matches every
  account whose stored domain or actor host is the domain, exactly (Mastodon's `AccountDomainBlock` matches no
  subdomains; `inDomainSql`, `domainBlocksSql`), and hides them as VIS-5 says; following an account there is refused, a
  `Follow` from one is rejected, and none of the user's statuses mentions or is addressed to one (as VIS-13); an account
  there may not see the user's public and unlisted statuses as a viewer (Mastodon's `StatusPolicy#show?`,
  `author_blocking_domain?`; `visibleSql`), so its `Like` or `Announce` of one is ignored; a boost of a
  status by an account there, which Mastodon allows, leaves its author out of the `Announce`'s addressing and audience
  (`boostAnnounce` in `src/domain/activities.ts`, for the delivered `Announce` and the outbox's copy); the boost's
  `Undo`, a retraction, names and reaches the author all the same.
  As Mastodon 4.5's `AfterBlockDomainFromAccountService` does, the user's follows to and from accounts there end, in
  either state: each follower gets a `Reject`, each of our follows an `Undo`. That is a durable cleanup
  (`domain_block_cleanups`, progress kept as a cursor over follow ids up to the newest follow when the domain was
  blocked) done in batches that each scan 500 follows (RES-6, RES-7): the first in the request, the rest in the jobs
  rounds the Queue and the cron run (a family of its own, RES-5), until done; the next cleanup is picked through an
  index (`domain_block_cleanups_next`). Until then, followers there are left out of the targets of anything that carries
  content recorded after the block; a profile `Update`, a `Delete` or an `Undo` still reaches them, as Mastodon 4.5
  sends those to `followers.inboxes`. An unblock
  stops the cleanup: what it removed stays removed. The domain is normalized (lowercase, punycode, no trailing dot or
  slash) and this instance's own domain is refused. _Enforced (main):_ `blockDomain` and
  `runDomainBlockCleanups` in `src/domain/blocks.ts`, `jobsRound` in `src/jobs/queue.ts`, `audienceTargets` in
  `src/domain/deliveries.ts`; `test/blocks.test.ts` ("ends our follows there with an Undo and theirs
  with a Reject", "finishes the cleanup in later rounds", "stops the cleanup when the domain is unblocked", "reads a
  bounded number of rows to block a domain", "picks the next cleanup through an index", "normalizes the domain", "sends
  a profile Update, but no new status, to a follower on a domain the cleanup has not reached yet").
- **VIS-16: a list shows its owner nothing home would hide, and nobody else anything.** A list belongs to a local
  account; to anyone else it is not found, read or written (Mastodon's `List.where(account: current_account)`). Its
  members are the owner and accounts the owner follows or has asked to follow (`ListAccount#validate_relationship`),
  and a member leaves the owner's lists when that follow ends, whatever ends it (an unfollow, a block either way, a
  domain block's cleanup, a `Reject`, a purge, a `Move`, which carries the membership to the target as Mastodon's
  `FollowMigrationService` does): a trigger deletes the rows with the follow, so no path can forget it, and a later
  follow does not bring a member back. The list timeline shows the public, unlisted and private statuses of active
  members (the owner, and accounts followed with an accepted follow) through `homeFilterSql` (VIS-1, VIS-5, VIS-13 to
  VIS-15) and the follow's options, with the list's `replies_policy`; a pending member contributes nothing. An
  exclusive list only removes its members' statuses from the owner's home; post notifications are unchanged, as
  Mastodon's `FeedInsertWorker#notify?` lets `:skip_home` through. _Enforced (main):_
  `src/domain/lists.ts`, `listTimeline` and `EXCLUSIVE_MEMBERS` in `src/domain/timelines.ts`, migration
  `0007_list_members` (trigger `list_members_follow_ended`), `moveBatch` in `src/domain/inbox.ts`; `test/lists.test.ts`,
  `test/inbox.test.ts` ("list members and inbound activities"), `test/migrations.test.ts`,
  `test/policy-endpoints.test.ts`, `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`.
- **VIS-17: a conversation shows its owner only what the owner may see, and nobody else anything.** A conversation
  belongs to a local account; to anyone else it is not found, read, marked or deleted (Mastodon's
  `AccountConversation.where(account: current_account)`). It is written when a direct status is stored, for its local
  author and for each local account the notification rule lets it notify of the mention (VIS-10, VIS-13, VIS-14), and a
  status leaves it with its row however the status is deleted (a trigger, so no deletion path can forget it). It is
  keyed by the thread each status is stored with (`statuses.thread`), which no delete changes; a received status's
  named `conversation` is taken whatever its origin (Mastodon's `conversation_from_uri`), which lets a sender group only
  its own statuses within a conversation it is a participant of. Accepted costs (RES-7): dismissing a conversation
  deletes all of its rows in one transaction (a few reads and a write each, no recount of its last status), and a block
  reads the blocker's conversations to find those with the blocked account; both are a local user's action on their
  own data, and rare. Its last
  status is shown only while the read rule (VIS-1) lets the owner see it and it is not a boost, which no writer links
  and only a restored row can name (RES-3), else as null; a block ends the blocker's conversations with the blocked
  account. _Enforced (main):_ `src/domain/conversations.ts`,
  `src/domain/conversation-rows.ts`, migration `0009_conversations` (triggers `statuses_thread` and
  `conversation_statuses_removed`);
  `test/conversations.test.ts`, `test/migrations.test.ts`, `test/policy-endpoints.test.ts`,
  `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`.
- **VIS-18: a filter changes only what its owner is told.** Filters (`CustomFilter`) belong to a local account; another
  account's filter, keyword or filter status is not found, read or written. They apply after the read rule (VIS-1,
  VIS-5), in the presenter, for their owner only: each status presented to the owner carries in `filtered` the owner's
  active filters that match it, whatever their context and action, and the client decides by context, as Mastodon's;
  nothing is removed on the server. Nothing a filter reports names a status other than the one it is on or its original.
  A filter status is accepted only for a status the owner may view; one they may not view is refused as a missing status
  is ("Status must exist"), so the two cannot be told apart, and it is listed by id only. Matching is bounded (RES-1,
  RES-7): at most 50 filters per account, 20 keywords of 512 characters per filter and 200 statuses per filter, each
  status matched on at most 10,000 code units of its text and the statuses of one response on 400,000 together, shared
  by water-filling (short texts whole, long ones up to one level; a page of 40 is always matched in full, but a keyword
  deep in a long status of a very large response may be missed, while filter statuses always match). The level is set
  from each status's stored measure (`statuses.filter_text_units`), or for an unmeasured one from an upper bound of its
  text in bytes, so an answer of unmeasured statuses may be cut where its texts would fit; each cut is charged once,
  when it is fixed, and is also bounded by what is left of the 400,000, so the answer stays within it whatever the
  stored figures say (`test/filter-text-units.test.ts`). Each keyword is an escaped literal pattern (the `iu` flags, no
  quantifier) that cannot backtrack. _Enforced (main):_ `src/domain/filters.ts`, `src/domain/status-presenter.ts`,
  migration `0012_filters`; `test/filters.test.ts` , `test/policy-filters.test.ts` , `test/policy-bounds.test.ts` .
- **VIS-19: a private note is its author's alone, and an endorsement lasts only as long as the follow.** A note
  (`AccountNote`) on an account is shown only to the local account that wrote it, as the `note` of its Relationship with
  that account; no other read path reads the notes (`test-node/policy-boundary.test.ts`), and they are never federated.
  An endorsement (`AccountPin`) needs the endorser's accepted follow of the account, and goes when that follow ends,
  whatever ends it (an unfollow, a block either way, a removal from followers, a domain block's cleanup, a `Reject`, a
  `Move`, a purge): a trigger deletes it with the follow, so no path can forget it, and a later follow does not bring it
  back. Endorsements are public, as Mastodon 4.5's: an account's list is shown to anyone while the account is available,
  leaving out unavailable endorsed accounts (R28), through the API and the profile's Featured tab alike
  (`accountEndorsementsWithin`). They are not federated (Mastodon 4.5's actor has no endorsements collection). A remote
  account's purge deletes the endorsements of it and the notes on it within its batches (RES-6). _Enforced (main):_
  `src/domain/endorsements.ts`, `setNote` and `relationshipsOf` in `src/domain/accounts.ts`, `removeFromFollowers` in
  `src/domain/blocks.ts`, `purgeRelationships` in `src/domain/inbox.ts`, migration `0014_account_notes_and_pins`
  (trigger `account_pins_follow_ended`); `test/account-relations.test.ts`, `test/inbox.test.ts` ("endorsements and
  inbound activities"), `test/inbox-regressions.test.ts`, `test/migrations.test.ts`, `test/policy-oracle.test.ts`,
  `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`, `test/policy-endpoints.test.ts` .
- **VIS-20: a followed hashtag brings into home only what home may show, and featured hashtags show only their counts.**
  The hashtags a local account follows are its own: only it lists them, and only its home and its Tag entities read them
  (R29). Home shows a followed hashtag's public originals, not boosts, through `homeFilterSql` (VIS-1, VIS-5, VIS-13 to
  VIS-15: nothing of an author or a mentioned account the viewer blocks or mutes, of an author who blocks the viewer or
  whose domain the viewer blocks), as Mastodon's `FeedManager#filter_from_tags?`; never an unlisted, private, direct or
  limited status, which the hashtag index it reads does not hold. Its cost is bounded (RES-7): a window of a page per
  followed hashtag, at most 100 hashtags. A featured hashtag shows how many of the account's public and unlisted
  statuses carry it and the date of the newest, never which; an unavailable account shows none (VIS-1). The Featured
  tab's link opens the account's tagged page, which lists only what its profile shows anonymously (VIS-4); the featured
  record itself shows no status. The counts are kept on write, so no read counts the account's history; featuring a
  hashtag counts the account's own history once, and deleting or editing the newest tagged status walks back to the one
  before it, as Mastodon does (accepted: a local user's action on their own data). _Enforced (main):_
  `src/domain/tags.ts`, `src/domain/featured-tags.ts`, `homeTimeline` in `src/domain/timelines.ts`, `TagWindows` in
  `src/domain/audience.ts`, migration `0016_tags`; `test/followed-tags.test.ts`, `test/featured-tags.test.ts`,
  `test/web-featured-page.test.ts` , `test/policy-endpoints.test.ts`, `test/policy-bounds.test.ts`,
  `test/migrations.test.ts`.
- **VIS-22: a pin shows only what its status shows, and a conversation mute is its owner's alone.** A pin
  (`StatusPin`) is of the pinner's own status, never a boost or a direct or limited one, at most five per account
  (`StatusPinValidator`), a remote account's at most `MAX_REMOTE_PINS` (20) as learned from its collection; storage
  holds the same limits for imported rows (RES-4). Pins are public, as Mastodon's:
  `GET /api/v1/accounts/:id/statuses?pinned=true` lists them through the account statuses rule (R11, VIS-1), so a viewer
  sees only the pins it may see; the actor's `featured` collection serves the Note of a public or unlisted pin, as the
  object endpoint does (VIS-4), and only the uri of any other; `Add` and `Remove` carry the uri alone to the pinner's
  followers (R23). A conversation mute (`ConversationMute`) is read only by the policy module (`conversationMutedSql`,
  `test-node/policy-boundary.test.ts`): it shows in its owner's `muted` and keeps notify from writing a notification
  about a status of the muted conversation (`notifiedSql`, R15 with R31); it is never federated. A remote status's
  removal deletes its pins within its batches (RES-6). _Enforced (main):_ `src/domain/status-actions.ts`, `getFeatured`
  in `src/domain/local-notes.ts`, `featuredActivity` in `src/domain/activities.ts`, `accountStatuses` in
  `src/domain/timelines.ts`, the presenter's viewer flags, `notifiedSql` and `conversationMutedSql` in
  `src/domain/audience.ts`, `deleteStatusWithin` in `src/domain/inbox.ts`, migration
  `0018_status_pins_and_conversation_mutes`; `test/status-actions.test.ts`, `test/inbox-regressions.test.ts`,
  `test/migrations.test.ts`, `test/policy-oracle.test.ts`, `test/policy-endpoints.test.ts`,
  `test/policy-bounds.test.ts`, `test/policy-writes.test.ts`.
- **VIS-23: a notification policy only withholds from its owner, and its requests are its owner's alone.** A local
  account's policy (`NotificationPolicy`) is applied as `notify` writes (R15, `notificationPolicySql`), after the rules
  that refuse a notification (VIS-10, VIS-13, VIS-14): it can drop or filter a notification the recipient would be
  shown, never show one they would not. A filtered notification reveals no more than a shown one would: it is written
  only if R15 lets it through, it is left out of every list, grouped list and unread count unless its owner asks for
  filtered ones (`include_filtered`, `account_id`), and every read of it still applies R15 at the time of the read; it
  is never pushed (PUSH-3) and a filtered private mention joins no conversation until its request is accepted. A read
  that shows it (`include_filtered`, `account_id`, or by id) presents it with `filtered: true`
  (`REST::NotificationSerializer`), and only a row whose stored value is integer 1 reads as filtered; every other
  notification, the grouped ones, the requests and the streaming `notification` event (VIS-26) carry no `filtered`. A
  request (`NotificationRequest`) names the sender, how many of its mentions were filtered (at most 100) and the last
  one's status, shown only if the owner may still see it (R2); it, the policy, its permissions
  (`NotificationPermission`) and the work an answer leaves are read and answered only by their owner, and anyone else's
  request is not found. Blocking the sender deletes the pair's request and permission (Mastodon's `BlockService` and
  `AfterBlockService`); a domain block keeps the permissions, which a sender there cannot use while the block lasts
  (R15). Nothing of them is federated: the sender cannot tell a filtered or dropped notification from a shown one. Their
  cost is bounded (RES-6, RES-7): the lists and counts read the partial index of unfiltered notifications
  (`notifications_unfiltered`), so a sender's filtered notifications cost them nothing; the requests are paged by their
  index and the summary reads at most 100; a request's count is kept as it is written; the private mention walk reads at
  most 101 statuses; the bot condition reads the sender by key; answering a request, or a bulk form of at most 100 ids,
  walks at most 2,000 of the senders' notifications in the request and the rest in the inbound job rounds; and a remote
  sender's purge deletes its requests, permissions and jobs within its batches. _Enforced (main):_
  `notificationPolicySql` and `UNFILTERED_SQL` in `src/domain/audience.ts`, `notify`, `NOTIFICATION_COLUMNS` and
  `notificationStream` in `src/domain/notifications.ts`, `src/domain/notification-requests.ts`,
  `src/domain/notification-groups.ts`, `src/domain/push.ts`, `purgeRelationships` and `STATUS_CHILDREN` in
  `src/domain/inbox.ts`, `notifyCreated` in `src/domain/remote-statuses.ts` (which marks a tagged, unaddressed mention
  limited), migrations `0020_notification_policies` and `0095_notification_policy_bots`;
  `test/notification-policy.test.ts` ("dismisses in bulk a sender with more filtered notifications than the request’s
  batches; the job rounds delete the rest") , `test/inbox-statuses.test.ts` ("a mention a remote Create tags but does
  not address"), `test/streaming/streaming.test.ts`, `test/policy-endpoints.test.ts`, `test/policy-writes.test.ts`,
  `test/policy-bounds.test.ts`, `test/migrations.test.ts`, `test/notification-policy-dump.test.ts`,
  `test/cascade-guard.test.ts`.

- **VIS-25: a report reveals to the servers it is forwarded to only what its reporter may see, and never its reporter.**
  A report (`Report`) is its reporter's: it is read only where it is written and answered once to its reporter (R34,
  `test-node/policy-boundary.test.ts`), and goes with the reported account's purge. It names an available account and
  only statuses of that account the reporter may see by the account statuses rule (R11, VIS-1); any other status refuses
  the whole report as not found, so a report cannot probe for a status the reporter may not see. Forwarded (only for a
  remote account and `forward`), it is a `Flag` from the instance actor carrying the reporter's comment and the uris of
  the account, its reported statuses and its reported collections (any of the account's, whatever their visibility, as
  Mastodon's `@target_account.collections.find`), never the reporter's identity (DATA-7). It goes only to the inboxes
  Mastodon's `ReportService` chooses (R23, `reportForwardees`): the account's server when its domain is listed (by
  default its own), and the servers of the accounts the reported statuses reply to on the listed domains, less the
  account's own inboxes; by Kopje's rule for an activity without `to`, each by shared inbox when it has one. A
  replied-to server may so learn the uri of a status it was not sent, as with Mastodon; the uri carries no content, and
  the status is served, or not, by its own server, the reported account's. The work is bounded (RES-7): at most 100
  statuses, 100 domains and 50 collections (more answer 404 before any collection is read, since an account holds at
  most 50), the statuses, collections and replied-to accounts read by key. _Enforced (main):_ `src/domain/reports.ts`,
  `accountStatusIds` in `src/domain/timelines.ts`, `reportForwardees` in `src/domain/audience.ts`, `flagActivity` in
  `src/domain/activities.ts`, `purgeRelationships` and `PURGED_ACCOUNT_CHILDREN` in `src/domain/inbox.ts`, migration
  `0022_reports`; `test/reports.test.ts`, `test-node/policy-boundary.test.ts`, `test/policy-bounds.test.ts`,
  `test/migrations.test.ts`, `test/cascade-guard.test.ts`.

- **VIS-26: streaming reveals no more than the REST reads, judged when each message is made.** A socket of the streaming
  API (`/api/v1/streaming`) opens only with a valid token of a user while the instance is published: none, an invalid,
  revoked or expired token, an app token and a suspended account's answer 401. The token comes from the `Authorization`
  header or the subprotocol, never from the URL (Mastodon also takes `access_token`; a query token alone answers 401 as
  none does). The subprotocol is a request header that the platform's invocation logs would record verbatim, so the
  shipped `observability` block turns them off and removes query strings from them (DATA-5). The Worker sends only the
  token's sha256 to the Store, which validates it (DATA-5). Each subscription needs its stream's scope (`read:statuses`
  for `user`, `list`, `direct`, `public*` and `hashtag*`, `read:notifications` for `user:notification`), a `list`
  subscription the viewer's own list, and notifications go on `user` only with `read:notifications` too. A write records
  ids only (`stream_events`, by a trigger: an edit of a status by the one on `statuses.edited_at`, a quote's state
  change by the one on `quotes.state`, an edit event of its quoting status; and by `journalStatusUpdate` under the same
  condition for a change of a local status's quote policy, which moves neither); each message is made later in its own
  transaction, which authorizes the socket's token again and runs the reference for its event and stream (R33): for a
  `notification` on `user` or `user:notification`, the recipient's notification list positioned at it (R15: kept, and
  not filtered by their policy, as Mastodon pushes none of those), presented as REST presents it; for an `update` on
  `user`, home positioned at the status (R9, the read with `max_id` just above it, narrowed to it), for a status
  published within 6 hours of its arrival; for a `status.update`, home positioned at it or, only with
  `read:notifications`, the viewer's mention notification of it (R15), and on `user:notification` the mention alone; on
  `list:<id>`, the list positioned at the status, which must still be the viewer's; on a `public*` or `hashtag*` stream,
  the public or the hashtag's timeline positioned at the status (R8: public, not a boost, on `public*` not a reply to
  others, no author the viewer blocks, mutes or domain-blocks or who blocks the viewer), less a status that mentions an
  account the viewer blocks or mutes, as Mastodon's streaming server filters each connection; for a `conversation` on
  `direct`, the viewer's own conversation row, presented as the list presents it (R25); for `notifications_merged`, a
  notification scope. A `delete` is the one message judged at write time (R32): captured once, before anything changes
  the status's audience (a local delete or unboost, a remote `Delete` when its job is created and before its first batch
  removes the mentions, a remote `Delete` or `Undo` of a boost), it names only the listening accounts that could view
  the status, for those on `user` or a list each one's boosts of it that it could view, at most 40, and the lists whose
  read held each, sent on a list only while it is still the viewer's, and for a public status that is not a boost a
  tombstone (local, media, the subscribed hashtags) that decides the `public*` and `hashtag*` streams its `delete` goes
  on, never a boost's, in rows of proven size that a truncation keeps within bounds without failing the delete. Nothing
  authorized is kept across units. Each unit is sent at most once: the position past it is persisted by compare-and-set
  before its messages go, and a send that fails closes the sockets left without it (1011), whose clients read REST
  again. Every turn checks every open socket's token again, so the socket of a revoked token, a signed-out web session
  or a suspended account closes (1008) at the next turn, which any write starts, and an expired token's at the cron's
  turn within 5 minutes. A conversation's change is sent at most once to each socket: its convSeq is raised and written
  before the send. Every stream Mastodon's streaming server knows is served; any other name answers
  `Unknown stream type`. The work is bounded (RES-6, RES-7). _Enforced (main):_ `src/mastodon/streaming.ts`,
  `src/stream-hub.ts`, `src/domain/streaming.ts`, `authorizeStream` in `src/domain/auth.ts`, `streamedNotification` in
  `src/domain/notifications.ts`, migration `0026_streaming`; `test/streaming/streaming.test.ts`,
  `test/policy-bounds.test.ts`, `test/log-redaction.test.ts`, `test/migrations.test.ts`, `test/cascade-guard.test.ts`.
  _Enforced (main):_ the home events: `homeStatus` in `src/domain/timelines.ts` (with `statusReads`' `only`),
  `mentionedStatus` in `src/domain/notifications.ts`, `deleteAudience` in `src/domain/audience.ts`, `streamUnit` and
  `streamDelete` in `src/domain/streaming.ts`, migration `0028_streaming_home`; `test/streaming/home.test.ts`,
  `test/streaming-oracle.test.ts`, `test/stream-delete.test.ts`, `test/inbound-job-isolation.test.ts` ,
  `test/policy-bounds.test.ts`, `test/migrations.test.ts`, `test/cascade-guard.test.ts`; `test-node/layering.test.ts` is
  the inventory of the four capture sites. _Enforced (main):_ lists, direct and merged: `listStatus` in
  `src/domain/timelines.ts`, `streamedConversation` and the change sequence in `src/domain/conversations.ts`, the merge
  transition in `src/domain/notification-requests.ts`, `streamUnit`, `streamDelete` and `streamConversations` in
  `src/domain/streaming.ts`, migration `0032_streaming_lists`; `test/streaming/lists.test.ts`,
  `test/streaming/direct.test.ts`, `test/streaming-oracle.test.ts`, `test/stream-delete.test.ts`,
  `test/policy-bounds.test.ts`, `test/migrations.test.ts`, `test/cascade-guard.test.ts`. _Enforced (main):_ public and
  hashtag: `publicStatus` and `tagStatus` in `src/domain/timelines.ts`, `mentionsFilteredFor` in
  `src/domain/audience.ts`, `streamUnit` and `streamDelete` (the tombstone) in `src/domain/streaming.ts`, the hashtag
  subscription in `src/stream-hub.ts`, migration `0035_streaming_public`; `test/streaming/public.test.ts`,
  `test/streaming-oracle.test.ts`, `test/stream-delete.test.ts`, `test/policy-bounds.test.ts`,
  `test/migrations.test.ts`, `test/cascade-guard.test.ts`. _Enforced (main)_ for announcements (R40): `announcement`,
  `announcement.reaction` and `announcement.delete` go on `user` only, under `read:statuses` (or `read`), to every
  listener alike, presented with no viewer (no `read`, no `me`); each write that changes what a listener may be shown
  journals its own row (nothing is coalesced, so a socket opened while an event is pending is sent every later change),
  and the unit presents the announcement as it is when sent: published, its entity; otherwise its delete. An expiry by
  the cron sends nothing, as Mastodon's. `streamAnnouncement` in `src/domain/stream-journal.ts`, `streamedAnnouncement`
  and `streamedAnnouncementReaction` in `src/domain/announcements.ts`; `test/streaming/announcements.test.ts`. _Enforced
  (main)_ for a quote policy change (`PUT /api/v1/statuses/:id` with only the policy, and `/interaction_policy`): one
  `edit` event when the stored policy changed, sent as an edit's (`status.update`), but through `/interaction_policy` a
  quiet one, sent to no account that only its mention reference shows the status to (Mastodon's `skip_notifications`);
  `journalStatusUpdate`, `QUIET_EDIT_SUBJECT` and `EDIT_LISTENED_SQL` in `src/domain/stream-journal.ts`, its callers in
  `src/domain/statuses.ts`, the `quiet_edit` unit in `src/domain/streaming.ts`;
  `test/streaming/status-update-journal.test.ts` ("a quote policy change and a held mention") . _Enforced (main)_ for a
  quote's state change: one `edit` event of the quoting status for each change, whichever writer makes it, the quoting
  status judged when sent (a hidden one is sent to no one), and for a quote accepted by its `QuoteRequest` a quiet one
  (Mastodon's `skip_notifications`: `answerQuoteRequest` rewrites the row the trigger wrote, `quietJournaledEdit`);
  migration `0102_quote_state_stream` (its condition `EDIT_LISTENED_SQL`'s text); `test/streaming/quote-updates.test.ts`
  ("an accepted QuoteRequest and a held mention") , `test/streaming/status-update-journal.test.ts`
  ("quietJournaledEdit"), `test/migrations.test.ts` ("0102_quote_state_stream").

- **VIS-27: a quote reveals nothing its quoted status hides.** R35 applies VIS-1/R2 to the quoted status for the
  same viewer, whatever the quoting status's own visibility: `unauthorized` carries no content, and the filter states
  carry only a status the viewer may see, for a local user's quote as for a received one. A `quoted_update` is written
  and shown only while its quote is accepted and its recipient may see the edited status (R15). Ordinary reads embed it
  only for an accepted quote; the `DELETE` response's
  source also requires R2. States, legacy quotes and Mastodon's behaviour: [visibility.md](visibility.md). Embedding
  stops after one level; the inner quote is a state and an id. The quotes list answers 404 under R3, then applies R8
  to quoting statuses, or R2 for the quoted author. Quotes never widen feed membership. The work is bounded (RES-7).
  _Enforced (main):_ `quoteReads` in `src/domain/audience.ts`, the presenter in `src/domain/status-presenter.ts`,
  `statusQuotes` in `src/domain/statuses.ts`, `acceptedQuoteWindow` in `src/domain/quotes.ts`, migration
  `0036_quotes_list`; `test/quotes-api.test.ts`, `test/policy-oracle.test.ts`, `test/policy-bounds.test.ts`,
  `test-node/policy-boundary.test.ts`, `test/migrations.test.ts`. A remote quoting status's `Delete` ends its accepted
  quote in the `Delete`'s own transaction, with or without an authorization of Kopje's (an imported quote holds none),
  so it leaves its target's quotes list and count before the removal's batches (`retireQuoteOf` in
  `src/domain/quotes.ts`; `test/remote-delete-cleanup.test.ts`).

- **VIS-28: a quote is approved only by the quoted author, and a revoked approval never becomes valid again.** A quote
  is `accepted` only as a self-quote, by a remote stamp that passes every check (`completeQuote` in
  `src/domain/quotes.ts`), or, for a local quoted status, by Kopje's answer to a QuoteRequest, decided by R36
  (`mayQuoteSql`) in the inbox's final Store round and never by a verification round. Each transition into `accepted`
  draws a fresh 128-bit random authorization id; the id exists exactly while the quote is accepted (a CHECK), and every
  way out of `accepted` (a revoke, the quoter's `Update` replacing or dropping the quote, the quoted status's delete,
  the quoting status's `Delete`, which retires it in its first transaction before any batch, and a purge) records it in
  `quote_revocations` through a trigger, whatever the statement. A received quote of a local status, and an accepted
  self-quote, keep their state whatever stamp or legacy form the quoting status's `Update` names (`recordQuote`). A
  revocation or approval Mastodon broadcasts (a stamp's `Delete` of the accepted quote it approved, the `Delete` of a
  local quote's stamp, the revoke API, an `Accept` of a local quote's request) runs the quoting status's update fan-out
  after the move, in a savepoint of its own, so a failing fan-out is logged (`kopje.quote.fan_out.failed`) and does not
  undo it, nor keeps any notification it wrote before it failed (`fanOutQuoteChange`; `test/edit-fan-out.test.ts`
  ("…and still revokes when the fan-out fails part way, keeping none of its notifications, and logs it")). Kopje serves
  a stamp only for the current id of an accepted quote of an available author's public or unlisted status, named by
  that author in the path, with the quoting status present and its author not being purged, ids only,
  `Cache-Control: no-store`; a recorded id answers 404 for good. A revoked quote may be accepted again by a later
  request, with a new id, as Mastodon does; the author's lasting tools are the policy and blocks. A revoke records, in
  one transaction and only while the quote still holds the id its `Delete` was signed for, the quoted author's LD-signed
  `Delete` (signed once in the Worker, delivered byte for byte to the quoter and to the receipts and audiences of both
  statuses), then a `Reject` of every live request the quoting author had answered for the quote, by id, in the same
  lane, recorded as retractions like the `Delete`.
  Accepted risk: a receiver that applies an `Accept` and a `Reject` concurrently (Mastodon 4.5.11 checks `pending?` in
  memory) may keep the quote. _Enforced (main):_ `answerQuoteRequest`, `quoteAuthorizationOf` (read with the domain in
  one Store call, `apQuoteAuthorization` in `src/domain/federation-reads.ts`), `retireQuoteOf` and `revokeQuoteRow` in
  `src/domain/quotes.ts`, `mayQuoteSql` and `reachQuoters` in `src/domain/audience.ts`, `revokeQuote` in
  `src/domain/statuses.ts`, the immutable and `reachOf` envelopes in `src/domain/deliveries.ts`, migration
  `0038_quote_requests`; `test/quote-requests.test.ts`, `test/migrations.test.ts`, `test/quote-lifecycle.test.ts`
  (generated sequences of both sides' quotes, requests, answers, revokes, policy changes, deletes and deliveries,
  checked after every step against the rules in `test/quote-model.ts` and, once settled, against a Mastodon v4.5.11
  peer). A local user's quote is accepted only by R36 at posting (a local quoted status) or by the
  quoted author's `Accept` of our QuoteRequest (a remote one): one compare-and-set on a pending quote, from the quoted
  author only, with a stamp on that author's origin that they neither revoked nor retracted, and that no other local
  quote holds (one local quote per stamp and author, a unique index). A `Reject`, or the author's `Delete` of the stamp,
  ends it and records an `Update` of the quoting status without it; the revoked quote keeps the stamp, so no other
  local quote takes it, until the `Delete` records it for good in `quote_revocations`; a `Delete` proven by
  the author's own signature is also forwarded unedited, once, to every inbox that received the quoting status, signed
  by its local author, as a retraction (FEP-044f "Handling a revocation"), an intent apart from the forward of a status
  whose uri the stamp's id equals, and from a forward of the quoted status's own `Delete` through the quote (VIS-3):
  neither supersedes the other. No verification round ever decides a local
  quote. _Enforced (main):_ `recordLocalQuote`, `acceptOurQuote`, `rejectOurQuote` and `revokeStamp` in
  `src/domain/quotes.ts`, `preparePost` in `src/domain/statuses.ts`, migration `0039_quotes_local`;
  `test/quote-authoring.test.ts`, `test/quote-lifecycle.test.ts`. A change to a quote rule here changes
  `test/quote-model.ts` with it.

- **VIS-29: admin views and actions disclose and change only through the admin account.** Only the OAuth admin, through
  a token covering the route's admin scope, reads or acts through `/api/v1/admin/*` and `/api/v2/admin/*` (R37, reserved
  for the admin API's rule). The OAuth admin is the one local account whose email matches `admin_email` by the sign-in's
  rule (AUTH-9); the match fails closed: no admin when `admin_email` is unset or empty, when no local account matches,
  when the match is suspended, or when two accounts match. It is checked in the transaction of each admin operation, so
  existing tokens follow the current match, and the role's permissions are exactly the route groups Kopje serves. No
  admin action targets the admin's own account; a suspension fences the account's tokens; every admin write is logged;
  and the OAuth admin never holds A5 (AUTH-5). `ADMIN_PERMISSIONS` is 1080 (manage_reports, manage_users,
  manage_federation, view_dashboard); every other admin route answers the OAuth admin as Mastodon answers a role without
  the permission. Every admin route is gated first, in Mastodon 4.7.5's order
  (`Api::BaseController#require_not_suspended!`, then `Admin::PermissionsConcern`, then `authorize_if_got_token!`): a
  held token of a suspended owner answers 403 `Your login is currently disabled` (AUTH-1); anyone else but the OAuth
  admin (no token, a token the Store does not hold, an app token, another account's token whatever its scopes, expiry
  or epoch) answers 403 `Forbidden` before the token's validity or scope, any lookup or any parameter is judged, so
  such a caller learns only that the route exists;
  then the OAuth admin's token must be valid and cover the route's scope (401, 403), and then come the route's lookups
  (404), parameters (400, 422) and permission (403 `This action is not allowed`). A request without a token is answered
  by the Worker with no Store call; every other answer passes the gate in the Store, in the admin operation's
  transaction or, for an answer a handler gives before or without one (a parameter error, a route Kopje does not
  serve), in its own read first. _Enforced (main):_ the match and the check: `oauthAdmin` and `adminAccountId` in
  `src/domain/admin-authority.ts`, `adminGate`, `checkAdminCredential`, `adminReadOperation` and `adminWriteOperation`
  in `src/domain/auth.ts`, the admin routes' access in `src/mastodon/access.ts`, `checkAdminCredential` and
  `refuseAfterAuth` in `src/mastodon/context.ts`, setup's admin in `src/domain/setup.ts`; `test/admin-api.test.ts`
  ("admin routes"), `test/mastodon-access.test.ts` ("gates exactly the routes Mastodon's Admin::PermissionsConcern
  guards"), `test/setup-access.test.ts`. Reports (manage_reports): anyone but the OAuth admin is refused
  before a report is read, so not even its existence is disclosed; the admin sees every report with its accounts (local
  emails included) and only the statuses its reporter may still see (R37); every admin write, and every Access repair
  (AUTH-5), writes its moderation log row (`admin_actions`, actor, account and client or Access identity, newest 10,000
  kept) in its own transaction, read only through Access (`GET /admin/moderation-log`). `listAdminReports`,
  `getAdminReport`, `updateAdminReport` and `actOnReport` in `src/domain/reports.ts`, `adminAccountStream` in
  `src/domain/admin-account-presenter.ts`, `src/domain/moderation-log.ts`, migration `0029_admin_reports`;
  `test/admin-reports.test.ts`, `test/admin-api.test.ts`, `test/policy-bounds.test.ts`, `test/migrations.test.ts`.
  Accounts (manage_users): only the OAuth admin lists every account, local and remote, with each local account's email,
  shows one, and logs the actions that change nothing (`enable`, `unsilence`, `unsensitive`), while `approve` and
  `reject` are refused for every account. Each list reads a bounded set (the local accounts, at most 2,000 search
  candidates, or an id-ordered range) and answers 422 rather than an unordered or empty page. `listAdminAccounts`,
  `getAdminAccount` and `actOnAdminAccount` in `src/domain/admin-accounts.ts`, `src/mastodon/admin.ts`, migrations
  `0030_admin_accounts` and `0031_admin_accounts_available`; `test/admin-accounts.test.ts`,
  `test/policy-bounds.test.ts`, `test/migrations.test.ts`. Local suspension, self-protection and the credential epoch:
  the OAuth admin's `action` (`none`, which warns a local target (VIS-31) and resolves the report it names, and
  `suspend`) and `unsuspend`; `disable`, `sensitive` and `silence` answer 422, a `text` past 10,000 UTF-8 bytes or with
  a NUL 422, any non-blank `warning_preset_id` (Kopje has no presets) and an unknown report 404, each before any
  write, and any action on the admin's own account 403 (remote suspension is VIS-30's). Every warning stored is logged
  (`create AccountWarning`) in the action's transaction, before the report's resolution. A
  suspension commits, in one bounded transaction, the account's `suspended_at` (its time S) and a new credential epoch
  (`local_accounts.credential_epoch`, incremented), the frozen report and follow bounds, its jobs and its actor's
  `Update` with no targets. Every token, code and web session is stamped with its account's epoch in the transaction
  that inserts it (`oauth_tokens.epoch`), and is valid only while that epoch is its account's, with no clock involved:
  from the suspension's commit every credential issued before it is refused (`currentCredentialSql`: API calls, web
  sessions, code exchange, streaming, pushes queued, claimed or confirmed, and the authorized apps listed), also after
  an unsuspension, which keeps the epoch, so credentials issued after it are valid at once; the tokens job deletes the
  older ones later. An unsuspension of a suspension made before the epoch existed moves it once. The jobs are bound to
  their epoch: the suspension's job resolves only the reports frozen by the suspension, and stops when the account is
  unsuspended or in a later epoch; an unsuspension's job stops when the account is suspended again. A suspended local
  sender's queued deliveries are dropped when claimed or confirmed, except retractions and its suspension `Update` (R1);
  a delivery confirmed before the suspension committed may still be sent (VIS-30's boundary). The suspension also
  clears a pending or open profile link check, and the epoch fences out what a running round would record (NET-3), so
  an unsuspension resumes none. `actOnAccount` and
  `unsuspendAdminAccount` in `src/domain/admin-accounts.ts`, `src/domain/suspension.ts`, `currentCredentialSql` in
  `src/domain/auth.ts`, `REFUSED_SENDER` in `src/domain/deliveries.ts`, migration `0034_admin_suspension`;
  `test/admin-suspension.test.ts`, `test/cascade-guard.test.ts`, `test/migrations.test.ts`. The report fence uses no
  caller clock: every write to a report stamps it, in that write's transaction, with the moderation log id of the admin
  action that caused it (`reports.last_action_id`; an admin's write its own row, a suspension round's resolution the
  suspension's row, never one row per report), and log ids are given in commit order and never twice. A suspension
  freezes the newest report id and its own log id (`moderation_jobs.action_bound`) in its transaction, and its job
  resolves only reports filed up to the first, still unresolved, and last stamped at or below the second (none counts as
  0). So a report reopened or changed after the suspension committed, and one filed after it, stay as they are, whatever
  either request's clock said. A job whose bound is unknown (a suspension from before the fence whose log row was
  pruned) resolves none, and leaves them to the admin. `resolveSuspensionReports` and `writeReport` in
  `src/domain/reports.ts`, `suspendLocal` in `src/domain/suspension.ts`, `logAction` in `src/domain/moderation-log.ts`,
  migration `0042_report_action_fence`; `test/admin-suspension.test.ts` ("the report fence"), `test/migrations.test.ts`.
  A remote report (an inbound `Flag`) is shown the same way, its reporter the remote actor in the remote admin account
  shape; its statuses are shown while they pass the remote reporter rule (`remoteReportStatusIds`), and its
  `status_ids`, the ids admitted when it was filed, are metadata the admin alone sees in its notifications (R15, R37),
  whatever the rule says later. A report another account files notifies the OAuth admin (`admin.report`) when no
  other report of the same account is unresolved, read in the report's transaction; the notification carries the report
  as its reporter sees it, and R15 shows it, lists it, streams it and pushes it only while its recipient is the current
  OAuth admin (R37), so it leaves every read when `admin_email` changes or the match fails closed, and comes back with
  the match; it goes with its report (a remote account's purge deletes it before the report, whether the account is the
  report's target or its reporter). `GET /admin/reports/:id`, where clients open it,
  redirects the Access admin to the reported account's web page and reads nothing for anyone else: the Access admin is
  checked again against the saved settings in the read's transaction (`accessAdminRefusal`), so a settings change during
  the request's authentication refuses it. `notifyStaff` and `reportTargetPage` in `src/domain/reports.ts`, `shownSql`
  in `src/domain/audience.ts`, `adminAccountIdOnce` in `src/domain/admin-authority.ts`, migration
  `0040_report_notifications` and `0041_report_notifications_key` (one notification per report and recipient);
  `test/report-notifications.test.ts`, `test/policy-oracle.test.ts`, `test/migrations.test.ts`. The account action's
  parameters, refusals and log rows: `actOnAccount` in `src/domain/admin-accounts.ts`, `accountAction` in
  `src/mastodon/admin.ts`, `writeAccountWarning` in `src/domain/account-warnings.ts`; `test/admin-suspension.test.ts`
  ("account warnings"). Domain blocks and allows
  (manage_federation): the block API of VIS-30; domain allows list none, and their create answers 403. The
  measures (view_dashboard) are counts, never rows: each served key's walk is bounded (docs/visibility.md, the admin
  measures) and answers 422 beyond its bound, never an undercount, and the keys Kopje does not serve answer 422
  (MD-2); dimensions and retention answer `[]`. Any other caller is refused by the gate (403 `Forbidden`) before the
  body is read, in Mastodon 4.7.5's refusal order.
  `src/domain/admin-domain-blocks.ts`, `src/domain/admin-measures.ts`; `test/admin-domain-blocks.test.ts`,
  `test/admin-measures.test.ts`, `test/admin-measures-keys.test.ts`, `test/admin-measures-media.test.ts`,
  `test/admin-measures-bounds.test.ts`, `test/admin-domain-blocks-replay.test.ts`.
  Announcements are the Access admin's (AUTH-5), never the OAuth admin's; each write logs its row in its own transaction
  (`test/admin-announcements.test.ts`, `test/cli.test.ts`).
  Trends reviews are the Access admin's too (`/admin/trends`, `kopje-admin trends`: AUTH-5), hashtags, statuses, links
  and publishers alike; through the Mastodon admin API the OAuth admin alone is shown the public trends, past the gate
  and never cached publicly, and its approve and reject, and the link publishers' list and reviews, answer 403 (MD-2).
  Each review logs its row in its own transaction (a link as `PreviewCard`, a publisher as `PreviewCardProvider`;
  `test/admin-trends.test.ts`, `test/cli.test.ts`, `test/trends.test.ts`, `test/trend-links.test.ts`).
- **VIS-30: an instance-suspended account is shown to nobody and gets no new content.** An account the instance
  suspended (R38) is unavailable (R1) from the suspension's commit: shown to nobody (as any unavailable account), sent
  nothing but retractions (a forwarded `Delete` of a remote original it boosted or quoted among them, VIS-3,
  `test/forward-delete.test.ts` ("sends a forward through a quote to an instance-suspended follower")), and its inbound
  activity is not applied but for its `Delete`, `DeleteActor`, `Undo` and `Reject`, after a routing refresh of its inbox
  from a verified document it fetched (never an embedded one; fenced by its revision as any document, ID-1); no path
  refreshes its profile, keys or domain, or stores or updates a status of it (a search's included,
  `test/search-refetch.test.ts`). Its accepted follows of local accounts are severed in bounded, generation-bound rounds
  (R38), each with a withdrawing `Reject` to the follower's current personal inbox alone, as Mastodon's
  `reject_remote_follows!` sends it (a retraction, never refused, but not sent to the earlier receivers of what it
  withdraws); its requests to local accounts are kept, unlisted and unanswerable while it is unavailable, as Mastodon
  keeps `FollowRequest`s; local follows of it are kept. An instance domain block of severity `suspend` (R38) covers a
  host by its longest matching block (a child `noop` exempts its subdomains), with at most `MAX_BLOCK_LABELS` (8) labels
  per stored block, judged by bytes: a key's rule is the nearest block equal, byte for byte, to one of its literal-dot
  suffixes of 2 to 8 labels before its first NUL (the key itself for its longest when it has at most 7 dots), walked in
  at most 7 rows from that longest suffix, so a restored key that is not valid UTF-8 is judged by the same rule
  ([visibility.md](visibility.md), "The label bound"); a covered account (by its stored domain or its actor host) is
  unavailable from the block's commit, read live; nothing is fetched from a covered host (advisory: the writes refuse to
  store a covered account or its statuses, and refresh no covered row). A host is compared by one key on every path:
  lowercase, punycode, without the port and without every trailing dot, in the Worker (`hostDomain` in
  `src/platform/domain-name.ts`: the fetch policy and its tickets, the inbox gate's actor host, the send-time check's
  inbox host) and in SQL (`uriHostSql` in `src/domain/audience.ts`, and a stored domain's `rtrim`), so the block of
  `blocked.example` covers `blocked.example..` at every one of them; the URL keeps its spelling
  (`test/host-trailing-dots.test.ts`). The verdict for the first request after a Store answer that decided the fetch
  (`inboxGate`, a `receiveActivity` need, a search resolution's `resolutionGate` and its `actorState` before the actor's
  fetch, a post's or an edit's mention gate, `postMentionGate` or `editMentionGate`, for its first address only, a poll
  refresh's `reservePollRefresh`) comes with that answer and is spent on that request alone; every other request,
  redirect hops and RFC 9421 retries included, reads it anew (`fetchPreparation` in `src/domain/fetch-preparation.ts`,
  `refusesHost` in `src/federation/federation.ts`). Its inbound activity is ignored before any fetch but `Delete`,
  `DeleteActor`, `Undo` and `Reject` verified with a key already stored. A block's `reject_media`, whatever its
  severity, keeps media out of the remote media cache (MEDIA-7; [visibility.md](visibility.md), "Instance domain
  blocks"), and the presenters withhold the media of the accounts it rules, read live in each answer: the default avatar
  and header, no emoji, and each attachment `unknown` with `/media_proxy` URLs, which answer 404 without a read (WEB-6),
  and its remote URLs kept, which a client opens only on request; a page links the attachment by its remote URL and
  loads none of it (HTML-3). It is judged by the account's stored domain only, as Mastodon's
  `reject_media?(account.domain)`, so a rule naming only the actor's host leaves that account's media cached, while
  suspend coverage judges both the stored domain and the actor host and refuses requests to a covered host at every hop.
  The OAuth admin creates, changes and deletes blocks through the Mastodon admin API (VIS-29). Each change into or out
  of `suspend` resets the domain job, whose bounded rounds mark the covered accounts and sever their follows both ways
  up to a frozen follow bound, and clear the marks a block no longer covers; the admin's `active` and `suspended` lists
  answer 503 while it runs (docs/visibility.md, "Instance domain blocks"). Each staged target records the recipients
  behind it (merged across followers, addressed accounts, silent recipients, poll voters and other statuses' reach
  before deduplication by inbox): up to 16 account ids, the hosts of their actor ids (none for a retraction staged in
  bounded steps, RES-6, which the check exempts), or `many` above 16, meaning "not all unavailable"; expansion copies
  them onto the delivery row. Every reader takes a row's account ids only when they are TEXT of at most
  `PROVENANCE_BYTES` (337) bytes, the most Kopje's writers store, holding a JSON array of at most 16 values
  (`rowProvenanceSql` in `src/domain/deliveries.ts`, tested in that order, so nothing longer is parsed); any other
  stored value, which only an import leaves (the column has no CHECK), reads as no provenance (`test/deliveries.test.ts`
  ("a row's stored provenance is read within its written bound")). A row that is not a retraction (by its persisted
  `retracts` flag) is dropped, its lane promoted, when its sender is refused (R1), an instance domain block covers its
  inbox host, none of its listed accounts exists and is available (R1: a recipient the instance suspended, or one being
  deleted or purged), or a block covers every listed host. The check runs at the claim and again in `confirmDelivery`,
  which the Worker calls under the claim's lease after the signer is loaded and the host checked, right before signing
  and the POST, and again before the RFC 9421 retry of a POST answered 400 or 401 (NET-2); the body sent is read there,
  never from the claim (`test/delivery-post.test.ts` ("sends no retry for a row its second confirmation drops")). A
  change that commits after confirmation does not stop that POST; a confirmation that fails, or finds the lease taken
  over, sends nothing, and the lease expires. Accepted residuals: a shared inbox serving an available recipient besides
  unavailable ones is sent (content expansion already left the unavailable out); a row without provenance (queued before
  migration `0044`, phase A's staged reach, a retraction's earlier receivers, an imported value the read does not admit,
  the followers a collection job writes to a block's `Remove`) gets the inbox host rule only; Mastodon's
  `DeliveryWorker` has no such check, so this is stricter than Mastodon, whose reach already leaves deleted accounts
  out. A dropped row writes no receipt. A dropped `Follow` or `Accept` that its follow's current generation still owes
  holds that follow, at most one hold a follow, and a job family records it again with its original id once, read live,
  it may be sent; a dropped `Reject` of a remote request, neither superseded nor a retraction, holds its pair while the
  pair holds no follow (one hold a pair, at most `HELD_REJECTS_PER_ACCOUNT` a local account), and the same family
  records it again with its original id; nothing else is confirmed for sending while the recipient is unavailable
  (docs/visibility.md, "Held handshakes"). An account that moved to an unavailable one shows it redacted in `moved`
  (`suspended: true`, no name, note, fields, emojis or image descriptions, the default images), and an unavailable
  account shows `moved: null` with its target not read, as REST::AccountSerializer does (`test/account-moved.test.ts`).
  _Enforced (main)._ Implementation, for accounts: `src/domain/remote-suspension.ts`, `actOnAccount` and
  `unsuspendAdminAccount` in `src/domain/admin-accounts.ts`, `availableSql` in `src/domain/audience.ts`, the gate in
  `receive` in `src/domain/inbox.ts`, `upsertRemoteActor` in `src/domain/remote-actors.ts`, `storeRemoteStatus` in
  `src/domain/remote-statuses.ts`, migration `0045_remote_suspension`; `test/remote-suspension.test.ts`,
  `test/remote-suspension-deliveries.test.ts`, `test/remote-suspension-inbound.test.ts`, `test/policy-oracle.test.ts`
  and `test/policy-writes.test.ts` . For the delivery part: `targetsOf`, `sendRefused`, `claimDeliveries` and
  `confirmDelivery` in `src/domain/deliveries.ts`, `recipientsFor` in `src/domain/audience.ts`, `deliveryRound` in
  `src/jobs/deliver.ts`, migration `0044_delivery_provenance`; `test/delivery-send-check.test.ts`,
  `test/policy-writes.test.ts` , `test/migrations.test.ts`. For held handshakes: `holdHandshake` in
  `src/domain/deliveries.ts`, `src/domain/handshake-replays.ts`, migration `0088_handshake_replays`;
  `test/handshake-replays.test.ts`, `test/remote-suspension-deliveries.test.ts`. For held Rejects: `HOLD_REJECT` in
  `src/domain/deliveries.ts`, `replayReject` in `src/domain/handshake-replays.ts`, migration `0092_reject_replays`;
  `test/reject-replays.test.ts`. For domains: `src/domain/instance-domain-blocks.ts`, `hostCoveredSql` and
  `availableSql` in `src/domain/audience.ts`, `fetchPreparation` in `src/domain/fetch-preparation.ts`, `refusesHost` in
  `src/federation/federation.ts`, the fetch policy in `src/federation/loader.ts`, the inbound path in
  `src/federation/inbound.ts`, the domain job in `src/domain/remote-suspension.ts`, the admin API in
  `src/domain/admin-domain-blocks.ts`, `mediaRejectedSql` in `src/domain/audience.ts` and `slotEligibleSql` in
  `src/domain/remote-media.ts` for `reject_media`, with `presentedMediaRejectedSql` in `src/domain/audience.ts` and
  `withheldMedia` in `src/domain/status-presenter.ts` for the presenters, migrations `0046_instance_domain_blocks` and
  `0124_reject_media_blocks`; `test/signed-fetch.test.ts` ("fetch preparations in the loaders", "asks the domain policy
  again before the retry"), `test/inbox.test.ts` ("Store calls on the inbox cold path"),
  `test/search-resolution-store-calls.test.ts`, `test/poll-refresh-store-calls.test.ts`,
  `test/mention-resolution-races.test.ts` ("spends the gate's verdict on the first request only"),
  `test/instance-domain-blocks.test.ts`, `test/remote-media-reject.test.ts`,
  `test/remote-media-reject-presenter.test.ts`, `test/web-reject-media.test.ts`, `test/streaming/reject-media.test.ts`,
  `test/domain-job.test.ts`, `test/admin-domain-blocks-replay.test.ts`, `test/instance-domain-blocks-inbound.test.ts`,
  `test/read-windows.test.ts`, `test/policy-oracle.test.ts` , `test/instance-moderation.test.ts` . A change to an R38
  rule here or in docs/visibility.md changes `test/instance-moderation-model.ts` with it.
- **VIS-31: an account warning is its target's alone.** A warning (R42, `account_warnings`, migration
  `0062_account_warnings`) is written by the OAuth admin's account action of type `none` (VIS-29) for a local target
  with `send_email_notification` set, with a `moderation_warning` notification written to the target and sent by the
  target in the same transaction (one per warning: `notifications_account_warning`, and the natural key with the
  warning, `0063_account_warning_notifications_key`). It is read only through that notification, by its recipient, in
  v1, v2 and streaming alike: R15 (`shownSql`) shows it only when it is sent by its recipient and names a warning of
  that recipient, by the warning's key, and the presenter checks both again, so a restored notification linked to
  another account's warning, or to none, is in no read or count. R15 writes none for a target unavailable at the action
  (the warning is kept unnotified) and hides it while the target is unavailable. No other read, the admin API included,
  exposes a warning, as in Mastodon, where strikes are shown only in its web pages. Its `status_ids` are ids copied from
  the report the admin named, which may name statuses the target cannot see (an accepted, admin-directed disclosure of
  ids, no content, as in Mastodon); a copy the stored bound would refuse is dropped to `NULL`. The text is plain text,
  never rendered as HTML. Clearing or dismissing the notification leaves the warning, which nothing reads afterwards.
  Bounds: the text at most 10,000 UTF-8 bytes with no NUL, and `status_ids` NULL or at most 100 18-digit ids in 2,101
  bytes, held by CHECKs and triggers for imports too (RES-2, stored values); the presenter reads one row by key per
  notification and reuses the presented sender for `target_account` (RES-7). _Enforced (main):_
  `src/domain/account-warnings.ts`, `warningOf` in `src/domain/notifications.ts`, the groups in
  `src/domain/notification-groups.ts`, `shownSql` in `src/domain/audience.ts`, `storedWarningText` and
  `storedWarningStatusIds` in `src/platform/stored-bounds.ts`, migrations `0062_account_warnings` and
  `0063_account_warning_notifications_key`; `test/moderation-warnings.test.ts`, `test/admin-suspension.test.ts`,
  `test/migrations.test.ts`, `test/policy-oracle.test.ts` , `test-node/policy-boundary.test.ts`,
  `test/status-bounds.test.ts` , `test/account-warning-dump.test.ts`.

- **VIS-32: a link card is fetched and held only for a public or unlisted original.** A status's card (R43,
  `status_cards`, migration `0067_status_cards`) is enqueued, claimed, recorded and copied from another status's card
  only while `cardEligibleSql` holds (an original, public or unlisted, by an available author, with no shown attachment
  and no quote), so no private, direct or limited status's link is ever requested (Mastodon fetches every visibility:
  docs/mastodon-deviations.md, "Link previews"). The one place a stored status becomes ineligible by visibility, the
  hide step of a remote delete, deletes its row in the same step; edits never change a visibility. The linked site
  learns that the instance holds a public status naming it, as a reader of that status would. A card is presented only
  on a public or unlisted status, whatever a row holds (an import's), never on a boost's own row or a quoted status, and
  with each text and URL judged as decoded (`presentCard` in `src/domain/status-presenter.ts`). Its
  `missing_attribution` is presented to a signed-in viewer only, and is `true` only for the viewer the card's unverified
  author is: no viewer learns that a page names another account. A local status's Note (the object endpoint, the outbox,
  the featured collection, every `Create` and `Update`) lists the card's URL as a FEP-8967 `Link` only where the card is
  presented: an attached row, judged by the presenter's own rule (`shownCardUrl`, shared with `presentCard`;
  `statusFacts` in `src/domain/activities.ts`). _Enforced (main):_ `cardEligibleSql` in `src/domain/audience.ts`,
  `src/domain/link-cards.ts`, `deleteStatusBatch` in `src/domain/inbox.ts`; `test/link-cards.test.ts` ("enqueues public
  and unlisted posts only, and resets on a text edit", "enqueues a remote status on creation, resets it on a significant
  update only, never a private one", "deletes the card with the hide when %i rows are left", "shows no card on a status
  that is not public or unlisted, even from an imported row", "lists none where the API shows none: a private status's
  imported card, a blank title", "lists none while the card is pending: the Create at posting, a text edit's Update and
  an imported row", "shows missing_attribution to a signed-in viewer only, true for the card's unverified author"),
  `test/trend-links.test.ts` ("shows it to a signed-in viewer at both routes, true for the copy's unverified author
  only"), `test/policy-oracle.test.ts` , `test-node/policy-boundary.test.ts`.

- **VIS-33: a collection and its members are shown only as R45 allows.** A collection (migration `0103_collections`) is
  found only while its owner is available; it is shown to a viewer the owner does not block, and listed among the
  owner's collections only when discoverable or to the owner. A member is shown only while available, accepted (or
  pending, to the owner), and not blocked by the viewer; an account's memberships (`in_collections`) are listed to that
  account only. An account is added only with its consent (`mayFeatureSql`): available, with no block either way, and
  either local (discoverable, and unlocked, followed by the owner, or the owner itself) or remote with a stored
  `canFeature` that grants `automatic` or `manual` to the owner (added `pending` and asked with a `FeatureRequest`,
  ID-6). A local account's block of another revokes the blocker's memberships of the blocked account's collections and
  deletes the blocked account's memberships of the blocker's collections, as Mastodon's
  `BlockService#handle_collections` does; an inbound `Block` changes no membership, and R45 hides the blocked side's
  view. A member alone revokes its membership, which keeps the row (and the collection) but no longer shows it. Every
  account answer's `feature_approval.current_user` is the consent rule's answer to its viewer, `denied` with none and
  across a block either way or for an unavailable account; the viewer is the account the Store judged the token to be
  (the Worker sends the origin alone), so no request reads another account's answer. A local collection's ActivityPub
  documents (FEP-7aa9: `featured_collections` and its pages, the `FeaturedCollection`, a `FeaturedItem`, and a local
  member's `FeatureAuthorization`, also of a remote collection's item) apply the same rule with the fetcher as the
  viewer, the remote account whose stored key the request's signature names (unverified: every document is also served
  unsigned, so a named key only narrows the answer): not found to a fetcher the owner blocks or domain-blocks, nor, but
  for an authorization, while the owner is unavailable; an authorization only while its item is accepted and its member
  local, available and not blocking the fetcher or its domain, and never cached. Every member list and count in them,
  embedded copies included, holds only accepted items whose member is available, so a suspended member is in none and
  its `FeaturedItem` is not found. Each change of a local collection (its `Add`, `Update` and `Remove`, an item's `Add`
  and `Remove`, the owner's `Remove` of an item its member revokes or a block takes out) is sent, signed by the owner,
  to the owner's followers and the collection's pending and accepted remote members alone (R23), a block's members from
  the block on and its followers through a collection job after it, each after the item's `Add`; a suspension sends
  none. A status's `tagged_collections` (migration `0120_tagged_collections`, #1589's D26) are the collections it tags
  that are shown to the viewer, each with the members shown to the viewer, on an original and a quoted status (a boost
  presents none, its original them), each only while a status can tag it, whatever the viewer (one decision,
  `taggableCollections`: its owner available, and `taggable`): its name, description and tag well-formed UTF-8 as
  stored; a local one only while it is stored as local, its owner is a local account, and its id has the path the
  collection route takes (`ROUTE_USERNAME`, 1 to 64 ASCII letters, digits or underscores, as the route's own parser
  reads it), on any host; a remote one only while it is stored as remote, its id is a valid id on its owner's origin,
  that owner's id read within `ACTOR_URI_LIMIT` (`actorUriSql`), and not on the instance's domain (`onDomain`, the
  routes' own test of the configured domain, by host), its name and description are within its writer's bounds, and its
  `url` only as its writer would store it. One function builds a local collection's id from its owner's stored actor id,
  `<actor id>/collections/<id>` (`localCollectionUri`), and every surface that emits it (the API's `uri` and
  `tagged_collections`, the Note's tag, the collection's documents and activities, its `FeaturedItem`s, a local member's
  authorization, the owner's `featured_collections`, its page's alternate) takes it from there, comparing it with
  neither the request's host nor the configured one: a collection's id resolves exactly when its owner's actor id does,
  so an account whose actor id does not (restored inconsistently, or kept from an earlier domain) has collections no
  more and no less reachable than itself, and the API creates and updates its collections as any owner's; an actor id
  the account presenter does not show (past `ACTOR_URI_LIMIT` as JSON) gives none. A search with `resolve=true`, a link,
  a Note's tag and a Flag's object name a collection through one resolver (`namedCollection`), each taken only when it
  is not written, read after the whitespace and controls URL parsing strips (`urlPreprocessed`), as an `http:` or
  `https:` scheme (in any case) not followed by `//` (`lookedUpUrl`): such a spelling names none, as Mastodon's
  Addressable reads it with no host, though URL parsing would read it as a URL on that host, while a stored actor id is
  compared as URL parsing reads it. The instance's domain is read once for the whole resolution: a local collection by
  that id exactly, or, over http or https on the instance's domain, by an address whose GET serves it, read by the
  routes' one parser (`servedCollectionAddress`: the page's id as the router decodes the path, whatever the query; the
  `FeaturedCollection`'s raw path under its owner's username, with a format the route answers with), never by the
  request's host; any other URL on that domain names none, a stored remote row's id included. It decides before any
  caller's filter, so a URL that names a local collection no status can tag tags nothing, never a remote row under the
  same id. The domain is a value only `configuredDomain` makes, whose name only `onConfiguredDomain` reads (a private
  field: a literal, a spread or a cast object has none, and the class's constructor makes one with none).
  `configuredDomain` reads it only from the Store's own SQLite handle, the one object the Store's constructor registers
  (`registerStoreSql`), or a test's view derived from it (`storeSqlView`). It reads a fixed statement through a `Db` of
  its own (`storeDomainRow`), taking one row, so no override of a `Db`'s methods changes what it reads, and only a meter
  the caller supplies receives a copy of the row: it can refuse the read but not change the answer; a savepoint callback
  the caller supplies can only return an answer it already holds. Over any other handle (a hand-built one, the offline
  maintenance renderer's node:sqlite, which takes its domain from its input and never reaches the decision, or another
  Durable Object's) it throws. Who registers a handle is a source convention, which the lint enforces on every module
  under `packages/kopje/src`, whatever its extension: `lint/store-sql-registration.js` refuses a direct or aliased
  import of `registerStoreSql` outside `src/store.ts`, any import of `storeSqlView`, and a namespace import, a literal
  `import()` or `require()`, an `export *` and a named re-export of either of the two from `src/db/sql`, and
  `lint/layering.js` refuses an `import()` whose specifier is computed. `lint/layering.js` does not govern a relative
  import from a non-client module that resolves outside `src/`, so a module outside `src/` that production code imports
  is outside the rule; none that reaches the registrar or `storeSqlView` exists today. `src/store.ts` and the test
  harness (`test/`, `test-node/`) are trusted. Only code that holds the Store's handle, that writes the setting through
  a Store `Db`, or that patches `Db.prototype` or a builtin, can make it answer another. The owner's
  `featured_collections` lists its local collections alone, under its stored actor id, wherever the actor route serves
  the owner. So a restored dump's malformed text is presented nowhere, and a restored row stored as remote under a local
  id is neither listed, tagged nor authorized. The writer applies the same decision to a post's links and a Note's tags
  before it takes the first four, so a collection no surface shows takes no slot, whatever the author's actor id or the
  request's host, and no function that decides or looks up a local collection takes a request's origin; R45, the part
  that depends on the viewer, is the readers' alone, and a collection that stops being available after the post is
  written is left out as they read it. No public page presents them or reads a reference: the status page and its
  thread, the profile's tabs and pins, the hashtag page, the interact handoff, oEmbed and the `/authorize_interaction`
  result present `[]`. A local status's ActivityPub forms (its Note or Question as served, in the outbox and in
  `featured`, its `Create` and `Update`s and a `QuoteRequest`'s instrument) name each collection it tags that a status
  can tag (`taggableCollections`) by its id alone, under the `featured_collections` terms, so no collection's name,
  description or members travel in the post's activities. This bounds the wire's content, not who learns of the
  collection: a local collection's id is under its owner's actor id, which names the owner, and a fetch of it is judged
  by R45 for the fetcher, the remote account whose stored key the signature names (a key Kopje does not store names
  none, and the fetch is anonymous), so a server whose user the owner blocks may still read it with another key, its
  instance actor's included unless the owner blocks that account or its domain, or show its copy to that user. _Enforced
  (main):_ `collectionFoundSql`, `collectionShownSql`, `collectionListedSql`, `collectionItemShownSql`,
  `featureApprovalSql`, `featureApprovalReads`, `mayFeatureSql` and `inCollectionsSql` in `src/domain/audience.ts`,
  `statusFacts`, `noteOf` and `contextOf` (`src/domain/activities.ts`), the account presenter and `presentFor`
  (`src/domain/accounts.ts`), `src/domain/collections.ts`, `notifiedCollection`, `taggedCollectionsOf` (read by the
  status presenter's `hydrate` unless `Present.page`, which `pagePresent` in `src/domain/web-pages/site.ts`, oEmbed and
  `/authorize_interaction` set), `taggableCollections`, `localCollectionUri` and `shownItems`
  (`src/domain/collection-presenter.ts`), `configuredDomain` and `onConfiguredDomain` (`src/domain/instance-domain.ts`),
  `isHttpUrlText` and `urlPreprocessed` (`src/platform/http-url.ts`), `registerStoreSql`, `storeSqlView` and
  `storeDomainRow` (`src/db/sql.ts`), `lint/store-sql-registration.js`, `onDomain` (`src/platform/instance-host.ts`),
  `collectionPageId`, `collectionDocumentAddress`, `servedCollectionAddress` and `localCollectionKey`
  (`src/platform/collection-address.ts`, read by the page's route in `src/app/public-pages.tsx`, the
  `FeaturedCollection`'s in `src/federation/routes.ts`, `namedCollection` and search's `ownCollectionRoute`),
  `namedCollection`, `namesLocalCollection`, `lookedUpUrl`, `resolvedCollection` and `flaggedCollections`
  (`src/domain/collections.ts`), `severCollections` (`src/domain/collections.ts`, run by a local block in
  `src/domain/blocks.ts`), the documents and activities in `src/domain/collection-documents.ts` (served by
  `src/federation/routes.ts`); `test/collections.test.ts` ("shows a collection and its items only as R45 allows", "asks
  the member's consent: discoverable, and unlocked or followed, no block either way, local", "lets only the item's
  account revoke it, which keeps the row and the membership listed"), `test/blocks.test.ts` ("revokes and deletes the
  collection memberships a block severs", "delivers a block's collection Removes to every follower in bounded rounds
  (RES-6)"), `test/collection-notifications.test.ts` ("presents the collection to its recipient, with the items R45
  shows the recipient, on v1 and v2"), `test/feature-approval.test.ts`, `test/federation-collections.test.ts` ("refuses
  a fetcher the owner blocks or domain-blocks, and an authorization to one its member blocks", "leaves a suspended
  member out of every document, and its FeaturedItem 404, as REST and the page do", "sends a collection's Add, Update
  and Remove and its items' Add and Remove to followers and members", "sends the owner's Remove of an item a block or
  its member's revoke takes out", "keeps an item's Add before the Removes a block and its owner record around it"),
  `test/policy-oracle.test.ts` , `test-node/policy-boundary.test.ts`, `test/tagged-collections.test.ts` ("shows each
  viewer the collection and the items R45 shows them", "presents a boost's original and a quote's own and quoted
  collections", "reads no reference for a page, which presents none, while the API presents them", "presents Y alone,
  with its uri for the url no writer would store", "leaves out a restored collection whose text reads past its writer's
  bounds", "leaves out a restored collection whose text is malformed, however wide it decodes", "decides a local
  collection by its owner's actor id's path, on any host, whatever the username", "leaves out a local collection whose
  owner is not a local account", "gives a post's slots only to collections a status can tag, before it takes the first
  four", "builds a local collection's id from its owner's stored actor id on every surface, whatever the host", "names a
  local collection by the instance's domain, whatever the author's actor id's", "finds a local collection by the uri and
  url the API returns and by its route, over http and after a domain change", "names a local collection by its id as
  emitted, or by its route with its owner's username", "names a local collection by a URL exactly when its GET serves
  it", "tags nothing by text whose scheme has no //, which it shows as text, after a post or an edit", "references no
  collection by an id whose scheme has no //, as Mastodon reads it", "tags nothing by a local collection's id when no
  status can tag it, whatever remote row shares the id", "reads the instance's domain once for a post's links", "reads
  the instance's domain once for a Note's tags", "references a local collection alike from a Note resolved over HTTPS or
  HTTP", "references a local collection by its route or web page over http, from a Create and an Update", "references a
  local collection by its id padded past COLLECTION_URI_BYTES by its fragment alone", "neither lists nor tags a remote
  row whose id is on the instance's origin", "gives a post's slots only to collections whose owner is available, before
  it takes the first four", "gives no slot to a collection whose restored text is malformed", "names each collection by
  its id alone, after the other tags, under the featured_collections terms", "lets S's Note name Y alone, by its id",
  "leaves out a collection whose owner's id is past ACTOR_URI_LIMIT, and references none"), `test/inbox-flag.test.ts`
  ("names only local collections on the instance's domain, as a status's links do", "attaches no local collection by an
  object whose scheme has no //, filing the report", "reads the instance's domain once for a Flag's objects"),
  `test/search-resolution-store-calls.test.ts` ("is answered by the Store's lookup alone, for every address a collection
  route serves", "answers a collection's address spelled without // with the plain search"),
  `test/collection-url-spelling.test.ts`, `test/federation-collections.test.ts` ("is answered as its canonical spelling:
  the page and the FeaturedCollection, 200 and the same body"), `test/instance-domain.test.ts`,
  `test/status-rows.test.ts` ("decides the tagged collections over an observed handle as the Store does"),
  `test-node/store-sql-registration.test.ts`, `test-node/tagged-collection-reads.test.ts`.

### Authorization (AUTH)

- **AUTH-1: authorization happens inside the operation.** Token validity, expiry, revocation, scope and account
  suspension are checked in the same Store transaction as the operation they authorize, in Mastodon's order
  (`Api::BaseController#require_not_suspended!` runs before Doorkeeper's checks, and Doorkeeper 5.9.9 finds expired
  and revoked rows by value): a token row the Store holds whose owner is suspended answers 403 `Your login is currently
  disabled` on every API route that reads a token (all but the five `public` instance reads of AUTH-2), expired or of an
  earlier epoch alike, so its holder learns of the suspension, as on
  Mastodon; then an expired row or one of an earlier epoch is invalid (401); then the scope. A row the Store no longer
  holds is no credential: a revoked token is deleted at once, an expired one by the cron's sweep (`sweepOAuth`), and a
  suspension's tokens job deletes the account's tokens, so the 403 lasts until then, where Mastodon answers it for the
  whole suspension ([mastodon-deviations.md](mastodon-deviations.md), "Expired and revoked tokens on routes that need
  none"). The streaming API answers every refusal 401, as Mastodon's streaming server answers a suspended user's
  token; OAuth introspection, `token/info`, the setup pages and web sessions treat a suspended owner's token as any
  invalid one. _Enforced (main):_ `authorize`, `userReadOperation` and `userWriteOperation` in `src/domain/auth.ts`;
  `test/store-auth.test.ts`, `test/oauth.test.ts` ("refuses a token that survived the suspension"),
  `test/suspended-tokens.test.ts`.
- **AUTH-2: every API route declares its access.** Each Mastodon API route is `public`, `anonymous`, `token` (any valid
  token, app tokens included) or a required user scope, or any one of several
  (`GET /api/v1/accounts/verify_credentials`: `profile` or `read:accounts`); one helper decides scope coverage (parents
  cover children, `follow` expands to its split scopes, nothing else is implied: `read` does not cover `profile`, which
  covers nothing else). _Enforced (main):_ `src/mastodon/routes.ts`, `src/security/scopes.ts`; `test/scopes.test.ts`,
  `test/vectors.test.ts` ("Mastodon's scope hierarchy"), `test/oauth.test.ts` ("scopes on routes"). An `anonymous` route
  (app registration, custom emoji, oEmbed, the public account reads, peer search and the instance's activity, languages,
  translation languages, privacy policy and terms of service; fourteen routes) needs no token, and a token sent is read
  only for its owner's suspension, as Mastodon's `Api::BaseController#require_not_suspended!` reads it: every answer to
  a request whose token's owner is suspended (AUTH-1's order) is 403 `Your login is currently disabled`, an early 4xx
  and an error's answer included, with none of the answer's headers; it carries the API's `private, no-store`, and since
  every route that judges the owner varies by `Authorization` and answers a token only privately, no cache serves the
  suspended owner's token a stored answer (WEB-7; `test/suspended-tokens.test.ts` ("drops the replaced answer's
  headers"), `test/api-caching.test.ts` ("a token-reading instance route varies by Authorization")). The token holder
  learns of the suspension, as on Mastodon; any other token (unknown, expired or stale of an available owner, an app
  token) changes nothing, and no activity is recorded (RES-6). The judgment precedes every Store write such a request
  can make: app registration judges it in the transaction that inserts the app (`registerApp`), and
  `GET /api/v1/instance/activity` in the read that runs before either path that keeps the day's answer
  (`instanceActivity`). The hot reads (custom emoji and the public account reads) judge it in their one operation
  (`refuseSuspended` in `src/domain/auth.ts`); every other answer is judged after the handler by the access middleware
  with one Store call (`checkNotSuspended`, `src/mastodon/access.ts`), and each of those routes only reads, so a handler
  that adds a write to one judges in its operation. `public` (no token read) is left to the OAuth endpoints and
  `/.well-known`, outside Mastodon's API controllers, whose handlers read their own credentials, and to five reads where
  Mastodon reads no user: `GET /api/v1/instance`, `/api/v2/instance`, `/api/v1/instance/rules`, `/api/v1/instance/peers`
  and `/api/v1/instance/extended_description`, whose controllers override `current_user` to read one only in limited
  federation mode, which Kopje does not have, so a suspended owner's token gets there what no token gets, as on
  Mastodon. _Enforced (main):_ `test/suspended-tokens.test.ts`, `test/mastodon-access.test.ts` ("reads a sent token on
  every /api route but the five instance reads"). A route may also be `optional`: no token reads as anonymous, and a
  token sent must be valid; such a route may declare no scope (`GET /api/v1/tags/:id`: any valid token, app tokens read
  as anonymous), and a `token` route may still require a user (`GET /api/v1/announcements`: any user token, whatever its
  scopes; app tokens 422: `tokenUserReadOperation` in `src/domain/auth.ts`, which `announcements.listAnnouncements`
  declares); `test/tags.test.ts`, `test/announcements.test.ts`. One exception: `GET /api/v1/donation_campaigns` and
  `POST /api/v1/accounts/:account_id/email_subscriptions`, which answer as Mastodon with the feature off (MD-3), are
  optional routes on which a token that is not valid (unknown, revoked, past its expiry, or of an earlier epoch with its
  owner available) reads as anonymous, as an app token does. Mastodon's `Api::BaseController` reads the owner of an
  expired or revoked token there too; Kopje does not ([mastodon-deviations.md](mastodon-deviations.md), "Expired and
  revoked tokens on routes that need none"). A held token whose owner is suspended answers 403, expired or of an earlier
  epoch alike, since suspension is checked first (AUTH-1). Its limits: the Store still validates a sent token inside the
  operation that answers (AUTH-1); the only tokens that change an answer are a user's valid token on donation campaigns
  (204) and, on both, a held token of a suspended account (403 `Your login is currently disabled`); the handlers write
  nothing of their own and show nothing of the token's owner (a successful authenticated donation request keeps the
  ordinary activity recording of the access middleware, RES-6). _Enforced (main):_ `donationCampaigns` and
  `emailSubscription` in `src/mastodon/placeholders.ts`, `checkCredential` (`src/domain/auth.ts`) and
  `emailSubscriptionTarget` (`src/domain/accounts.ts`); `test/placeholders.test.ts` ("answers an expired or revoked
  token as no token on the feature-off routes") , and `test/mastodon-access.test.ts` . _Enforced (main):_ the admin
  API's routes are `admin` routes with admin scopes: no token answers 403 `Forbidden` at the route, and a token sent
  passes the admin gate before it must be valid and cover the route's scope (Mastodon's `Admin::PermissionsConcern`,
  then `authorize_if_got_token!`); who may act is decided in the Store (VIS-29); `test/mastodon-access.test.ts` compares
  them with Mastodon's optional-token routes, setting aside only each admin route's role policy, and checks that they
  are exactly the routes Mastodon guards with `require_moderator_or_admin_permissions`, and `test/admin-api.test.ts`
  ("admin routes").
- **AUTH-3: OAuth follows the supported contract.** _Enforced (main):_ `src/app/authorize.tsx`, `src/mastodon/oauth.ts`,
  `src/domain/oauth.ts`; `test/oauth.test.ts`, `test/vectors.test.ts`. - Grants: authorization code and client
  credentials. Codes expire after 10 minutes and are single-use. PKCE is optional and S256 only; a bound code needs the
  matching verifier, and a failed exchange burns the code. - Redirect URIs match a registered string exactly, including
  denial and error paths. Client and redirect URI errors stay on the page; later errors go to the verified callback with
  a unique `state` of at most 2,000 characters; a repeated or longer `state` is omitted. Out-of-band errors stay on the
  page. - Repeated scalar OAuth parameters (query and body together) are rejected; documented array parameters are not.
  - Client authentication failures answer 401 `invalid_client`; a client can revoke only its own tokens.
  - Every authorization answer goes in the query, whatever `response_mode` says (`docs/mastodon-deviations.md`,
    OAuth); `test/oauth.test.ts` ("response_mode and lang").
  - Token info and introspection (RFC 7662) answer only from `authorize()`, read no parameter from the URL, and
    never say why a token is inactive. Introspection requires client authentication, which sees only that client's
    tokens, or a valid bearer token, which sees only other tokens of its own client and never itself; `inspectToken`
    and `introspectToken` in `src/domain/oauth.ts`; `test/oauth.test.ts` ("token info", "introspect").
- **AUTH-4: Access JWTs are verified with jose.** RS256 only; issuer, audience and `exp` required; at most 60 s clock
  tolerance; a fetched key set used for at most 7 days. Sign-in requires an email claim. _Enforced (main):_
  `src/security/access-jwt.ts`; `test/oauth.test.ts` ("Access assertion").
- **AUTH-5: admin authority comes only from the target's own configuration.** _Enforced (main):_
  `src/app/admin.ts`, `src/platform/store-admin.ts`, `src/platform/access-settings.ts`; `test/ops-authority.test.ts`,
  `test/admin.test.ts`, `test/dump-import.test.ts`. - Configuration is every name `/admin/config` accepts: `domain`,
  `access_aud`, `access_team_domain`, `access_admin_aud`, `admin_email`, `access_service_token_client_id`. A verified
  import restores the target's values exactly; an imported value never replaces them and an absent name stays absent. -
  An admin is an identity whose email matches the configured `admin_email` by the sign-in's rule (AUTH-9), or a service
  token with no email, a `sub` that is `""` or absent, and `common_name` equal to the configured client id. Cloudflare
  documents a service token's `sub` as `""` and a person's as their id; Access has been observed (2026-11) to leave it
  out of a service token's JWT. Access also names an mTLS client certificate in `common_name`, and a certificate's JWT
  is reported (not documented) to carry that name in `sub` as well, so a non-empty `sub` is refused whatever the
  `common_name`. No claim marks a service token positively, so the admin application's policies admit only the admin's
  email and that service token (setup creates them so); a certificate rule under the admin AUD would rest on the
  reported claim alone. - `IMPORT_TOKEN` only
  begins an import into an empty Store without usable admin access, or configures the Store while admin access is not
  usable. The Store checks this, not only the Worker. - A token import continues only with the one-time session
  credential `begin` returned; the Store keeps its SHA-256 only. An unverified token import idle for 15 minutes may be
  reset with `IMPORT_TOKEN`; an Access import never. In the cutover the token only configures the Store (domain and
  Access values) and is deleted before the import, which runs through Access; it begins one import into an empty Store
  and nothing after it (`test/cutover-token.test.ts`). - Secrets are compared as fixed-size SHA-256 digests, in time
  independent of their contents and lengths: `constantTimeEqual` in `src/security/tokens.ts` and `sessionMatches` in
  `src/platform/store-admin.ts`; `test/ops-authority.test.ts` ("constantTimeEqual"). - The OAuth admin of the Mastodon
  admin API (VIS-29) is not an admin here: it never holds an `ImportAuthority`, and `/api/v1/admin/*` is outside the
  Access application's `/admin` path. Its diagnostic state (why there is or is not an OAuth admin, and a suspended
  match's username) is shown only to Access, as `oauthAdmin` in `GET /admin/health`. _Enforced (main):_
  `src/app/admin.ts`; `test/admin-api.test.ts` ("GET /admin/health: oauthAdmin"). Which account it is, while it is one,
  is public, as Mastodon shows it: that account's `roles` holds the Owner's badge (id, name and color, no permissions)
  wherever it is presented, and every other local account's holds none (`presentAccount` in `src/domain/accounts.ts`,
  read once per operation through `adminAccountIdOnce`; `test/account-entity-fields.test.ts`). The instance's contact
  account is configured apart and need not be it. The operations that repair the OAuth admin, setting an account's email
  and unsuspending an account, are Access-only. _Enforced (main)_ for setting an email (`POST /admin/accounts/email`,
  `setAccountEmail` in `src/domain/admin-accounts.ts`, checked with `accessAdminRefusal` in its transaction, refusing an
  email that another local account's matches by that rule;
  `test/admin-reports.test.ts` ("set-email"), `test/cli.test.ts`). _Enforced (main)_ for unsuspending
  (`POST /admin/accounts/unsuspend` and `kopje-admin account unsuspend <username>`, `unsuspendAccount` in
  `src/domain/admin-accounts.ts`, checked with `accessAdminRefusal` in its transaction, the same unsuspension as the
  admin API's, its credential epoch kept, logged with the Access identity; `test/admin-suspension.test.ts` ("POST
  /admin/accounts/unsuspend"), `test/cli.test.ts`). It is how a suspended OAuth admin is recovered: no OAuth admin can
  unsuspend it. Custom emoji writes (`/admin/emojis`, `kopje-admin emoji`) are Access-only, checked with
  `accessAdminRefusal` in the Store transaction and logged with the Access identity (`CustomEmoji` targets); the import
  token and import sessions never reach them; `test/local-emojis.test.ts` ("is refused for the import token and import
  sessions"). Announcement writes (`/admin/announcements`, `kopje-admin announcement`: create, change, publish,
  unpublish, delete) are Access-only, checked with `accessAdminRefusal` in the Store transaction and logged with the
  Access identity (`Announcement` targets, with the text's first 200 code units); the import token and import sessions
  never reach them; `src/domain/announcements.ts`; `test/admin-announcements.test.ts` ("is refused for the import token
  and import sessions", "answers announcement-not-found and refuses every authority but Access").
  Trends reviews and lists (`/admin/trends`, `kopje-admin trends`) are the same: the import token and import sessions
  never reach them, and `src/domain/trends.ts` refuses every authority but Access in the transaction
  (`test/admin-trends.test.ts` ("refuses anyone but the Access admin")).
  Account invitations (`/admin/invitations`, `kopje-admin invitation`: list, add, remove) are the same: Access-only,
  checked with `accessAdminRefusal` in the Store transaction and logged with the Access identity (`AccountInvitation`
  targets); the import token and import sessions never reach them. They are data, not configuration: a dump carries
  them and an import replaces them (AUTH-9); `src/domain/account-invitations.ts`; `test/account-invitations.test.ts`
  ("refuses every authority but the Access admin, writing nothing"), `test/cli.test.ts`.
- **AUTH-6: a user acts only on what that user may touch.** User operations take the acting account from the validated
  viewer, never from the body or path, and check ownership or VIS-1 access to every referenced resource in the same
  transaction. Admin, setup and federation operations use their own named rules (AUTH-5, SETUP-2, ID-6), and the
  Mastodon admin API's operations VIS-29. _Enforced (main)_ for accounts and OAuth: `src/domain/accounts.ts`,
  `src/domain/oauth.ts`; `test/oauth.test.ts` ("does not revoke a token of another client"). _Enforced (main)_ for
  statuses and notifications:
  `test/statuses.test.ts` ("cannot edit someone else's status", "gives the source for editing to the author only"),
  `test/notifications.test.ts` ("only the viewer’s own notifications"). _Enforced (main)_ for scheduled statuses: every
  read and change of `scheduled_statuses` is the owner's (`scheduledOwnSql`, R26, all in
  `src/domain/scheduled-statuses.ts`, which `test-node/policy-boundary.test.ts` keeps alone in touching the table), so
  another account's is not found (404), and the media a scheduled status holds is the poster's own, checked as for a
  post; publication runs as the scheduled status's owner and through the checks of a post (`preparePost`), and an
  account suspended meanwhile publishes nothing; `test/scheduled-statuses.test.ts` ("never shows or changes another
  account's scheduled status", "nothing leaks before publication"). _Enforced (main)_ for a status's app: the app a post
  records is the validated credential's client (a scheduled status's, taken when it was scheduled), never a field of the
  body (`postStatus` in `src/domain/scheduled-statuses.ts`; `test/statuses.test.ts` ("ignores an application or
  application_id the request sends")).
  _Enforced (main)_ for annual reports: every read and change of `annual_reports` is the owner's (`annualReportOwnSql`,
  R44, all in `src/domain/annual-reports.ts`, which `test-node/policy-boundary.test.ts` keeps alone in touching the
  table), and `state` and `generate` read and write the caller's own year only, so another account's report answers as
  one that does not exist; `test/annual-reports.test.ts` ("shows the owner's report of a year, read or not, and no one
  else's", "marks the owner's report read at the Store's time, which the list then leaves out").
- **AUTH-7: opaque credentials are unguessable and stored as digests.** Client ids and secrets, codes and access tokens
  are 32 random bytes. Codes and access tokens are stored and looked up only by their full SHA-256, at token info and
  introspection too, so a lookup reveals no prefix; a hit and a miss do not take the same time, and what keeps a token
  from being found by trying is its entropy, not the client authentication (app registration is anonymous).
  _Enforced (main):_ `src/security/tokens.ts`, `src/domain/oauth.ts`; `test/oauth.test.ts` ("stores only digests of
  tokens and codes").
  A Web Push subscription also keeps the access token it was made with, for the payload's `access_token` (Mastodon's),
  only sealed: AES-GCM under a key derived from `VAPID_JWK`, which the Store never holds, bound to the token's digest.
  _Enforced (main):_ `sealPushToken` in `src/security/web-push.ts`; `test/web-push-crypto.test.ts` ("opens a sealed
  token only with its key and digest (AUTH-7)").
- **AUTH-8: a web session is an OAuth token of the web UI, and nothing else.** The web UI is an ordinary OAuth client
  of the instance: `/login` sends the browser to `/oauth/authorize` (Access, WEB-1) with a PKCE S256 challenge. The
  Store keeps the attempt (state, challenge, return path, and the digest of the session cookie the request carried)
  under the digest of an opaque id the Worker minted; the browser's 10-minute `__Host-` login cookie holds only that id,
  and nothing else from the browser is trusted for the attempt. Attempts are keyed per browser, expire after 10
  minutes and are pruned as new ones come; `/login` is limited to 10 per minute per client IP (the Rate Limiting
  binding), so no shared cap or counter exists that an anonymous party could fill to lock anyone out. The callback
  consumes the attempt (once) and the code, which must be bound to the attempt's challenge; a state that is not the
  attempt's leaves both in place. A session is an access token of the web
  client (AUTH-1, AUTH-7) with a fixed lifetime of 7 days, held in an opaque `__Host-` cookie (HttpOnly, Secure,
  SameSite=Lax, Path=/). Session values are minted only by the server at the callback, never taken from a URL; a
  callback without the login cookie, with another state, or with a code bound to another challenge starts nothing
  (session fixation, login CSRF), and a stale callback leaves the newer login cookie in place. Sessions of one browser
  and one account form a family: a new session deletes the family's live one and every session the browser presented,
  and a session of another account, or a family that records no account, ends the family and starts its own, so a
  retired session cannot sign it out; sign-out deletes the presented and the live session and ends the family, so a
  sign-in started before it installs nothing.
  Every retired session is a deleted token row, refused by cookie and as a bearer token alike; suspension, expiry and
  "sign out other sessions" end sessions too. An attempt records its family when it starts, and an ended family's record
  outlives every attempt naming it, so expiry and the sweep cannot lift the fence. "Sign out other sessions" ends their
  families and deletes the web client's unexchanged codes for the user in the same transaction, so their sign-ins in
  flight install nothing. Only a signed-in browser's sign-out (Origin and form token, WEB-4) can end
  a family. Authorizations and sessions are listed and revoked only by a session of the web client, for the viewer's
  own tokens (AUTH-6). _Enforced (main):_ `src/domain/web-session.ts`, `src/web/session.ts`,
  `src/app/web.tsx`; `test/web-session.test.ts` ("signs in through Access and sets an opaque, HttpOnly, Secure,
  SameSite session cookie", "refuses a callback without the login cookie, or with another state", "uses a code once",
  "consumes a sign-in attempt once", "keeps one session per browser", "trusts nothing but the attempt id from the
  login cookie", "leaves the newer sign-in in place when a stale
  callback arrives", "installs nothing from a callback that arrives after sign-out", "signs out the newer session when
  sign-out carries the session it replaced", "keeps the sign-out fence when the session expires and is swept",
  "fences the sign-ins in flight of the sessions \"sign out other sessions\" ends", "retires every replaced or
  signed-out session for cookies and bearer use alike", "lets no anonymous flood of sign-ins or failed callbacks lock
  out the owner", "expires a session after its lifetime", "does not take an API token for a session", "signs out, and
  the cookie authenticates nothing afterwards", "signs out the other sessions only", "lists the authorized apps and
  revokes one"). The remote-interaction follow: _Enforced (main):_ the web client's scopes include `write:follows`; a
  session issued without it signs in again rather than gaining it, keeping its cookie through the sign-in so the
  callback retires it as it replaces it (the old token then fails as a cookie and as a bearer token); a session that is
  gone is dropped. `WEB_SCOPES` in `src/domain/web-session.ts`, `src/app/interaction.tsx`; `test/interaction.test.ts`
  ("sends a session without write:follows to sign in again before fetching anything, and retires it", "starts a family
  of its own when the upgrade signs in another account", "never reuses a family recorded without its account", "drops a
  revoked, expired or suspended session", "sends a session without write:follows, or none, to sign in and back to the
  look-up").
- **AUTH-9: an account is made only by setup or by its invited identity's own sign-in.** Registration through the API
  stays closed (MD-1), and passing the sign-in application's Access policy makes no account. The Access admin invites an
  email with a username (at most 10 pending; an email or username a local account or another invitation has is refused).
  Every stage that matches an email uses the sign-in's one rule, SQLite's `lower()` (ASCII case only, no trim;
  `loginEmailMatchSql` in SQL and `sameLoginEmail` in code, both in `src/platform/login-email.ts`): the sign-in, the
  invitations, the OAuth admin's match and set-email (VIS-29), the Access admin (AUTH-5) and setup's admin email checks.
  A Unicode case variant is another email, and the account takes the invitation's email. An identity that two local
  accounts match (`local_accounts.email` is unique only byte for byte, so an import can hold emails that differ in ASCII
  case) signs in to neither. The approval `POST /oauth/authorize` of an identity with no account, after the Access
  assertion (AUTH-4) and the `Origin` (WEB-1) are verified, reads the identity's account or invitation in one Store
  read, makes the key pair, and makes the account in one Store transaction that checks again that the identity has no
  account and exactly one invitation and that the username is free, then removes the invitation; the consent page writes
  nothing. Making an account is a write: under the env's `MAINTENANCE` (which the Store does not see) it is refused
  before the key is made, and under the Store's own flag where it writes (OPS-1, the maximum of both), while existing
  accounts still sign in. An identity that has an account by the read or by that transaction (an overlapping first
  sign-in) is signed in to it: one identity makes one account. The account is made by the same code as the setup's admin
  (`insertLocalAccount`). _Enforced (main):_ `src/app/authorize.tsx`, `createInvitedAccount` in
  `src/domain/account-invitations.ts`, `insertLocalAccount` in `src/domain/setup.ts`; `test/account-invitations.test.ts`
  ("refuses an identity without an invitation, and keeps registration through the API closed", "refuses an invited email
  without a valid Access assertion, making nothing", "refuses a decision posted from another origin, making nothing
  (WEB-1)", "refuses, writing nothing, when a local account took the username after the invitation", "makes one account
  when two first sign-ins of the same identity overlap", "matches an email by ASCII case only, as the login does, and
  gives the account the invitation’s spelling", "signs in to the account another first sign-in made after its code found
  none", "makes no account under maintenance, from the env or the Store, while an existing account signs in", "rolls the
  whole account back when its last write fails, and works on the next sign-in"); `test/login-email.test.ts`,
  `test/oauth.test.ts` ("refuses an identity that two local accounts match, picking neither"). An invitation in a
  restored dump is honoured like one the admin added; the dump could add a local account with any email anyway (R8), and
  the person must still pass Access.

### Web (WEB)

- **WEB-1: the consent decision cannot be forged cross-site.** Both methods of `/oauth/authorize` answer only on the
  instance domain, read from the Store with the Access settings and compared with the request URL's host (no header is
  read; setup and `/admin/config` store the domain as one canonical host, [dump-format.md](dump-format.md)): on any
  other host the Worker answers on (its workers.dev address, another route, a port) they give WEB-6's answer (301 for
  the GET, 421 for the POST, which checks its `Origin` and reads its form first; both answer 503 first while Access is
  not configured), never a redirect to the client, before the Access assertion is verified, so the consent page names
  the instance domain and the instance origin is the request's. `GET /oauth/authorize` issues nothing. The `POST`
  requires a valid Access identity, an `Origin` equal to the instance origin (missing, `null` or foreign answers 403),
  and `decision=approve`; the Store revalidates client, redirect URI, scopes and account when it writes the code.
  _Enforced (main):_ `src/app/authorize.tsx`, `authorizeContext` and `issueCode` in `src/domain/oauth.ts`,
  `normalizeDomain` in `setConfig` (`src/platform/store-admin.ts`); `test/oauth.test.ts` ("moves the consent page to the
  instance domain, before
  verifying Access (WEB-1, WEB-6)", "refuses a decision posted on another host, issuing nothing (WEB-1, WEB-6)", "judges
  the host by the request URL, never by a Host header (WEB-1)", "shows the consent page when the domain was configured
  by hand in another spelling (WEB-1)", "refuses a decision posted from another origin, a null origin or none (WEB-1)",
  "refuses an account suspended between the consent page and approval"), `test/ops-authority.test.ts` ("stores the
  domain as setup does, lowercase and IDNA to ASCII, and refuses a value that is not a domain").
- **WEB-2: Kopje's HTML pages cannot be framed, scripted or cached.** The consent and code pages and the messages of
  `/oauth/authorize` send the private pages' headers (`PRIVATE_HEADERS`, the web UI pages' policy below), and render
  every value escaped. The consent page alone has no `form-action` (`CONSENT_HEADERS`), as Mastodon's authorization
  pages have none: browsers check `form-action` on every redirect of a form submission, and the decision's 302 to the
  app's redirect URI may lead on to origins and schemes Kopje cannot know. A missing `form-action` cannot be used to
  post elsewhere: the page holds only Kopje's own form, which posts to this origin, no script and no user HTML.
  _Enforced (main):_ `src/app/authorize.tsx`, `src/app/web-headers.ts`, `src/web/pages/oauth.tsx`;
  `test/oauth-pages.test.ts` ("send the consent page without form-action, its form carrying the verified redirect URI")
  , `browser/pages.spec.ts` ("consent: approving follows the app's redirect on to …", and the control "consent: under
  form-action self, the redirect to the app is blocked"), `test/oauth.test.ts` ("logs in through Access and calls the
  API with the token") . The error pages a browser's page request gets for 404, 500 and 503 (`src/app/error-pages.tsx`,
  chosen in `src/app/negotiation.ts`): the public pages' headers for 404, the private pages' with `Vary: Accept` for 500
  and 503; only page routes and paths outside the document namespaces negotiate; `test/error-pages.test.ts`. Web UI
  pages: _Enforced (main):_ a CSP of `default-src 'none'` with only `style-src 'self'` (the stylesheet is a static
  asset), `img-src 'self' https:`, `form-action 'self'` (none on the consent page, above), `base-uri 'none'` and
  `frame-ancestors 'none'` (no script source at all), `X-Frame-Options: DENY`; pages of a signed-in user and the sign-in
  flow send `Cache-Control: no-store` and `Referrer-Policy: same-origin`; public pages may be kept 60 s and vary with
  `Accept`. Public pages, with the L1 bundle or without, and the embed add `media-src 'self' https:`, so a post's video
  and audio play inline from where their images load; they ask for nothing before they are played (`preload="none"`, no
  autoplay), and no other page's CSP has `media-src` (`/authorize_interaction` shows a found post's video and audio as
  links). `src/app/web-headers.ts`; `test/web-pages.test.ts` ("sends a CSP naming only the L1 bundle … and none on the
  others"), `test/web-session.test.ts` ("is never cached, framed or opened to other origins"),
  `test/web-read-seam.test.ts` ("preloads the fingerprinted stylesheet each page links, and keeps the CSP and caching").
  The one exception is the embed page, `/@username/:id/embed`, which oEmbed names for other sites to frame, as
  Mastodon's: it sends neither `frame-ancestors` nor `X-Frame-Options`, its CSP allows exactly one script (`script-src`
  naming `/assets/embed-status.js`, which only answers the embedding page's height request), and it may be kept 180 s.
  It shows only the status its status page shows (VIS-4), has no form and no signed-in state, and links open outside the
  frame; its 404 is the ordinary framing-denied page. `src/app/public-pages.tsx`; `test/oembed.test.ts` ("may be framed
  by any site", "leaves every other page unframable"). `/setup`: _Enforced (main):_ the same CSP,
  `X-Frame-Options: DENY`, `Referrer-Policy: same-origin` and `Cache-Control: no-store` on every page. Not
  `no-referrer`: under it browsers post a same-origin form with `Origin: null`, which WEB-1's Origin check refuses;
  `same-origin` still sends no referrer to other origins; `src/app/setup.tsx`; `test/setup.test.ts` ("WEB-2, WEB-3,
  WEB-5: is never cached, framed, scripted or opened to other origins"). Remote interaction: _Enforced (main):_
  `/authorize_interaction` uses the web UI's script-free CSP and sends `Cache-Control: no-store` on its form, result and
  POST responses, signed in or not. `src/app/interaction.tsx`; `test/interaction.test.ts` ("renders the look-up form,
  prefilled and with the session’s token", "refuses a missing, null or foreign Origin and a missing or wrong token,
  writing and fetching nothing"). Public pages that load the L1 bundle ([web-pages.md](web-pages.md)): _Enforced
  (main):_ the profile tabs, the status page's tabs and the hashtag page link one deferred script, and their CSP adds
  exactly `script-src` with that file's URL (never `'self'`, inline or `unsafe-*`) and
  `require-trusted-types-for 'script'; trusted-types 'none'`; the page's `<script>` and its CSP come from the same build
  value (`L1_SCRIPT`), set together by one route helper. The bundle writes no HTML, script or script URL, and is served
  directly (no redirect) as JavaScript with `nosniff`. Their 404 and 410 pages and every other page keep the script-free
  CSP. `src/app/web-headers.ts`, `src/app/public-pages.tsx`, `scripts/build-assets.mjs`; `test/web-pages.test.ts`
  ("sends a CSP naming only the L1 bundle"), `test/web-interaction-tabs.test.ts` ("mark every page noindex, with the
  tab’s cursor-less URL canonical, and load the L1 bundle"), `test-node/client-assets.test.ts` ("is committed as the
  bytes a rebuild gives"), `test-node/stylesheet.test.ts` ("serves the fingerprinted assets as immutable"). The copy
  control: _Enforced (main):_ every public page reads, links and submits its forms without script, and the bundle's one
  control is the copy button of a handle, a status URL or embed code ([web-pages.md](web-pages.md)): rendered `hidden`
  with its value and its result texts in `data-*` attributes from the catalogue, shown by the bundle only where the
  Clipboard API exists, it calls `navigator.clipboard.writeText` and writes the result into its field's `role="status"`
  element as text (`textContent`), so the bundle holds no UI text, fetches nothing and needs no Trusted Types policy.
  The handoff pages (WEB-4) are script-free, so their copy button stays hidden. Its other DOM writes are the local times
  (`src/client/local-time.ts`: elements, text and `title` built with `createElement` and `textContent`, no HTML sink)
  and focus: when a dialog opened from a closed popover closes, it focuses the popover's trigger (`focus()` only;
  `src/client/dialogs.ts`, browser job). `src/client/copy.ts`, `src/web/components/remote.tsx`; `test-node/copy.test.ts`
  ("shows each control and copies its value, writing the page’s result text, again on every click", "writes the page’s
  failure text when the clipboard refuses", "leaves the controls hidden without the Clipboard API, and a control without
  a status element"), `test-node/client-assets.test.ts` ("holds no UI text of the catalogue"), and the browser job under
  the production CSP.
- **WEB-3: CORS is open only where no ambient credential exists.** Wildcard CORS without credentials applies to
  `/api/*`, `/oauth/token`, `/oauth/revoke`, `/oauth/userinfo` (bearer tokens), and for GET to the public documents
  `/.well-known/*`, `/nodeinfo/*` and local actor documents (`/ap/users/:username`), as Mastodon opens them, only.
  `/oauth/authorize`, `/admin/*`, `/setup` and the web UI send no CORS headers; the profile page `/@:username`, which
  Mastodon opens, is open only in its ActivityPub form (the actor document), not as HTML. The API exposes `Link` and
  `Mastodon-Async-Refresh` to scripts, the headers of Mastodon's list Kopje sends. _Enforced (main):_ CORS is added on
  those paths only (`API_CORS_PATHS` and `DOCUMENT_CORS_PATHS` in `src/app/app.ts`); `test/oauth.test.ts` ("opens the
  API and token endpoints to browser clients, errors included") , `test/federation.test.ts` ("documents open to
  browsers", "opens the profile page only as the actor document, not as HTML"), `test/async-refreshes.test.ts` ("exposes
  the header to browser clients"); UI routes send none even for a request with a foreign `Origin`
  (`test/web-pages.test.ts`, `test/web-session.test.ts`), nor does `/setup`, preflight included (`test/setup.test.ts`).
  _Gap:_ no test sends `/admin/*` a foreign `Origin`.
- **WEB-4: the web UI applies WEB-1 to every state change.** Each form that changes state checks `Origin` and its
  session; a return or redirect target is a validated local path. _Enforced (main):_ every POST (profile, avatar,
  header, revoking an app, signing out other sessions, sign-out) first requires `Origin` equal to the instance origin
  (missing, `null` and foreign answer 403 before the body is read), then the session and an anti-forgery token derived
  from it (SHA-256 of the session token under its own context, compared in constant time). The only redirect targets are
  fixed local paths and the sign-in's return path, which must start with exactly one `/`, contain no backslash,
  whitespace, control character, `.` or `..` segment, or percent-encoded slash, backslash, dot, control or `%`, and
  resolve to the instance origin as a path of the same form (so normalization cannot turn it into `//host`); anything
  else becomes `/settings`. A legacy permalink moves to the author's stored username, not the request's text.
  `src/web/session.ts`, `src/app/web.tsx`; `test/web-session.test.ts` ("refuses a missing, null or foreign Origin on
  every form", "refuses a missing or wrong anti-forgery token on every form", "accepts only local paths (WEB-4: unsafe
  return path)", "returns after sign-in only to a validated local path", "trusts nothing but the attempt id from the
  login cookie"), `test/web-images.test.ts` ("refuses a foreign, null or missing Origin and a wrong token before any
  transformation"). `/setup`: _Enforced (main):_ every POST, sign-in with `SETUP_TOKEN` included, first requires
  `Origin` equal to the instance origin; every other POST then requires the session that authorizes it (the setup
  session, or after bootstrap the admin's web session) and an anti-forgery token derived from it under a context of its
  own (`kopje-setup-csrf`). The only redirect target is `/setup`. `test/setup.test.ts` ("WEB-1, WEB-4: refuse a missing,
  null or foreign Origin on every form", "WEB-4: refuse a missing or wrong anti-forgery token on every form", "WEB-1:
  refuses a sign-in posted from another origin, a null origin or none"). `/authorize_interaction`: _Enforced (main):_ a
  GET fetches, stores and follows nothing, signed in or not. The look-up and the follow are POSTs checked as above (a
  foreign `Origin` before the body is read). A session that is gone or lacks `write:follows`, or a Store that refuses
  writes (503), is refused before anything is fetched, and judged again after the fetch in the transaction that stores
  it. Resolution goes through the resolver and the outbound loader (ID-2, NET-1, NET-3, VIS-30), and what it shows
  follows VIS-4. The target is kept across sign-in in the server-side attempt, never in the return path, and every
  redirect stays local. Following goes through the follow service; replies, favourites and boosts stay in clients.
  `src/app/interaction.tsx`, `src/domain/interaction.ts`, `src/domain/web-session.ts`, `src/app/web.tsx`;
  `test/interaction.test.ts` ("renders the look-up form", "keeps a URL target with an encoded slash through sign-in",
  "stores no target that is not a bounded URL or address", "refuses a missing, null or foreign Origin and a missing or
  wrong token, writing and fetching nothing", "refuses a missing, null or foreign Origin and a missing or wrong token,
  writing and waking nothing", "refuses a session revoked while the target was fetched", "refuses a session that expires
  while the target is fetched", "answers 503 before any fetch while the Store refuses writes", "answers the Origin
  before reading the body", "keeps an encoded-slash target through a cancelled sign-in", "finds this instance’s accounts
  and posts by address, profile URL and permalink", "tells apart followed, already requested, refused and not found").
  Following from the viewer's server: _Enforced (main):_ the follow and interact dialogs on a profile or status page
  hold a same-origin GET form to its handoff page (`/@user/interact`, `/@user/:id/interact`), which answers 200: a page
  that names the destination host and links to `https://<host>/authorize_interaction?uri=<target>`, never a redirect to
  that host. The host must be a DNS name of at least two LDH labels, at most 253 ASCII octets after IDNA and 63 in each
  label, with no IP literal, credentials, port, path, query or fragment (`serverDomain` in
  `src/platform/domain-name.ts`); anything else answers 400 with the form again, the same bytes whatever was given. The
  target is read as its page reads it, so anything an anonymous viewer may not see, a suspended account included, is the
  ordinary 404 (VIS-4): the account's ActivityPub actor URI for following, the status's URI for interaction,
  percent-encoded as the `uri` value. The page reads no session, fetches, stores and signs in nothing, is script-free
  with the web UI's CSP (`form-action 'self'` stays), and sends `Cache-Control: private, no-cache`: no shared cache
  keeps it, and the browser revalidates it but may keep it for its back button. It still shows the address to search
  for, for servers whose interaction path is another. `src/app/public-pages.tsx`, `src/domain/web-pages/interact.ts`,
  `src/web/pages/handoff.tsx`; `test/web-handoff.test.ts` ("render the dialog’s form without a server: script-free,
  never kept by a shared cache", "link to the server’s /authorize_interaction with the read’s actor or status URI,
  writing and fetching nothing", "refuse every server that is not a bounded DNS name with the same 400 bytes, showing
  nothing given", "answer the ordinary 404 for every target its page would not show, a suspended account’s included",
  "read no session: the same answer with and without one").
- **WEB-5: responses declare their type.** API and federation responses carry their exact JSON media type and
  `X-Content-Type-Options: nosniff`. _Enforced (main):_ one middleware sets `nosniff`
  on every response (API, federation, inbox, media, errors and maintenance answers), and API and federation bodies
  are written by Hono's `c.json` and Fedify with their JSON types; `src/app/app.ts`; `test/inbox-statuses.test.ts`
  ("WEB-5: responses declare their type"). API answers also carry Mastodon's API policy, `Content-Security-Policy:
  default-src 'none'; frame-ancestors 'none'; form-action 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy:
  same-origin`, so a browser that opens one runs, frames and leaks nothing: every answer under `/api/*` (streaming
  excepted, MD-8) and of `/oauth/userinfo`, errors, gates and AUTH-2's 403 included; a CORS preflight is answered
  before them (`apiHeaders` in `src/mastodon/caching.ts`; `test/api-headers.test.ts` ("every API answer carries the
  API's security headers", "a preflight, streaming and the answers outside the API carry none")).
  Web UI pages: _Enforced (main):_ `text/html; charset=UTF-8` and `nosniff` on every page and error page; static
  assets get `nosniff` from `public/_headers`;
  `test/web-pages.test.ts`, `test/web-session.test.ts`, `test/error-pages.test.ts`, `test-node/stylesheet.test.ts`.
- **WEB-6: after setup, nothing is served, accepted or issued on another host.** Once setup has fixed the domain, a
  request whose URL host is not the stored domain (the Worker's workers.dev address, another route, a port; no header is
  read) gets no content, sets no cookie, writes nothing and issues no code or token: GET and HEAD get a 301 to the same
  path and query on `https://<domain>` (`no-store`, so a later domain change is not shadowed), any other method 421
  Misdirected Request. Before setup nothing changes (`/setup` judges the host itself, SETUP-1). The decision is made by
  the request's first Store read that answers the domain: the setup gate, the inbox gate and the self-gated federation
  reads (SETUP-1), the public pages' and the web UI's page reads, and `authorizeContext` (WEB-1); every other route (the
  Mastodon API, `/setup` after setup) gets one `instanceDomain` read first. Answered on any host, without the check:
  `/health`; the admin API (which authenticates itself and which the CLI reaches on its own admin hostname,
  [cutover-runbook.md](cutover-runbook.md)); media's capability URLs, the media proxy's 404 (`/media_proxy/:id/:style`)
  and `/` (a relative redirect to `/about`), which read no Store; a request no route serves (its plain 404, without a
  Store read); and the static assets, which the platform serves before the Worker. What comes before the host's answer:
  the env's maintenance and configuration 503s; a CORS preflight on an API or document path (204, as Mastodon's
  `Rack::Cors` answers before its host authorization); `/oauth/authorize`'s own checks (WEB-1); an inbox POST's body,
  read within `INBOX_BODY_LIMIT` (1 MiB) with its 413 and 415, and in spool mode the spool itself (202). The spool's
  replay (`handleQueue` in `src/jobs/queue.ts`) hands the request to the legacy instance without a host check while a
  cutover is rolled back (`CUTOVER_ROLLBACK`, the rollback journal), and requeues it while the env is in maintenance;
  then the inbox gate's read requeues it while the Store refuses writes or has no domain, and otherwise drops it for its
  host (logged as `kopje.inbox.refused`, 421) before any signature is verified, any signed fetch is made or any activity
  is applied. A Store refusal's snapshot rescue serves a snapshot only on the domain the snapshot records
  (`saveSnapshot` writes it in the same transaction as the domain it was rendered on); a row without a recorded domain
  is judged by the stored domain, read through the `config()` rescue RPC (which needs no matching build), never inferred
  from the row; on another host the rescue gives the answer above, and without a domain (the call fails, none is set)
  the row is not served (503). The cron, the Queue's other work and the Store have no request host. _Enforced (main):_
  `offDomain` and `decidesHost` in `src/platform/instance-host.ts`, the middleware in `src/app/app.ts`,
  `src/federation/setup-gate.ts`, `src/federation/routes.ts`, `processInbox` in `src/federation/inbox.ts`,
  `rescueFromSnapshot` in `src/federation/snapshot.ts`, `saveSnapshot` in `src/domain/snapshot.ts`, `siteGate` in
  `src/app/web.tsx`, `src/app/public-pages.tsx`, `src/app/authorize.tsx`; `test/instance-host.test.ts` ("moves a GET or
  HEAD on another host to the same path and query on the domain", "answers 421 to any other method on another host,
  writing nothing", "keeps the domain's own spellings: case, the default port, and the Host header", "answers the health
  check, the admin API, media and paths no route serves on any host", "changes nothing before setup has fixed the
  domain", "reads the domain once more only where the route does not read it", "drops a spooled inbox request to another
  host at replay, applying nothing", "serves a rescued snapshot only on the domain it records, or a legacy one on the
  stored domain"), `test/media-proxy-route.test.ts` ("answers 404 to GET and HEAD of /media_proxy on any host without a
  Store, R2 or network read").
- **WEB-7: no cache hands one caller's API answer to a caller whose answer differs.** Every answer under `/api/*` (the
  streaming endpoints excepted, which keep Mastodon's streaming server's headers, MD-8) and of `/oauth/userinfo`
  carries `Cache-Control: private, no-store`, errors, maintenance and gate answers included, but a 2xx answer the
  route table declares public; a CORS preflight is answered before it and carries none. The answer of every route that
  reads the bearer token (any access but `public`, AUTH-2), which can depend on the token through sign-in, a setting
  (the domain-block list under `show_domain_blocks` and `show_domain_blocks_rationale`) or the owner's suspension
  (AUTH-2's 403), is public only to a request without an `Authorization` header and carries `Vary: Authorization`
  (with `Accept-Language` where the content reads it); a request with any `Authorization` header, whatever it holds,
  is answered `private, no-store`, as Mastodon's `enforce_cache_control!` answers it. Only a route that never reads a
  token may be public to every request, without `Vary`, and the route table refuses any other at registration. The
  API reads no cookie. A cache that honours `Vary` and `private` or `no-store` (RFC 9111; Cloudflare's Workers cache,
  were it enabled) therefore never serves a stored answer to a caller it does not fit. _Enforced (main):_
  `src/mastodon/caching.ts`, `src/mastodon/routes.ts`, `src/app/app.ts`; `test/api-caching.test.ts` ("an
  authenticated read is private", "the app registration is private", "an error answer is private", "a refused token
  is private and varies by Authorization", "a thrown error is private", "an unavailable Store's answer is private", "a
  maintenance answer is private", "an unknown API path is private", "an off-domain answer stays private", "userinfo
  is private", "an anonymous public read", "any Authorization header makes it private", "trending statuses vary by
  language", "an everyone read", "a token-reading instance route varies by Authorization", "the block list varies by
  Authorization under every setting", "a preflight carries no Cache-Control", "streaming keeps its own headers", "only
  routes that never read a token declare EVERYONE", "decides every declaration, status class and Authorization"),
  `test/suspended-tokens.test.ts` ("drops the replaced answer's headers").

### Setup (SETUP)

- **SETUP-1: nothing is published before setup.** Federation paths answer 503 until `/setup` has fixed the domain;
  sign-in answers 503 until Access is configured. _Enforced (main):_ `src/federation/setup-gate.ts`; for the
  federation GETs in `SELF_GATED_ROUTES` (`src/federation/routes.ts`: NodeInfo, `/actor/outbox`, quote stamps,
  `/emojis/:id` and a local account's collection documents), which the gate passes, the request's one Store read,
  which answers `not_set_up` before reading anything else (`federationRead` in `src/domain/federation-reads.ts`);
  `src/app/authorize.tsx`; `test/app.test.ts` ("answers 503 on federation routes until setup has fixed the domain"),
  `test/federation-store-calls.test.ts` ("answers the setup 503 from the one read before setup"),
  `test/oauth.test.ts` ("answers 503 until Access is configured"). The wizard's steps before the bootstrap write only a
  draft in the setup session, so nothing is published until SETUP-3 commits; `test/setup.test.ts` ("confirms the host
  the request came to, and refuses workers.dev, IP addresses and ports").
- **SETUP-2: `SETUP_TOKEN` only bootstraps.** `/setup` changes require `SETUP_TOKEN`, compared as fixed-size digests.
  Once the domain and admin exist, the token cannot change the domain, the admin or the Access configuration.
  _Enforced (main):_ the Worker compares the token with `constantTimeEqual` (AUTH-5; it must be at
  least 32 characters) and opens a setup session: an opaque id in a `__Host-` cookie (HttpOnly, Secure,
  SameSite=Strict) for at most an hour, of which the Store keeps only the SHA-256. Every setup operation authorizes in
  its own transaction: a live setup session only while nothing is bootstrapped (any configuration row or local account
  counts), the admin's web session (a web-client token of the account whose email is `admin_email`) only afterwards.
  After bootstrap no setup session opens, and those left authorize nothing; the admin may see the status, run the
  checks and reconcile the Access applications (keeping `admin_email` and the domain), never change the domain or the
  admin. Access reconciliations are coordinated by the Store, which is the authority on time: a run reserves the
  instance-wide reconciliation (the next revision and a lease with a deadline the Store issues) before its first
  Cloudflare call, and renews it at a checkpoint before every write; a checkpoint refuses a run that was superseded or
  whose authority ended at the operation's own time (bootstrap ended the setup session; the admin's web session
  expired, was signed out or suspended). Immediately before each Cloudflare request the Worker compares its clock with
  the last deadline it was given and sends nothing with less than 15 s left; every request is aborted at the deadline
  and after 10 s at most. A reservation is superseded only 30 s after its deadline. What is guaranteed: no request of a
  run is in flight once a newer run may reserve, and no request is dispatched after a stale checkpoint answer, as long
  as the Worker's and the Store's clocks differ by less than the 30 s grace minus the 10 s request bound. A
  superseded run's late failure is recorded and shown, without changing the newer run's outcome. Before any write
  the run checks that the team is the selected account's organization (`auth_domain`), and it changes only objects
  whose ids it recorded or a single checked object of its name (adopting or recreating is an explicit recovery
  choice). `test/setup-access.test.ts` ("a run paused before its reservation makes no external write after bootstrap",
  "a run whose checkpoint answer arrives after its lease dispatches nothing; the next waits out the grace", "stops at
  the next checkpoint when the admin’s session expires during the run", "refuses a team that is not the selected
  account’s organization, before any write", "refuses a reusable policy attached to other applications").
  `src/domain/setup.ts`, `src/app/setup.tsx`; `test/setup.test.ts` ("a reused setup token opens nothing", "a setup
  session opened before bootstrap cannot change the domain, the admin or Access", "shows the status to the admin, runs
  the checks, and reconciles Access with a new token", "refuses a signed-in user who is not the admin", "AUTH-5: refuses
  when SETUP_TOKEN is unset or shorter than 32 characters").
- **SETUP-3: bootstrap happens once.** The domain and the first admin are written in one Store transaction that fails if
  either exists, so concurrent requests cannot create two. _Enforced (main):_ `bootstrapInstance`
  writes the domain, the Access configuration, `admin_email` and the admin's local account together, refuses once any
  configuration row or local account exists, while a reconciliation runs or is unresolved (a failure, or a lease that
  ran out without an outcome), or when the session's Access outcome is not the latest completed revision; it ends
  every setup session. `src/domain/setup.ts`;
  `test/setup.test.ts` ("SETUP-3: concurrent bootstraps create one admin", "SETUP-3: refuses when … is configured
  already", "SETUP-3: refuses when a local account exists already", "SETUP-3: writes the domain, the Access
  configuration and the admin together", "SETUP-3: a failure at the last insert rolls the whole bootstrap back"),
  `test/setup-access.test.ts` ("only the latest completed run bootstraps", "bootstrap waits while a run is in progress",
  "a failure after external write … of 4 leaves the state unresolved").
- **SETUP-4: the Cloudflare API token is transient.** It is used only within the request that received it and is never
  stored, logged or returned. _Enforced (main):_ it is read from the form of one POST, sent only to
  `api.cloudflare.com` as a bearer token, never rendered (token fields are never filled), never put in a cookie or
  redirect; redirects are refused, not followed. A failure is reported as a fixed category with the step, the HTTP
  status and the API's validated numeric error codes; no text of the API's answer or of a thrown error is rendered,
  and an unexpected error is logged with `errorFields()` only (DATA-5). Only the API's answers (team, AUD tags,
  account id) reach the Store. `src/platform/cloudflare-api.ts`, `src/app/setup.tsx`;
  `test/setup-access.test.ts` ("SETUP-4: uses the API token in its own request only, and never stores, logs, renders
  or redirects it", "shows no fragment of the token for an echoed error across a truncation boundary, a
  thrown name or a redirect").

### Network (NET)

- **NET-1: document fetches are bounded and public-only.** The safe loader fetches https only, refuses URLs with
  credentials, literal IPs, `localhost` and single-label hosts, checks that the name resolves to public addresses,
  re-checks every redirect hop (same origin, at most 5), stops at 1 MiB and 5 s for the whole load, and honours abort
  signals. A signed request answered 400 or 401 is sent once more at once, signed with RFC 9421 by the same key
  (`@method`, `@target-uri`), after the same checks and within the same load, hop by hop: the hop so answered is sent
  again and the next starts with draft-cavage, where Mastodon 4.7's `Request#perform` resends the whole request from
  its first URL ([mastodon-deviations.md](mastodon-deviations.md), "Outbound HTTP signatures"). Search resolution's
  requests (`createResolveLoader`) follow the same rules with Mastodon's `FetchResourceService` Accept: its first
  request follows redirects as any document fetch, an alternate's follows none and takes a 200 answer only, and a 200
  answer of another type is handed back unread; a `text/html` body is read only when its alternate is needed, whole,
  refused past 1 MiB by `Content-Length` or as read (Mastodon's `body_with_limit`), within its own 5 s and the request's
  deadline. _Enforced (main):_ `src/federation/loader.ts`;
  `test/loader.test.ts`, `test/resolve-alternate.test.ts` ("sends Mastodon's Accept on the first request and on the
  alternate's", "follows no redirect of an alternate: the page's resolves nothing, the header's falls back to the
  page", "resolves nothing for an alternate on a blocked domain or at a private address", "resolves nothing for a page
  past DOCUMENT_BODY_LIMIT, by Content-Length or as read"). Every global `fetch()` (documents,
  deliveries, Web Push, backups, the Access and Cloudflare APIs) is also strictly public: the compatibility flag
  `global_fetch_strictly_public` routes it through Cloudflare's front door like a request from the Internet, so a host
  in the instance's own zone gets the Workers and security settings of its route instead of reaching the zone's origin
  directly, a routing the host and DNS checks cannot see (Cloudflare docs, Compatibility flags, "Global fetch()
  strictly public"). Durable Object stub and in-process `app.fetch` calls are not global fetches. _Enforced (main):_
  the flag in `wrangler.jsonc` and `/deploy/wrangler.jsonc`; `test-node/wrangler-configs.test.ts` ("shipped Kopje
  Worker configs"). A running Worker without the flag fails the health report's `runtime` check (`src/app/health.ts`);
  `test/health-runtime.test.ts` ("runtime check in healthReport").
- **NET-2: deliveries reach only the audience's inboxes.** Inboxes come from the stored audience and are deduplicated by
  shared inbox; a follower's or poll voter's inbox (its shared inbox, else its personal one, chosen before it is judged,
  so a shared inbox outside the rule never sends the activity to the personal one) is read only when it is text of 1 to
  4,096 UTF-8 bytes without NUL (`reachInboxSql` in `src/domain/audience.ts`), for targets read at once, a retraction
  staged in steps, a collection's reach and a moderation reach alike, as is every account's inbox a moderation reach
  stages (an addressed account still reads it whole), while targets already recorded and a retraction's already staged
  keep their inboxes (`test/reach-inboxes.test.ts`); a moderation job's staged rows are read by the same rule again
  (`test/admin-suspension.test.ts`); an activity without `to` (a Like, Follow, Accept, Reject, Block or their Undo, each
  naming its recipient through its object) goes to the recipient's shared inbox when it has one (R38's severing `Reject`
  alone goes to its personal inbox, as Mastodon's `reject_remote_follows!` sends it). A row to a host marked
  unavailable, a retraction's included, is given up unsent but a `Follow` (RES-5). A remote actor's shared inbox is the
  one Mastodon 4.7.5 reads, kept only when Kopje POSTs to the URL Mastodon POSTs to for its spelling, else none, so the
  personal inbox is used and nothing goes to a guessed inbox (`sharedInboxUri` in `src/federation/remote-actor.ts`;
  `test/remote-actor-images.test.ts` ("keeps a spelling only where Kopje POSTs to Mastodon's URL")). Such a row moves in
  place to a distinct personal inbox on the same origin (same lane, within the row's attempts) if its inbox answers 404,
  405 or 410: for a row whose provenance names its recipients (VIS-30, read only within 337 bytes and 16 ids), the first
  available one it names among the accounts the activity's audience names (its first 101, `FALLBACK_AUDIENCE_MAX`: a
  `Flag`'s, the most Kopje writes for such an activity; a longer audience is only imported, and an account past them is
  no candidate), whatever shared inbox that one names since, so a row sent to a personal inbox its recipient has since
  moved on the same origin follows it; for a row without, an audience account whose shared inbox the row's inbox still
  is, so a row whose recipient names another shared inbox since gives up (a `Flag`'s audience may hold several accounts
  of one origin, and nothing tells which the row was for); a follower is no candidate, so a row of an activity without
  `to` that reaches followers (a pin's `Add` or `Remove`) does not move; a forward's row without provenance does not
  move (`personalFallback` and `forwardFallback` in `src/domain/deliveries.ts`; `test/deliveries.test.ts` ("the
  shared-inbox fallback by the row's provenance")). Each candidate is sought by id, and the candidates' read is at most
  5,204 rows with every input at its cap (keys of the most dots within `DNS_NAME_UTF8_BYTES`, of 8 labels or of 40 read
  alike, each walked in at most `MAX_BLOCK_LABELS - 1` rows), each candidate's availability walked to its end and the
  provenance naming one account 16 times, which the read admits (RES-7; "reads the provenance's candidates by key, flat
  as other rows grow"). Targets pass NET-3; a non-public activity is never sent to a redirect target. Claims serialize
  each lane; the POST timeout (30 s) is shorter than the lease (60 s), and completion requires the current lease token,
  so a stale completion cannot settle a later claim. A POST answered 400 or 401 is sent once more at once, signed with
  RFC 9421 by the same key (`@method`, `@target-uri`, `content-digest`), as Mastodon 4.7's `Request#perform` does, after
  the deadline and host checks and the Store's confirmation again, within the same 30 s; its answer settles the
  delivery, and a retry the deadline leaves no room for fails as transient, never as the first answer. An answer of 413
  to a `Create` or `Update` of a local public or unlisted Note (judged on the stored activity) sends the same copy once
  more, to the same inbox only and in the same attempt, with the Note given by its id, after the deadline and host
  checks and the Store's confirmation again, signed with the scheme that got the 413 (with its RFC 9421 retry after a
  draft-cavage reference answered 400 or 401: at most three POSTs an attempt); its answer settles the delivery, and one
  the deadline leaves no room for fails as transient. Any other 413 is permanent, as before; the stored intent is never
  rewritten (`test/delivery-reference.test.ts`). A lane is `(actor, inbox origin)`: everything an actor sends one
  server, to shared and personal inboxes alike, arrives in order, so a later `Update` or `Delete` cannot overtake the
  `Create`. A forwarded `Delete` (VIS-3) is one intent per local booster or quoter, signed by it in its own lanes, never
  by one owner for another's audience, behind the `Create` of its quoting statuses in each lane; its shared-inbox
  fallback moves a row in place, keeping its place in the lane, for a single recipient behind the inbox only. The whole
  path from claim to POST (key loading, DNS, signing, each POST) runs under one absolute deadline, the earlier of 30 s
  and 10 s before the lease ends; the clock is checked against it after the key is loaded and right before each POST, so
  a late timer cannot let a POST through. _Enforced (main):_ `src/domain/deliveries.ts` (expansion, lanes, claims,
  completions), `src/federation/delivery.ts` (the POST); `test/delivery-post.test.ts` ("the RFC 9421 retry", "sends no
  retry past the deadline"), `test/deliveries.test.ts` ("NET-2: delivers a public status once per shared inbox", "NET-2:
  a recipient outside the audience gets nothing", "NET-2: an expired lease is claimed again", "moves a Follow and its
  Undo to the personal inbox once when the shared inbox answers 404"), `test/delivery-post.test.ts` ("NET-2: never
  follows a redirect", "NET-2: times out the POST before the lease ends"), `test/delivery-regressions.test.ts` ("keeps a
  Create to a server's shared inbox ahead of an Update", "counts slow DNS and slow key loading against the budget",
  "refuses to send once the lease budget has run out"). A remote `Follow` cancels, in its receive transaction, the
  answers of its pair it replaces that are not leased (queued, pending a retry or given up, whether or not a claim took
  it before: a pending row's attempt has completed) or that are still unexpanded, for interoperability with servers that
  match answers by account pair (Mastodon 4.5's `Accept` and `Reject` fall back to the pair; Misskey 2026.10.0 resolves
  a `Reject` to the pair's request and following, ignoring the `Follow` id): the follower's server gets no answer of the
  generation the new `Follow` takes over that was not yet confirmed, so the new generation's answer is the only one
  about it. It replaces every `Accept`, and a `Reject` of that generation: one naming its own id or the edge's current
  one, naming no id or a Misskey pair id (which cannot be told from it; the pair shape is tested on ids of at most 4,096
  bytes), or already superseded. Any other `Reject` (a removal from the followers, a local block, an inbound `Block`, a
  refused request, a suspension's severing) ends or refuses a generation Kopje no longer holds and is kept and
  delivered, ahead of the new answer while it is still active in its lane (a given-up one holds no lane, so an
  operator's retry may send it after): the follower's server may still hold that generation, as a `Follow` sent before
  it and delivered late cannot be told from a newer one, and Mastodon delivers its own `Reject` as a job nothing cancels
  (see the accepted risks). An `Undo` of a `Follow` cancels and supersedes the same way the answers of the generation it
  undoes, typed, embedded without a type or naming the `Follow` by its id alone (Mastodon's `Undo#handle_reference`),
  its edge stored or already ended (its id retracted), a typed one those of the edge it ends too (an edge stored without
  an id included, whose Accept names no `Follow`), and a Misskey pair `Undo` every answer of the pair: the follower
  withdrew it, so a `Reject` of it sent later could only reach the follower's next request. An `Undo` naming no local
  target looks for the pairs through the local accounts. The kind is read and the answered `Follow` compared byte for
  byte in SQL when the answers are found (DATA-6), within RES-6's bounds. A leased answer is kept and holds its lane, so
  the new answer waits behind it when both share that lane (an answer to a follower whose inbox origin has changed since
  is in another lane, and is not held); its intent is superseded, and from then on it gets no further attempt and no
  failure backoff, the decision reading only `follow_pair` and `superseded`, never the activity's JSON: the claim after
  its lease expires, its confirmation and a failed completion (transient, permanent, the personal-inbox fallback, the
  last attempt) delete it and promote the lane instead of leasing, sending, retrying or giving it up, a failed POST
  still counting toward its host (RES-5). The same holds for an `Accept` that a block's withdrawing `Reject` superseded.
  Only a POST whose confirmation was granted before the `Follow` or the `Undo` committed still goes (see the accepted
  risks); `kopje.delivery.stale_follow_answer` records each answer caught and each such one delivered
  (`sent_in_flight`), by type and step only (DATA-5). A `Follow` the target refuses because it blocks the follower
  records its `Reject` and cancels nothing. A replayed `Accept` (VIS-30, held handshakes) is the pair's current answer,
  cancelled and superseded as any other (`test/handshake-replays.test.ts` ("a replayed Accept is the pair's answer")). A
  held `Reject` (VIS-30) is owed only while its pair holds no follow, stricter than the keep rule above, since a hold
  can last as long as a suspension: a stored follow of the pair ends it (`reject_replays_follow_stored`), and so does an
  `Undo` of a `Follow` within its pair when it names the held `Follow` id or is a Misskey pair id; an `Undo` naming no
  local target finds the pairs by a named answer or a named hold, so a pair id reaches no other local account's pair by
  its shape alone. Once its replay records it, a replayed `Reject` is an ordinary queued answer under `replacedAnswer`
  and the keep rule above, with its accepted window: a newer `Follow` arriving before its claim keeps it, and an `Undo`
  of its generation before the claim cancels it (`test/reject-replays.test.ts`, W5, W6, "a replayed Reject under NET-2's
  keep rule"). `cancelFollowAnswers` and `STALE_ANSWER` in `src/domain/deliveries.ts`, `replacedAnswer` and
  `cancelUndoneAnswers` in `src/domain/inbox.ts`; `test/follow-answers.test.ts` ("a Follow keeps the Reject of a
  generation Kopje no longer holds", "a renewal cancels every answer of the pair that is not leased, claimed before or
  not", "a superseded answer under lease gets no further attempt", "a superseded imported answer without an activity
  type gets no further attempt", "the follow-answer check leaves other superseded activities alone") ,
  `test/follow-lifecycle.test.ts` (claims, confirmations and completions as separate generated steps, stale attempts and
  stale answers among them, and an answer in flight applied to the next generation).
- **NET-3: every outbound sink has its own policy.** Any URL derived from remote or user input is fetched only through a
  sink client that applies NET-1's host rules (https, public address, re-checked hops, a hop limit) plus its own budget:
  documents as NET-1, tighter where a caller caps them (`DocumentCaps`): a collection sync's collections part reads the
  account's own origin only, without redirects and at most 512 KiB a document (`COLLECTIONS_CAPS`), and the check of a
  remote collection's item fetches only its candidate authorization, on its known member's own host, without redirects
  and at most 64 KiB (`ITEM_CHECK_CAPS`), each within its round's budget and the checks within each owner's daily quota
  (RES-6); remote media unsigned, at most 3 redirects to any origin, never the instance's own host, a size cap per kind,
  positively recognized types and 30 s; web pages unsigned, at most 3 redirects to any origin, a 1 MiB prefix and 10 s;
  Web Push and deliveries no redirects. Credentials and signatures never follow a redirect to another origin. Fedify's
  sending and queueing are not used. _Enforced (main)_ for documents and the Fedify rule: the fedify-usage lint rule
  (`packages/kopje/lint/fedify-usage.js`), which refuses sending or queueing through Fedify. Deliveries: _Enforced
  (main):_ `assertPublicShape` and the DNS check before every POST, the RFC 9421 retry's included, no redirects, 30 s
  (`postActivity` in `src/federation/delivery.ts`); the DNS check is `resolveDeliveryHost` (`src/federation/loader.ts`),
  the lookup Fedify's `validatePublicUrl` makes with its result kept, which lets no host through that
  `validatePublicUrl` refuses (`test-node/delivery-host-resolution.test.ts`); `test/delivery-post.test.ts` ("NET-3:
  refuses inboxes that fail the public-host rules", "runs the host check again before the retry"). Web Push: _Enforced
  (main):_ the same sink before every POST (`sendPush` in `src/jobs/push.ts`), and the rules that need no lookup at
  registration (`publicShapeRefusal` in `src/platform/http-url.ts`, shared with `assertPublicShape`);
  `test/push.test.ts` ("NET-3: refuses endpoints that are not public https URLs"), `test/push-send.test.ts` ("PUSH-2:
  the endpoint is an outbound sink at every send", "never follows a redirect, and retries instead"). Web pages (for link
  verification and link cards): _Enforced (main):_ `fetchWebPage` and `probeRedirect` in `src/federation/web-page.ts`.
  Every hop, the HEAD probe's included, passes the URL rules (https, the default port, no credentials, literal IP,
  local, single-label or trailing-dot host, at most 2,048 characters), the domain policy and the DNS check before its
  request; the request carries only accept, user-agent and a bounded accept-language, with redirect `manual`. A call is
  bounded by a deadline (10 s GET, 5 s HEAD) checked after every await, per-call ceilings (12 subrequests and 4 Store
  calls for a GET, 3 and 1 for a HEAD) and a caller's shared budget, charged before each step and never refunded. Only a
  200 `text/html` or `application/xhtml+xml` body whose Content-Encoding workerd decodes (absent, `identity`, exactly
  `gzip` or `br`) is read, as a 1 MiB prefix after decoding (`readBodyPrefix` in `src/platform/body.ts`), and scanned by
  `src/platform/html-scan.ts` within fixed output caps (698,432 UTF-16 code units); a failure names a closed kind and
  the hostname only, with nothing partial. `test/web-page.test.ts` ("NET-3: refuses web page URLs that fail the
  public-host rules before any request", "NET-3: reads the domain policy and the DNS check before every hop, the HEAD
  probe included", "NET-3: follows at most 3 redirects across origins, each hop re-checked and charged", "NET-3: never
  requests a redirect target that is not public https", "NET-3: sends only the allowlisted headers and never lets fetch
  follow", "NET-3: counts decoded bytes, stops past the cap and cancels the body", "NET-3: ends the whole call at its
  deadline, a stalled DNS check or body included", "NET-3: a domain-policy answer after the deadline starts nothing",
  "NET-3: charges DNS lookups, requests and Store calls against a shared budget without overspending", "NET-3: the HEAD
  probe never follows and returns the raw Location whatever the status", "NET-3: scans only 200 text/html or
  application/xhtml+xml and cancels other bodies", "NET-3: an unparsable page is a failure with no partial scan",
  "NET-3: a scan still pumping at the deadline returns timeout, publishes no scan and stops", "NET-3: failures carry the
  host only"), `test/web-page-encoding.test.ts` ("NET-3: decodes compressed bodies through workerd's fetch path and
  cancels them at the cap"), `test/html-scan.test.ts` ("never finds a rel=me the scripting-off parser does not",
  "refuses the counterexample", "collects no rel=me after a noscript holding a comment, which it reads as raw text",
  "collects no rel=me after a noscript holding", "collects no rel=me after a select start tag", "collects no rel=me
  after an svg or math start tag the region rules refuse", "collects no rel=me hidden in a CDATA section Nokogiri reads
  in an SVG title", "collects no rel=me inside a template", "refuses a rel=me inside a template whatever its context",
  "refuses rel=me after a raw-text element after a table-structure tag in a template", "refuses rel=me after a
  table-structure tag in a template", "latches rel=me after a <%s> in a template", "never finds a rel=me the
  scripting-off parser does not, and returns its first first, after regions"), `test/html-rewriter-facts.test.ts` . A
  rel=me candidate has the token "me" among all its rel tokens, ASCII case-insensitively, as Mastodon's
  `NokogiriHandler.link_rel_include` downcases both; a rel past 2,048 decoded characters is not tokenized and no rel=me
  at or after it is collected, so a later anchor never stands first where Mastodon finds an earlier one
  (`test/html-scan.test.ts` ("finds the token me past the first relTokens tokens of a rel", "collects no rel=me at or
  after a rel past REL_CHARS")); `links[].rel` is lowercased for card extraction. Search resolution's HTML page (NET-4)
  is a document fetch (NET-1), not this sink's, but its body is decoded as this sink decodes a page (`readHtmlBody` in
  `src/platform/html-body.ts`: the same Content-Encodings and charset), read whole within 1 MiB, and scanned by
  `scanAlternate` in `src/platform/html-scan.ts`, which returns one href of at most 2,048 decoded units (and 8,192 as
  written): the first alternate `<link>` as Mastodon's `FetchResourceService#process_html` selects it, and none at or
  after a `<noscript>`, `<select>`, `<template>`, `<table>`, `<svg>` or `<math>` start tag or a rel past 2,048 decoded
  units or 8,192 as written, or on a page with `<frameset>` bytes, where lol-html cannot place a `<link>` as an HTML5
  tree does. Its time witness is this sink's, through the resolve path: a 1 MiB page of `<link>` elements none of which
  matches, with and without a refused context first, is read and scanned within the request's deadline
  (`test/resolve-alternate.test.ts` ("reads and scans a 1 MiB page of <link> elements, %s, within the request's
  deadline"); `test/resolve-extractor.test.ts` ("never takes an alternate other than the HTML5 tree's first", "takes no
  alternate %s")). The DNS check does not pin the address the request connects to: protection against DNS rebinding
  rests on production `deps.fetch` being the Worker's global fetch, never a service binding, which NET-1 makes strictly
  public. Each caller's differences from Mastodon's parser are listed in docs/mastodon-deviations.md. Local profile link
  verification (`src/federation/field-links.ts`) runs only from the cron, one claimed account a round, within the
  budgets and deadlines RES-6 states; its scan collects rel=me hrefs, the title and lang only, and its logs carry the
  failure kind, the skipped contexts and the hostname only; it HEADs no rel=me when one came after a `<table>`, so it
  never HEADs another link than Mastodon's first. Its hops are admitted as status cards' are (below, `webHopRefused`
  before and after each DNS check, the GET's hops and the HEAD's alike); a policy read that fails at either point leaves
  the value unchecked, checked again after the claim's hold, with no value the claim checked. Its records and finish are
  writes fenced by the claim token, the credential epoch and availability, so a suspension or the Store's maintenance
  during a round lets nothing be stamped; a request already under way for the claimed account may still be sent
  (Mastodon does not fence it either). `test/field-links.test.ts` ("refuses hosts and redirects the sink refuses before
  any request, and logs the host only", "never contacts a host the domain policy refuses", "sends no HEAD when the first
  rel=me href is %s", "sends no HEAD when a rel=me came after a table, whose first rel=me may not be Mastodon's", "logs
  the rel=me candidates skipped for their context on %s, with no URL", "stamps nothing for an account suspended during a
  GET, nor once it is unsuspended", "retries a round the Store refused during a GET once its hold ends", "discards a
  late record and finish from an older claim", "starts no request and follows no redirect once maintenance is entered
  during a DNS check", "leaves a value unchecked when a policy RPC fails %s the DNS check"). The same round serves
  remote accounts' fields (`src/domain/remote-field-links.ts`) after local accounts: up to 4 hrefs a remote actor's
  document chose (attacker-chosen URLs, under the same sink, budgets and hop admission), checked against the account's
  profile URL or actor id, and the round's User-Agent names the instance's origin. Their records and finish are writes
  fenced by the claim token, an open claim, the row's generation (drawn fresh on every insert and bumped by every change
  of the links or the link back, so a claim made before an actor update, a deletion or a recreation records nothing) and
  availability now (R1: suspension, deletion and domain coverage), so a suspension needs no write of its own
  (`test/remote-field-link-rounds.test.ts` ("refuses an old claim’s record and finish once the candidates were removed
  and the row recreated", "records nothing after %s during a GET, and stops the round", "leaves a value whose policy
  read failed unchecked, and checks it after the hold")). Status cards (`src/federation/link-cards.ts`, R43) also run
  only from the cron, at most 6 claims a round, 3 at a time, each in at most two GET chains (the page then the oEmbed
  endpoint it declares, or a host's cached endpoint then the page), within the budgets and deadlines RES-6 states. A
  claim's URL that the sink's rules refuse (a port, a literal IP, a local name) is no card before any network or cache
  step. An endpoint is fetched by the sink's JSON mode (`fetchWebJson`: the same hops, redirects, deadline and ceilings,
  only the User-Agent sent, a 200 of any content type read whole within 64 KiB after decoding and refused past it
  unparsed, fatal UTF-8, `JSON.parse` and the JSON caps of RES-2); a discovered endpoint is resolved against the page,
  upgraded from http to https, and not tried when the sink's URL rules refuse it; a cached template is expanded only
  when its length, computed before it is built, is within 2,048 bytes and the result passes the same rules, before any
  policy or DNS step (`src/federation/card-oembed.ts`). Every hop's domain policy is `webHopRefused`, a Store write,
  which the Store refuses in any maintenance (read-only included) and during a dump or import: the sink reads it before
  each DNS check, and the round's `checkHost` again after it, so no redirect, DNS check or request starts once
  maintenance is entered. A policy read that fails at either point marks the claim, which is released unattempted, while
  a host the policy refuses is no card. Its scan collects the metas, the `<link>` elements, the JSON-LD scripts, the
  first title and lang only (632,896 UTF-16 code units at most), the request carries `Accept-Language: en, *;q=0.5`, and
  its logs carry the failure kind and reason, the chain and the hostname only. Its records are writes fenced by the
  claim token, the row's generation (a reset draws a new one), an open claim, a pending row and the status's eligibility
  now (`cardEligibleSql`, R43), so an edit, a delete, a hide or a suspension still in force at the record lets nothing
  be attached (one lifted within the round is an accepted risk). A page's `fediverse:creator` is judged at the record
  against a local account only, with no request (`unverifiedAuthor` in `src/domain/link-cards.ts`: one seek of the
  account by name, its attribution domains read within `ATTRIBUTION_DOMAINS_BYTES`, at most 127 variants of a final
  URL's host within 253 bytes); a name of another server, or of the instance by another spelling, names no account.
  `test/link-card-rounds.test.ts` ("records the local account a page names and does not credit, judged by the final
  URL's host", "reads one account row, its domains within ATTRIBUTION_DOMAINS_BYTES, with every input at its cap"),
  `test/link-cards.test.ts` ("reads a creator as ResolveAccountService does up to its direct-local resolution, and
  fetches nothing"). `test/link-card-rounds.test.ts` ("gives no card for a blank title, a failed fetch or a refused URL,
  without retrying", "drops the record of a claim whose status was edited or deleted during the fetch", "drops the
  record of a status suspended during the fetch", "starts no fetch and follows no redirect once maintenance is entered
  during a DNS check", "releases a claim unattempted when a policy RPC fails %s the DNS check", "gives no card for a
  host the domain policy refuses, before or after redirects", "discards a late record of an older claim", "starts no
  endpoint request once maintenance is entered during chain 2's DNS check", "releases a claim unattempted when a policy
  RPC of chain 2 fails %s its DNS check", "upgrades an http endpoint to https, and tries none of another scheme or one
  the sink refuses", "refuses a claim URL the sink refuses before any network or cache work"), `test/web-page.test.ts`
  ("NET-3: parses a 200 of any content type, sending only the User-Agent", "NET-3: reads the whole body within
  WEB_JSON_BODY_LIMIT bytes and refuses one byte more unparsed", "NET-3: shares the hop rules"),
  `test/card-oembed.test.ts` ("computes the expansion length before building it"). The third caller, card images
  (`src/federation/card-images.ts`), runs only from the cron, at most 3 claims a round, one at a time: the sink's image
  mode (`fetchWebImage`: the same hops, redirects, deadline and ceilings, only the User-Agent sent, a final 200 of any
  content type, a body below 8 MiB read into one buffer without a copy and refused at the first byte past it), a source
  the sink's rules refuse being no image before any network step, every hop admitted by `webHopRefused` as above, and
  the bytes judged by their signature (JPEG, PNG, GIF or WebP) before the Images binding reads them. Kopje decodes no
  image in the Worker: the blurhash's pixels are a second Images output of the same input and transformation as raw
  RGBA, read within 4 × w × h bytes of the checked WebP's size, refused while read past it and at any other length. A
  local upload's blurhash is read the same way, from the RGBA output of its preview's input and transformation within 4
  × w × h of the checked preview (at most `PREVIEW_RGBA_LIMIT`, 1,638,400 bytes; `processImage` in
  `src/platform/images.ts`, `test/images-codec.test.ts` ("processImage, the preview blurhash")). That output and every
  read of it are given up `RGBA_CALL_MS` (5 seconds) after it starts, or a minute before the upload's writer deadline
  (`UPLOAD_SAVE_RESERVE_MS`), whichever is first, and not started with less than `RGBA_MIN_CALL_MS` left, so it delays
  the upload's save (or a rebuilt row's record) by at most `RGBA_CALL_MS`; a failure or a give-up keeps the upload
  without a blurhash. This is the bound, not a promise that the upload never fails: a save that misses the writer
  deadline still answers 422. _Enforced (main):_ `test/web-page.test.ts` ("NET-3: reads a 200 of any content type within
  maxBytes", "NET-3: keeps a body of exactly maxBytes and refuses one byte more", "NET-3: shares the hop rules, the
  status rule"), `test/card-image-rounds.test.ts` ("refuses a source the sink refuses", "a policy RPC failure leaves the
  claim unattempted", "follows no redirect and starts no request once maintenance is entered during a held DNS check"),
  `test/card-image-process.test.ts` ("the RGBA output is of the same input and transformation as the WebP, read at its
  header size", "encodeRgba refuses a size past its limit or empty before any call", "reads the RGBA within 4 × w × h
  bytes, refusing one more while it is read"); the package check at the repository root refuses a bundle that carries a
  wasm module. Remote media: the sink, _Enforced (main):_ `fetchRemoteFile` in `src/federation/remote-file.ts`, over the
  sink's media mode (`fetchWebMedia` and `streamWebMedia` in `src/federation/web-page.ts`). A URL the sink's rules
  refuse, or one on the instance's own host, fails before any network step; every hop is admitted by `webHopRefused`
  before and after its DNS check as above, the own host refused at every hop as a blocked host; the request is unsigned,
  carries only the User-Agent `Kopje/<version> (+https://<domain>/)` (and `accept-encoding: identity` when streamed) and
  has redirect `manual`; the whole call, the reading of a returned stream included, ends at the file's deadline, at most
  `WEB_MEDIA_TIMEOUT_MS` (30 s), and the hops' hosts are returned on success only. An image is read whole within its
  kind's cap (avatars, headers and thumbnails below 2 MiB, emoji below 256 KiB, attachment images below 16 MiB), counted
  after workerd's Content-Encoding decoding and refused at the first byte past it, then judged without decoding a pixel
  (`src/platform/remote-media-bytes.ts`): its type by its signature (the remote Content-Type is never read), a walk of
  its whole container (a JPEG's scans up to EOI), at most 16,777,216 pixels as its headers state them, a non-identity
  orientation refused, its metadata stripped in place and the output checked again; a still of an animated one is
  remuxed within a still cap, never decoded (`src/platform/image-still.ts`). Video and audio are streamed only with a
  Content-Length below 40 MiB and no Content-Encoding but identity, recognized from their first 1 MiB (MP4 and M4A
  without HEIF or QuickTime brands, WebM, MP3, FLAC, WAV; Ogg refused) before anything past it is read; the stream
  errors on any other byte count, and holds back the bytes that complete the length until the end is confirmed. A
  failure names a closed kind and the hostname only. `test/remote-file.test.ts` ("NET-3: refuses a URL the sink or the
  own-host rule refuses before any network step", "NET-3: admits every hop before and after its DNS check, follows at
  most 3 redirects, never lets fetch follow", "NET-3: refuses the own host on a redirect as a blocked host", "NET-3: a
  host the policy refuses, before or after its DNS check, is blocked and never requested", "NET-3: cancels a body at its
  kind cap", "NET-3: ends at the file deadline, a stalled DNS check or body included", "NET-3: a returned stream errors
  at the file deadline while its consumer is still reading", "classifies failures as permanent or transient, each with
  the host only", "refuses a stream without a length, past the cap or encoded, before reading it", "refuses Ogg, a
  category mismatch and an image from the prefix, cancelling the rest unread", "stores a streamed file whole in R2, and
  nothing of a short or long one"), `test/web-page.test.ts` ("NET-3: reads a 200 whole within maxBytes and returns every
  hop host, sending only the User-Agent", "NET-3: allows the whole call WEB_MEDIA_TIMEOUT_MS", "NET-3: streams exactly
  the declared length after its prefix, asking for identity", "NET-3: the streamed mode refuses", "NET-3: a streamed
  body shorter or longer than its length errors", "NET-3: a returned stream errors at the deadline while its consumer is
  still reading"), `test/web-page-encoding.test.ts` ("NET-3: the streamed mode asks for identity and gets it from an
  origin that negotiates", "NET-3: the streamed mode refuses an origin that answers gzip although identity was asked
  for"), `test/remote-media-bytes.test.ts` ("accepts every image type with its real structure", "strips APP1, APP13 and
  COM between scans and after the last scan, and data after EOI", "refuses orientation", "refuses an AVIF with a
  non-identity irot or any imir", "refuses an image past the pixel limit", "recognizes video and audio by their
  containers", "refuses Ogg whatever it carries", "never reads out of bounds or throws on truncated or mutated files"),
  `test/image-still.test.ts` ("makes none past the still cap", "handles a hostile 16 MiB GIF in linear time"). Remote
  avatars, headers, custom emoji and attachments: _Enforced (main):_ only the cron's round fetches them, through this
  sink alone (`remoteMediaRound` in `src/federation/remote-media.ts`, the Store's part in `src/domain/remote-media.ts`).
  A slot is claimed only while it is eligible (`slotEligibleSql`: an avatar or header of a stored remote account that is
  available, whose current URL is the slot's byte for byte; a custom emoji of the domain whose snapshot named it, keyed
  by that domain and its URL, the domain covered by no block; an attachment's file or icon of a remote attachment row
  whose current URL is the slot's byte for byte (and, for the file, whose type gives the slot's category), of an
  available author, whose status is not withdrawn and has no delete job waiting, that arrived within
  `MEDIA_CACHE_RETENTION_DAYS`; any of them on a host no domain block covers), and its admission before each put and its
  record are fenced by the claim, the slot's generation, the token reserved for it and that eligibility again, with no
  recorded redirect host covered by a block. A round has one deadline (240 s): its maintenance first (45 s), then at
  most 30 files (24 in lane 0, three at a time; 6 attachment files in lane 1, one at a time, beside them), each started
  only when its 30 s fits before 220 s, then the records; every external operation starts only when its own budget fits
  what is left of its allocation. A streamed video or audio file is admitted, then put to R2 as it is read, exactly its
  declared length, under the file's deadline; its body is cancelled when it is not admitted. `test/remote-media.test.ts`
  ("fetches, verifies and puts a still profile image, and an animated one with its still", "fails a file the sink or the
  verification refuses, recording each failure", "records nothing for a claim whose URL changed, whose account was
  suspended or blocked, or an older claim", "records nothing for a redirect host the domain policy covers, nor for
  another category", "records nothing once the reservation expired, nor for another generation of the same claim"),
  `test/remote-media-rounds.test.ts` ("makes the derived own Store calls and puts through a full round of files with
  stills", "starts no request once maintenance is entered during a held DNS check", "starts no operation whose budget
  does not fit what is left of its allocation"). Emoji: `test/remote-emoji.test.ts` ("enqueue the emoji of a stored
  Note, a newer Update and an Update(Person)", "keeps one slot a domain and url, in either arrival order, and a block of
  one domain retires only its own", "enqueues nothing for a local or unset domain, a covered host or a URL the fetch
  refuses", "stores an emoji with its still, and fails a JPEG one for good"). Attachments:
  `test/remote-attachments.test.ts` ("enqueues each attachment’s file in lane 1 by its category and its icon in lane 0",
  "resets the file of an attachment whose type changes at the same URL", "claims no file of an attachment whose status
  is hidden or has a delete job waiting", "stores a streamed video just under 40 MiB whole, exactly its length, and
  charges it", "cancels a streamed body its admission refuses, putting nothing", "gives up a streamed put at the file
  deadline, keeps the call outstanding, and dooms what lands late", "reads one attachment file at a time while profile
  images go on beside it"). Kopje fetches nothing for local emoji; peers fetch `/media/…` and `/emojis/:id`. The media
  processor's container is no sink: it starts with `enableInternet: false` and Kopje sets no outbound handler, so R9
  reaches nothing (MEDIA-8). `test/media-processor.test.ts`, `test/media-processor-steps.test.ts` ("the uninterrupted
  run completes, releases the slot and clears the storage (H2's control)").
- **NET-4: signed fetches stay with their signer.** A document fetched with a signature is cached under a key that
  includes the signing key id and is never served to another key or to the unsigned path. The RFC 9421 retry of a
  signed fetch answered 400 or 401 (NET-1) signs with the same key, so its document is cached under the same key id.
  _Enforced (main):_ `signedLoader` in `src/federation/federation.ts`; `test/signed-fetch.test.ts` ("caches signed
  documents per signing key", "caches a document fetched through the retry under its signing key"). Expiry within 5
  minutes: _Enforced (main):_ an entry carries Fedify `kvCache`'s default lifetime of 5 minutes, and the KV store
  reads an expired entry as absent (`src/federation/kv-store.ts`, `src/domain/fedify-kv.ts`);
  `test/kv-store.test.ts` ("honors expires_at with the injected clock"). _Gap:_ no test pins the 5 minutes, Fedify's
  default. A sweep of expired rows: _Planned (KV sweep):_ nothing deletes expired `fedify_kv` rows yet.
  _Enforced (main)_ for the fetches of inbound processing and search:
  the original of a boost (and its author, or that author's refresh) is fetched as the request's other fetches are,
  with the personal inbox
  owner's key or the instance actor's, never from the signed-document cache; search with `resolve=true`
  (`GET /api/v2/search`, and `GET /api/v1/accounts/search` for addresses) fetches as the instance actor only, for a
  request whose token is valid, has the scope and names a user (401, 403 or 422 otherwise, before anything is fetched),
  with WebFinger unsigned; the search after the fetch judges the token again at its own time. Posting, scheduling and
  editing (`POST /api/v1/statuses`, `PUT /api/v1/statuses/:id`) fetch their text's unknown mention addresses the same
  way, as the instance actor only, after the Store's mention gate (`postMentionGate` in
  `src/domain/scheduled-statuses.ts`, `editMentionGate` in `src/domain/statuses.ts`) has answered the token in the order
  OPS-8 gives (401, 403 or 422 before anything is fetched), with WebFinger unsigned; the write judges
  the token again with a credential taken after the fetches (`createAddressResolver` in `src/federation/resolve.ts`;
  `test/mention-resolution-store-calls.test.ts`). A signed-in poll read's
  refresh fetches the post's document by its signer's key (DATA-7) through the request's own memo, never from the
  signed-document cache (`createPollFetcher` in `src/federation/poll-refresh.ts`;
  `test/poll-refresh-store-calls.test.ts` ("Store calls of a poll read")). A URL that answers 200
  with another type is followed as Mastodon 4.7.7's `FetchResourceService` follows it (`process_link_headers ||
  process_html`): to the document its `Link` header names (`rel` exactly `alternate`, `type` exactly
  `application/activity+json`, else the ActivityStreams-profiled `application/ld+json`) and, when that alternate gives
  one of Mastodon's nil answers (another status, a redirect, another type, context or id, a body that is no document),
  to the first such `<link>` of a `text/html` page; each alternate is fetched once, as the instance actor, with no
  redirect and no second hop, and a failure Mastodon raises (a transport error, the deadline, NET-1, a body past 1 MiB,
  an href that is not an absolute URL) or the domain policy ends the resolution with nothing (`alternateOf` in
  `src/federation/resolve.ts`, which `/authorize_interaction` resolves through too; `test/resolve-alternate.test.ts`).
  The actor an alternate names, or its status's author, is fetched again after its state read and its handle confirmed
  as on a direct URL; `test/resolve-alternate.test.ts` ("stores an actor an alternate names under its handle only as a
  direct URL would"). Nothing is resolved, and
  the search answers as without `resolve=true`, while the env's `MAINTENANCE` is not `off` (decided in the Worker) or
  the Store refuses writes (OPS-8). The Store decides the latter before any DNS check or fetch in one read after the
  host check's (WEB-6), `resolutionGate` in `src/domain/inbox.ts`: a failing token is answered first, and a refusal
  hands over no signer or key; a write refused while resolving (the final store, or the instance key's creation) also
  leaves the answer to the plain search (`resolveQuery` in `src/mastodon/search.ts`). An account's handle is decided as
  Mastodon 4.7.7's `ActivityPub::ProcessAccountService#check_webfinger!` decides it. The actor document claims one: its
  FEP-2c59 `webfinger`, else its `preferredUsername` at the actor id's host (`claimedHandle` in
  `src/federation/remote-actor.ts`). WebFinger confirms the claim before the Store takes it (`confirmHandle` in
  `src/federation/resolve.ts`): the answer for `acct:<claim>`, fetched unsigned within the request's fetch budget and
  deadline, must name the claim as its subject and the actor id as its `self` link; another subject is looked up once,
  must answer with that subject and the same actor id, and is the handle confirmed. A claim or a subject on this
  instance's domain is refused without a fetch. The `self` equalities and the second subject's equality are what keep
  an actor from taking an address on a domain it does not control: that domain's WebFinger must name this actor. A
  claim equal to the stored handle is not looked up again. The Store decides the handle for every path in one place
  (`acceptedHandle` in `src/domain/remote-actors.ts`): a confirmed handle is taken; otherwise a stored account keeps its
  handle and the rest of the document is stored; otherwise nothing is stored, and a confirmation that may pass later
  (network, timeout, 5xx, the fetch budget) is answered as a document that may load later (503 from the inbox). One
  remote account holds an address (the UNIQUE `accounts_domain_username`): a confirmed handle another account holds
  invalidates that account's (`! <id>`, Mastodon's `invalidate_username!`), which keeps its rows and relationships and
  is refreshed, at most once a day by an invalidation (`accounts.handle_refreshed_at`). Every domain from an address, a
  claim or a subject goes through one strict parser (`normalizeDomain`): lowercase, punycode for an IDN, a hostname of
  two labels or more, and nothing else (no port, userinfo, path, trailing dot or IP literal); a subject needs exactly
  one `@` and no empty part. Domains are queried, compared and stored only in that form, so the domain stored is the
  one confirmed. An address is split into its parts before its domain is normalized, for resolution, exact account
  search and lookup, so a Unicode and a punycode spelling find the same account. The host a claim falls back to is the
  actor id's host as Mastodon takes it (`Addressable::URI#normalized_host`: lowercase, punycode, without the port),
  also without its trailing dots, every one where Addressable drops a single one (`hostDomain` in
  `src/platform/domain-name.ts`; [mastodon-deviations.md](mastodon-deviations.md)); the id itself is kept whole for
  origin checks (ID-2). A search by an alias (any address whose WebFinger names an existing actor) finds the account by
  its actor id, whose own claim decides its address. `test/inbox-handles.test.ts`,
  `test/inbox-canonical-address.test.ts` ("the canonical address of a remote account", "the domains of WebFinger
  subjects and addresses, parsed one way"); a replies walk confirms an author it fetches the same way (`loadActor` in
  `src/federation/quotes.ts`; `test/reply-walk-rounds.test.ts` ("stores a reply by an unknown author once WebFinger
  confirms", "stores no reply by an unknown author whose handle WebFinger refuses")).
  Only a username of Mastodon's format (`isRemoteUsername`) is matched against stored accounts by address, so an
  invalidated handle (`! <id>`, `shownHandle` in `src/domain/accounts.ts`) names no account by address; lookup names it
  by `<id>@handle.invalid` (`accountByLookup`); `test/account-invalid-handle.test.ts`.
  `createRemoteLoaders` in `src/federation/federation.ts`, `src/federation/resolve.ts`; `test/inbox-statuses.test.ts`
  ("signed by the instance actor (NET-4)", "resolves a status URL as the instance actor", "answers 401 without a token
  and fetches nothing", "account search with resolve=true (NET-4, VIS-1)"), `test/inbox-statuses-edge.test.ts` ("NET-4:
  search resolution fetches nothing without a valid token"), `test/search-resolution-store-calls.test.ts` ("a resolving
  search refused before any network work").
- **NET-5: snapshots come only from authoritative local data.** A rescue snapshot holds only a canonical actor,
  WebFinger or NodeInfo document rendered on the fixed domain from Store columns, and is kept only if its source still
  matches the Store when saved: a NodeInfo usage counted at its render's time or, when that differs and the Store's own
  time falls on another UTC day, with its user counts counted again at the Store's time (a sign-in after UTC midnight
  moves an account's day out of the earlier count), the post history read once; a body matching neither is refused.
  Request hosts, arbitrary queries and remote documents never create or change one. Suspending an account removes the
  snapshots of its actor document and WebFinger answers in the same transaction, so the rescue path answers 503 for
  them, never with the document from before the suspension, until a live request keeps the redacted one. A NodeInfo
  document is rendered from the request's one Store read (`apNodeInfo` in `src/domain/federation-reads.ts`), the domain
  and the usage of one transaction. _Enforced (main):_ `src/domain/snapshot.ts`, `src/domain/federation-reads.ts`,
  `src/federation/routes.ts`; `test/snapshot.test.ts` ("snapshots of a suspended actor", "a NodeInfo saved after UTC
  midnight") .

### Content (HTML)

- **HTML-1: remote HTML is sanitized by allowlist.** Tags, attributes and URL schemes are allowlisted by a maintained
  sanitizer (or custom code that passes the vector suites below). Sanitized HTML enters only rich-content sinks
  (`content`, `note`, field values) and is not escaped a second time. _Enforced (main)_ for bios: `sanitizeRemoteHtml`
  in `src/security/html.ts` (sanitize-html with Mastodon's `MASTODON_STRICT` allowlist, styles never allowed and postcss
  stubbed out); `test/html.test.ts`. _Enforced (main)_ for status content (sanitized once by the Worker before it is
  stored, the converted text of an Article or Page included) and profile field values (read from the stored actor
  document and sanitized when presented, at most 16 fields): the same `sanitizeRemoteHtml`;
  `test/inbox-statuses.test.ts` ("sanitizes content by allowlist with http(s) links only", "shows PropertyValue fields
  with sanitized values"). As `MASTODON_STRICT` does (`mastodon#39114`), every kept element keeps its `lang`, any value,
  an empty one included, and a heading's goes on the `strong` it becomes. The sanitizer writes it double-quoted and
  escaped, the `br` and heading rewrites included; it has no bound of its own beyond the output's (RES-1, RES-2).
  _Enforced (main):_ `test/html.test.ts` ("keeps a hostile lang as one attribute of one %s", "keeps lang on every kept
  element"), `test/inbox-statuses.test.ts` ("keeps it in a status’s content, a bio and a field value"),
  `test/web-pages.test.ts` ("keeps the lang of stored HTML at the sink"). The web UI sanitizes again at the sink: bios,
  status content and field values reach a page only as the sanitizer's output (`SafeHtml` in `src/web/safe-html.ts`),
  whatever the Store holds. That pass cuts its input at `STORED_HTML_LIMIT` (`src/security/html.ts`: 131,072 UTF-16 code
  units, the largest stored bound of status content, bios and presented field values), not at the raw cap: sanitizing
  lengthens its input (`"` in an attribute value becomes `&quot;`), and a cut inside an attribute would drop the element
  and everything after it. _Enforced (main):_ `test/web-pages.test.ts` ("sanitizes stored HTML at the sink and drops
  non-http links", "shows stored HTML that sanitizing lengthened past the raw cap"), `test/html.test.ts` ("keeps a
  stored value whose %s sanitizing lengthened past the raw cap", "cuts at a bound that admits every stored value"). Only
  `Rich` (`src/web/components/basics.tsx`) sets `dangerouslySetInnerHTML`, only `src/web/safe-html.ts` casts to
  `SafeHtml`, only the doctype (`src/web/components/html.tsx`) uses `hono/html`, and a route hands Hono's `c.html` only
  JSX, never a string: _Enforced (main):_ `test-node/raw-html.test.ts`. Custom emoji in that HTML are added in the same
  pass (`sanitizedWithEmoji`): sanitize-html hands each run of text it keeps, already escaped, to a filter whose output
  it writes unescaped, and the filter keeps the text as given and adds only an image whose attributes it escapes, for a
  shortcode within `EMOJI_SHORTCODE` and a url that passes the stored bounds again at the sink; attribute values and
  dropped elements never reach it. In names, warnings, field names and poll choices, which are text, an emoji is an
  element hono/jsx escapes. _Enforced (main):_ `src/security/html.ts` (`sanitizeStoredHtmlFiltered`),
  `src/web/view/emoji.ts`; `test/web-emoji.test.ts` ("gets each run of text escaped and writes what it returns
  unescaped", "are refused at the sink for a shortcode or url the stored bounds would refuse"). The operator's documents
  (the extended description, the privacy policy and the terms of service) are stored as the admin wrote them or the
  cutover converted them and sanitized once per sink by `sanitizeDocumentHtml`, the same allowlist with h2 to h4 kept as
  headings, without attributes (`lang` included; the other elements keep it)
  ([mastodon-deviations.md](mastodon-deviations.md), Instance and apps): in the Store for the API (`instanceDocument` in
  `src/domain/instance.ts`), at the page for the web (`webDocument`, then `SafeHtml`). A link that is not absolute
  http(s) loses its href and stays as text (HTML-3). At most 50,000 UTF-8 bytes each (RES-2, the instance's public
  settings), so the sanitizer's raw cap never cuts one, however sanitizing lengthens it. _Enforced (main):_
  `test/html.test.ts` ("keeps headings as h2 to h4, without attributes, under the page’s own h1", "keeps lang on its
  other elements and none on its headings") , `test/instance-reads.test.ts` ("keeps a document’s headings in the API, as
  the pages show them", "serves the privacy policy sanitized", "keeps the end of a document that sanitizing lengthens
  past the raw cap"), `test/web-pages.test.ts` ("serve the privacy policy and the terms of service as stored, sanitized
  at the sink", "shows the extended description sanitized at the sink").
- **HTML-2: local text becomes HTML only by escaping and linking.** Status text and bios are escaped, then absolute
  http(s) URLs, known mentions and hashtags are linked. Display names stay plain strings. _Enforced (main)_ for bios:
  `src/domain/plain-text.ts`; `test/accounts.test.ts` ("stores plain-text profile fields safely"). _Enforced (main)_ for
  status text: `src/domain/status-text.ts`; `test/status-text.test.ts`. Local profile fields are stored as plain text
  and presented escaped with http(s) URLs linked (`renderFieldValue`), in the API and as the actor's `PropertyValue`
  attachments: _Enforced (main):_ `renderFieldValue` in `src/domain/status-text.ts`; `test/web-session.test.ts` ("saves
  the profile"), `test/profile-fields.test.ts` ("publishes fields as PropertyValue attachments of the actor").
  _Enforced (main)_ for announcements: the Access admin's text is stored as plain text and rendered when presented, by
  the status pipeline (`parseStatusText`, `renderStatusHtml`: escaped, http(s) URLs, mentions of available accounts and
  hashtags linked), so an import can hold no HTML; `src/domain/announcements.ts`; `test/announcements.test.ts`
  ("presents a published announcement in Mastodon’s key order").
- **HTML-3: navigable URLs are http(s) only.** Before a profile URL, avatar, header, attachment URL, field link or app
  website is emitted, it is parsed and must be http or https; anything else becomes absent or the default. This applies
  to fetched and imported data too. The one other scheme a page emits is the about page's `mailto:` for the operator's
  contact email, only for an address of one plain local part and domain (no space, `?`, `#`, `%`, `/`, `:` or second
  `@`, so it adds no header or recipient), its local part and domain percent-encoded (RFC 6068 §6.1); anything else is
  shown as text (`src/web/pages/about.tsx`, `test/web-pages.test.ts`). _Enforced (main)_ for app websites at
  registration: `isAppWebsite` in `src/platform/stored-bounds.ts` (_Gap: untested_). _Enforced (main)_ for the account
  presenter and local actor documents (profile URL, avatar, header, icon, image and aliases): `httpUrl` in
  `src/platform/http-url.ts`, used by `presentAccount` in `src/domain/accounts.ts` and `localActorObject` in
  `src/federation/federation.ts`; `test/accounts.test.ts`, `test/federation.test.ts`. _Enforced (main)_ for attachment
  URLs in the API and in Note attachments: `presentMedia` in `src/domain/status-presenter.ts`, `noteOf` in
  `src/domain/activities.ts` (_Gap: no test with a non-http stored attachment URL_); a remote attachment's `remote_url`
  and `preview_remote_url` are the same values as its `url` and its icon, except for one withheld by a domain block's
  `reject_media` (VIS-30), whose `url` and `preview_url` are the instance's `/media_proxy` paths and whose `remote_url`
  keeps the stored file (`withheldMedia` in `src/domain/status-presenter.ts`;
  `test/remote-media-reject-presenter.test.ts`). _Enforced (main)_ for edit history: every URL of a recorded attachment
  passes `presentedMediaUrl`, the rule live media pass too: as decoded, within 2,048 UTF-8 bytes, well-formed and
  without NUL, other C0 controls, DEL or U+FFFD, then normalized within 2,048 bytes and 4,098 JSON bytes
  (`snapshotMedia` in `src/domain/statuses.ts`; `test/status-bounds.test.ts` ("judges a media URL as decoded, then as
  normalized", "judges an imported snapshot's URLs and blurhash as live media")). _Enforced (main)_ for remote actors at
  ingest (profile URL, avatar, header, inboxes) and links in remote
  HTML: `src/federation/remote-actor.ts` (the profile URL, avatar and header read from the document's JSON by
  `profileUrl` and `profileImage`), `src/security/html.ts`; `test/inbox.test.ts` ("stores the remote actor"),
  `test/remote-actor-images.test.ts` ("keeps only an absolute http(s) URL within its bound"),
  `test/remote-actor-url.test.ts` ("keeps Mastodon's URL for each form, or the listed difference"),
  `test/html.test.ts`. _Enforced (main)_ for field links and remote
  statuses at ingest (the status url and attachment and preview URLs, which are dropped unless http(s));
  `src/federation/remote-status.ts`;
  `test/inbox-statuses.test.ts` ("keeps only http(s) media (HTML-1, HTML-3)", "http(s) links only").
  _Enforced (main)_ for custom emoji: an emoji's `url` and `static_url` pass `emojiHref` (http(s), serialized, within
  512 bytes and `EMOJI_URL_ALPHABET`) when an `Emoji` tag is read and again whenever a snapshot is presented, so an
  imported row is normalized too and an entry whose URL does not pass is dropped (`src/domain/custom-emojis.ts`,
  `src/federation/remote-emoji.ts`); the stored-bound triggers refuse any other scheme (RES-2, emoji snapshots);
  `test/custom-emojis.test.ts` ("drops what the trigger would refuse and still stores the status", "normalizes stored
  urls again, drops one that does not pass, and cuts at the presented bound"), `test/emoji-bounds.test.ts`.
  _Enforced (main)_ for local emoji: their URLs pass `emojiHref` when a snapshot is taken
  (`localEmojiSnapshot`), in the list and in `icon.url`; the category is judged again on every presentation
  (`presentedCategory`), so an imported value that is not well-formed UTF-8 is left out
  (`test/local-emoji-api.test.ts`). Web UI pages emit only local paths and http(s) URLs (avatars, headers, media, field
  and app links, the parent of a reply); a link goes through `linkTo`, which keeps a URL of another host, or a same-host
  path starting with `//`, absolute; field links carry `rel="me"`: _Enforced (main):_ `src/web/view/link.ts`,
  `src/web/view/account.ts`; `test/web-pages.test.ts`, `test/web-contracts.test.ts`. An attachment whose url is not
  http(s) is left out, a poster is an attachment's own http(s) preview and never its file, and an attachment of a type
  the page does not play is a link through `linkTo`, its stored type never written: `src/web/view/media.ts`;
  `test/web-status-content.test.ts` ("shows an attachment of another type as a link, and nothing of a URL that is not
  http(s)"). An attachment withheld by a domain block's `reject_media` (VIS-30) is a link to its http(s) `remote_url`
  with no preview, poster or size, so the page loads none of its files and nothing under `/media_proxy/`, and one
  without such a `remote_url` is left out: `mediaView` in `src/web/view/media.ts`; `test/web-reject-media.test.ts`
  ("renders no media of a rejected domain, and links the attachment's remote_url").
  _Enforced (main)_ for a card's video: its `html` is never a remote markup but Kopje's fixed iframe template
  (`cardIframe` in `src/domain/status-presenter.ts`: `allowfullscreen`, `scrolling` and `frameborder` forced, a fixed
  sandbox), from its src alone, which passes `presentedEmbedSrc` (`src/platform/stored-bounds.ts`) when it is kept and
  again when it is presented: an absolute http(s) URL as decoded (no base, no protocol-relative form, none of
  ``"<>\^`{|}``, controls or whitespace), within 512 bytes normalized and 512 once its `&` is escaped, which it is
  exactly once, at render; a src that does not pass makes a link without html. `embed_url` is always `''`.
  `test/link-cards.test.ts` ("presents a video from its fixed template, a photo without an image, and judges each
  stored value again"), `test/card-oembed.test.ts` ("keeps a src only as an absolute http(s) URL within its bounds").
  _Enforced (main)_ for a card's `image`: the instance builds it from the stored image's server token on its own
  origin (`presentedCardImageUrl` in `src/domain/status-presenter.ts`, through `presentedMediaUrl`, within 342 bytes),
  never from the remote source URL, which is never presented; `test/link-cards.test.ts` ("presents a stored image on
  the instance origin with its blurhash").
  _Enforced (main)_ for cached profile images: a remote account's `avatar`, `avatar_static`, `header` and
  `header_static` are paths on the instance origin built from the cached object's server token and stored type
  (`cachedImageUrls` in `src/domain/remote-media.ts`), shown only while the slot's URL is the account's current one
  (`slotOwnsSql`, read once a presentation chunk by `cachedImagesOf`); otherwise the stored http(s) URLs as above;
  `test/remote-media-presenter.test.ts` ("show the cached files of the current URLs, the still as the static, and the
  remote URLs otherwise", "show the cache for a moved-to account and for a partial account", "never shows a slot for a
  local account (ID-3)").
  _Enforced (main)_ for cached custom emoji: of a remote snapshot's first 16 entries (`EMOJI_CACHE_LIMIT`), one whose
  (domain, url) slot holds a stored file shows paths on the instance origin built from its server token and stored
  types (its still as `static_url`), read with its row (`emojiCacheSql` in `src/platform/stored-bounds.ts`, presented by
  `emojiCacheOf` and `presentEmojis` in `src/domain/custom-emojis.ts` through `cachedImageUrls`); every other entry its
  stored http(s) URL as above; `test/remote-emoji-presenter.test.ts` ("show the cached file and its still for the first
  entries, the remote URL past them or uncached", "reads an entry past the limit, or a malformed cache, as the remote
  URL").

### Media (MEDIA)

- **MEDIA-1: only the owner uses an attachment.** Only the uploader may update, delete or attach an attachment, and only
  while it is unattached or attached to the status being edited; media an edit drops stays attached to its status,
  not shown, so only a later edit of that status may attach it again; attaching refuses anything else (422, one
  message for every reason). _Enforced (main)_ for attaching: `mediaToAttach` in `src/domain/statuses.ts`;
  `test/statuses.test.ts` ("attaches own unattached media", "media_ids"). An upload the sweep has selected is refused
  by every route that would reference it, at any Store time (MEDIA-2, the sweep's claim;
  `test/media-sweep-claim.test.ts`).
  _Enforced (main)_ for reading, updating and deleting: `src/domain/media.ts` (an upload is
  read or updated only by its owner while unattached; it is deleted only through its owner's status with
  `delete_media`, by its owner while unattached and not held by a scheduled status (`deleteMedia`), or by the sweep
  after its grace period, and a doomed or still-processing upload cannot be attached);
  `test/media.test.ts` ("shows and updates own unattached media only", "deletes own unattached media with its R2
  objects, and nobody else’s").
  _Enforced (main)_ for a video or audio upload still processing or failed (#1828): its owner alone reads, updates
  and deletes it, by the same ownership rule; another account gets 404 in every state, and nothing of the upload
  changes. While it is processing, before its `deadline_at`, its owner's answer is 206 with `url`, `preview_url`, `meta`
  and `blurhash` null, so no URL of an unfinished upload is shown, except its current custom thumbnail's `preview_url`,
  `meta.small` and `blurhash`, a completed image's (#1828 PR6, `processingMedia`); once failed, or past its
  `deadline_at` read at the Store's time, 422, a PUT writing nothing; a staging reservation (its request still holds it)
  and a doomed one are not found; DELETE is S11, which dooms it in any other state and keeps its processing slot.
  Attaching one refuses with `not_ready`. A completed upload's URLs are on the instance origin and http(s) (HTML-3):
  `ownerMedia`, `updateOwnerMedia`, `deleteOwnerMedia` in `src/domain/media-processing.ts`, read through `markedRun` in
  `src/store.ts`; `test/media-av-upload.test.ts` ("answers another account 404 in every state", "the owner's reads
  of an upload in each state", "DELETE through the route"). The upload route makes such rows
  (`src/mastodon/media-av.ts`; `test/media-av-upload.test.ts` ("a video or audio upload through the route (v2)")).
  _Enforced (main)_ for custom emoji images (MEDIA-5): an emoji's image is an upload of the OAuth admin, but it is
  never read, updated, deleted, attached, scheduled or made a profile image through the API: `liveMediaSql` excludes
  every `custom_emojis` row (`notEmojiSql` in `src/domain/media.ts`); `test/media-reconcile.test.ts` ("keeps both emoji
  and their files").
  _Enforced (main)_ for a video's or audio file's custom thumbnail (#1828 PR6): it is an image upload of the owner's
  (its own row, id and file token), and once linked (`thumbnail_of` set, current or retired) it is never the owner's
  media: `liveMediaSql` in `src/domain/media.ts` excludes it, so GET, PUT, PATCH and DELETE by its id answer 404,
  `media_ids` naming it are not found, and it is never an avatar or header. Only the owner links one, to their own
  local video or audio upload processing or finished, through one keyed predicate (`thumbnailLinkSql`: the
  thumbnail's id and file token as its reservation made them, the same account, an unattached, unscheduled, completed
  image with a content type), on `PUT`/`PATCH /api/v1/media/:id` (`updateOwnerMedia`) and in S3 (`queueNormalize`),
  each in one Store transaction; `test/media-thumbnails.test.ts` ("PUT's link (updateOwnerMedia's thumbnail, T3)",
  "thumbnail rows are never the owner's media (T2, MEDIA-1)"), `test/media-thumbnail-put.test.ts`,
  `test/media-av-thumbnails.test.ts`.
- **MEDIA-2: R2 keys are server-made.** Keys derive from server-generated ids and stored records; no filename, path
  segment or encoded separator from a request selects or overwrites a key. Originals are not publicly readable.
  _Enforced (main):_ `src/platform/media-files.ts` (originals at `originals/<id>`, served files at
  `files/<token>/<variant>`; the serving route builds only `files/` keys from a token of the server's form; a card image
  is `files/<token>/full` of a token the Worker generated and the Store accepted as held by no other owner,
  `src/domain/card-images.ts`; a cached remote file is `remote/<token>/full` or `remote/<token>/still` of a token the
  Store reserved in its ledger, `remote_media_objects`, before any key exists, `remoteFileKey` and `keyOfRemotePath` in
  `src/platform/media-files.ts`, `src/domain/remote-media.ts`); the Store holds a row for every key before it is
  written, and the sweep deletes a row only after its objects. A write started before the upload's deadline can still
  land after the sweep, so the sweep leaves a tombstone (`media_orphans`) for each upload that never completed, and
  reconciliation (the cron, `reconcileMedia` in `src/mastodon/media.ts`) deletes its keys again a day after the
  deadline. Reconciliation deletes only recorded tombstones, never an object because no row names it, and neither it nor
  the sweep runs during maintenance, a dump, an import, or before setup; tombstones are not dumped, so a restored or
  imported Store starts with none and deletes nothing it restores. The one exception is the cache's orphan sweep, which
  only ever lists and deletes under `remote/`, a disposable cache with no original (MEDIA-7): at most once an hour (the
  attempt recorded as the maintenance call hands it out), outside maintenance and a restore's settle period, it lists
  one page of at most 1,000 keys and deletes those uploaded more than a day before whose token the ledger does not hold
  (`remoteMediaOrphans` in `src/domain/remote-media.ts`); since every token is reserved before its put, such a key is
  one a restore or an import left behind. A remote still's key, `remote/<token>/s<attempt>` (one per attempt, #1828), of
  a token the ledger holds is deleted once no slot names it, its attempt can no longer record on the Store's clock, and
  it was uploaded more than `LATE_PUT_MS` (75 minutes) before; one of a token the ledger does not hold is eligible at 24
  hours or more after its upload, as above, counted from the upload and not from the token leaving the ledger. An
  eligible key is removed when a sweep page that lists it succeeds, with no wall-clock bound: a failed page keeps the
  cursor and holds back the pages after it. Between restores at most one such key is written a cron tick; a restore can
  unname at once every still recorded after its bookmark, a backlog removed at the sweep's pace. A key a slot names is
  kept at any age (`test/remote-media-stills.test.ts` ("keeps a named key at any age, deletes an unnamed one only past
  LATE_PUT_MS, and keeps main's rule elsewhere", "keeps a key whose attempt can still record on the Store's clock,
  whatever its uploaded time")). A due sweep's whole budget is kept from that round's other maintenance, and its page
  cursor moves only after the page's delete returned (`remoteMediaSwept`), so a page whose delete failed is listed again
  an hour later and a sweep that keeps failing costs one round an hour. `test/remote-media.test.ts` ("sweeps only
  unknown objects older than a day, once an hour"), `test/remote-media-serving.test.ts` ("serves the same type map the
  cache stores, under remote/ only"). `test/image-bytes.test.ts` ("media keys"), `test/media.test.ts` ("serves only
  well-formed paths of served files"), `test/media-reconcile.test.ts` ("deletes nothing from R2 for a Store that knows
  nothing of it", "deletes nothing during maintenance, an import, or before setup", "deletes a late write of a failed
  upload"). The media rebuild (`kopje-admin media-rebuild`, `src/mastodon/media-rebuild.ts`) builds its keys the same
  way, from the row's id and token only, and writes only while nothing deletes media: while a verified import is
  unpublished (the import began on an empty Store and every write has been refused since, so no deletion was ever
  decided for a row it brought), or once the Store's readonly maintenance has lasted 20 minutes (`REBUILD_SETTLE_MS`:
  longer than a cron invocation, at most 15 minutes, or the sweep after an API delete, at most 30 seconds after its
  response, can still run with a batch fetched before maintenance began). Otherwise it is refused
  (`rebuild-needs-readonly`, `rebuild-settling`); the env `MAINTENANCE` alone is not enough, since the Store records no
  start for it, and the operator must not change it during a rebuild. In those states `delete_media`, the sweep,
  reconciliation and an upload's cleanup are refused at their first Store write, before any R2 delete; while the
  rebuild's lease is live they are refused whatever the flags say (operation kind `media-delete`), and so is leaving
  maintenance. One call runs at a time under that lease, kept at the Store's clock: renewed before each row and, while
  an R2 write is pending, every minute; R2 writes and deletes are never given up but awaited to completion, so while the
  call and its heartbeats run the lease does not end under a write it started, and each starts only after the Store
  confirms the lease is still the call's (once a renewal or that check fails, no further write starts, the call reports
  `lease-overrun` and the lease is not released). Every renewal, confirmation and release names the generation of the
  call's take and succeeds only while that generation is the live lease, so a renewal that reaches the Store late (after
  the release, or after another call took an expired lease) changes nothing; a heartbeat that hangs is given up after 30
  seconds and the next is sent on time. A PITR restore is refused while the lease is live, and the lease while a restore
  is being scheduled (`pitr_restoring`); since a restore rewinds the maintenance start and the unpublished flag, the
  Store records each restore outside its database (an R2 object named by its id, `restoreMarkerKey` in
  `src/platform/media-files.ts`, never served) before scheduling it, and the rebuild counts readiness only from it: an
  unpublished flag from before it is not ready, and maintenance settles from the later of its start and the restore. An
  import reset or cutover reset never writes the maintenance flag, so they leave no stale start. Per row the other steps
  are bounded: two R2 reads, six Images calls and five Store calls (a row whose preview facts are recorded from its
  `small`: two R2 heads, a custom emoji's ranged read and `info()`, and two Store calls), each given up a minute before
  the renewed 10-minute lease ends. As defence in depth the rebuild records the row before it writes the files and, once
  both writes have completed, asks whether the row is still live, deleting the files it wrote if not. It deletes nothing
  else. `test/media-rebuild.test.ts` ("leaves out remote, doomed and unfinished rows", "runs only where delete_media,
  the sweep and reconciliation cannot delete media", "is refused in a writable Store and under the env maintenance
  alone", "waits for maintenance to settle", "refuses leaving maintenance and every media-deleting write while the lease
  is live", "awaits a pending write past the deadline", "deletes the files it wrote for a row that went while it wrote
  them", "refuses a restore while the lease is live", "counts the settle period again from a restore"). A confirmation
  whose reply leaves less than a minute of its grant, as the call's clock reads it after the reply, starts nothing:
  `test/media-rebuild.test.ts` ("starts no write on a confirmation whose reply arrives once the lease may have ended").
  Accepted residual risk: R2 cannot check the lease's generation, so a write already pending when its call's lease ended
  (a Worker terminated mid-write, which leaves no heartbeat and no record, or one whose heartbeats were all delayed) can
  land after a newer holder's write of the same key, for image rows as before #1828. It is bounded to a put already in
  flight, its file lands under the capability URL of a row that existed when the rebuild started, and every such write
  passes the checks. What an overlap leaves differs by file. A video's or audio's `full`: every write is a
  byte-identical copy of the original the verifier accepted. A video's `small`: two writes may differ, each carrying its
  own `{width, height, blurhash}` metadata; the next rebuild that processes the preview adopts the object stored last
  and brings the row's metadata into agreement, or gives the row the poster when that object's size does not fit the
  row's metadata, and a row left with the poster is processed again only by `--stills`: `test/media-rebuild-av.test.ts`
  ("converges when an earlier holder's still put lands over the small a later call recorded"). An image's `small`
  carries `{width, height, blurhash}` of its own encode (the hash only when one was measured from the RGBA output of the
  same input and transformation, otherwise empty). The first rebuild call that handles the row once every put has
  landed, and finds that metadata disagreeing with the row, records the file's edges and any measured hash in the Store
  (`recordRebuildSmall`), with no Images call, charge or R2 write; every later call skips the row. Where the served
  `small` carries no measured hash, the row keeps the hash it had, a preview's of the same original, as after any failed
  RGBA output: `test/media-rebuild.test.ts` ("converges when an earlier holder's preview lands after the later call's",
  "takes a late preview's edges but no unmeasured hash", "reconciles a preview that lands after a call passed the row").
  A `small` without that metadata is skipped whatever the row says: an upload's (its puts settle before the row is
  complete, so nothing overlaps them), one written before this version, or by an earlier version during the deploy; so
  is a row that had such a `small` and no `full` when a call recorded it and lost its lease with its `full` put pending,
  which then landed. A `small` whose metadata is not a valid set, or a row whose `meta` cannot take the facts in place
  (not an object, more than one `small` member, or past `MEDIA_META_BYTES`), is rebuilt and charged as a row missing a
  file, and only that `small` gets the metadata. An image's `full` is a re-encode of the same original through the same
  checks, and its recorded size and animated flag can still be left disagreeing with it. A video or audio row
  (`src/mastodon/media-rebuild-av.ts`, #1828) is rebuilt under the same lease and fences, one a call, within
  `REBUILD_AV_MS` (120 s, its stages bounded at 60, 60 and 75 s). Its `files/<token>/full` is the original read once and
  streamed through the output verifier (`avVerifier`, MEDIA-3) into the put; the last chunk is held until the verifier
  accepted the whole stream and its kind is the row's, so a refused file never reaches R2 whole and the put fails. A
  video's `files/<token>/small` is either an existing object adopted only after a bounded read shows a still WebP with
  no retained metadata and a long edge of at most 640 (never overwritten with other bytes; one that fails is reported
  and left), or a still made by the media processor through the injected `StillMaker` (its one input key is
  `originals/<id>`; the PNG passes `verifyStill`, then Images' `encodeChecked`), put with custom metadata
  `{width, height, blurhash}`. The Store records the still (`recordAvStill`) only after that put, and with `--stills`
  sets the preview URL in the same call; when no still can be made (no processor, a spent budget, a refused input, a
  meta that cannot take it) it clears the preview, `meta.small` and the blurhash (`fallbackAvRebuild`) and writes
  nothing but the verified `full`, and a processor or Images failing for a moment stops the call with the row as it was.
  The `still@standard-1` probe the call runs first when its record is not a pass for this build writes its input to
  `incoming/probe-<nonce>` (`probeInputKey`, never served) and deletes it after; a copy left by a Worker that died in
  between, or by a call that lost its lease before the delete, is removed by the `incoming/` orphan pass below. Every
  one of these R2 writes and deletes starts only after the Store confirms the lease. `test/media-rebuild-av.test.ts`
  ("publishes nothing the verifier refuses", "a call that loses its lease after `full`", "a call held right after its
  still's put loses the lease", "a restored row whose preview metadata predates the small", "falls back without the
  processor"), `test/media-processor.test.ts` ("MediaProcessor stillNow"). A video or audio upload's processing (#1828)
  keeps its Store record in `media_processing` and its capacity in `media_av_slots` (`src/domain/media-processing.ts`).
  _Enforced (main)_ for the Store, and for its processor and upload route in the clauses after this one: the upload's
  input is `incoming/<id>` of the reservation's id (`incomingKey` in `src/platform/media-files.ts`). The sweep and
  reconciliation delete it with the upload's other keys (`sweptKeys`), in chunks of `R2_DELETE_KEYS` (1,000) keys a
  call; a failed image or emoji upload's own cleanup deletes only its original and served files (`mediaKeys`), never an
  input. One media clock: every time stored on `media_attachments` (a reservation's time, its write deadline, `gc_at`, a
  purge tombstone's `delete_after`) is written and compared in a Store transaction at the Store's time, for every
  upload: the reservation, the image path's start and completion, abandonment, the owner's reads and deletions, the
  attach check of posting and of a profile update (`liveMediaSql`), a status's or scheduled status's detach, and the
  sweep's selection, its purge (the tombstone at `max(t, write deadline) + ORPHAN_GRACE_MS`) and reconciliation, and the
  card-image claim's reading and writing of the tombstones it shares (`claimCardImages`); the Worker counts its own
  deadline from its own reading, taken right before the reservation (`reserveMedia`, `reserveEmoji` answer that reading
  plus `WRITE_WINDOW_MS`), so an emoji upload's route starts its batch of puts only while its own elapsed time since
  then is below the window, whatever the two clocks differ by or the call took (`test/local-emojis.test.ts` ("an emoji
  upload's write start, on the route's clock")). One path per reservation: a candidate (`avCandidate`, type `unknown`)
  takes the image path (`startTransforms` sets `image`) or the AV path (`takeAvSlot` sets the provisional AV type),
  whichever comes first; each refuses a reservation the other chose, a doomed one and a finished one; `completeMedia`
  and `completeEmoji` take only an image row not doomed, and `abandonEmoji` leaves another path's reservation and its
  files alone; S4, S7, S9 and S10 treat an image-path row as no AV reservation. An emoji's reservation carries the
  marker `{"reservation":"emoji"}` in `meta` from `reserveEmoji` on: `completeEmoji` and `abandonEmoji` act only on a
  marked reservation (an image row with no URL, not a thumbnail and not an emoji's), and `startTransforms`,
  `completeMedia` and `abandonMedia` refuse or keep one, so neither upload's completion or cleanup takes the other's row
  (`test/media-processing-path.test.ts` ("the emoji reservation marker on imported and legacy rows (T13, T14, T17)")). A
  doom (`DOOMED_AT`: the owner's delete, S10, the abandonment of a candidate or an AV-path reservation) is never revived
  or overwritten, except by the backup hold's deferral of a doomed thumbnail child, which no reader can attach, and a
  row without a URL is never live, so an abandoned reservation is neither shown nor attachable. The sweep's claim
  (#1843): `expiredMedia` sets every row it returns, a doomed one aside, to `SWEPT_AT` (the epoch's second millisecond)
  in its selection's transaction, by at most `SWEEP_BATCH` key seeks and only for a list that is not empty, before any
  R2 delete. Every write of `gc_at` is built by `src/domain/media-gc.ts`, whose sentinels form a state machine decided
  by equality: a claimed row moves only to `DOOMED_AT`, a doomed one nowhere, and only the backup hold, on held
  thumbnail children, moves a doomed row (a claimed one it keeps claimed). So from the selection to the purge the row
  stays `SWEPT_AT` or `DOOMED_AT` whatever later writes reach it and whatever Store time they read: a scheduled status's
  detach, a status's delete or an abandonment keeps it, and a later sweep selects it again when the claim's or the
  purge's reply, or the R2 delete, failed. Each entry refuses a selected upload at any Store time: attaching, editing,
  scheduling and publishing (`liveMediaSql`; an unfinished AV upload still answers `not_ready`), a profile image
  (`upload_gone`), a thumbnail link of it as the child, `completeMedia`, `completeEmoji`, `startTransforms`, and S5 and
  S6 (after K3 and K4, where under a clock that never goes back K4 has already ended the row). The equality forms are
  checked twice: every statement a Workers suite observes the domain code run through Db that writes `gc_at` must carry
  one of `media-gc.ts`'s forms, the backup hold's statement only from `expiredMedia` (`test/gc-at-audit.ts`, which does
  not see statements run on SqlStorage directly, trigger bodies or writers no suite reaches), and the lint rule
  `gc-at-writes` (`lint/gc-at-writes.js`) reports a literal under `src/` that writes it elsewhere; the migrations' and
  the thumbnail trigger's writes are pinned by text (`test-node/gc-at-writes.test.ts`). Stated limits: writes already
  allowed when the sweep selects (an S5 grant issued before the claim, a put already started, an image or emoji upload
  whose start was admitted before the selection and whose puts begin after it: its completion is refused and the purge's
  tombstone and reconciliation take the late keys); under a backward clock, the AV steps that publish nothing (S1 to S4,
  the poster charge, S7, S9) may still act on a claimed row, and a PUT or S3 may link a live child to a claimed parent,
  which the trigger `media_attachments_thumbnail_delete` dooms at the purge; and a delete list an earlier build selected
  across the deploy is unprotected until a new build selects its rows again. An imported or restored `SWEPT_AT` is read
  as a claim. `test/media-sweep-claim.test.ts`, `test/media-thumbnails.test.ts` ("holds a doomed thumbnail the copying
  backup run holds pending", "keeps a held claimed child claimed", "claims a full batch"), `test/gc-at-audit.test.ts`,
  `test-node/gc-at-writes.test.ts`. The owner's delete of an upload in progress (`deleteAvUpload`) dooms only a
  reservation on the AV path or still a candidate; one the image path took is left to `deleteMedia`'s rules. An AV write
  deadline is `AV_WRITE_WINDOW_MS` (30 minutes) after the reservation (`writeDeadline` in `src/domain/media.ts`), and
  the tombstone of a purged AV upload keeps that deadline. Only the staging row of the caller's `staged_at` hands the
  caller its input to delete (`releaseStaging`'s `released`, `queueNormalize`'s `refused_cleanup_yours`); once queued,
  nothing hands it back. A write is confirmed one at a time (`confirmAvWrite`), only under the live `start_id` of a
  running row before its `deadline_at`, which is never past the write deadline, and the grant ends there; completion
  (`completeAvUpload`) takes the verifier's facts only, as the verifier states them (`VideoFacts`, `AudioFacts`,
  `isFrameRate` in `src/platform/av-bytes.ts`), under that `start_id`, and no confirmation follows it. A reservation
  made at or before the latest restore marker is fenced (K3): it is never staged, a candidate of it never takes the
  image path (`startTransforms` reads the marker for a candidate only; an ordinary image's start never reads it), a
  staging row of it is deleted with its slot and a queued one fails `restored`, and the dispatch round applies K3 to a
  row before it dispatches it again, so a restored Store starts no processing a restore forgot. The marker is read in
  three states, none, a time or unknown (a failed read, or a marker without a non-negative safe-integer time:
  `src/platform/restore-marker.ts`), and only where K3's answer would change an operation's reply or committed state
  (`restoreTime`, in `withMarker`'s two passes): what every K3 outcome answers alike is decided without it, so a held
  read holds no other operation, and an unknown marker refuses, as transient (503), just those, so a restore whose time
  is lost is never taken for none. The `teardown_id` frees only its own processing slot (`releaseAvSlot`) and authorizes
  nothing else. The `incoming/` orphan pass's Store steps run only in a set-up Store and checkpoint only under the live
  claim taken after the latest restore (`incomingSweepClaim`, `incomingClassify`, `incomingSwept`), and classify as
  orphans only `incoming/<id>` keys no attachment holds and `incoming/probe-<nonce>` copies, each uploaded more than a
  day before. `test/media-processing-ownership.test.ts` ("table 1.1, the Store's side"),
  `test/media-processing-precedence.test.ts` ("with the reservation at or before the restore marker (K3)", "named
  cells"), `test/media-processing-replay.test.ts` ("table 1.4: a repeat after a lost reply"),
  `test/media-processing-clock.test.ts` ("the reservation's time is the Store's (H1)", "one media clock: the Store's"),
  `test/media-processing-path.test.ts` ("one path per reservation", "interleavings, each actor held", "the restore fence
  on the image path", "an emoji upload acts on an emoji's reservation only", "the Worker's clock off the Store's"),
  `test/card-images.test.ts` ("the claim's tombstones on the Store's clock"), `test/media-processing.test.ts` ("the
  incoming/ orphan pass (W4)", "W13: a restore between the sweep's selection and its deletion", "the dispatch round",
  "the completion's own facts and the text (P7, P9)"), `test/image-bytes.test.ts` ("media keys (MEDIA-2)"),
  `test/media.test.ts` ("a failed upload deletes its own keys only, never its incoming/ input (#1828 plan 1.1)"). The
  processor's side of an upload is _Enforced (main)_, each upload queued by the upload route (below): an upload's object
  (`UploadUnit` in `src/media-processor.ts`) reads only its row's `incoming/<id>`, once, as the body of its one
  `/normalize`, and writes only that row's `originals/<id>`, `files/<token>/full` and `files/<token>/small` (`runUpload`
  in `src/jobs/media-jobs.ts`). Each final write is reauthorized on its own: S5 (`confirmAvWrite`) is asked right before
  it under the run's `start_id`, and a refusal (the owner's delete, the deadline passed, maintenance, a restore) aborts
  what is left. Accepted limit (W1): a write started on a grant issued before a DELETE, maintenance or the write cut
  lands after it, one write per grant, started at most `AV_GRANT_MS` (2 s) after the grant's Store time, and is served
  until the sweep and reconciliation remove it. Ground: such a file is reachable only through its unguessable file
  token, which only the uploader who issued the DELETE knows, and the upload is attached to nothing. The object deletes
  the input after its terminal step and keeps its record and alarm until that delete succeeds (the slot released on its
  own), and the `incoming/` orphan pass (`incomingOrphans`, hourly from the cron) lists one page of at most 1,000
  `incoming/` keys a round under the Store's claim and deletes the keys the Store classifies as orphans, probe copies
  included, checkpointing only after the delete. `test/media-job-concurrency.test.ts` ("W1 and the per-write
  reauthorization", "a restored live run (K3) writes nothing, and no third upload takes a slot before its S8"),
  `test/media-job.test.ts` ("incomingOrphans (G14, W3)"), `test/media-processor-steps.test.ts` ("D8: the input is
  deleted before the record goes (M1, MEDIA-3)"). The upload route's side is _Enforced (main)_ for the cases its route
  tests cover (`AvUpload` in `src/mastodon/media-av.ts`); the staging gates of #1828 PR4-4 (real files through both
  endpoints, and the runs at the envelope's edges) are pending. The route writes `incoming/<id>` only for its own
  reservation, only after S1 (`takeAvSlot`) took that reservation's slot, and starts each R2 write (the multipart
  create, each part, the completion) only before the staging deadline it was given (on v1 the route's cut, when
  earlier); it writes no other key. Its cleanup is one background task per request, registered with `waitUntil` before
  the reservation is asked for, so the answer never waits for it; it runs while the invocation lives, which after the
  response is at most 30 s (`waitUntil`'s limit), shared by every step. Each step is awaited at most `R2_CALL_MS` (an
  abort, a delete) or `STORE_CALL_MS` (S2, the abandonment), and a release before staging (`discard`: the abandonment,
  then its keys' delete) at most both, 60 s in all; what is left when the invocation ends falls to the passes below. A
  multipart create answering after the staging deadline is aborted there when it answers within `R2_CALL_MS`; one
  answering later, or never reaching a live Worker, is left to R2's lifecycle rule for incomplete multipart uploads
  (W8). A staging the route ends itself (a refused part, a byte past the cap, the deadline) aborts the R2 multipart
  upload and, in order, asks S2 (`releaseStaging`), deletes the input only when S2 answers `released` within its wait
  (its deadline read on the route's clock, whichever of the reply and the timer settles first), then abandons the
  reservation; a later `released` deletes nothing: otherwise the reservation is no longer the route's, and the sweep,
  reconciliation or the orphan pass owns its keys. S3 (`queueNormalize`) answering `refused_cleanup_yours` hands the
  input back, which the cleanup deletes before abandoning the reservation; once queued the input is the processor's. A
  completion that lands after the route's delete (an abort not yet in effect) goes with the doomed row's keys in the
  sweep (`sweptKeys` names `incoming/<id>`), or in the `incoming/` orphan pass once the row is gone; a cleanup step left
  unanswered falls to the same passes or R2's lifecycle rule. A documented limit, outside what the tests enforce: the
  route has no disconnect trigger, since the Worker has no incoming `Request.signal` at the deployed compatibility date
  (`enable_request_signal` not set); a body read the runtime rejects enters the staging's own refusal and starts its
  cleanup, and otherwise a disconnected staging's cleanup starts at its deadline, if the invocation still lives. An
  incomplete multipart upload is then left to the bucket's abort rule for incomplete uploads (W8; R2's default aborts
  after seven days, and the deployed rule is read at the staging gates), and a slot that remains staging stops counting
  at its `held_until` (the staging's deadline, at most `STAGING_MS`, 10 minutes). An S3 already in flight may still
  commit after a disconnect: it charges one AV job and turns the slot into a processing one, which then follows the
  processor's reclamation (its teardown, the hard hold, S12's repair of a lost dispatch), and a completed `incoming/`
  object left before S3 goes with the reservation's sweep or the orphan pass. An S1 or S3 call that fails (thrown, or
  its reply lost in the RPC) is asked once more (each answers the same to a repeat, table 1.4); one whose reply has not
  arrived by its bound (v2: `STORE_CALL_MS`; v1: the route's cut) is not asked again. A second failure, such a late
  reply, or on v1 an S10 reply not received by the give-up answers 503 and deletes nothing, leaving the dispatch round,
  the sweep or the processor to finish or remove it. The file part ends where the image path's parser ends it (an LF or
  CRLF before the delimiter), so no delimiter is staged. `test/media-av-upload.test.ts` ("the route's rows of 1.1 and
  1.4", "the parts of a video or audio upload (P7, C2-M6)", "the staging of a video or audio upload (P6)", "the v1 wait
  (P8, H1, C2-M3, r4 H1, M5, W5)", "the route's bounded waits (code review r1)", "the route's answers and its cleanup
  (code review r2)", "M3: a staging refusal's authorized delete starts while abandonMedia is held", "M3: an S2
  `released` received after its deadline, before the timer fires, deletes nothing"), `test/multipart-stream.test.ts`. A
  custom emoji upload (`kopje-admin emoji add`, `src/mastodon/emoji-upload.ts`) builds its keys as every upload's, from
  a reservation the Store records before any write (`reserveEmoji` in `src/domain/local-emojis.ts`); completion and
  promotion are one transaction (`completeEmoji`: the row is kept, gc_at NULL, with its emoji row), and a failure
  abandons the reservation (`abandonEmoji`, only that id and token), whose keys go only when the Store does not keep it.
  The sweep, the purge and `profileReleaseSql` exclude emoji images, and the foreign key of `custom_emojis` refuses
  deleting one; `test/local-emojis.test.ts` ("emoji completion"). A custom thumbnail of a video or audio upload (#1828
  PR6) builds its keys as an image upload's, from its own reservation (`originals/<id>`, `files/<token>/{full,small}`);
  a thumbnail made during a POST is reserved for that staging upload only (`reserveMedia`'s `thumbnailFor`, its restore
  marker read on that branch). `updateOwnerMedia`, which retires a thumbnail, is a media-delete operation, refused while
  the rebuild's lease is live. A current thumbnail is doomed with its parent's row (the trigger
  `media_attachments_thumbnail_delete`, which also clears its `url`, so the rebuild never remakes it) and taken by a
  later sweep batch. A replaced or removed one is retired: its served files are deleted by the sweep's release step from
  its stored id and token (`releasedThumbnails`, `forgetThumbnailFiles` in `src/domain/media.ts`, never `originals/`),
  and its original is kept `THUMBNAIL_KEEP_MS` (the 30-day PITR window plus a day) from its retirement, longer while a
  backup holds it `pending`, so a restore to a bookmark that names it finds its original and `media-rebuild` remakes its
  preview; a late discard of a linked thumbnail is kept (`abandonMedia`). The request discards a thumbnail no link
  committed (`discard`, then `sweepSoon`), on POST only once the making's own writes have settled; `test/media.test.ts`
  , `test/media-thumbnails-pitr.test.ts`, `test/media-thumbnail-put.test.ts` ("keeps the attempt and charge of a
  thumbnail whose link is refused", "replaces a thumbnail"), `test/media-av-thumbnails.test.ts` ("answers at the end
  while the thumbnail's R2 put is pending, and discards it only once the put settles").
- **MEDIA-3: served images are re-encoded.** An uploaded image, and a card image, is served only as Images output with
  location metadata removed; if transformation fails, the upload is refused and original bytes are never served.
  Cached remote files are not transformed; MEDIA-6 holds for them.
  _Enforced (main):_ outputs are PNG or WebP only, for which Images documents that it discards all metadata (the binding
  has no metadata option, and JPEG output would keep the EXIF copyright tag); production Images does not: from a PNG it
  drops an Exif block that holds only the orientation, which it applies, but keeps one with any other field and an XMP
  `iTXt` chunk, with or without a resize (measured on a staging instance, November 2026). Images reads the upload whole,
  so it applies the upload's Exif orientation, and `encodeChecked` in `src/platform/images.ts`, which every upload,
  profile image, custom emoji, media rebuild and card image passes, strips each output in place (`stripImageOutput` in
  `src/platform/remote-media-bytes.ts`, the strip of remote images, its Exif dropped whatever its orientation) and
  refuses one that does not walk, a byte after its end included; it then checks every output with `retainedMetadata`
  (`src/platform/image-bytes.ts`), which refuses any EXIF, XMP, IPTC, comment, text chunk or unknown JPEG application
  segment, and refuses the upload otherwise (500, as Mastodon answers a failed transformation). An avatar or header goes
  through `processImage` with its role (`ProcessOptions.role`, from `storeProfileImage`): its full image is asked for
  in the role's shape (a 400×400 cover for an avatar, Mastodon's 750,000-pixel box as a square for a header), and that
  shape is checked on Images' output before anything is written, and so is its preview's (its static: 400×400 for an
  avatar, the full image scaled down into a 640 square for a header); an animation whose full output is not of that
  shape or type is made again as a still of it through `encodeChecked`, and any other output that is not of its
  shape, the fallback's preview included, refuses the upload (500); `test/images-codec.test.ts` ("processImage of a
  profile image"), `test/profile-images.test.ts` ("update_credentials: the avatar's and header's shape"). Kopje does
  not count colour signalling as metadata: ICC profiles and PNG 3's `cICP`, `mDCV` and `cLLI` say how to display the
  pixels (a colour space, a display's mastering volume, light levels), not who made the image or where, and are kept
  only at their specified lengths (4, 24 and 8 bytes, `pngChunkKept`), so they carry nothing else. Production Images
  converts a PNG to sRGB and writes neither `iCCP` nor `cICP` in its PNG output, so an upload is served in sRGB; the
  allowance keeps them in cached remote images (NET-3) and in the output of a codec that writes them.
  `test/image-bytes.test.ts` ("refuses every EXIF block", "refuses XMP, IPTC, comments"),
  `test/remote-media-bytes.test.ts` ("stripImageOutput"),
  `test/media.test.ts` ("re-encodes an image without its location", "refuses a failed transformation", "strips … from an
  output", "refuses an output that does not walk", "uploads a screenshot", "a PNG's Exif orientation is applied", "keeps
  a PNG output's colour signalling"), `test/card-image-process.test.ts` ("stores a WebP output whose EXIF Images kept").
  Tests use Miniflare's local Images binding (sharp); the production binding's output is verified on a deployed
  instance. The media rebuild, which makes the served files of restored or moved media from their originals, goes
  through the same `processImage` and writes nothing for an original that fails, and never serves an original instead;
  it refuses an original whose served type differs from the row's (its URLs name that type). A row its own account's
  `avatar_url` or `header_url` names is built with that role, as a header when both name it (`rebuildCandidates`
  probes the account by key; an emoji's row and a remote account's have none), and once both its files are written
  `finishRebuild` sets that account's statics as an upload sets them, to the URL an upload of the row's token is
  given (never the stored preview URL), and never for an emoji's row or a remote account's;
  `test/media-rebuild.test.ts` ("builds a profile row in its account's shape, a header first", "gives a rebuilt profile
  row its account's statics after its files are written", "rebuilds a row named as an avatar without touching the
  account for …", "writes both statics of an animated row both images name, …").
  `test/media-rebuild.test.ts` ("makes both files … and corrects meta", "reports a missing original and a type
  mismatch"). The RGBA output of an upload's preview, from which its blurhash is computed, is only hashed: it is never
  stored or served. A video's or audio file's custom thumbnail (#1828 PR6) is an image upload through the same
  `processImage`, so it is served only as Images output (its `small` as the parent's preview, its `full` at its own
  token), and one Images refuses refuses the request; `test/media-av-thumbnails.test.ts` ("ends the staging on …
  while making it").
  Custom emoji (`src/platform/emoji-image.ts`): an input is PNG, GIF or WebP by signature, below 262,144 bytes, with
  edges of at most 1,024 read by the free `info()` before anything is charged; the published `full` is below 262,144
  bytes (what Mastodon downloads, `CustomEmoji::LIMIT`) and `small` at most 524,288, judged before any R2 write. The
  media rebuild applies the same checks before charging and before writing, and checks an emoji's existing files by
  size and, in a real run, its served image's actual edges and type (`emoji-actual`); each failure is a per-row
  problem that writes and deletes nothing. An imported emoji's image must record edges of at most 1,024 (the 0055
  trigger checks the recorded `meta.original` only; the rebuild checks the files). `test/local-emojis.test.ts` ("emoji
  upload"), `test/media-rebuild.test.ts` ("media rebuild of custom emoji images").
  A served video or audio file of an upload is the stream Kopje's verifier passed for that upload's run (MEDIA-9), and
  a video's still is Images output (`stillPreview`, WebP) of a PNG `verifyStill` passed, or none; the raw upload is
  never served, kept or backed up. _Enforced (main)_ for the processor's side: `test/media-job.test.ts` ("runUpload
  (P12)", "the upload's still (G2-3, C2-M4)").
- **MEDIA-4: media cannot run as instance content.** Uploads are accepted by detected type from an allowlist and served
  with their stored type and `nosniff`; HTML, SVG and other active types are never served from the instance origin.
  _Enforced (main):_ `sniffImageType` (JPEG, PNG, GIF, WebP, AVIF by signature, and Images
  must read the same type); `SERVED_TYPES` and `src/web/media.ts` (JPEG, PNG and WebP, `nosniff`, `sandbox` CSP);
  while video and audio uploads are inactive (`docs/media-processor.md`), video and audio are refused; while they
  are active, a file no image signature matches is accepted only by a signature of `sniffAvUpload`
  (`src/platform/av-bytes.ts`: ISO BMFF, Matroska or WebM, Ogg, FLAC, WAVE, ID3, an MPEG audio or ADTS frame) in its
  first `SNIFF_BYTES`, read before any byte is staged, and is served only as the processor's verified MP4 or MP3
  (MEDIA-9); profile images and custom emoji stay image-only (MEDIA-5); `test/media.test.ts` ("the upload route with
  video and audio active (P1, Q1, C2-M6)"), `test/local-emojis.test.ts` ("an emoji while video and audio uploads are
  active"); `test/media.test.ts` ("refuses active and unsupported types by their bytes",
  "never serves a stored object of another type"). A local file is served only under the extension its stored type
  names among its variant's types (`VARIANT_TYPES` in `src/platform/media-files.ts`): `small` an image, `full` an image
  or the processor's MP4 or MP3 (`SERVED_AV_TYPES`). Video and audio answer as a cached remote file does (`serveObject`
  in `src/web/media.ts`): HEAD from the object's head, one range with 206, an unsatisfiable one with 416, several with
  the whole file and a matching `If-None-Match` with 304, with `nosniff` and the `sandbox` CSP on each; another variant,
  another extension or another stored type answers 404 (`test/media.test.ts` ("serves ranges of a local video"),
  `test/image-bytes.test.ts` ("builds the paths of video and audio as full only", "maps only served files of a
  well-formed token to a key")). A card image is only ever stored re-encoded, as a still WebP without
  metadata that Images made from a source of an accepted signature, its output checked before it is written
  (`src/federation/card-images.ts`; `test/card-image-process.test.ts` ("refuses a signature that is not JPEG, PNG,
  GIF or WebP", "refuses an output of CARD_IMAGE_OUTPUT_LIMIT + 1 bytes while it is read")). A cached remote file
  is served from a second type set, `REMOTE_SERVED_TYPES` (JPEG, PNG, GIF, WebP, AVIF, MP4, WebM, M4A, MP3, FLAC and
  WAV, each under one extension), by `serveRemoteMedia` in `src/web/media.ts`: only a `remote/` key of a server token,
  and only when the stored type is in the set and is the one the path's extension names, with `nosniff`, a `sandbox`
  CSP and no Store read; anything else answers 404. `test/remote-media-serving.test.ts` ("serves a stored file with
  exact headers, in maintenance and with no Store read", "answers 404 for a type mismatch, an unknown key and a path
  outside remote/", "answers ranges with 206, an unsatisfiable one with 416, and a multi-part one with the whole
  file").
- **MEDIA-5: a custom emoji's image is never deleted, disabled emoji included.** Its media row has the emoji's id, which
  the foreign key of `custom_emojis` holds (no cascade), the 0055 image trigger requires a kept upload, and every
  destructive or API selection excludes it (MEDIA-1, MEDIA-2). _Enforced (main):_ `src/domain/media.ts` (`notEmojiSql`),
  migration `0055_local_custom_emojis`; `test/media-reconcile.test.ts` ("custom emoji images after every grace period")
  , `test/migrations.test.ts` .
- **MEDIA-6: a cached remote file is verified bytes.** A remote file is cached only as the bytes the Worker recognized
  by their signature and walked whole within its kind's cap (NET-3), with metadata stripped and no non-identity
  orientation; its type is the recognized one, never the remote Content-Type, and a still is remuxed from it, never
  decoded. A video or audio file is cached only as a container the Worker recognized from its first 1 MiB (MP4 and M4A
  without HEIF or QuickTime brands, WebM, MP3, FLAC, WAV; Ogg is not cached), exactly its declared length, its bytes as
  served (no metadata is stripped from it, and nothing of it is decoded). _Enforced (main)_ for avatars, headers and
  custom emoji (PNG, GIF and WebP only), attachments' icons and images (JPEG, PNG, GIF, WebP and AVIF) and attachments'
  video and audio: the round puts only `fetchRemoteFile`'s output (`src/federation/remote-file.ts`,
  `src/platform/remote-media-bytes.ts`, `src/platform/image-still.ts`) and the Store records only a type of the served
  set (`src/platform/stored-bounds.ts`, migration `0077_remote_media`); `test/remote-media-bytes.test.ts` ("accepts
  every image type with its real structure", "refuses orientation"), `test/remote-media.test.ts` ("fails a file the sink
  or the verification refuses"), `test/remote-file.test.ts` ("refuses Ogg, a category mismatch and an image from the
  prefix, cancelling the rest unread"). A remote video's or gifv's still (`remote/<token>/s<attempt>`, #1828) is made by
  the media processor from the cached file, never by the Worker, which decodes nothing: its PNG is accepted by
  `verifyStill` before any Images call, and Images' WebP by `stillWebpSize` (a still WebP, no metadata, at most
  `STILL_LONG_EDGE` on its long edge, within `STILL_OUTPUT_LIMIT`) before any put, which writes it as `image/webp`.
  _Enforced (main)_ for remote stills: `src/jobs/remote-stills.ts`; `test/remote-stills-round.test.ts` ("each outcome of
  the PR5 plan's 1.4 (P19c, design 4.14)", "parks a WebP that stillWebpSize refuses, with no put", "puts the WebP at
  remote/<token>/s<attempt> as image/webp after its admission, and the route serves it").
- **MEDIA-7: the remote media cache is bounded and disposable.** It holds no original: every cached file can be
  fetched again or replaced by its remote URL. _Enforced (main)_ for avatars, headers, custom emoji and attachments'
  files and icons (`src/domain/remote-media.ts`, `src/federation/remote-media.ts`, migration `0077_remote_media`):
  - Bytes: every object is charged in `remote_media_usage` in the transaction that changes it: a reservation of its
    kind's file and still caps from its claim, its actual bytes once stored, and a doomed one until its delete is
    confirmed. A claim is admitted only while the charged bytes and its reservation stay within
    `REMOTE_MEDIA_CACHE_BYTES` (default 4 GiB), deferred otherwise, and reclamation dooms the oldest stored objects
    once the charge and the next claim's reservations (its at most 24 due slots of lane 0 and 6 of lane 1) pass the cap
    less 96 MiB (`LANE1_HEADROOM`), which lane 1 claims also stop at, so a round of lane 0 reservations always fits. The
    cap is 0, which turns caching off (no claim, no reclamation), or at least 256 MiB, so that threshold is positive;
    another value fails the configuration (`src/platform/config.ts`).
    The audit compares the row with the ledger in chunks, and a write between its chunks to an object it has counted
    is counted in the pass too. `test/remote-media.test.ts` ("admits a reservation exactly at the cap, defers one byte
    past it, and charges no attempt", "reclaims the oldest stored objects past the threshold, one large victim
    sufficing", "accepts a cap of 0 or at least 256 MiB", "reclaims nothing exactly at the threshold of the least cap",
    "with caching off (a cap of 0) claims nothing and reclaims nothing", "keeps the usage row equal to the ledger after
    any sequence of operations"), `test/remote-media-maintenance.test.ts` ("reports no drift for writes between the
    audit chunks").
  - Deletion: an object is doomed in the transaction that leaves it unused (a new URL, a failure, an ineligible slot,
    a purge), and leaves the ledger only once its R2 delete returned. An object that may still receive a put is doomed
    with its deletion due 75 minutes after its Store-recorded claim, longer than any cron invocation, so a put given up
    lands before it is deleted. A delete that failed, was given up or was not confirmed leaves the object doomed and
    charged, tried again after a backoff; one that keeps failing is tried in ever smaller groups until it is alone, so
    it holds back neither new deletions nor the others. The deletions never tried and the retried ones come from two
    seeks of their own partial indexes, each with its share of the batch, so no number of one hides the other. A
    round may delete a committed delete's files before it confirms them: until then the object stays doomed and
    charged. `test/remote-media.test.ts` ("confirms a deletion only after the delete returned", "dooms the object of a
    partial, a failure and a release LATE_PUT_MS after its claim"), `test/remote-media-maintenance.test.ts` ("keeps an
    object whose delete failed doomed and charged", "keeps an object whose delete was given up charged though the delete
    landed", "deletes again an object whose delete returned but whose confirmation failed", "keeps an object doomed and
    charged between its committed delete and the confirmation", "does not let a delete that fails every time hold back
    the others", "put given up and landed late only once LATE_PUT_MS has passed since its claim"),
    `test/remote-media.test.ts` ("takes a deletion never tried past DELETE_BATCH retried ones, each group by its own
    seek, after ANALYZE and growth"), `test/remote-media-rounds.test.ts` ("records a partial when maintenance is entered
    between the full put and the still put").
  - Eligibility: the validity walk, the suspended accounts and a purge retire the slots that are no longer eligible
    (NET-3), a slot whose account's stored domain (never its actor host: VIS-30) or emoji domain has a rule with
    `reject_media` among them, which also no enqueue, claim or record admits; the rule is sought by the blocks' domain
    index for each suffix, so a walk's reads grow with its slots, not with the blocks, and only while some block has
    `reject_media` (`REJECT_MEDIA_BLOCKS_SQL` in `src/domain/audience.ts`, one seek of a partial index; without one,
    the rule reads no block and rejects only a key past `DNS_NAME_UTF8_BYTES`, as the walk does).
    `test/remote-media-reject.test.ts` ("enqueues nothing of an account, an attachment author or an emoji domain whose
    rule rejects media", "backfills nothing of a domain whose rule rejects media, in every phase", "claims nothing of a
    domain once its rule rejects media, and admits or records no claim made before it", "stores nothing of a domain
    whose rule came to reject media while the round held its fetch", "judges an account by its stored domain alone, not
    by its actor host", "retires in the validity walk every cached file of a domain whose rule came to reject media",
    "decides by the nearest block", "seeks the reject_media rule by domain for each slot the validity walk reads,
    however many blocks, after ANALYZE and growth", "reads no block for the rule's walk while no block has
    reject_media, after ANALYZE and growth"), `test/domain-suffix-walk.test.ts` ("walks the literal suffixes of any
    key's bytes and answers their rule", "rejects a key past the bound in the cache and not in the presenters, with or
    without a flagged block").
    A purge retires every slot of its account before anything else, writing nothing else of the account while a slot
    remains, and deletes the account only after the last. A slot never outlives the row it names: an attachment an
    edit drops has its slots retired before its row goes, the removal of a status retires its attachments' slots
    (within the batch's rows, at most five changes a slot, an audit pass's sums included, as progress of the job,
    from a window of 64 of its attachment rows that its completion check reads too, nothing for a local status)
    before their rows may go, and every delete of a remote attachment row keeps one a slot still names.
    `test/remote-media.test.ts` ("retires in the validity walk a slot whose account became unavailable or whose
    redirect host was blocked"),
    `test/remote-media-rounds.test.ts` ("resumes a retirement the batch budget cut short, writing nothing else first",
    "retires stored and reserved slots first, resuming over batches, and deletes the account after the last", "never
    clears a slot through the generic reference loop"), `test/remote-attachments.test.ts` ("resets a changed URL, dooms
    a dropped attachment’s files before its row goes", "costs SLOT_RETIRE_CHANGES, its most, to retire a pending slot
    with its reserved object mid-audit", "retires no more slots than … changes left allow mid-audit", "keeps each …
    batch within its rows, retiring stored and reserved files mid-audit, and resumes to the end", "reads a bounded
    window a batch for a status with many uncached attachments before a cached one, or many uploads", "retires
    every cached file of a deleted status before its attachment rows go, across batches", "keeps an attachment row
    while a slot names it", "retires the cached files of an account’s unattached attachments in its purge before the
    rows go"), `test/inbound-job-isolation.test.ts` ("advances a delete by retiring its attachments’ cached files
    alone, batch after batch, and finishes"), `test/cascade-guard.test.ts` ("retires each logical reference to a child
    before the child, through an index of its column").
  - Dumps, backups and restores: the three tables are not dumped (DATA-3) and `remote/` is not backed up. After a PITR
    restore (its marker, MEDIA-2) a round makes no write and no R2 operation for 20 minutes; then the reservations it
    restored are doomed and every stored object is checked with a head, a missing one reset to be fetched again; the
    orphan sweep (MEDIA-2) deletes what the restored ledger does not know. The walk's cursor belongs to its restore,
    so a restore to a bookmark taken mid-walk starts it again; a round heads an object only when all its heads fit
    before the record's own budget and records the prefix it completed; an object whose heads fail three times in a row
    is handled as missing. `test/remote-media.test.ts` ("settles after a restore with no write, then dooms the restored
    reservations and validates every variant", "starts the validation walk again for a restore to a bookmark taken
    mid-validation", "reads the validation batch in token order through its index, past a doomed prefix, after ANALYZE
    and growth"), `test/remote-media-maintenance.test.ts` ("records the prefix whose heads fit before the record, and
    resumes after it", "does not let an object whose heads fail every time hold back the walk", "after a restore during
    a held delete, confirms nothing restored and fetches the missing file again"), `src/platform/dump-catalog.ts`,
    `test-node/schema-coverage.test.ts`.
  - Remote stills (#1828, migration `0122_remote_media_stills`, `src/domain/remote-media-stills.ts`, the round
    `src/jobs/remote-stills.ts`): a still is queued, in the transaction that records its video, only for a cached remote
    video or gifv with no preview of its own while the processor is bound, `MEDIA_STILL_MONTHLY_JOBS` is positive and
    `still@standard-1` passed for the running build (`src/federation/remote-media.ts` passes them). A claim reserves
    `STILL_OUTPUT_LIMIT` (2 MiB) on the object, ledger and usage together with one delta, and is admitted only within
    the cap less `LANE1_HEADROOM`, deferred otherwise; reclamation never dooms anything for a still. Each claim names a
    fresh attempt, the still's key `remote/<token>/s<attempt>` (never a stable key), takes a unit of the month's stills
    budget and a lease, and a video gets at most `STILL_CLAIMS` (3) between restores. The put is admitted only for the
    lease's attempt, and the record only before the claim's `STILL_ROUND_MS`, under the same fence; it names the key on
    the slot and moves the charge to the still's bytes. A failure or a dropped row releases the reservation. A doomed
    video waits `LATE_PUT_MS` after its still's claim, and its deletion deletes the named key; a key no slot names is
    never charged and is left to the sweep (MEDIA-2). Every slot writer that clears a slot clears its named still. Every
    operation reads the restore marker where a restore changes its answer, refusing on an unknown one. The round settles
    each failed attempt once (retry or park, design 4.14), its reservation released, and starts a put only within
    `STILL_PUT_GRANT_MS` (2 s) of its reading before the admission and with the env's maintenance still off; a put after
    a timely grant whose record the Store then refuses lands under a key no row names. Such a key, and any key a round
    gave up, is never charged, kept while its attempt can still record on the Store's clock, and eligible for the sweep
    once uploaded more than `LATE_PUT_MS` (75 minutes) before while its token is known, 24 hours or more before once it
    is not, removed when a sweep page listing it succeeds (MEDIA-2). After a restore, validation heads a still only
    where a stored row names one, each variant reported present, missing or unknown, and applies a result only when the
    marker's restore and the walk's are the batch's: a named still missing, or unknown `VALIDATION_FAILURES` times,
    takes the still-only reset, fenced on the attempt the batch named (the slot names no still, its charge is released,
    the row is queued again with its claims back to 0, the video kept cached and playable); a still result never dooms
    `full`; claims wait for the walk to end, and a new still is made once they resume with budget left and stills
    active. This assumes a delete outstanding at the restore has landed or failed before validation heads the restored
    keys, which the restore's settle period (`REMOTE_SETTLE_MS`, 20 minutes, before any maintenance) provides in
    practice: R2 states no completion bound, and a delete landing after its head leaves the restored still answering 404
    with no reset. `test/remote-media-stills.test.ts`, `test/remote-stills-round.test.ts`,
    `test/remote-media-stills-pitr.test.ts`, `test/remote-media-stills-interleavings.test.ts`.
  - Walks across rounds: each records the progress it completed, and an item that fails every time holds back
    none behind it: the claims (a file that fails is retried later while the others are fetched), the backfill (an
    account whose URL is refused gets no slot, and the cursor moves past accounts already processed), the audit, the
    validation and the deletions (above), and the orphan sweep (a page checkpointed after its delete, MEDIA-2). Each
    walk's progress is written in the same Store call as the work it records, or after it.
    `test/remote-media-maintenance.test.ts` ("does not let a file that fails every time hold back the claims of the
    others", "backfills every account once though accounts change between its chunks", "keeps the time of a due sweep
    from both deletion groups", "lists a page again an hour after its orphan delete failed", "lets deletions and
    validation progress in the other rounds while the sweep fails every hour"), `test/remote-media.test.ts` ("sweeps
    only unknown objects older than a day, once an hour").
  - Presentation reads at most one slot an account and kind, in one statement a presentation chunk, one seek each,
    after ANALYZE and growth (RES-3): `test/remote-media-presenter.test.ts` ("reads one chunk with one statement of one
    seek a slot, after ANALYZE and growth"), `test/answer-budgets.test.ts` ("reads them with one statement a chunk,
    within ids × kinds × the packed cap").
  - Emoji: one slot a (domain, url), kept while a snapshot names it within 90 days (the validity walk retires it after;
    a sighting is recorded at most once a day), a block of its domain retiring it; a failed one is reset at a later
    sighting a day after, within the pending limit. The backfill (coverage version 3) walks the remote accounts' and,
    by a window of 1,000 ids a round with arrival (`created_at`) within `MEDIA_CACHE_RETENTION_DAYS` as a residual
    condition, the remote statuses' snapshots, recording the entry it stopped at the pending limit with the identity
    of the snapshot it walked and its domain: one an Update replaced, or whose account changed address, meanwhile is
    walked again from its first entry.
    `test/remote-emoji.test.ts` ("records a sighting at most once a day, and retires an emoji unseen for 90 days",
    "resets a failed emoji at a later sighting after a day, within the pending limit only", "starts again after the
    profile pass, covers emoji-only accounts and remote statuses arrived within retention", "stops inside a snapshot at
    the pending limit and resumes at the entry it stopped at", "walks a … whose … changed after the stop from its first
    entry", "reads the statuses phase by its id window, retention a residual condition, after ANALYZE and
    growth").
  - Attachments: a remote attachment's file (lane 1, by the category its type gives: an image with its still, or a
    streamed video or audio file) and its icon (lane 0) are enqueued by the status writer while it arrived within
    `MEDIA_CACHE_RETENTION_DAYS` (0 keeps every one), reset when the URL or the category changes, and doomed once
    stored longer than the retention (`aged`, at most 200 a round by the stored objects' index). The backfill (coverage
    version 3) walks, after the accounts, the remote attachments shown with their statuses by id (their arrival) within
    the retention, then the statuses' emoji. `test/remote-attachments.test.ts` ("enqueues nothing for an attachment
    that arrived longer ago than the retention, unless it is 0", "dooms stored attachment files and icons past the
    retention, newest kept, and nothing at 0", "walks the attachments shown with their statuses within the retention
    once the accounts are done", "reads the retention walk, the attachments phase and the lane 1 walk by their
    indexes, after ANALYZE and growth").
- **MEDIA-8: the media processor is isolated per unit of work.** One upload, still or probe per Durable Object and
  container lifetime, its container stopped and the stop confirmed before any final write; no network; one
  server-selected input read once and given as the request body; two fixed operations; a running upload finished only by
  the invocation that started it (the start rule). _Enforced (main)_ for uploads and the activation probe: an upload's
  object is named for its upload and file token (`u:<id>:<token>`) and the probe's for its build and profile; the
  container starts with `enableInternet: false`; the object arms its cleanup alarm before anything else (D1), stops the
  container before the first S5 (D4), keeps the slot until the stop is confirmed and S8 answers, keeps its record and
  its alarm until S8 has answered and the input's bounded delete has succeeded, and drops its record by age only from
  `V2_PROCESS_MS` + `HARD_HOLD_MS` after dispatch, with the container stopped and the input deleted (the PR4 plan's
  table 1.3). R9's timing holds nothing: every wait while the container runs ends at a cut on the processor's clock,
  through one race that cleans up a late result (its input and reply at the work deadline, its output's transfer and
  multipart creations at the transfer's cut, its optional still, the poster's charge and preview at the preview's cut,
  the activation probe at its one deadline), after which the requests are aborted, the container stopped and the job
  failed `timeout`. `test/media-processor-steps.test.ts` ("the stop and its confirmation", "table 1.3 D3: every wait on
  the container ends at its cut") , `test/media-job-concurrency.test.ts` ("the start rule"), `test/media-job.test.ts`
  ("records unavailable and reports the stop unconfirmed when the container does not stop"),
  `test/media-processor.test.ts` ("sets the alarm past the probe's deadline and destroy before the start, and ends the
  stages at the deadline"). _Enforced (main)_ for remote stills: each runs on a fresh object named for its token and
  attempt (`s:<token>:<attempt>`), reads `remote/<token>/full` once as the request body, and answers a still only once
  its container is destroyed (when the destroy does not finish by its deadline it answers `pending`, the container left
  to the object's alarm, and the round keeps the lease); its cut is the input's while the input has not drained into the
  request body, the operation's after. The round's lease (`remote_still_lease`, `STILL_LEASE_MS` 600 s) is taken with
  the claim and released early only by its holder on an outcome showing no start or a confirmed stop; it is an admission
  hold, not a bound on the container: past it a destroy that keeps failing is the object's alarm's, and one more still
  container may start (accepted, as PR4's uploads past `HARD_HOLD_MS`). `test/media-processor.test.ts` ("runs a remote
  still on s:<token>:<attempt>, reading remote/<token>/full once, destroyed before it answers", "labels a cut
  input-deadline while the input's body stalls, and operation-deadline once it drained", "answers by its deadline when
  its destroy never answers, and the alarm stops the container later"), `test/remote-stills-round.test.ts` ("keeps the
  lease past the next tick after a lost answer, then claims once it expires").
- **MEDIA-9: no processor output is published unverified.** Nothing reaches `originals/`, `files/`,
  `remote/<token>/still` or `remote/<token>/s<attempt>` unless Kopje's walker accepted the stream that is written, and
  every stored fact comes from the walker. _Enforced (main)_ for uploads: the output streams through `avVerifier`, held
  to the duration the container declared, into two multipart uploads whose parts are written and not completed until the
  verifier passes the whole stream; a refusal, an early end or a length that differs from the declared one completes
  neither, and completion (`completeAvUpload`) takes the verifier's facts. The activation probe holds its output to the
  same verifier (`src/mastodon/media-activation.ts`). `test/media-job.test.ts` ("runUpload (P12)"),
  `test/media-probe-run.test.ts` ("the activation probe's outcomes (P4, P5)"). _Enforced (main)_ for remote stills: the
  PNG passes `verifyStill` before Images sees it, the WebP `stillWebpSize` before it is put, and the record takes the
  WebP's bytes and Images' blurhash only (`src/jobs/remote-stills.ts`); `test/remote-stills-round.test.ts` .

### Web Push and polls (PUSH, POLL)

- **PUSH-1: a subscription belongs to its token.** Subscription operations require the `push` scope and select the
  subscription by the authenticated token, never by an id from the request. _Enforced (main):_ the five routes declare
  `{ scope: "push" }` (`src/mastodon/routes.ts`), and every operation selects by the viewer's `tokenHash`
  (`src/domain/push.ts`); `test/push.test.ts` ("PUSH-1: another token, of another user or the same one, cannot read,
  change or delete a subscription", "requires the push scope and a user").
- **PUSH-2: endpoints are outbound sinks.** A push endpoint passes NET-3 at registration and at every send. At
  registration the rules that need no lookup (https, no credentials, no literal IP, no local or single-label name, at
  most 2,048 characters); at every send the delivery sink, which adds the DNS check, refuses redirects and keeps the
  delivery budget, as for an inbox. _Enforced (main):_ `src/mastodon/push.ts`, `sendPush` in `src/jobs/push.ts`;
  `test/push.test.ts` ("NET-3: refuses endpoints that are not public https URLs"), `test/push-send.test.ts` ("PUSH-2:
  the endpoint is an outbound sink at every send").
- **PUSH-3: push reveals no more than notifications.** A push is sent only for a VIS-10 notification the recipient may
  still see when sending. Revoking the token or suspending the account deletes its subscriptions. A push is recorded
  only for a new notification and a subscription whose alert and policy want it. The claim checks again, in its
  transaction, that the notification exists and is shown to its recipient (the notification rule, judged at the time of
  the check: a mute that has begun or expired since counts as it stands, and so does the rule for mentions of a blocked
  or muted account), that the subscription still wants it with a valid token of an unsuspended account, and that it is
  at most 48 hours old; and the same check runs once more after the host check, right before the POST, under the claim's
  lease (so the subscription is the same one). What is sent is read at that last check, never carried from the claim; a
  push that fails either check is dropped unsent. The payload carries only what the notification shows: the sender's
  name and avatar, and the status's content warning or text (at most 140 characters), or the sender's note.
  Subscriptions and their pending pushes cascade from the token, so revocation and suspension, which delete the tokens,
  delete them. _Enforced (main):_ `claimPushes` and `confirmPush` in `src/domain/push.ts`, `sendPush` in
  `src/jobs/push.ts`, `migrations/0002_web_push.sql`; `test/push-send.test.ts` ("PUSH-3: a push reveals no more than the
  notification", "PUSH-3: sends nothing when … while the host check runs", "PUSH-3: applies the mention rule at
  sending", "PUSH-3: judges a mute at the time of sending") , `test/push.test.ts` ("PUSH-3: revoking the token or
  suspending the account deletes its subscriptions").
- **POLL-1: votes are the voter's own.** Only the poll's author changes its definition or results. A vote is attributed
  to the verified voter, names a valid option of that poll, respects expiry and single or multiple choice, and a replay
  counts once. _Enforced (main):_ a local poll is changed only by its author's edit (`editPoll`, through
  `editStatus`'s own-status check) and a remote one only by its author's Create or Update (`storeRemotePoll`, behind
  ID-6's author and origin checks); a local vote is the authenticated viewer's (`vote`), a remote one the signed
  actor's, a Note naming a choice in reply to a local poll (`receiveVote`): open, a choice it has, not the author's
  own, not again (`UNIQUE (poll_id, account_id, choice)` and VoteValidator's rules); counts change only with a vote
  written. `src/domain/polls.ts`, `migrations/0013_polls.sql`; `test/polls.test.ts` ("refuses a vote as Mastodon's
  VoteValidator does"), `test/polls-federation.test.ts` ("counts once, as Mastodon counts it, and is never stored as a
  status", "takes the counts … of an Update(Question) that names no new version, but not new choices").
- **POLL-2: a poll shows no more than its status, and never who voted (VIS).** A poll is read and voted on only by
  whoever may see its status by itself (R3), and a vote needs R27 (`mayVoteSql`: the voter blocks neither the author nor
  its domain); otherwise 404 (403 for a voter who blocks the author, as Mastodon). Only counts and the viewer's own
  votes are shown; `hide_totals` hides each choice's count from everyone until the poll ends, in the API and in the
  Question (no `totalItems`). `poll_votes` is read, besides the policy module, in `polls.ts`, and in `status-rows.ts`
  only for the viewer's own votes of the current generation (`currentVotesSql`, the join `presentPolls` in
  `poll-presenter.ts`, the count and the search fragments share), and through `polls.ts`'s `ownVotedPollsSql` and
  `ownVotedSql`, which a status search reads for the viewer's own votes only, the first returning status ids and the
  second whether a vote exists: the first takes as candidates the polls of the viewer's newest vote rows of every
  generation, the second makes a candidate
  eligible only by a vote of its poll's current generation, the poll not removed (`test-node/policy-boundary.test.ts`,
  R27). A remote vote passes the same rule (Mastodon checks none). _Enforced (main):_ `test/polls.test.ts` ("shows a
  poll only to whoever may see its status", "refuses a voter who blocks the author (R27)", "hides the counts … from
  everyone"), `test/polls-federation.test.ts` ("is refused from an account the author blocks (R27)").
  Public pages: _Enforced (main):_ the status page, the feeds (profile tabs, hashtag page) and the embed show a post's
  poll as the presenter shows it to an anonymous viewer: each choice's share only when every choice's count is shown,
  so none while `hide_totals` holds, and never a vote form. `src/web/view/poll.ts`; `test/web-status-content.test.ts`
  ("holds every choice’s count until a hide_totals poll ends, and then shows them (whole page)").
- **POLL-3: polls cost bounded work (RES).** Presenting reads each poll's row and the viewer's own votes, never the
  votes; the cron ends at most 25 polls and records at most 25 Updates of counts a run, through partial indexes; the
  Update of a local poll's counts is debounced (3 minutes after the first vote since the last one sent, one Update for
  all, superseding any still waiting), never one per vote; a remote poll keeps at most 100 choices of at most 1,000 code
  units (Mastodon's and Misskey's own choices fit whole; a vote in a choice cut to that is refused, as its name would
  match nothing); a status's or account's votes go in bounded batches of a purge, and the votes an edit drops (a new
  generation of the poll) in bounded rounds of the cron. _Enforced (main):_
  `test/policy-bounds.test.ts` ("polls are presented from their counts, not their votes"), `test/polls.test.ts`
  ("ends at most … polls a run", "falls due a while after the first vote", "RES-6: votes go in bounded batches").
- **POLL-4: polls federate as Mastodon's (AP).** A local poll's status is a Question (`oneOf`/`anyOf`, `endTime`,
  `closed` once ended, `votersCount`, each choice's `replies.totalItems`) in its Create, Update and served object; a
  local vote in a remote poll is a Create of a Note (`name`, `inReplyTo`, to the author) to the author alone, through
  the delivery queue; an inbound Question is stored with its poll, an implicit Update refreshes only counts, end and
  voters, and a vote Note is never a status. _Enforced (main):_ `test/polls-federation.test.ts`.

### Resources (RES)

- **RES-1: input is bounded before it is parsed.** Every body, text field and fetched document has a raw cap that
  applies before it is parsed or counted. A post or an edit is admitted only while its activities fit RES-3's
  `DELIVERY_BYTES`; that bounds admission, not every send.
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
    past Rack's 4 MiB and 4,096 fields, and a multipart body at its 4,096th part or 128th file part. _Enforced (main):_
    `src/platform/rails-params.ts`; `test/params.test.ts`, `test/param-shapes.test.ts`. A query that a route reads
    through Hono on its own (`/api/v1/accounts/lookup`, `/api/oembed`, `/api/v1/peers/search`, the public pages,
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
  - Scans by index, with no backtracking pattern: stripping (`src/platform/strip.ts`), a card's CDATA lines
    (`removeCdataJunk`), parameter nesting (`src/platform/rails-params.ts`), data URIs (`src/platform/data-uri.ts`), a
    host's trailing dots (`hostDomain`) and usernames (`USERNAME`, `REMOTE_USERNAME`). _Enforced (main):_
    `src/platform/domain-name.ts`, `src/platform/identity-bounds.ts`; `test/accounts.test.ts`, `test/polls.test.ts`,
    `test/error-pages.test.ts`, `test/link-details.test.ts`, `test/param-shapes.test.ts`,
    `test-node/cutover-convert.test.ts`, `test/host-trailing-dots.test.ts`, `test/username.test.ts`,
    `test/interaction.test.ts`.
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
    (main):_ `test-node/bounded-columns.test.ts` (an architectural aid; the aggregate response tests prove the budgets),
    `test/status-bounds.test.ts`.
  - A local status's `application` shows a name of at most 60 code points and a website that is a well-formed http(s)
    URL within 2,000 bytes holding none of the characters listed in [mastodon-deviations.md](mastodon-deviations.md),
    "Instance and apps", else null; registration refuses the same websites. _Enforced (main):_ `isAppWebsite` in
    `src/platform/stored-bounds.ts`; `test/statuses.test.ts` ("application").
  - Identities are bounded by `src/platform/identity-bounds.ts`, shared by ingestion and the cutover: an actor id past
    2,048 bytes or a status uri past 4,096 is refused, never cut, and reads as `''` in a converted row. _Enforced
    (main):_ `test/status-bounds.test.ts`. Accepted: a hashtag past 256 code units or 1 KiB among a status's first is
    left out, not replaced; `follows.uri` and `blocks.uri` have no stored bound, so a longer imported id is read whole
    to classify it and may name a `Reject` that the 1 MiB body bound then refuses.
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
    `COLLECTION_REACH_ROUND`. `src/domain/collection-jobs.ts`; `test/collections.test.ts`,
    `test/collection-notifications.test.ts`, `test/blocks.test.ts`, `test/tagged-collections.test.ts`.
- **RES-5: retries are bounded, but maintenance is not a failure.** Waiting out maintenance consumes no processing
  retry; real processing errors count against `max_retries`. _Enforced (main):_ `src/jobs/queue.ts`; `test/gate.test.ts`
  ("spool consumer").
  - Deliveries: _Enforced (main):_ a delivery gives up after 15 attempts (`min(30s·2^n, 12h)`) or at once on a permanent
    answer (Mastodon's rule: 4xx but 401, 408 and 429, and 501), judged on the RFC 9421 retry's answer after a
    draft-cavage 400 or 401 (NET-2). A 404, 405 or 410 can move an eligible delivery to the personal inbox on the same
    origin (`personalFallback`, `forwardFallback`). In maintenance nothing is claimed. Given-up rows are listed and
    retried through `/admin/deliveries` and `kopje-admin deliveries`; a superseded activity is never sent again (409
    `superseded`). `src/domain/deliveries.ts`, `src/jobs/deliver.ts`; `test/deliveries.test.ts`,
    `test/delivery-post.test.ts`, `test/delivery-regressions.test.ts`, `test/delivery-verify.test.ts`,
    `test/follow-answers.test.ts`, `test/cli.test.ts`.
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
    (`runJobBatch`, `isolated` in `src/domain/job-attempts.ts`); a batch that throws a recoverable error or stalls is
    rolled back alone and recorded, runs again after 5, 10, 20, 40 and 80 minutes, and parks at the
    `MAX_JOB_ATTEMPTS`th; one that advances makes the job fresh. Maintenance counts no attempt. A parked job fails safe:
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
    without a `VAPID_JWK`; at most `MAX_PUSH_BACKLOG` pushes wait, a notification taking only the room left (RES-4).
    `src/domain/push.ts`, `src/jobs/push.ts`; `test/push-send.test.ts`.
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
    20 keys stored; a request is verified at most twice. `requestBudget` in `src/federation/loader.ts`, `verify` in
    `src/federation/inbound.ts`; `test/loader.test.ts`, `test/remote-actor-view.test.ts`,
    `test/inbox-key-forms.test.ts`.
  - Collection syncs: _Enforced (main):_ each round runs one sync within its own budget, at most
    `COLLECTION_SYNCS_PER_ROUND` a call; each part fits one budget with a redirect or retry on each document, the
    network part's documents within `NETWORK_CAPS`. One generation makes at most 632 requests, and each stored source
    document leads to at most 2 generations, 1,264 requests and 40 pins, since a stored destination of a move chains no
    further. `src/federation/collections.ts`, `src/domain/remote-collections.ts`; `test/remote-collections.test.ts`.
  - Accepted: a document needing both a redirect and the RFC 9421 retry can spend a round before its part is read, the
    part retried until `MAX_SYNC_ATTEMPTS`; no policy limits how often an actor's document is stored, but pending work
    coalesces per actor. A move's destination is read once a read claim, as the instance actor (DATA-7), with no
    redirect.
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
    targets and deletes the receipts a batch at a time. An unboost of an original whose removal runs is refused (ID-7).
    _Enforced (main):_ `removeReblog` in `src/domain/statuses.ts`; `test/unboost.test.ts`.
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
    from workerd's and KJ's source, the idle measurement and the heap model. `bench:held-output` measured production's
    unexposed accounting (64 MiB held undetected, a reset near 208 MiB). A reading client is closed after its lifetime
    allowance ([mastodon-deviations.md](mastodon-deviations.md), "Streaming output").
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
    `test/sql-cursor-calibration.test.ts`); rewritten statements match the previous runtime's rows and work
    (`test/main-runtime/policy.witness.test.ts`, `test-node/shown-walk-work.test.ts`).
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
    10,000 of the viewer's follows; suggestions judge at most 10,000 candidates. `test/instance-reads.test.ts`,
    `test/tag-history-bounds.test.ts`, `test/tags.test.ts`, `test/account-reads.test.ts`,
    `test/suggestions-bounds.test.ts`.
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
    proven prefix (`provenPrefix`) or its first group alone. Measured on a deployed instance: about 0.3 s to 1.1 s of
    Store CPU for a page at the budget.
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
  - The caps are the largest of 20,000, 50,000, 100,000 and 200,000 for which both calls on the all-caps witness run
    within 1,000 ms together (`test/bench/annual-report.bench.ts`); the rows-read ceiling is the enforced bound, the
    times are measurements. Accepted: during the campaign an account without a report pays these reads on each `state`
    call, where Mastodon's are two `EXISTS` queries.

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
it at least the 4,096 bytes a change may not cross without a review. Every shape stays within 89% of an answer of 8 MiB
with filter results included, measured and conservative alike, and so within `STATUS_ANSWER_BYTES`, 93.2% of 8 MiB: 89%
of 8 MiB is 95.5% of it, and the largest shape, the conversation's conservative JSON, 94.65%. So an answer that admits
whole items always fits its first. Through the real Store RPC, each maximal answer returns within `ANSWER_BYTES` (8
MiB), well under the 32 MiB RPC limit (`test/answer-budgets.test.ts`, `test/rpc-budgets.test.ts`).

A Note shows what the Status entity shows, through the same projections (`statusFacts` in `src/domain/activities.ts`). A
local status addresses at most `MAX_LOCAL_ADDRESSED` accounts, which the cutover's conversion refuses past
(`src/platform/identity-bounds.ts`). What the author writes is sent within `DELIVERY_BYTES` (983,040:
`INBOX_BODY_LIMIT`, the 1 MiB that Kopje's and Mastodon's inboxes accept, less 64 KiB): a post, schedule or content edit
whose Create, QuoteRequest or Update would pass it for a copy to an addressee within `ACTOR_URI_LIMIT` is refused with
the text-length error, writing nothing (`deliveredBytes` in `src/domain/deliveries.ts`; `test/delivery-bound.test.ts`).
A converted or imported row is not refused: with every part at its bound, its Create is 76% of `OUTBOX_BYTES`.

- What the author does not start (a scheduled publication, a quote policy change, the Updates of a poll, stamp,
  converted row or grown mentions) is delivered best effort past the bound and logged
  (`kopje.delivery.oversized_activity`). After an inbox's 413 the copy is sent with its Note by id only when smaller
  (`bodyFor`; `test/delivery-reference.test.ts`).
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
- An item is measured without building its JSON (`jsonBytes` in `src/domain/answer-budget.ts`), and a stream payload
  without encoding it twice (`encodedTwiceBytes`).

Chunks. `statusStream` (`src/domain/status-presenter.ts`) reads an answer's statuses in chunks, each presented only when
admission reaches it. A chunk is planned by R, an upper bound on one status's row heap under the model, computed in SQL
(`statusRowBoundSql` in `src/domain/status-rows.ts`) from the column maps every hydrate query uses
(`src/db/columns.ts`), so it cannot drift from what is read. A chunk holds statuses while their R sums to its target:
`PAGE_CHUNKS` for pages, contexts, search and lookups, `LARGE_ITEM_CHUNKS` for grouped notifications and admin reports.

- A chunk of several is read through a `RowMeter` (`src/db/sql.ts`) capped at the target, so only a term R misses passes
  it; the chunk is then dropped, `kopje.presenter.row-cap-exceeded` logged and its statuses read one at a time.
- The meter bounds the rows a chunk's queries return, past the cap by at most the row that passed it (at most 1.20 MB,
  measured: a poll of 100 choices of 1,000 escaped characters); it does not bound SQLite's caches and scratch or garbage
  awaiting collection. No hydrate query sorts a chunk's payload. `test/status-rows.test.ts`.
- R never understates the meter's count; it overstates non-ASCII text (up to three times for CJK) and so plans such
  chunks smaller. The packing workload and timings are in `test/status-rows.test.ts`.

| Page                                                                    | Chunks of 2          | Planned             | One chunk          |
| ----------------------------------------------------------------------- | -------------------- | ------------------- | ------------------ |
| Ordinary: short posts with a hashtag and a mention, every other a quote | 220 queries, 9.1 ms  | 12 queries, 6.8 ms  | 11 queries, 5.6 ms |
| Realistic: 5,000 Japanese characters, a poll of 4, 4 described media    | 200 queries, 11.3 ms | 41 queries, 10.1 ms | 10 queries, 8.6 ms |

Peaks, as `test/status-bounds.test.ts` computes them per column: an item's rows are the most heap any fill gives each
column, with 25% headroom; the largest single row sums each column's largest value the same way (1.20 MB, the escaped
poll row, which is at least RowMeter's count); the rejected item is three times the item's conservative JSON; the
admitted answer three times its budget, `STATUS_ANSWER_BYTES` for each answer below (23.45 MB). The test asserts the
timelines' peaks within half of the Store isolate's 128 MB with at least 4,096 bytes to spare, and the groups' and
reports' within the whole; `HEAP_PEAKS` in `test/presented-maxima.ts` holds them exactly, and
`test-node/presented-maxima.test.ts` compares the tables below with it.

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
  `USER_KEK` in the legacy format. They are unwrapped per call in the Worker, only to sign and for the health key check,
  are never cached, and never appear in responses or logs. The Store hands them over wrapped only, `inboxGate`, a
  `receiveActivity` need and `resolutionGate` included (their fetch preparation), and the Worker unwraps such a key on
  the request's first fetch, or never. _Enforced (main):_ `src/security/key-wrap.ts`, `src/security/keyring.ts`;
  `test/keyring.test.ts`, `test/health-keys.test.ts`.
- **DATA-2: VAPID keys are never regenerated implicitly.** `VAPID_JWK` is a secret that Kopje only reads; an invalid
  value, one without its private scalar included, is a misconfiguration, and without one Web Push is unavailable
  rather than keyed anew. _Enforced (main):_ `src/platform/vapid.ts`, `src/platform/config.ts`, `src/mastodon/push.ts`;
  `test/instance.test.ts` ("refuses an invalid VAPID_JWK as misconfiguration"), `test/push.test.ts` ("DATA-2: without a
  VAPID_JWK, push is unavailable and no key is made", "refuses a VAPID_JWK without its private key as
  misconfiguration (DATA-2)").
- **DATA-3: dumps are exact and verified.** A dump keeps exact bytes and storage classes. Import accepts only exact
  template statements with bound literals, into an empty Store with the same schema, and verification recomputes the
  digests from the imported rows. Of `kopje_state` it restores only the names the dump declares, which must be among
  the Store's (`last_local_id`, `profile_updates`); of `sqlite_sequence`, only counters of the tables the schema
  declares AUTOINCREMENT (RES-6; `test/import-bounds.test.ts`). _Enforced (main):_ `src/platform/store-dump.ts`,
  `src/platform/store-import.ts`, `docs/dump-format.md`; `test/dump-import.test.ts`, `test/ops-regressions.test.ts`,
  `test/dump-format.test.ts`. Media tombstones (`media_orphans`) are left out of dumps (`src/platform/dump-catalog.ts`):
  they name R2 objects to delete, which a restored Store must not act on. So are card images (`card_images`): they
  have no original to restore from, so a restored Store shows its cards without images (`status_cards` keeps the
  links, which name no row) and fetches an image again for a new record (`test/card-image-dump.test.ts` ("are left out
  with their tombstones, the links kept, and the cards shown without them")). So is the Store record of video and audio
  processing (`media_processing`, `media_av_slots`; #1828): a job, a staging or a slot names a container and an input
  of the Store it was made on, so an imported Store starts with none (`test/media-processing.test.ts` ("the dump
  (DATA-3)")). A custom thumbnail's link (`media_attachments.thumbnail_of`, #1828 PR6) is dumped with its row, unlike
  `media_processing`, and an import checks every current link once every row is in (`ThumbnailLinkCheck` in
  `src/platform/store-import.ts`: the parent exists, of the same account, local, video or audio; refused
  `thumbnail-link-invalid`), a replaced one being allowed to name a parent the sweep removed
  (`test/dump-import.test.ts` ("thumbnails (0123_media_thumbnails)")). So is the remote media cache
  (`remote_media`, `remote_media_objects`, `remote_media_usage`, `remote_media_stills`; MEDIA-7): a restored or
  imported Store starts it empty, presents the remote URLs, fills it again from the backfill, and its orphan sweep
  deletes the files under `remote/` it does not know (`test-node/schema-coverage.test.ts`,
  `test/remote-media-stills.test.ts` ("leaves out the stills, the lease and the stills counter")).
  The instance activity's tables are dumped and restored as stored, held to the CHECKs of `0072_activity_tracking`,
  and a restore counts nothing (`test/instance-activity.test.ts` ("round-trip as stored…")); its kept answer is not
  dumped.
  Each import call's work is bounded by what it
  writes, not by the bytes it receives, so a large instance imports within the Durable Object's CPU limit: a chunk by
  statements and bytes, and links, which rewrite whole rows, are staged and applied in verify steps bounded by the
  bytes they rewrite, as is a reset's unlinking (`docs/dump-format.md`, "Bounded work"); `test/dump-import.test.ts`
  ("import work per call"), `test/ops-reset-bound.test.ts`, `test/dump-format.test.ts`.
- **DATA-4: backups leave Cloudflare only encrypted.** Dump chunks, R2 originals, media indexes and manifests are
  age-encrypted (typage, `age-encryption`) to the run's pinned recipients before upload; the identity never reaches
  Cloudflare. A media copy counts only for the bucket and recipients it was made under, so a key change re-encrypts
  everything. _Enforced (main):_ `src/jobs/backup.ts`, `src/platform/backup-crypto.ts`; `test/backup.test.ts` ("writes
  the dump, the originals the dump references", "abandons a run whose recipients changed") .
- **DATA-5: logs carry no secrets or content.** Log entries are structured events. They never include request bodies,
  post content, tokens, keys, Access assertions or URLs with credentials. A log entry never includes text that a request
  supplied: errors are logged by class, standard error name and known Store reason, and requests by standard method
  (else `OTHER`), route template and status. Diagnostic
  detail produced inside the Store from no request input is allowed, such as the raw SQLite or migration error in
  `kopje.store.upgrade.failed`, which reaches only logs and the admin health report, and the migration and table names
  `kopje.store.upgrade.step` and `kopje.store.upgrade.failed` take from the Store's own schema. Tests inject marker
  values into errors and assert they are absent. _Enforced (main):_ `errorFields` in
  `src/platform/error-message.ts`, used by `app.onError` (`src/app/app.ts`), the admin API's error handler, the queue
  and spool handlers, the snapshot saver and the Store kernel and admin; `test/log-redaction.test.ts`;
  the log-events lint rule (`packages/kopje/lint/log-events.js`, a syntactic check of every log call's shape and
  fields). Access failures log only jose's error code, and the CLI never prints secrets (`test/cli.test.ts`).
  `kopje.stream.output_closed`, `kopje.stream.output_near` and `kopje.stream.output_refused` carry the scope and counts
  only (frames, charges, caps, listed, closing and unknown sockets), never an account, a token or a stream
  (`test/streaming/output.test.ts` ("logs the scope and counts only")). A forward
  that is not recorded logs `kopje.inbox.forward_skipped` with its reason and size, and one past its owners' or quotes'
  cap `kopje.inbox.forward_capped` with the caps it passed, and a job bound that is no list of forwards
  `kopje.inbox.forward_bound_invalid` with its size (the intents it names are left staging, as RES-6 says), never
  the body or an identity. A job's failed or stalled batch logs `kopje.jobs.item.failed` and its parking
  `kopje.jobs.item.parked` with the family, the outcome, the count and the error's class only, never the job's key (an
  actor's URI, a status id, an activity id, a stamp, an account or a group key) or the error's message, and an unlock
  acceptance's failed authorization logs `kopje.jobs.step.failed` with its family and the error's class only
  (`test/inbound-job-isolation.test.ts` ("parks a permanently failing first job"), `test/family-job-isolation.test.ts`
  ("parks a permanently failing first item"), `test/unlock-accepts.test.ts` ("passes over its request")). Platform
  telemetry, which Kopje does not write, is not covered by the rule above and is not assumed to be free of secrets. The
  shipped `observability` block keeps Kopje's events for 7 days, readable by every member and API token
  with Workers Observability access on the account. It turns the platform's invocation logs off: they record request
  headers verbatim except a few the platform masks (`Authorization` is masked), so a streaming subprotocol token
  (VIS-26) would be stored, as would request paths such as `/media/<token>/<file>`. It leaves traces off: spans would
  record SQL text, R2 keys, push endpoints and outbound URLs. On an instance using the shipped block, either exists
  only if it opts in, under the conditions of the Accepted risks below (docs/observability.md); an instance whose config
  predates the block stores invocation logs until it applies the block (CHANGELOG.md, Instance changes). It sets
  `redact_query_string`, which removes incoming request query strings from stored invocation logs (observed on a
  deployment; for traces it is not verified, docs/observability.md). Kopje's own events are kept to the rule above by
  the tests it cites, on the paths they cover, not by construction. _Enforced (main):_ `wrangler.jsonc`,
  `/deploy/wrangler.jsonc`; `test-node/wrangler-configs.test.ts` ("pins the observability block", "leaves
  observability out of the maintenance worker config").
  The media processor's runner, probes and rounds log codes, stages and times, never a container's or R2's response
  body, and record a failure by its cause only: `test/media-job.test.ts` ("keeps a container's or R2's body out of the
  log and the recorded failure (DATA-5)").
- **DATA-6: ids stay strings end to end.** Ids never pass through JS numbers. INTEGER edge and notification ids are read
  with `CAST(id AS TEXT)` and compared with `CAST(? AS INTEGER)`. 18-digit TEXT status ids compare as TEXT; a shorter
  client cursor is zero-padded first. _Enforced (main)_ for edges: `listFollows` in `src/domain/accounts.ts`;
  `test/accounts.test.ts` ("edge ids beyond 2^53", "keeps 18-digit ids exact"). _Enforced (main)_
  for status cursors: `statusCursor` in `src/domain/windows.ts` (_Gap: untested_). _Enforced (main)_ for
  forwards: their intent ids are TEXT in the job's `bound` (`{"forwards": [...]}`) and sought with
  `CAST(? AS INTEGER)`, beside an intent with the largest id there is, and their references are 18-digit TEXT status
  ids (`recordForwards` in `src/domain/inbox.ts`; `test/forward-delete.test.ts` ("plans no scan of a large table",
  "keeps the ids as TEXT from the envelope through both readers")). _Enforced (main)_ for the Store's other INTEGER
  ids, fences and epochs: the moderation log's ids and the report fence (`logAction` in `src/domain/moderation-log.ts`,
  `actionBound` and `resolveSuspensionReports` in `src/domain/reports.ts`), credential epochs
  (`src/domain/suspension.ts`, `consumeCode` in `src/domain/oauth.ts`), push subscription ids (the tokens round,
  `completePush` in `src/domain/push.ts`), the inserted notification's id passed to push selection, the doorbell's
  marks (`outboundSince` in `src/domain/deliveries.ts`), a new conversation's id and streaming sequence, instance
  domain block ids, favourite and Like ids (`src/domain/inbox.ts`), the streaming journal's ids, the fan-out's position,
  a conversation event's ceiling and the sockets' change sequences (`src/domain/streaming.ts`, `src/stream-hub.ts`,
  ordered in the Worker by `compareIntegers`), remote media slot ids (`src/domain/remote-media.ts`: a due slot past the
  objects' bound of 2^53 - 1 is dropped by the claim), poll generations (`src/domain/polls.ts`), remote collection
  generations (`src/domain/remote-collections.ts`) and account invitation rowids. A requested INTEGER key past 2^63 - 1
  names no row (`isIntegerKey` in `src/domain/ids.ts`), and an increment past it, of a credential epoch by a suspension,
  of a conversation streaming mark by a conversation write, of a poll's generation by its reset or of a collection
  sync's by a request, throws and rolls back (`requireExactIncrement`); the trigger `conversation_statuses_removed`,
  which moves the mark in SQL when a conversation's last status goes, refuses the same increment with the same message
  and rolls the delete back (migration `0090_exact_conversation_seq`); `test/integer-ids.test.ts`,
  `test/streaming/integer-ids.test.ts`, `test/migrations.test.ts` ("0090_exact_conversation_seq") and
  `test/inbox-reactions.test.ts` ("DATA-6: favourite and Like ids past 2^53"). _Gap_: the push entity's `id` and a push
  payload's `notification_id` are JSON numbers, as Mastodon serialises them (`StoredSubscription` and `PushContent` in
  `src/domain/push.ts`), so an id past 2^53 is shown rounded there; the Store's own reads of these ids stay exact.
- **DATA-7: the instance key signs only recipient-neutral fetches and the instance actor's own activities.** Fetches
  without a specific recipient are signed by the instance actor; fetches for a personal inbox by the recipient's key;
  fetches on a remote account's behalf (a sync of its featured, featuredTags, following, followers and outbox
  collections in the background job rounds, and the pinned status an `Add` names) by the key of a local account that
  follows it, else by the instance actor, never by a personal inbox's recipient: Mastodon's `local_follower` for the
  featured and pin fetches (the following, followers and outbox fetches differ:
  [mastodon-deviations.md](mastodon-deviations.md), Accounts). The follower is named by its account id and the remote
  account's, and its key is chosen only while it is available and still follows the remote account, which is checked
  again then; otherwise the instance actor signs (`localFollower` in `src/domain/follower-signer.ts`,
  `fetchSignerOf` in `src/domain/actors.ts`, the one home of this rule, read by `fetchSigner` and by the fetch
  preparation of `inboxGate`, of a `receiveActivity` need, of `resolutionGate` (a search resolution, the instance
  actor), of `postMentionGate` and `editMentionGate` (a post's or an edit's mention resolution, the instance actor) and
  of `reservePollRefresh`; `src/federation/collections.ts`, `receiveInbound` in `src/federation/inbound.ts`). The move
  part of that sync
  fetches another account, the destination a stored document's `movedTo` names, for no recipient: the instance actor
  signs it and the WebFinger requests that confirm its handle go unsigned, while the source's collections keep the
  follower's key (`readMoved` in `src/federation/collections.ts`; `test/collection-move-fetch.test.ts`). A replies
  walk's fetches (its statuses, their collections and pages, and their authors) have no recipient: the instance actor
  signs them, as
  Mastodon's representative signs them, but for the WebFinger lookup that confirms an author's handle, unsigned as every
  WebFinger request (`JsonLdHelper#fetch_resource_without_id_validation`; `src/federation/replies.ts`;
  `test/reply-walk-rounds.test.ts` ("signed by the instance actor")).
  A signed-in read of a remote poll refreshes it from its post's document, fetched as the instance actor for a public
  or unlisted post, which then tells its server nothing about who read it, and by the reader's key for a private,
  direct or limited one, which its server reaches only with the reader's access; a fetch refused by the remote or by
  the domain policy is not sent again by the other signer (`reservePollRefresh` in `src/domain/polls.ts`, whose answer
  prepares the fetch; [mastodon-deviations.md](mastodon-deviations.md), "Polls").
  A signer is judged when it is chosen: a suspension or unfollow committed after the Store answer that chose it costs
  at most that request's fetches, and the next Store round refuses what they bring (`test/quote-requests.test.ts`);
  activities by their author's key. The instance key never signs an activity attributed to a user: the one activity it
  signs is a forwarded report's `Flag`, whose actor is the instance actor (Mastodon's `Account.representative`).
  _Enforced (main)_ for fetches: `src/federation/federation.ts`; `test/signed-fetch.test.ts` ("signed fetches", "the
  signer of a fetch"), `test/remote-collections.test.ts`,
  `test/poll-refresh.test.ts` ("signs a public or unlisted post's fetch as the instance actor, another's as the
  reader", "a refused fetch answers the stored poll and waits a minute").
  Activities: _Enforced (main):_ a delivery is signed with the key of its lane's account, its RFC 9421 retry included,
  unwrapped once per round (`src/jobs/deliver.ts`); `test/delivery-post.test.ts` ("signs the activity with its author
  key", "confirms the row again right before the retry and sends the body it returns, signed by the author").
  _Enforced (main):_ an intent recorded with `signedBy: 'instance'` (only `flagActivity` in `src/domain/activities.ts`
  makes one, with the
  instance actor as its actor) is signed with the instance key, which the delivery round loads through
  `instanceActorKey` (`src/federation/federation.ts`, the race-safe initialization signed fetches and `/actor` use),
  creating it if nothing has yet (`deliveryRound` in `src/jobs/deliver.ts`); `test/reports.test.ts` ("posts the Flag
  signed with the instance actor’s key", "creates the instance actor’s key when no fetch has yet").
- **DATA-9: backup credentials stay out of the Store, logs and reports, and are scoped.** The S3 key is a Worker
  secret, read apart from the main config so a bad backup setting stops only the backup. Config issues name the
  variable, never its value. Failures are recorded and logged as fixed reason codes (`s3-<op>-<status|timeout>`,
  Store refusal codes), never an error message, a response body, a URL or a signature. The Store keeps only keys,
  upload ids, fingerprints, sizes and digests. The documented policy grants put under the prefix, delete and abort only
  under `backups/` (never `media/`), and prefix-conditioned listing; multipart listing, which cannot be
  prefix-conditioned, is optional (`docs/backup.md`). _Enforced (main):_
  `src/platform/backup-config.ts`, `src/platform/s3.ts`, `failureReason` in `src/jobs/backup.ts`;
  `test/backup.test.ts` ("never logs, saves or reports a secret", "refuses invalid settings without naming their
  values"). The S3 test double verifies every SigV4 signature with an independent implementation checked against AWS's
  published examples ("SigV4 (independent vectors)", "a wrong signing region is refused").
- **DATA-10: a backup is complete only with its manifest, and restore checks the whole restore set.** The manifest is
  written last. It carries the size and SHA-256 (before and after encryption) of the dump and of the run's media index,
  with the schema and Kopje versions. The index is complete, not incremental: it lists every original the dump
  references, with its object and digests, or why it is missing (`pending`, `absent`). The membership is replaced in
  the Store transaction that completes the dump, while its freeze still holds, so it is exactly the dump's, also after
  a restarted dump. Retention can therefore delete
  older backups without losing the integrity evidence for originals they copied. The Store keeps the cumulative index
  (`backup_media`, one row per original, pruned to what the last success needs), so the job never reads objects back.
  The SHA-256 of the encrypted manifest is recorded outside the bucket (Store state, health, Workers Logs), because
  age encryption to a public key gives no authenticity. Restore authenticates before it uses anything
  (`docs/backup.md`): the manifest against the recorded digest, then the dump and the index against the manifest with
  `kopje-admin backup-verify` (index-only before any media is downloaded). `backup-verify` stops at the first mismatch
  and rejects any index entry whose source is not exactly `originals/<18-digit id>` or whose object is not under its
  run's `media/` prefix. The runbook builds local paths only from validated ids, in a new directory. It reports
  incomplete media coverage with exit code 3. The import re-checks the dump's own trailer. _Enforced (main):_
  `src/jobs/backup.ts`, `src/platform/backup-state.ts`, `verifyBackup` in `cli/lib/commands.js`; `test/backup.test.ts`
  ("verifies the whole restore set after retention removed the backup that copied an original", "reports incomplete
  media coverage", "verifies the index alone before any media is downloaded", "rejects index entries that name anything
  but originals/<id>", "a restarted dump replaces the membership", "round-trips"). Gap: comparing `manifestSha256` is a
  manual step of the restore runbook (DATA-8).
- **DATA-8: a restore has selected authority.** Restore uses a manifest the operator selected by digest, checks schema
  version, domain and every referenced component before use, and before leaving maintenance invalidates OAuth grants
  restored from the checkpoint and reconciles suspension and admin state. _Planned (restore):_ a restore is the
  runbook in `docs/backup.md`: the operator compares the manifest's digest by hand (DATA-10), and the import requires an
  empty Store of the same schema (DATA-3). Nothing yet invalidates the OAuth grants a restored dump brings back or
  reconciles suspension and admin state before publication.
- **DATA-11: the conversion runs on the operator's machine and never writes the source.** `kopje-admin convert` and
  `verify-conversion` read export files only and make no network request; bridging the legacy schema runs the canonical
  migrations on a local copy, never on the legacy D1. Nothing from the export runs as written: a strict grammar accepts
  only validated `CREATE TABLE` (never `AS SELECT`; its default, check and generated expressions must equal the
  canonical ones before it runs, in an empty scratch database; bookkeeping tables never get the export's DDL),
  `INSERT ... VALUES` of literal values, decoded within nesting and size bounds and bound, and D1's
  `DELETE FROM sqlite_sequence` reset, exactly so, once, before that table's rows, which runs nowhere; any other
  statement, `INSERT ... SELECT` or function in `VALUES` stops with a fixed code. Columns are compared by name; the only
  variance accepted is a column nullable in the export where the canonical one is `NOT NULL`, and then a `NULL` in it
  stops the load (`null-in-not-null-column`); rows always go into the canonical schema by column name.
  Outputs are created exclusively under temporary names with mode 0600 and published with `link(2)`, so no existing
  file or symbolic link is followed or reused. _Enforced (main):_
  `cli/lib/cutover/sql-script.js`, `cli/lib/cutover/legacy-load.js`, `cli/lib/cutover/run.js`;
  `test-node/cutover-safety.test.ts` ("the export grammar", "outputs"), `test-node/cutover-load.test.ts`.
- **DATA-12: a conversion is verified independently, record by record.** The expected records come from the legacy data
  by a code path that shares no mapping with the converter (`verify-expect.js`), with audiences from the addressing
  captured before the bridge; the actual records come from a Kopje dump, the converted one or one taken from the Store
  after the import (`verify-actual.js`). Records are compared as exact values keyed by AP URIs: content, source, raw,
  edits, attachments, profiles, keys, recipients per status, reply links, remote proxy aliases, the notification
  counter, relationships with their preferences, list policies, settings and client scopes. Missing content, content
  rewritten to the same length, a dropped relationship, a removed or added recipient, a widened visibility, a dropped
  reply link and any count difference FAIL, as does HTML cut by the sanitizer unless accepted. The sanitizer the two
  sides share is pinned by a hand-written expectation. _Enforced (main):_ `test-node/cutover-convert.test.ts` ("the
  check fails on damage") , `test-node/cutover-safety.test.ts` ("HTML is never cut silently"),
  `test/cutover-import.test.ts` .
- **DATA-13: conversion reports carry aggregates only, on failure too.** What the commands print and the manifest holds
  are counts, fixed codes and messages, SHA-256 digests and table checksums; never rows, keys, emails, URIs, the domain
  (only its digest) or KEK values, which the CLI also redacts. An untrusted name (a table, an object type) appears only
  as a digest prefix, and a parser or database error only as its class. _Enforced (main):_
  `test-node/cutover-safety.test.ts` ("failure reports carry codes, counts and digests only") ,
  `test-node/cutover-convert.test.ts` ("runs from the real CLI under Node").
- **DATA-16: cutover fingerprints and preflight reports are aggregate or configuration only.** A fingerprint holds,
  per table of an export, the row count and a SHA-256 over its rows' hashes, plus the notification counter;
  `fingerprint compare` prints table names, counts and the changed tables. `cutover-preflight` prints binding names,
  resource identifiers, variable names and types and the writers it sees, never a secret value (the API does not return
  them, and a value in the file is not read) and no instance data but the public `DOMAIN`. `maintenance-worker` reports
  counts, KEK candidate names and digests. _Enforced (main):_ `cli/lib/cutover/fingerprint.js`,
  `cli/lib/cutover/preflight.js`, `cli/lib/cutover/maintenance.js`; `test-node/cutover-fingerprint.test.ts` ("holds
  table names, counts and digests only (DATA-16)", "through the real CLI"), `test-node/cutover-maintenance.test.ts`
  ("reports aggregates", "finds the resources from the bindings").
- **DATA-17: the move out of Cloudflare Images keeps its token and the originals private.** `kopje-admin
  images-export` reads the Images API token from the environment only (`CF_IMAGES_TOKEN`; the CLI takes no token
  argument), sends it only to the Images API and never with a redirect, adds it to the CLI's redaction list, and
  writes it to no file; what it prints is counts. The originals it downloads, and the copies `convert --images` writes
  for R2, may carry EXIF and location data: they are created with mode 0600 like the dump, go only to
  `originals/<media id>` in R2, which no route serves (MEDIA-2), and are served only through Kopje's re-encoding
  (MEDIA-3). Each is checked by its signature against the upload path's types and limits before it is recorded, and
  against its SHA-256 before it is copied. Each media row the converter makes has a file token of its own,
  HMAC-SHA256 under a per-image secret that only `images.json` holds, so a token cannot be derived from the public
  URIs and image ids, and the per-row sweep never deletes the files of another row showing the same image. _Enforced
  (main):_ `cli/lib/cutover/images-export.js`, `cli/lib/main.js`; `test-node/cutover-images.test.ts` ("uses the Images
  API with the token when given an account id", "runs from the CLI with the token from the environment only, and never
  prints it", "marks a 404, a wrong type, an oversized file and too many pixels missing"),
  `test/cutover-images-lifecycle.test.ts`.
- **DATA-14: legacy keys are carried over as bytes, under one KEK.** Wrapped private keys, salts and public keys move
  unchanged (DATA-1; no re-wrapping, the owner's decision). The converter stops unless one KEK candidate (empty,
  `userKEK`, `USER_KEY`) unwraps every local key and verifies against its public key, reports which candidate by name,
  and flags an empty KEK. _Enforced (main):_ `cli/lib/cutover/kek.js`;
  `test-node/cutover-convert.test.ts` ("checks that one KEK candidate unwraps every key", "keeps wrapped keys byte for
  byte"). `USER_KEK` starts as the KEK the converter named. After publication the operator moves the keys to a new KEK
  with `kopje-admin keys rewrap` (docs/setup.md, "Rotating the KEK"): the same key pairs, nothing announced to other
  servers. Each key that `USER_KEK_PREVIOUS` (unset: the empty KEK) unwraps and that verifies against its stored public
  key is wrapped again in the Worker under `USER_KEK` with a fresh salt, checked again, and written by the Store only
  over the exact bytes that were read; a key already under `USER_KEK` is left alone, so a rerun is a no-op, and any
  other key is reported by owner with a fixed reason and left unchanged. The Store reads bounded pages and checks the
  Access admin where it writes; the response carries counts, owners and reason codes only (DATA-1, DATA-5). It
  refuses an empty `USER_KEK` and one equal to the previous KEK. There is no fallback in the keyring, so keys under the
  previous KEK cannot sign until the rewrap has run (deliveries retry; the procedure holds them with
  `MAINTENANCE=readonly`). _Enforced (main):_ `src/app/key-rewrap.ts`, `src/domain/actors.ts`
  (`listRewrapKeys`, `rewrapLocalKey`), `cli/lib/main.js`; `test/key-rewrap.test.ts`. Backups, dumps and
  cutover exports made before the rewrap still hold the keys under the previous KEK; the operator deletes them or
  accepts that (accepted risk below). A rewrap keeps the key pairs, so a signed `Delete` recorded but not yet
  delivered (VIS-3, VIS-28) still verifies after it, and in a Store restored from a dump, which carries the pairs too.
  Kopje has no key-pair rotation; one that is added must drop or sign again the signed `Delete`s still to be sent,
  which receivers relaying them would otherwise refuse under the new key. Until the rewrap has run, a DELETE of a
  public or unlisted status by an account whose key is under the previous KEK answers 503 (the procedure's
  `MAINTENANCE=readonly` refuses it first).
- **DATA-15: the cutover never widens an audience.** A converted status is visible to exactly whom legacy Wildebeest let
  read it (its `isVisible`), from the object's own `to`/`cc` and its stored author's followers collection as exported,
  never from values a bridge migration filled in or rewrote (0002 and 0016 for outbox addressing, 0021 for the author).
  Addresses follow legacy's `getApId`, the author's followers value is compared as legacy spells it (stopping where a
  normalized comparison would decide otherwise), and an address legacy could not read stops the conversion. A direct
  status's recipients are exactly the known accounts in its `to`; a followers-only status gets no recipient rows, so
  only an accepted follow, checked when it is read, grants access, as in legacy; a Mention tag or `cc` entry outside
  these sets is no recipient (counted, kept in `raw`). A non-public status whose author a bridge migration changed,
  conflicting outbox addressing, and a boost with no exported audience stop the conversion instead of being guessed.
  Legacy `/ap/o/<uuid>` aliases answer only for what VIS-4 serves: a remote proxy moves to a public original, an image
  shows with a servable status. _Enforced (main):_ `cli/lib/cutover/convert.js`, `getLegacyObject` in
  `src/domain/activities.ts`, `src/federation/routes.ts`; `test-node/cutover-audience.test.ts` ("the audience never
  widens", "legacy address semantics (getApId), pinned by hand"), `test-node/cutover-convert.test.ts` ,
  `test/cutover-import.test.ts` ("lets a follow, checked when read, decide who reads a migrated followers-only status",
  "keeps legacy /ap/o aliases without showing more than their status").

### Operations (OPS)

- **OPS-1: an accepted inbox request is never lost.** An inbox answers 202 only after the Store commits or the Queue
  accepts the spooled request; otherwise it answers an explicit failure (413 over the cap, 503 when it cannot spool).
  Maintenance is the maximum of the env flag and the Store flag: `readonly` admits reads and sessions and refuses other
  writes with 503; `full` also refuses reads and sessions, except always-served routes. A body that is not
  ActivityStreams (415) and a personal inbox of no local account (404) are refused before anything is spooled. A
  request the Store cannot judge (its one read before verification fails as maintenance or transiently) is spooled,
  to be judged on replay.
  _Enforced (main):_
  `src/app/app.ts`, `src/app/gate.ts`, `src/federation/spool.ts`, `processInbox` in `src/federation/inbox.ts`;
  `test/gate.test.ts` ("maintenance gate", "inbox gate"). A PITR
  restore requires env `MAINTENANCE=full`: _Enforced (main)_ (`test/admin.test.ts` ("restores
  only under MAINTENANCE=full")). Replay that verifies the signature against the spool time and judges an author
  proof's `expires` against it: _Enforced (main):_ `src/jobs/queue.ts`, `src/federation/inbound.ts`;
  `test/inbox.test.ts` ("OPS-1", "judges an author's own proof's expires against the spool time"),
  `test/gate.test.ts` ("refuses a personal inbox of nobody"). A replay reads the actor's revision when it
  is replayed (ID-1): an `Update(Person)` whose document another store superseded answers 503, having written nothing,
  and the replay takes the Queue's ordinary retry, within its retry budget (`test/inbox-actor-revision.test.ts`).
- **OPS-2: no upgrade step runs under a dump freeze or an import, and no dump starts while upgrade steps run.**
  Migrations and checks wait while either exists, and a deferral counts no attempt. The freeze also stops session
  writes and alarm work. `dumpStart` refuses every dump while the marker exists with no hold and the schema not
  diverged (`upgrade-in-progress`). _Enforced (main):_ `src/platform/store-kernel.ts`, `src/platform/store-flags.ts`,
  `dumpStart` in `src/platform/store-admin.ts`; `test/dump-import.test.ts`, `test/ops-authority.test.ts` ("upgrades
  during an import"), `test/upgrade-steps.test.ts` ("runs no step and counts nothing while a dump holds its lease",
  "refuses a dump while steps run").
- **OPS-3: an unknown outcome is reconciled, not assumed.** A migration failure re-reads durable bookkeeping. An
  upgrade step lost with its invocation is run again from the ledger and the marker, which it writes in one
  transaction; a failed step holds whether or not its writes committed, and an outcome that cannot be read is retried.
  Other operations that a client may retry after a lost response carry a stable idempotency key. _Enforced (main)_ for
  migrations: `test/migrations.test.ts` ("re-reads bookkeeping"), `test/upgrade-steps.test.ts`,
  `test/upgrade-phases.test.ts`. _Enforced (main)_ for posts, a repeat within the
  hour (`Idempotency-Key`, `test/statuses.test.ts`, `test/scheduled-statuses.test.ts`) and for import chunks
  (`test/dump-import.test.ts`). An `Update(Person)` answered 503 because its document was superseded (ID-1) rolled
  back everything; a retry is a new attempt, judged afresh, which may be superseded again.
  Deliveries: _Enforced (main):_ a claim or completion whose response is lost leaves the row
  leased until the lease ends, then it is claimed and POSTed again (the receiver deduplicates by activity id); a
  repeated completion is stale and records nothing twice; `test/deliveries.test.ts` ("OPS-3: a claim or completion
  whose response is lost"), `test/delivery-post.test.ts` ("OPS-3: a lost completion"). Push: _Enforced (main):_ the
  same leases and completions (`claimPushes`, `completePush` in `src/domain/push.ts`), so a client may get a push
  twice; `test/push-send.test.ts` ("OPS-3: a lost completion leaves the push leased until the lease ends").
- **OPS-5: the backup never leaves the Store frozen or a recorded backup inconsistent.**
  - **Freeze.** The dump freeze ends as soon as the last chunk is read, before the remaining parts are uploaded, in
    the Store transaction that checks the freeze lease by the Store's clock and records the media membership. If the
    lease had expired, the dump is refused and taken again. On any failure the freeze is released first, by the
    run's opId, before the stream and the upload are cleaned up, even when dumpStart's answer was lost (`dumpAbort`
    never starts a dump). If the Worker dies, the 3-minute dump lease ends it, and the next run releases it again.
  - **Fencing.** One invocation holds a run. The runner lease is taken, renewed and checked in the Store transaction,
    on every save and before every upload step. Every object an invocation writes is named
    `<run>/<attempt>`, so an invocation that lost the lease can only finish writes into its own names, never into the
    backup the Store recorded.
  - **Bindings.** A run is bound to its bucket and recipients, and abandoned when they change. A day at or before the
    last successful backup's day never starts a run.
  - **Interruptions.** An interrupted dump is restarted (age's stream state cannot be saved). Its upload, and any
    upload under `backups/` that can be listed, is aborted. Media, index and manifest stages resume. Every request ends
    by the invocation's deadline, a stalled response body included, with time kept for a checkpoint. Each invocation
    encrypts at most 512 MiB of plaintext, sized to the cron's CPU limit. Media and the index wait for the next cron
    at the budget; a dump that cannot fit fails as `dump-too-large`.
  - **Retention.** Retention selects backups by manifest only. It deletes only the job's names under `backups/`, only
    runs older than the newest `BACKUP_RETENTION` complete ones, and manifests first. Nothing is deleted from R2 or
    `media/`.
  - **Upgrades.** The scheduled backup's dump, recognised by the op id its run saved, starts only while the schema is
    current and no upgrade marker exists: it pauses while upgrade steps run, and fails as `store-not-ready` while a
    marker is held or the schema diverged, so no manifest records a part-applied range of migrations and retention
    never counts one. A hold on a current schema with no marker does not stop it. Stated limit: a Store held part way
    loses its daily backup until the hold clears even when its applied migrations end at an earlier release's
    catalog, which could import it; `kopje-admin dump` still exports it. A dump begun before a release's Store took
    over finishes as before: no step runs under its lease.

  _Enforced (main):_ `src/jobs/backup.ts`, `src/platform/backup-state.ts`,
  `dumpAbort` in `src/platform/store-admin.ts`; `test/backup.test.ts` ("backup fencing", "backup resumption",
  "backup deadline", "backup destination and recipients", "ends the freeze as soon as the last chunk is read",
  "releases the freeze before it cleans up the upload", "restarts a dump whose freeze ended before its last step",
  "backup retention", "backup during an upgrade").

- **OPS-4: cutover never writes the source and never goes back.** The legacy source stays read-only: every tool reads
  files, and every route-changing step is an operator action in the runbook (`docs/cutover-runbook.md`). A write barrier
  closes every writer of the legacy D1 before the final export (workflows and jobs, preview deployments and their
  binding, deployment URLs, the production routes, the legacy consumer after its drain); the preflight lists the writers
  it can see. On top of the barrier, two exports taken apart must have equal fingerprints, every row hashed whole and
  bound to its key, `sqlite_sequence` included, and again before publication; the conversion manifest must match the
  fingerprinted export's counts and notification counter; publication requires the independent per-row verification
  (DATA-12) on the converted dump and on the Store's own dump. After publication, recovery uses the Store, PITR and
  backups. _Enforced (main):_ `cli/lib/cutover/fingerprint.js`, `cli/lib/cutover/preflight.js`,
  `docs/cutover-runbook.md`; `test-node/cutover-fingerprint.test.ts` . Gap: closing writers outside the Pages project
  and reconciling the legacy DLQ are go/no-go checks the operator makes; the tools cannot see them.
- **OPS-6: the maintenance worker accepts no write but the spool.** The cutover's Pages `_worker.js` answers actor and
  WebFinger GETs from its snapshot and spools every inbox POST (shared and personal) to Kopje's Queue through Kopje's
  own code (`src/federation/inbox-request.ts`, `src/federation/spool.ts`): the same refusals before spooling (413, 415,
  404 for a personal inbox of no local account by its exact username), the same message format and size limit, 202 only
  after the Queue accepted the message, 503 when it cannot spool. Every other request, any method, is 503 with
  `Retry-After`. It reads no legacy binding and imports no runtime module, so it runs on the legacy project's
  compatibility settings. The spooled request keeps its URL, headers and body as received and the time it arrived, so
  Kopje's replay verifies the signature against that time (OPS-1). _Enforced (main):_ `src/maintenance.ts`,
  `scripts/build-maintenance.mjs`; `test/maintenance-worker.test.ts` ("refuses every other write with 503 and touches no
  legacy binding", "refuses before spooling what Kopje refuses", "answers 503 rather than 202 when it cannot spool",
  "spools a signed Follow … and Kopje replays it", "a request altered in the spool is refused on replay") ,
  `test-node/cutover-maintenance.test.ts` , `test-node/maintenance-legacy-runtime.test.ts` . Admission: only requests
  with an HTTP signature naming an https key are spooled (401 otherwise), within an optional per-IP rate limit (429) and
  a backlog budget read from the Queue's metrics (503), which fails closed when the backlog cannot be read; Kopje's own
  maintenance spool applies the same budget. `test/maintenance-worker.test.ts` ("the spool admits only signed requests,
  within its budget", "admission fails closed when the backlog cannot be read").
- **OPS-7: the maintenance snapshot serves only the real keys.** The snapshot is rendered from the converted legacy
  export by Kopje's own Store query and Fedify dispatchers, keyed as Kopje keys its snapshots, and served by Kopje's
  snapshot rule; `maintenance-worker` refuses unless one KEK unwraps every local key and verifies against its public key
  (DATA-14), and every actor document publishes exactly its legacy public key, under `<actor>#main-key`, owned by that
  actor, at that actor's path, for every local actor. The snapshot holds no private key, no email and no instance actor
  (its key does not exist before the import; `/actor` and its WebFinger by URI or handle are 503, `src/maintenance.ts`).
  _Enforced (main):_ `src/maintenance-render.ts`, `cli/lib/cutover/maintenance.js`; `test/maintenance-worker.test.ts`
  ("serves byte for byte what the Store serves after the import, keys included", "answers anything it cannot tell
  exactly with 503"), `test-node/cutover-maintenance.test.ts` ("refuses a snapshot with …", "leaves a local actor out",
  "the snapshot is fresh when it is deployed") .
- **OPS-8: nothing an import brought is written or delivered before publication, and a cutover is reset only before
  it.** A verified import leaves the Store unpublished; the kernel gate then refuses every write operation, as in
  readonly, whatever the env `MAINTENANCE` says: replayed inbox requests stay in the Queue, deliveries and jobs wait,
  HTTP writes get 503 (no federation side effects). An inbound request, live or replayed, is checked against the Store's
  write admission before any loader is made or anything fetched, so nothing is signed with an imported key, and it is
  held as in maintenance (spooled, or requeued without counting a retry); the gate hands over no signing key while
  writes are refused (`Store.inboxGate`; a search resolution's `Store.resolutionGate` likewise, and nothing is fetched,
  NET-4; a post's or an edit's `Store.postMentionGate` and `Store.editMentionGate` answer the refusal before anything
  else, read nothing more, and the post or edit is answered 503 by its write); the write's own transaction checks again.
  A refusal that begins while a post's addresses resolve does not by itself stop them: `actorState` and `fetchRefused`
  are reads, admitted in readonly, so the remaining addresses go on within the request's budget and the write answers
  503; when a Store call is refused (the instance key's creation, or `full` maintenance; reading an actor loads no
  JSON-LD context, so it makes no context-cache write) the address being resolved may finish its requests, and no later
  address starts (`test/mention-resolution-races.test.ts`; `test/mention-resolution.test.ts` ("stops at a Store refusal
  of the first address's actor read")). The scheduled backup's runner lease is refused in its transaction, so cron makes
  no S3 call and takes no dump freeze (an operator's rescue dump still works). Reads and sessions pass, so imported data
  can be read and the owner can sign in for the checks before publication. `publish` (an Access admin, or `IMPORT_TOKEN`
  while the Store has no usable admin access, so a restore without Access completes) clears that state and sets the
  published mark in one transaction, which also records the `Update(Person)` of each local profile a cutover conversion
  changed (the `profile_updates` row, at most 100 distinct ids, deleted with it, so a repeated publish records none;
  `test/cutover-profile-updates.test.ts`); it is refused while a dump holds its freeze, while a drain holds its lease or
  the journal holds requests, and on a Store that never had a verified import, and an import never begins into a
  published Store, so the two marks never coexist. `cutover reset` takes such a Store back to empty through the bounded
  import reset, keeping its configuration: only an Access admin, only under env `MAINTENANCE=full`, only while
  unpublished (never while the published mark exists, whatever else is set, never for a Store that had no import), never
  during an import or a dump, never while the journal holds requests; once published every rollback command is refused.
  One exemption, by its own operation kind (`media-rebuild` in `src/platform/store-kernel.ts`): the media rebuild's
  writes, its lease, the instance's Images transformation counter and the `meta` sizes of the row it rebuilds, pass
  readonly maintenance and an unpublished import, so the images are served at publication. They federate nothing and
  enqueue nothing, a cutover reset removes them with the rest, an import or a dump in progress still refuses them, and
  each checks the Access admin again in its transaction (the import token and sessions are refused). The rebuild writes
  only in those states (after a 20-minute settle for maintenance, MEDIA-2) and under its lease, which the Store takes,
  renews and checks at its own clock, whatever time a request carries; while the lease is live the Store refuses to
  begin or reset an import, reset a cutover, publish or leave maintenance (`rebuild-in-progress`), and every
  media-deleting write, so the rows cannot change under a call. `test/media-rebuild.test.ts` ("admits only the rebuild",
  "rebuilds in a Store that is unpublished or in readonly maintenance, where other writes stay refused", "is refused
  while a dump holds the Store", "is for the Access admin only", "has the Store check the admin again", "keeps the lease
  until it expires", "keeps its lease by the Store clock", "fences imports, resets and publication while the lease is
  held"). _Enforced (main):_ `src/platform/store-flags.ts` (`admitFlags`), `src/platform/store-admin.ts` (`publish`,
  `importBegin`, `cutoverReset`), `inboxGate` (`processInbox` in `src/federation/inbox.ts`, `executeProbing` in
  `src/platform/store-kernel.ts`), `backupClaim` in `src/store.ts`, `src/app/admin.ts`; `test/cutover-rollback.test.ts`
  ("the cutover reset after a completed import", "an import stays readonly until it is published", "a rollback in
  progress blocks publication") , `test/backup.test.ts` ("starts nothing while a verified import is unpublished").
- **OPS-9: a rollback hands every spooled request to the legacy instance, in order, and leaves none to replay.** With
  `CUTOVER_ROLLBACK=journal` the Queue consumer keeps spooled requests in the Store's journal, keyed by the spool
  message's digest, within count and byte quotas (when full the request stays in the Queue, whose backlog bounds
  admission; refused once published or during an import). `cutover drain` hands them off through an ordered lane:
  nothing is sent while Kopje's Queue holds any message (the collection barrier, so a request held with the requeue
  delay cannot arrive after a newer one), and the next request only once the legacy Queue's backlog is 0 (the legacy
  consumer acknowledged the previous one, retries included); a message in the legacy dead-letter queue stops it. A
  backlog counts as empty only when both its message count and its byte count are 0 (Queues leaves a delayed message
  out of the count), and every backlog reading fails closed, also on a missing or malformed field. Each request is
  verified against its spool time without the Store (Kopje's signature and key-ownership rule) and goes to a legacy
  local account from the operator's snapshot, never one the request alone names; one that fails for good, or has no
  legacy recipient, is kept until the operator discards it. The drain hands on only what Kopje's inbox would read (the
  shared activity envelope: context, id (which an `Add` or `Remove` may lack, ID-6), type, actor), reads the legacy
  Queue before its dead-letter queue, and runs
  alone under a Store lease; every awaited call of a round (Queue readings, Store calls, key fetches) is given up at the
  round's deadline, after which the round sends nothing, and a send that does not finish in 10 seconds is given up;
  either way the lease is kept until it expires. A record is marked before its send and sent again after a crash. A
  handed-off request leaves a receipt in `kopje_state`, outside dumped, imported and reset data, consulted before
  journaling and before any replay, until the operator closes the rollback with Kopje's Queue and its dead-letter queue
  empty. _Enforced (main):_ `src/app/cutover.ts`, `src/federation/legacy-inbox.ts`, the journal in
  `src/platform/store-admin.ts`, `verifySpooledRequest` in `src/federation/inbound.ts`; `test/cutover-rollback.test.ts`
  ("the rollback drain": a delayed Follow before its Undo and a delayed Create before its Delete, a legacy retry holding
  the next request, the legacy DLQ and unreadable backlogs stopping it, a concurrent drain, a crash while sending, a
  late redelivery, recipients, a flood against the quotas; "Rollback A from the first attempt"; "handoff receipts
  outlive the journal, an import and a reset"; "the drain lane holds under timing faults": a suspended send, a message
  dead-lettered between the readings, activities without context or id, an `Add` without an id handed on, valid
  requests over the quota; "a Queue holding
  only delayed messages is not empty": a reading of 0 messages with bytes holding the barrier and the legacy lane,
  stopping on the legacy DLQ and refusing `cutover close`, a legacy retry with a delay holding the next request, and a
  missing or malformed field failing closed), `test/queue-sim.ts` (a message sent or retried with a delay counted in the
  bytes only, as Queues reports it). Residuals: the legacy consumer's side of the drain (that it accepts the drained
  requests) has no test here; delivery is at least once (a crash between the send and its record repeats one request);
  a send given up at its timeout may still reach the legacy Queue after the lease expired, and so after a later drain's
  send, and the legacy consumer does not deduplicate (fixing that needs a change to the legacy runtime, which this
  cutover does not make); while the legacy routes come back, requests spooled just before and the legacy instance's
  first direct requests can interleave, as deliveries from different servers can at any time; the order also relies on
  the legacy Queue's backlog (its message count or its byte count) showing a message until it is acknowledged. Gap:
  when valid requests alone exceed the journal's quota while the collection barrier waits for the rest, the drain
  stops with `journal-full` and the operator raises `CUTOVER_JOURNAL_MAX_*` (up to the Store's ceilings) or discards
  kept requests, with the spool rate limit on; if neither frees room (at the ceilings, with only valid requests), the
  operator's `cutover drain --unordered --yes` sends the journal's head past the barrier (the Store accepts it only
  after a recorded `journal-full` stop with the journal in the same state since), so the journal is never stuck
  for good, at the cost of ordinary delivery reordering for the requests still in the Queue; there is no protocol that
  drains a bounded journal in full order before the barrier closes.
- **OPS-10: no accepted message is dropped by Kopje's Queue.** The consumer has a dead-letter queue in the package's and
  the template's configuration; the runbook inspects, reconciles and redrives it. _Enforced (main):_ `wrangler.jsonc`,
  `/deploy/wrangler.jsonc`, `/scripts/check-kopje-package.mjs`.

## Negative cases by area

The negative cases each area requires, in tests named with the invariant IDs; a row notes the cases still planned.

| Area                    | Required negative cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inbound                 | Wrong signer or actor; foreign activity id; same-origin different actor; unauthorized Undo, Accept, Update, Delete; duplicate and reordered Delete and Create; non-AS media type; private and unlisted object fetches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Delivery                | Redirect of a private activity; recipient outside the audience; duplicate inbox; expired lease; stale completion; commit followed by response loss (`test/deliveries.test.ts`, `test/delivery-post.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Statuses, media, search | Edit, source or history of another's status; history seen by a recipient added later; private boost in `reblogged_by`; hidden parent in reply fields; DM moving `last_status_at`; unbounded edits or reply tree; boost or quote of an invisible status; foreign attachment; unsafe R2 key; retained EXIF; failed transform; active media type; private status in search                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| UI and setup            | Missing, `null` and foreign Origin; framing headers; unsafe return path; session fixation and reuse after logout (`test/web-session.test.ts`, `test/web-images.test.ts`, `test/web-pages.test.ts`); reused setup token, concurrent bootstrap, missing, `null` and foreign Origin on `/setup` (`test/setup.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Backup and restore      | Plaintext dump, media or manifest egress; interrupted upload; missing component; unselected manifest; restored obsolete credentials (`test/backup.test.ts` covers egress, interrupted uploads and changed components; selection and credential invalidation are DATA-8, planned)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Cutover                 | Wrong target resources, domain or keys; writes to the source; an alternate Pages route still writable; unreconciled Queue or DLQ; changed content with unchanged length. Conversion (`test-node/cutover-*.test.ts`, `test/cutover-import.test.ts`): the audience never widens (a DM made public by bridge defaults; an author rewritten by 0021; an href-only address; a followers value spelled differently from its address; a followers-only mention that outlives an unfollow; a recipient added to a private boost; a tag or cc outside `to` made a recipient; a non-follower recipient of a followers-only status; conflicting or missing addressing); missing, emptied or same-length rewritten content; a removed or added recipient; a widened visibility; a dropped reply link, alias, follow, boost, notification or list member; a changed source, raw, edit, attachment, profile, key, setting, preference, policy, scope or counter; an extra row; an image moved to another owner or status; a lost or taken legacy id; a lost notification high-water mark; mixed KEKs; unaccepted deletions or truncation; `INSERT ... SELECT`, functions in `VALUES`, `CREATE TABLE ... AS SELECT`, non-canonical default or check expressions, bookkeeping DDL, nested or oversized `replace` expansion and stray statements; content in failure reports; an existing output file or link; an oversized export, total or dump; alias requests for hidden statuses and their images; cutover operations (`test/maintenance-worker.test.ts`, `test/cutover-token.test.ts`, `test-node/cutover-fingerprint.test.ts`, `test-node/cutover-maintenance.test.ts`): a write through the maintenance worker (any method, API, outbox, actor path), a personal inbox of nobody or under another case, a non-AS body, an oversized or undeflatable body, a missing or failing spool Queue, a legacy binding touched, a spooled request altered before replay, a replay a day after the signature, a snapshot key, key id, owner or actor that is not the legacy one, a local actor left out, mixed KEKs, another domain, a second import or a configuration change with `IMPORT_TOKEN` after the first import or once Access is set, a fingerprint after an insert, a delete, a same-length update of a short value, values swapped between rows, an edit inside a long value, emptied content or a moved notification counter, an export without the counter, an incomplete manifest, an export whose counts differ from the fingerprinted database, a secret or instance data in a report; an unsigned or oddly signed spool request, the rate limit, a full backlog; a stale snapshot; a cutover reset after publication, without MAINTENANCE=full, by the import token, during an import or with a non-empty journal; a drain past a request that may verify later, a forged request drained, a drain without the legacy binding, journaling after publication (`test/cutover-rollback.test.ts`); an isolate that first saw an empty Store, a delayed request overtaken by a newer one, a legacy retry overtaken, a dead-lettered legacy message, unreadable backlogs in the drain and in admission, a concurrent drain, a crash while sending, a late redelivery, a missing recipient, a flood against the journal quotas, Rollback A from bootstrap, an emptied notifications table without its counter, a manifest with a missing or extra zero-count table; a failing mark RPC, an import completing while the Worker served, publication with a journal, a drain after publication, re-import after Rollback A, redelivery after a reset and after the mode is removed, a suspended send past its lease, dead-lettering between readings, activities without context or id, valid requests over the quota, bookkeeping keys in a manifest; queue replay and deliveries of an unpublished import with MAINTENANCE=off, a restore published without Access, a mark answered after the lease ran out, a handed-off copy in Kopje's DLQ at close, bookkeeping keys with matching counts, a journal-full stop through a transient key failure and the CLI deadline, the unordered escape; a Queue reading that outlasts the round, a report that outlasts the lease, a live or replayed request while unpublished (no fetch, no retry), a scheduled backup before publication, a publication without an import, an import into a published Store, both publication marks at once, an unordered drain without a reported stop |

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
- **Store operation or migration:** AUTH-1, OPS-2, OPS-3, DATA-6, ID-9 (a delete of collection rows). Migrations are
  append-only after the first release and never recreate a parent table (that cascades deletes into child tables).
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

| Risk                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Why accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Revisit when                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A claim of a status's card whose author is suspended and restored within one round attaches the card it fetched                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Nothing suspended is presented, and the request had been made; a suspension that is not lifted drops the record (VIS-32)                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                        |
| Whoever controls a page on a host chooses, for 24 hours, the oEmbed endpoint the cards of every link on that host are fetched from (Mastodon caches it the same way)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The endpoint still passes every NET-3 hop rule and the domain policy, and changes only a card's texts and its video's iframe src (HTML-3)                                                                                                                                                                                                                                                                                                                                                   | an operator asks to turn oEmbed off                                                                                      |
| A client that plays a card's video loads the third-party page its iframe src names (Mastodon's web client does so only after a click)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The src is an http(s) URL within its bounds in Kopje's fixed, sandboxed template, never remote markup (HTML-3); `embed_url` is never shown                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                        |
| A public or unlisted status's first link is requested by the instance, which tells the linked site that it holds the status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A reader of the status would follow the same link; private, direct and limited statuses are never fetched (VIS-32)                                                                                                                                                                                                                                                                                                                                                                          | an operator asks to turn link cards off                                                                                  |
| An announcement whose rendering passes 64 KiB after it was written (a mentioned account's URL grew) is shown with no link                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The text is still shown in full, escaped; a write past the budget is refused (MD-4)                                                                                                                                                                                                                                                                                                                                                                                                         | announcements need richer rendering                                                                                      |
| An announcement's mentions follow the accounts as they are when read, as Mastodon's do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Mastodon resolves them live too; unavailable accounts are never linked (R1)                                                                                                                                                                                                                                                                                                                                                                                                                 | —                                                                                                                        |
| Which new emoji a reaction may name is decided by workerd's ICU (`\p{RGI_Emoji}`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Names already stored are unaffected; every name of Mastodon's emoji map passes                                                                                                                                                                                                                                                                                                                                                                                                              | the runtime's ICU lags Mastodon's map                                                                                    |
| Trends count only the newest 4,000 public originals of the last two days, so past that the oldest are not counted, which can lower `expected` and so raise scores (MD-5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The window keeps the round's cost flat; the constants shrink with no schema change                                                                                                                                                                                                                                                                                                                                                                                                          | an instance receives more than 4,000 public posts in two days                                                            |
| On a one-person or small instance, `GET /api/v1/instance/activity` tells anyone in which 7-day windows of the last 12 weeks its accounts were active and when the instance was set up; it answers by default, also on an instance upgraded to it; NodeInfo's `activeMonth` tells the same month as `usage.users.active_month`, and its `activeHalfyear` adds whether any account signed in within the last 24 weeks                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Mastodon answers the same by default (`activity_api_enabled`); `active_month` and NodeInfo's `activeMonth` tell the month; `/api/v1/instance/activity`'s answer is kept a UTC day, so repeated reads cannot time a day's first login or post, except that a change of the setting or of the publication state makes it again, and during a dump's freeze every request that finds none kept makes it; `kopje-admin instance activity_api_enabled=false` turns it off (docs/setup.md)        | an operator asks for it off by default, or Mastodon changes its default                                                  |
| Spam can fill the 50-row review pool and hide newer candidates from review                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | It cannot push out allowed trends (separate pools)                                                                                                                                                                                                                                                                                                                                                                                                                                          | the review pool stays full of spam                                                                                       |
| A listed hashtag's `history` counts at most its newest public entries of the 7 days, before the rule: 20 in v2 search, `followed_tags` and `featured_tags/suggestions`, 200 in the trends lists (MD-5); newer boosts and unavailable authors' posts can make it undercount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | It bounds the lists' reads (RES-7); `GET /api/v1/tags/:id` keeps the full history                                                                                                                                                                                                                                                                                                                                                                                                           | a client needs the full counts in a list                                                                                 |
| A trending link's `history` counts at most its newest 200 public copies of the 7 days and 200 of their public boosts (20 of each), before the rule (MD-5); a link is identified by its card's final URL, and a card fetched before 0071, or one whose final URL the stored rule refuses, never trends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | It bounds the round's and the list's reads (RES-7), and an identity that cannot be stored fails closed                                                                                                                                                                                                                                                                                                                                                                                      | a client needs the full counts, or an instance relies on older cards trending                                            |
| A link whose cards' texts were imported malformed (they pass the stored bounds and decode past the presented ones) can take one of the 400 candidate places, cut before presentation is judged, and is then not shown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Only an imported dump holds such text (every writer stores well-formed text, RES-2, stored values); the round's candidate read stays one bounded statement (RES-7)                                                                                                                                                                                                                                                                                                                          | an import with malformed card texts is seen to starve link trends                                                        |
| An announcement taken down by its end time sends no `announcement.delete`, and a scheduled one is published up to 5 minutes late                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Mastodon's scheduler takes one down without an event too, but queues its publication for `scheduled_at` (MD-4); REST is authoritative                                                                                                                                                                                                                                                                                                                                                       | clients rely on the event                                                                                                |
| Duplicate keys in a JSON OAuth body are not rejected; the last one wins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | RFC 6749 defines form bodies only, and Doorkeeper behaves the same                                                                                                                                                                                                                                                                                                                                                                                                                          | a client depends on JSON bodies                                                                                          |
| Fedify 2.4.5 signs draft-cavage `(request-target)` without the query string                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mastodon accepts it; reported upstream                                                                                                                                                                                                                                                                                                                                                                                                                                                      | a peer rejects signed GETs to URLs with a query                                                                          |
| Backups, dumps and cutover exports made before a KEK rewrap hold the local keys under the previous KEK (unprotected when it was empty), so R5 with one of them and that KEK can unwrap the keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The rewrap cannot change copies outside the Store; the rotation procedure tells the operator to delete them or accept this (DATA-14); health warns on an empty KEK                                                                                                                                                                                                                                                                                                                          | a key leak, or backups are re-encrypted per key                                                                          |
| Signed-fetch cache entries may outlive a remote block or key change by up to 5 minutes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Measured CPU savings on personal inboxes                                                                                                                                                                                                                                                                                                                                                                                                                                                    | blocks must apply at once                                                                                                |
| OAuth client secrets are stored in plaintext, so R5 can act as any registered app (no user scopes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Matches Mastodon; app tokens carry no user authority                                                                                                                                                                                                                                                                                                                                                                                                                                        | app tokens gain user-level powers                                                                                        |
| Aggregate counters (`reblogs_count`, `favourites_count`, `replies_count`) include interactions the viewer cannot see                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Mastodon parity; clients rely on the counts                                                                                                                                                                                                                                                                                                                                                                                                                                                 | counters must hide private interactions                                                                                  |
| A remote status's `favourites_count` and `reblogs_count` are the counts its server gives (`likes` and `shares` `totalItems`, 0 to 100,000,000) when it gives one, so that server decides what they show                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Mastodon parity (#1749); the counts are shown only, never rank a trend or gate anything, and a favourite or boost moves them as in Mastodon                                                                                                                                                                                                                                                                                                                                                 | counts shown must be what Kopje counted                                                                                  |
| An inbound `Flag` differs from Mastodon's: one whose id is not on its actor's server is ignored (Mastodon files it without a uri); a redelivery files nothing (one report per Flag id and account, where Mastodon files one per delivery); a status's own mention admits it, where Mastodon's mention term is any mention of the domain (`report_service.rb:89`); only originals are attached; at most 151 objects are read                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Each keeps a report tied to one signed activity of its server, and the uncorrelated term would attach any status once one mentions the domain                                                                                                                                                                                                                                                                                                                                               | Mastodon changes its `Flag` handling                                                                                     |
| One remote actor may have at most 100 unresolved reports, not one server: a server with several actors that send Flags has 100 for each                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Mastodon and Misskey send Flags from one instance or system actor; a server-wide quota would need its own counter                                                                                                                                                                                                                                                                                                                                                                           | a server is seen spreading reports over actors                                                                           |
| The follower probe (two windows of 1,000 rows) can leave out a private status of an account with more followers when the reporter's server has more stored accounts and neither window holds a follower there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | It bounds the work of a Flag (RES-7); the report is still filed with its other statuses                                                                                                                                                                                                                                                                                                                                                                                                     | such reports are seen missing statuses                                                                                   |
| The admin is shown a report's statuses only while its reporter may still see them, and a remote report's `status_ids` keep the ids admitted when it was filed; a remote report's comment (which may hold a NUL, Mastodon's PostgreSQL stores none) is kept until its reporter's or its target's purge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The rule the report was made under (R37); the comment is plain text the admin alone reads                                                                                                                                                                                                                                                                                                                                                                                                   | Mastodon changes what it shows                                                                                           |
| `GET /api/v1/instance/peers` lists the domain of every known remote account, including one known only from a direct or limited status, a follow or a search                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mastodon parity (`Instance.searchable`); the instance's `domain_count` already counts the same set                                                                                                                                                                                                                                                                                                                                                                                          | peers must hide how a domain became known                                                                                |
| `GET /api/v1/accounts/familiar_followers` does not show a match past the viewer's first 10,000 accepted follows (in account id order)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The window is above Mastodon's default follow limit (7,500); a complete intersection would need maintained overlap data                                                                                                                                                                                                                                                                                                                                                                     | a viewer follows more than 10,000 accounts                                                                               |
| `GET /api/v1/lists/:id/accounts?limit=0`, which Mastodon answers with every member, answers the newest 1,000 by account id, and at most 8 MiB of accounts, linking `next` to the rest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | One answer presents whole accounts (remote bios included), and 1,000 and 8 MiB keep it well within the isolate's 128 MB; the answer stays bounded (RES-3)                                                                                                                                                                                                                                                                                                                                   | a list holds more than 1,000 members and a client relies on limit=0                                                      |
| Non-public media is readable by anyone holding its unguessable URL; cached copies outlive deletion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Clients and peers fetch media without credentials; URLs appear only under VIS-1                                                                                                                                                                                                                                                                                                                                                                                                             | authenticated media fetch becomes interoperable                                                                          |
| A write of a failed upload that lands after the sweep stays a day; one landing after its tombstone stays for good                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | An HTTP Worker has no fixed wall-time limit; deleting unrecorded objects would destroy media after a restore                                                                                                                                                                                                                                                                                                                                                                                | R2 offers conditional writes bound to a Store record                                                                     |
| R2 originals keep the uploaded bytes, EXIF and location included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Never served (MEDIA-2); backups restore from them; they are A8                                                                                                                                                                                                                                                                                                                                                                                                                              | backups can be rebuilt from re-encoded files                                                                             |
| Remote servers' copies of statuses from before the cutover lose their images once the legacy images are deleted from Cloudflare Images                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Kopje sends no `Update` for old statuses, which Mastodon would mark as edited; the runbook keeps the images for 30 days first                                                                                                                                                                                                                                                                                                                                                               | send `Update` for the old statuses                                                                                       |
| Service tokens are recognized by Access's claim shape (no email, an empty or absent `sub`, `common_name`); that an mTLS certificate's token carries its name in `sub` is reported, not documented                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The admin application's policy decides which identities reach it; the policies setup creates admit no certificate                                                                                                                                                                                                                                                                                                                                                                           | the admin application admits mTLS or Access changes the claims                                                           |
| A delivery whose completion was lost is POSTed again after its lease (at-least-once); a Mastodon server that processes the repeated `Follow` after the `Undo` sent behind it follows again (each body it receives is its own job), while Kopje has ended the follow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Receivers deduplicate by activity id; exactly-once needs the receiver's cooperation, and Mastodon repeats a delivery whose answer it lost the same way                                                                                                                                                                                                                                                                                                                                      | a receiver is seen to apply a repeat                                                                                     |
| A `QuoteRequest` of a local account's quote that reaches a Mastodon server more than once (Kopje sends it again when a POST's result was lost, NET-2) is answered there each time from the state at that time: Mastodon accepts a quote in any state under the same stamp (`quote_request.rb:31-32`, `quote.rb:48-56`) and refuses without changing its own copy (`quote_request.rb:55-65`), while Kopje applies an `Accept` only to a pending quote and a `Reject` to a pending or accepted one. So after a revoke or a policy change between the copies, the quoted server may hold the quote accepted, and serve its stamp, while Kopje shows it revoked or rejected (VIS-28)                                                                                                                                                                                                               | Mastodon parity: a Mastodon quoter applies those answers the same way (`accept.rb:49`, `reject.rb:42-47`) and retries the same request (`delivery_worker.rb:11-21`); `test/quote-lifecycle.test.ts` allows exactly this difference (`replayedRequest` in `test/quote-model.ts`, witnesses W10a-c)                                                                                                                                                                                           | Mastodon answers a request id once, or stops accepting a quote it revoked                                                |
| A Mastodon author who revokes a local account's quote while it is still pending there sends its stamp's `Delete` (`revoke_quote_service.rb:42`), and its server then accepts the first `QuoteRequest` under that same stamp (`quote_request.rb:31-32`), so it holds the quote accepted and serves its stamp (VIS-28). Kopje ends revoked when the `Accept` arrives first; when the `Delete` does, it refuses the `Accept` while the stamp's retraction lasts (30 days, ID-7), keeping the quote pending, and an `Accept` after that applies. Likewise a member's `Delete` of a feature authorization received before the `Accept` or the check naming it, which its server's cache may still serve, revokes the item while the retraction lasts, and an answer after that applies, as on Mastodon (`delete.rb:77-81`)                                                                          | `Accept` first: Mastodon parity, a Mastodon quoter applies the `Accept`, then `revoke_quote` (`delete.rb:58-67`). `Delete` first: a departure (docs/mastodon-deviations.md, quote approvals) that keeps a forged or replayed `Accept` naming a retracted stamp from taking effect. `test/quote-lifecycle.test.ts` allows both (`revokedPendingReaccepted`, `revokedPendingAcceptRefused` in `test/quote-model.ts`; W18, W17). Features: likewise.                                           | Mastodon stops accepting a quote it revoked                                                                              |
| A remote collection's item whose revision's five check claims each expired or failed transiently stays pending, unqueued and unshown while its member's server serves the authorization, until the owner changes the authorization or lists the item anew; so does a remote member's item in a local collection whose check of its `Accept` (one that followed a deletion of another of its authorizations) had five claims expire or fail, until the owner removes it and adds it again (`check-gave-up`, F4, ID-6)                                                                                                                                                                                                                                                                                                                                                                           | Each revision is checked within bounded fetches (RES-6), where Mastodon verifies the item on every processing of the collection (docs/mastodon-deviations.md, collections); `test/feature-lifecycle.test.ts` allows exactly this difference (`checkGaveUp` and `memberCheckGaveUp` in `test/feature-model.ts`; "ends a revision's check after five expired leases (check-gave-up)", "excuses a check whose five claims ran out (F4)")                                                       | Members' servers are seen unreachable for longer than the 21 hours of a revision's retries                               |
| A Mastodon member of a local collection whose server processes Kopje's `Remove` of its item before the item's `Add` (each body it receives is its own job) finds nothing to remove, and the `Add` then names its accepted item: it holds the membership accepted, and serves its authorization, while Kopje holds no item (F1 `remove-overtook-add`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Mastodon parity: a Mastodon owner sends both as well, and the member applies them the same way (`remove.rb:18-20`, `process_featured_item_service.rb:42-46`); Kopje sends both, in order (D17). `test/feature-lifecycle.test.ts` allows exactly this difference (`memberExceptions` in `test/feature-model.ts`; "excuses R's item named by an Add that its Remove overtook (F1)")                                                                                                           | Mastodon removes an item whose `Add` it has not processed                                                                |
| A Mastodon member of a local collection whose server accepted a request Kopje no longer holds pending (the owner removed the pending item after that server accepted it, or a late copy of the request reached it after its item for the request was gone) holds an accepted item no `Add` names: Kopje ignores its `Accept`, no `Remove` can name the item, and that server answers every later request of the collection for the member with nothing (`collection_item.rb:33`, `processing_worker.rb:17-18`), so the member added again stays pending until its server's item is revoked and cleaned up (F2 `unnamed-orphan`)                                                                                                                                                                                                                                                                | Mastodon parity: a Mastodon owner ignores an `Accept` of a request it no longer holds (`activity.rb:160-164`), and its `Remove` names no item the member holds; `test/feature-lifecycle.test.ts` allows exactly this difference (`memberExceptions` in `test/feature-model.ts`)                                                                                                                                                                                                             | Mastodon names a member's item by its request, or answers a repeated request                                             |
| A `FeatureRequest` that reaches a Mastodon member more than once (Kopje sends it again when a delivery's result was lost, NET-2) is answered from that server's state at each time: it refuses whatever it holds (`feature_request.rb:28-34`) and accepts only while it holds no item of the collection, so after a policy change or a block between the copies it may hold the item accepted, and serve its authorization, while Kopje, which ends a pending or accepted item at a `Reject` and applies an `Accept` only to a pending one, shows it rejected (F3 `replayed-request`). Its PR 6 form: a local member answers two copies of one request of a remote owner differently (a `Reject` with no row, at no consent or a cap, then an `Accept` once it consents or has room), so the owner ends in whichever it processed last, while Kopje keeps the row as its latest answer left it | Mastodon parity: a Mastodon owner rejects in any state (`reject.rb:41-46`), as for a quote request's copies (above); `test/feature-lifecycle.test.ts` allows exactly this difference (`memberExceptions` in `test/feature-model.ts`; "rejects at a Reject between a check's claim and its completion, and excuses R's copy refused (F3)"); `spec/collection-consent/` allows the PR 6 form under its predicate                                                                              | Mastodon answers a request id once                                                                                       |
| A late copy of an earlier membership's `Add` of item k that reaches a Mastodon member after its server accepted a newer request names the newer item k, as Mastodon names any accepted item of the member that has no uri, whatever authorization the `Add` carries (`process_featured_item_service.rb:42-46`); the newer item's `Remove` then misses it, or k's own `Remove` destroys it, and the two servers differ until the owner removes or adds the member again (F5 `stale-add`)                                                                                                                                                                                                                                                                                                                                                                                                        | Mastodon parity: a Mastodon owner's late `Add` is matched the same way; `test/feature-lifecycle.test.ts` allows exactly this difference (`memberExceptions` in `test/feature-model.ts`; "excuses R's item named by a late copy of an earlier membership's Add (F5)")                                                                                                                                                                                                                        | Mastodon matches an `Add` to the item by its authorization                                                               |
| An owner's removal of a local member that never reaches Kopje (Mastodon distributes it to the collection's reach computed after the item is gone) is seen only when a read of the owner's collections covers it, and others see the membership until then; Kopje schedules no read for it, so there is no time bound, and past the 10 collections a read applies, or in a listing of more than 25 items, what others see stays as last observed (visibility is eventual, ID-6)                                                                                                                                                                                                                                                                                                                                                                                                                 | Mastodon parity at worst: a Mastodon member never sees such a removal; the member always sees its own row and can revoke it; `test/collection-sync.test.ts` ("hides nothing on a truncated listing")                                                                                                                                                                                                                                                                                        | Owners are seen removing members whose reads are rare                                                                    |
| A local member's authorization that a Mastodon owner holds accepted after Kopje stopped serving it (the member revoked before the owner processed a late `Accept`, which then distributes the item's `Add`) is answered with the member's `Delete` at each `Add` and each read that covers it; when none of those reaches the owner (its `Add` lost or given up, the answer given up or refused, F8) and the item lies past what a read covers (past the 10 collections a read applies, or in a listing of more than 25 items), the owner shows the member while Kopje serves no authorization for it, with no limit in time, until the owner removes or re-adds it or a read covers it (F7 `uncorrected`)                                                                                                                                                                                     | Kopje serves no authorization for the item, so a server that verifies it drops it, and the item is past what Kopje shows of any remote collection (D4); a Mastodon member sends no such `Delete` at all                                                                                                                                                                                                                                                                                     | Owners are seen listing revoked members past what a read covers                                                          |
| An answering `Delete` of an authorization whose row is gone (the 24-hour cleanup, the oldest retired row removed at the 50-row bound, or its collection removed) is an ordinary delivery: refused at a full backlog, it leaves the owner showing the member until a later `Add`, or a read that covers the item, once the backlog has room, and with neither it ends in F7 (F8 `answer-refused`); while Kopje holds the row (revoked), the answer is a retraction and is never refused                                                                                                                                                                                                                                                                                                                                                                                                         | Kopje cannot tell an authorization it never issued, which an owner can name in any number of `Add`s, from one whose row is gone, so only a held row's answer is exempt from RES-4's caps; `test/federation-feature-requests.test.ts` ("admits an answer of no row under RES-4's caps, and one of a revoked row as a retraction past them")                                                                                                                                                  | Backlogs are seen full while owners list ended memberships                                                               |
| A local member's grant stays after the owner removes its item or stops listing it: the member still sees itself featured, its authorization stays served and usable, and every request of that owner for that collection is accepted, even after the member's policy stops consenting, until the member revokes it or blocks the owner, or the collection or either account is removed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Kopje cannot tell an omission or an item's `Remove` from a grant still in use: Mastodon applies an `Accept` to the item of that exact request whatever it lists (`activity.rb:163`), so ending the grant on either could leave the owner showing a membership Kopje refused (ID-9); the member sees its row and can revoke it; `test/collection-sync.test.ts` ("shows the row on a read that lists it, and hides it, never deletes it, on one that omits it")                               | Members are seen keeping memberships they no longer want                                                                 |
| A collection the owner deleted while a local member was in it stays whole until the owner's `Remove` reaches Kopje, the member revokes and a complete read follows the cleanup, or the owner is gone; an owner that creates, features and deletes collections in turn can fill the 50 Kopje holds, after which its requests for new collections are refused until the member revokes stale memberships, which `in_collections` lists                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Mastodon keeps every collection a listing omits until its `Remove`, which it sends only to the owner's reach (`delete_collection_service.rb:16-18`), and a read is no evidence that a grant ended (ID-9); `test/collection-sync.test.ts` ("keeps a collection holding a local member's row that a complete read omits, until the cleanup of the row"), `test/federation-feature-requests.test.ts` ("refuses a request whose new instrument the owner's held collections leave no room for") | Owners are seen deleting collections that hold local members                                                             |
| Misskey with several silent recipients of one status on one server: only the first copy Misskey processes sets the note's audience, so the other silent recipients there cannot see it. Supported: one silent recipient per Misskey server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Misskey keeps the first `Create` of a note; a combined copy would name the recipients to each other, and recipient-specific object ids would split the status                                                                                                                                                                                                                                                                                                                               | Misskey honours a later copy, or a peer needs it                                                                         |
| A retraction staged over several batches (a job's Undo of a local boost, a local status's `Delete`, a forward) misses a follow made after its staging began, and a delivery row moved in place to a personal inbox after the rows' walk passed it whose receipt sorts behind the receipts' cursor or that gets none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Each source is read once from its own cursor (RES-6); following later changes of every source would read them again at each call                                                                                                                                                                                                                                                                                                                                                            | such follows or moves are seen to lose a retraction                                                                      |
| A boost again after an unboost may reach a server before the earlier boost's `Undo`, whose targets its job writes later: a Mastodon receiver then ignores the new `Announce` (it holds the earlier boost) and removes the earlier boost on the `Undo`, so the new boost is lost there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Mastodon's own `RemovalWorker` and `DistributionWorker` race the same way; the unreblog asks for the job's round at once, which narrows the window                                                                                                                                                                                                                                                                                                                                          | a receiver is seen to lose boosts this way in practice                                                                   |
| An untyped `Undo` whose object is a pair-shaped id (`/follows/<a>/<b>`) that matches nothing is not recorded as retracted, so a `Block` with that id arriving after it applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Such an id names every generation of a Misskey follow and must not be recorded; Misskey's Block ids are `/blocks/<id>`, so only an unusual server that gives a Block a pair-shaped id and reorders its delivery is affected                                                                                                                                                                                                                                                                 | a server is seen to send pair-shaped Block ids                                                                           |
| A typed `Undo` of a `Follow` or `Block` whose undone id has no live retraction (never received, its record expired after `RETRACTION_TTL_MS`, or not recorded under ID-7's exceptions: a Follow's pair id, or an id severing could not newly record at the per-actor cap), delivered after a newer `Follow` or `Block` of the same pair, ends the newer one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mastodon's `Undo` matches by the account pair and keeps no tombstone (`undo.rb:89-101`, `:116-126`), so this keeps Kopje's reading of a typed `Undo` Mastodon's; matching by id instead left edges stored without an id (those the cutover carries over) in place after their follower's real `Undo`, delivering followers-only posts to a follower who had left. An id with a live retraction still refuses its `Undo`, and only the sender's own edge ends                                | a sender is seen to send such an `Undo`                                                                                  |
| An id-less `Reject` (queued, or held for replay) of a follow request stored without an id that a local account rejected stays after the follower's typed `Undo` of that request whose undone id is not a Misskey pair id (a pair id cancels every answer of the pair, as before)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | The request's edge is deleted before its `Reject` is recorded, so nothing ties the `Reject` to the `Undo`'s id or to a live edge, and keeping the rejected edge's id for this would add storage; Mastodon's `Undo` of a pair with no follow or request ends no answer either (`undo.rb:89-100`, only `delete_later!`). The `Reject` tells the sender the follow is not in effect, which is what its `Undo` asked for, and grants nothing                                                    | a sender is seen to act on such a `Reject` otherwise than as a refused follow                                            |
| A typed `Undo` of a `Follow` or `Block` that ends an edge whose stored id is past `ACTIVITY_ID_LIMIT` (4,096) bytes records only the undone id, not the edge's, and never takes the edge's id for a Misskey pair id: a later replay of the sender's own `Follow` or `Block` under that id is ignored at ingestion (`id-past-bound`, ID-7), so it does not apply again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The edge's id is classified (origin, pair shape) only within the bound of a stored activity id, so no unbounded value is read (RES-2); only an import, or a `Follow` or `Block` that an earlier release stored before ingestion bounded their ids, holds one                                                                                                                                                                                                                                | such an id is seen                                                                                                       |
| A lease taken just before maintenance and not completed counts one attempt when it expires                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Bounded by one attempt per lease; maintenance itself claims nothing (RES-5)                                                                                                                                                                                                                                                                                                                                                                                                                 | maintenance windows become frequent                                                                                      |
| With Workers invocation logs turned on by the instance (off as shipped, docs/observability.md): entries record request headers verbatim except a few the platform masks (`Authorization` is masked), so a streaming client's subprotocol access token (VIS-26), and request URL paths, `/media/<token>/<file>` capability paths included, readable for 7 days by every member and API token with Workers Observability access on the account, a wider audience than VIS-1's; a copy taken during retention outlives it                                                                                                                                                                                                                                                                                                                                                                         | Taken only by an operator who opts in, when every such principal (human members and API tokens with a Workers Observability or broader permission) is trusted with users' access tokens and media capabilities and the operator accepts that copies outlive retention; account membership or holding the Worker's secrets is not enough (DATA-5)                                                                                                                                            | Cloudflare offers header and path redaction in Workers Logs                                                              |
| With Workers traces turned on by the instance (off as shipped, docs/observability.md): spans record the text of every SQL statement (the admin SQL route's queries verbatim), R2 keys (media capability tokens, uploads never shared included), Web Push endpoint URLs (capability URLs, RFC 8030 section 8) and outbound URLs, readable for 7 days by every member and API token with Workers Observability access on the account, and a copy taken during retention outlives it                                                                                                                                                                                                                                                                                                                                                                                                              | Taken only by an operator who opts in, when every such principal (human members and API tokens with a Workers Observability or broader permission) is trusted with all of that data and the operator accepts that copies outlive retention; account membership or holding the Worker's secrets is not enough (DATA-5)                                                                                                                                                                       | Cloudflare offers span attribute redaction                                                                               |
| Fedify's own fetch-failure logs include response headers; they are silent only because logtape is unconfigured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Kopje configures no logtape sink (DATA-5); a sink without redaction must not be added                                                                                                                                                                                                                                                                                                                                                                                                       | Kopje configures logtape                                                                                                 |
| Remote HTML is sanitized by sanitize-html, whose htmlparser2 is a tokenizer rather than an HTML5 tree builder                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | It emits only allowlisted tags with quoted, escaped attributes and escapes all other text; the parse5-checked vector suites pass                                                                                                                                                                                                                                                                                                                                                            | a vector fails, or a maintained tree-based sanitizer fits the budget                                                     |
| Backup media copies are never pruned, so an original deleted from R2 stays in the bucket (and copies from abandoned or stale attempts stay too); served `files/` variants are not backed up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Copies are reused across backups and the kept indexes refer to them; originals are the source of the variants (the media rebuild, MEDIA-2)                                                                                                                                                                                                                                                                                                                                                  | a restore tool re-encodes variants, or backups track deletions                                                           |
| The backup's S3 credentials can delete backups under `backups/` (not `media/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Retention needs delete; versioning or object lock on the bucket is the documented protection                                                                                                                                                                                                                                                                                                                                                                                                | the job can work with put-only credentials                                                                               |
| Activities signed by someone other than their actor (forwarded, with LD signatures) are refused, but for a `Delete` of a status or a stamp its actor proved (ID-1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | ID-1. Replies that reach Kopje only by forwarding (to a collection the author cannot deliver to) and deliveries through relays are missed                                                                                                                                                                                                                                                                                                                                                   | relays or forwarded replies must be supported                                                                            |
| The app registration limit is approximate: the Rate Limiting binding counts per Cloudflare location and is eventually consistent, and many addresses together can fill the 500 never-authorized slots, evicting never-authorized apps older than an hour or refusing registration for an hour at most                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The Store's bound holds exactly whatever the limiter lets through, and every refusal is visible (429); Workers offers no exact global limiter without a paid product                                                                                                                                                                                                                                                                                                                        | registrations are seen to be refused or evicted in practice                                                              |
| An app no user has authorized may be removed under registration pressure, with its app tokens, which then stop working. At a full budget of 500 such apps, a registration removes the oldest unused app older than a day, else the oldest older than an hour, token or not. Since the cron removes no app, the app a registration removes can differ from the one the cron used to remove: an unused app past its day that has since got an app token is no longer the unused pass's to take, so the registration takes the next unused app past its day if there is one, which the cron's next run would have removed only while it was still unused and never authorized, and otherwise eviction takes the oldest app past the hour, which can be that token holder itself                                                                                                                   | Anyone can get an app token without a user; letting app tokens protect an app would let them fill the budget for good. Such a client registers again; Mastodon v4.7.5's cron removes no application and its registration evicts none (an owner can still delete one in Settings), bounding registration by its throttle alone                                                                                                                                                               | logged-out clients are seen to lose their registrations or app tokens                                                    |
| Two first sign-ins of one browser that overlap (the second starts before the first's session cookie arrives) leave two sessions; signing out ends only the one in the cookie                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Both belong to the same person in the same browser, the other token is in no cookie or response any more, and it expires with its 7-day lifetime; binding them would need a server-side browser identity before sign-in                                                                                                                                                                                                                                                                     | a session token is seen to leak this way                                                                                 |
| A web session lasts its 7 days even if the person's Access session ends or the Access policy changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Access checks the person at sign-in only, by design; suspension, sign-out and "sign out other sessions" end sessions at once                                                                                                                                                                                                                                                                                                                                                                | sessions must follow Access policy changes                                                                               |
| Notifications written before a user's block, mute or domain block are hidden while it lasts, not deleted as Mastodon deletes them, so they show again after it ends; the `follow` and `follow_request` notifications of a follow the block ends are deleted with it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The one notification rule hides them at read time (VIS-13 to VIS-15); deleting them would be unbounded work in the request                                                                                                                                                                                                                                                                                                                                                                  | a user expects them gone after an unblock                                                                                |
| A local block of a remote actor at its retraction cap does not record the ended Follow as retracted, so after an unblock a redelivery of that Follow is accepted as a new one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The block must apply whatever the blocked actor did to its own cap; while the block lasts its Follows are refused (VIS-13)                                                                                                                                                                                                                                                                                                                                                                  | redelivered Follows are seen after unblocks                                                                              |
| Deliveries queued before a user's block or domain block (retries of them included) are still sent as queued, to the blocked account's inboxes too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Mastodon does not rewrite deliveries already queued either; a re-check at claim cannot tell, for a shared inbox or a follower target, which recipients it serves (VIS-13, VIS-15)                                                                                                                                                                                                                                                                                                           | deliveries keep their recipients                                                                                         |
| A follow answer (`Accept`, `Reject`) whose delivery was confirmed before the follower's new `Follow` or `Undo` committed is still POSTed, once per lane of the pair; a server matching answers by account pair may apply it to the new request, so the sides can disagree (NET-2). Misskey 2026.10.0 retries an `Accept` that finds no follow request, so an old `Accept` can meet a later request: a locked account's pending renewal may be authorized there while Kopje still waits for the owner. A `Reject` of a `Follow` refused because the target blocks the follower cancels nothing                                                                                                                                                                                                                                                                                                  | A server's application of a POSTed answer cannot be observed: servers queue, process concurrently and retry, and the POST deadline bounds Kopje's attempt, not the server's processing. Once superseded, an answer gets no further attempt and no failure backoff; `kopje.delivery.stale_follow_answer` with `sent_in_flight` is local evidence of a possible overlap, not an observed disagreement. Recovery: the follower follows again                                                   | a server offers answer correlation, or such a disagreement is seen                                                       |
| A block followed at once by an unblock races a new remote `Follow`: when the `Follow` reaches Kopje after the unblock but before the follower's server processed the `Block`, Kopje accepts it and sends `Block`, its `Undo` and the `Accept` in lane order; a Mastodon server drops the pending request on the `Block` (`block.rb`), so the `Accept` finds nothing and Kopje keeps a follower whose server does not follow (VIS-13)                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Mastodon as the sender behaves the same: `BlockService` and `UnblockService` enqueue independent deliveries. Cancelling on unblock a `Block` no claim ever leased, with its `Undo`, as `cancelFollowAnswers` does for answers, would narrow the window, while a `Block` already sent keeps the race. Recovery: the follower follows again                                                                                                                                                   | such a disagreement is seen in practice                                                                                  |
| A remote `Follow` that reaches Kopje after a newer `Follow` of the same follower (its server's deliveries are independent jobs) is taken as the next generation, so the older one's `Undo` then ends the follow at Kopje while the follower's server holds the newer one (ID-7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Kopje cannot tell the generations' order from their ids; a Mastodon receiver takes the older `Follow` the same way (`follow.rb`'s update of an existing request or follow). Recovery: the follower follows again                                                                                                                                                                                                                                                                            | a server orders its `Follow`s (a sequence or a timestamp)                                                                |
| A remote status's `Update` that reaches Kopje before its `Create`, more than 24 hours after the status's publication (its server's deliveries are independent jobs, retried for about three days), is dropped as an `Update` of an old unknown object, so the `Create` that follows stores the earlier version until the next edit (ID-7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A Mastodon receiver does the same (`update.rb`'s `object_too_old?`, one day); taking such an `Update` would store late edits of statuses that concern nobody here. Recovery: the author edits again                                                                                                                                                                                                                                                                                         | such a disagreement is seen in practice                                                                                  |
| A `Delete` or `Undo` is recorded for 30 days (ID-7), so a `Create`, `Like` or `Announce` of its object replayed after that is accepted again, where Mastodon's `Tombstone` never expires (docs/mastodon-deviations.md, retractions and edits of remote statuses)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Retractions that never expired, the wildcard ones (`ANY_ACTOR`) included, would grow without bound; a sender's retries end within days (Mastodon's about three)                                                                                                                                                                                                                                                                                                                             | a server is seen replaying old objects after 30 days                                                                     |
| A `Delete` of an object Kopje does not hold, from an actor at its retraction cap (ID-7), is not recorded, so a later `Create` of that object is stored; a member's `Delete` of a feature authorization at the cap that names no item Kopje holds pending for the member (a bare URI, or a `Delete` that arrives before the owner lists the authorization) is not recorded either, so an `Accept` or a check of that authorization that its server's cache still serves accepts the item; one that revokes an item at the cap is not recorded, so a revision listing it again may be accepted from that cache; one naming an item pending with an earlier deletion recorded ends that item revoked, even when the member's coming answer carries an authorization it has not withdrawn                                                                                                          | The cap bounds what one actor can make the Store keep; a `Delete` of a stored status at the cap answers 503 instead and is delivered again. The pending item is ended rather than left to an answer Kopje cannot judge; the owner adds the member again, which a Mastodon member that holds the earlier item answers only once that item is revoked (as F2)                                                                                                                                 | an actor is seen reaching the cap                                                                                        |
| After a remote status is deleted, a local account's `Like` of it still queued is sent, and no `Undo(Like)` follows when the removal deletes the favourite; an unfavourite sends its own `Undo(Like)`, even when it answers 404, only while the favourite and the status rows remain (the removal deletes the favourites in its batches) (docs/mastodon-deviations.md, removing a favourite)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mastodon does the same (`favourite_service.rb`, `favourite.rb`): the author's server has deleted the status, so the `Like` changes nothing there                                                                                                                                                                                                                                                                                                                                            | a server is seen keeping such favourites                                                                                 |
| A remote account that blocks a local one and follows it (the local owner authorized the request the `Block` kept, VIS-13) drops the follow on its server when Mastodon refollows (`RefollowWorker` unfollows locally, with no `Undo`) and its `FollowService` refuses the new `Follow` because it blocks the local account, so Kopje keeps a follower whose server no longer follows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A Mastodon receiver keeps the follow the same way, since nothing is sent; Kopje cannot learn of a follow its follower dropped silently. Recovery: the local owner removes the follower, or the remote account unblocks and follows again                                                                                                                                                                                                                                                    | the follower's server sends an `Undo` for a refollow it refuses                                                          |
| A Mastodon server processes each body it receives as its own job and matches a typed `Undo` of a `Follow` or a `Block` by the account pair, not by the id it names (`undo.rb`): an earlier `Undo` processed after the newer `Follow` or `Block` ends that one there, and a newer `Undo` processed before its `Follow` or `Block`, while the earlier one stood, ends the earlier one and is not kept to stop the newer, which then applies there. The sides then disagree on that one follow or block of the local account (VIS-13)                                                                                                                                                                                                                                                                                                                                                             | Kopje sends the lane in order and cannot order the receiver's jobs; a Mastodon sender races the same way, its deliveries being independent jobs. Recovery: the local account follows or blocks again, or undoes it again                                                                                                                                                                                                                                                                    | Mastodon matches the `Undo` by the id it names                                                                           |
| A `Reject` that ends or refuses a generation Kopje no longer holds is kept when a later `Follow` of the pair arrives (NET-2). If the follower followed again, without an `Undo` of that generation (Mastodon's `RefollowWorker` sends none) or with one its new `Follow` arrived before, and the `Reject`'s delivery was confirmed before any such `Undo` committed, a server matching a `Reject` by account pair (Mastodon 4.5's `reject.rb`) ends the new request or follow while Kopje holds it. A held `Reject` (VIS-30) once its replay recorded it is such a queued `Reject`, with the same window: a newer `Follow` of the pair arriving before its claim keeps it, so a `Reject` of the older generation goes out after a suspension (`test/reject-replays.test.ts`, "a replayed Reject under NET-2's keep rule")                                                                      | Mastodon parity: Mastodon sends its removal or block `Reject` as a job nothing cancels (`remove_from_followers_service.rb`, `unfollow_service.rb`) and takes the new request (`follow.rb`), so two Mastodon servers diverge alike. Cancelling it instead strands the ended generation at the follower's server when the late `Follow` is older. An `Undo` committed before confirmation cancels it. Recovery: the follower follows again                                                    | a server offers answer correlation, or such a disagreement is seen                                                       |
| A remote account's `Follow` that arrives while the instance has suspended it, or while a `suspend` block covers it, is ignored with no answer, as in Mastodon. Its server keeps the request pending after the suspension or block ends. An answer to an earlier follow that its server processes late can apply to that pending request by the account pair, so the server may instead hold the follow accepted while Kopje holds none (VIS-30)                                                                                                                                                                                                                                                                                                                                                                                                                                                | Mastodon parity: Mastodon v4.5.11 applies no `Follow` or `Accept` from a suspended actor and answers none (`process_collection_service.rb`); an answer to an unavailable account would be refused at send time anyway (VIS-30). Recovery: the remote account follows again                                                                                                                                                                                                                  | a server is seen keeping such requests, or Kopje answers them at unsuspension                                            |
| An `Accept` of a local account's follow that arrives while the followed remote account is suspended or covered is ignored, so the local follow stays pending after the suspension or block ends while the remote server holds it accepted, as in Mastodon (VIS-30)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Mastodon parity (`process_collection_service.rb`): an unavailable actor's activity applies only where it removes state. Recovery: the local account follows again                                                                                                                                                                                                                                                                                                                           | such a disagreement is seen in practice                                                                                  |
| A held `Follow`, `Accept` or `Reject` (VIS-30) goes out only after its next check once its recipient is available again: about 5 to 10 minutes with an unloaded queue, longer under backlog, maintenance or backoff (an estimate, not a bound); each still-ineligible hold is read and moved once per check, about 100 steps (5 rounds) per saturated account per 5 minutes. One dropped before migration `0088_handshake_replays` (a `Follow` or `Accept`) or `0092_reject_replays` (a `Reject` of a request) was not held and is not sent, so the follower's server may keep that request pending                                                                                                                                                                                                                                                                                            | Mastodon's `DeliveryWorker` sends during the suspension; Kopje sends nothing to an unavailable recipient, and owes only a follow's handshake, rebuilt from the follow, and the newest `Reject` of a pair. Recovery for the older drops: the local account follows again, or the remote one does                                                                                                                                                                                             | a hold is seen waiting long after its recipient is available                                                             |
| Past `HELD_REJECTS_PER_ACCOUNT` (100) held `Reject`s, a local account's further refused `Reject`s of new pairs are dropped and logged (`kopje.delivery.reject_hold_capped`), the owner's own included while the account is saturated; a slot a replay frees may go to any pair                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Storage and recheck load bound the table (docs/visibility.md, "Held handshakes"); no per-domain cap, eviction or reserve for the owner's own `Reject`s                                                                                                                                                                                                                                                                                                                                      | the log line is seen                                                                                                     |
| A pair keeps one held `Reject`, the newest: an older one of the pair is not sent. A newer `Reject` delivered while an older one is held (a refused `Follow` of a blocked account) leaves both to be sent; both reject                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The receiver applies a `Reject` by its pair when its id names nothing it holds (Mastodon's `reject_embedded_follow`; Misskey by the pair alone), so the newest is enough and a second is harmless                                                                                                                                                                                                                                                                                           | a peer is seen to treat a second `Reject` otherwise                                                                      |
| A held `Reject` whose stored `Follow` id or actor uri is not valid UTF-8 (only an import can store one) is never sent: its item fails and parks (`kopje.jobs.reject_replay.invalid_identity`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Hashing or signing a decoded identity would name another `Follow`; the operator repairs the uri and runs `kopje-admin jobs retry`                                                                                                                                                                                                                                                                                                                                                           | the log line is seen                                                                                                     |
| Clients, and browsers viewing a public page or the embed, load from the hosts that name them, which see the viewer's address (a page sends them no referrer): a custom emoji image not yet cached, that the cache refuses (by type, size, host or a policy), or past a snapshot's first 16 entries (edit history included); a remote attachment's file or icon not yet cached, that the cache refuses (Ogg, HEIF, QuickTime, a size past its cap, a host or a policy), that arrived before the retention or was stored longer, and every attachment of the edit history; posters; avatars and headers not yet cached or that the cache refuses; a page's video and audio only once played; none of an account whose stored domain a block with `reject_media` rules (VIS-30)                                                                                                                   | The remote URL is the fallback where Mastodon's media proxy may download the file again; the cache takes attachments within `MEDIA_CACHE_RETENTION_DAYS` (NET-3, MEDIA-7); the Store's memory bound (RES-3) holds the emoji cache read with each row to 16 entries; the URLs are http(s) and bounded (HTML-3; RES-2, stored values); a page's players ask for nothing before play (`preload="none"`, no autoplay, WEB-2)                                                                    | more cached emoji entries fit the memory bound, the edit history shows cached files, or a remote URL must never be shown |
| An emoji snapshot goes stale until its object is delivered again: an emoji the author's server changes or removes keeps its old URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Each object keeps what it tagged; a global (shortcode, domain) registry, as Mastodon keeps, is not stored                                                                                                                                                                                                                                                                                                                                                                                   | emoji are kept in a registry                                                                                             |
| An uncached emoji's `static_url` is the same as `url`, and so is a cached one's when no still could be remuxed within 256 KiB, so such an animated emoji stays animated where a client asked for still images                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Mastodon serves a still image it generates; stills are remuxed, never decoded (MEDIA-6)                                                                                                                                                                                                                                                                                                                                                                                                     | clients need stills of every emoji                                                                                       |
| Rows stored before migration `0053_custom_emoji_snapshots`, and converted ones, show no emoji: an account until its next refresh, a status until its next Update                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Backfilling from the stored documents would put the upgrade's time budget at risk                                                                                                                                                                                                                                                                                                                                                                                                           | a backfill fits the upgrade budget                                                                                       |
| A remote account stored by an earlier release keeps the `locked`, `discoverable` and `indexable` it was read with (only `true` locked or indexed it, any value JavaScript takes as true made it discoverable, and none was read where the document's context does not define them) until its actor document is stored again: a fetch (a search, a mention, a key refresh), its `Update(Person)`, or a status fetched by it once its document is 24 hours old (`ACCOUNT_STALE_MS`); a stale `indexable` (NULL, or 0 for a string `"true"` read before) keeps the account's public statuses out of a search with `account_id` until its document is stored again, the safe side                                                                                                                                                                                                                  | Reading `accounts.raw` again in a migration would need SQLite's JSON parsing shown to match `JSON.parse` (number forms, duplicate keys) and a witness within the upgrade budget, and a document stored from an LD-signed `Update(Person)` is kept as received, not as its compaction names it. The error lists an actor that wrote `"false"` (rare) or leaves out one whose context does not define the flags (the safe side)                                                               | a backfill that reads the stored documents as the inbox does fits the upgrade budget                                     |
| A disabled local emoji keeps showing in the posts and profiles that used it, and in their Notes and actors; Mastodon hides it (`EntityCache#emoji`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | A snapshot shows what was posted; the image is never deleted (MEDIA-5)                                                                                                                                                                                                                                                                                                                                                                                                                      | disabling must withdraw an emoji                                                                                         |
| Replacing an emoji changes the image peers show on earlier posts (they key emoji by shortcode); a delayed Create of an old post, or a peer's first fetch of one, switches that shortcode back to the old image until a newer object arrives. Edits carry the current image; poll-count Updates change nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Nothing is re-delivered on disable, enable or replace, as Mastodon                                                                                                                                                                                                                                                                                                                                                                                                                          | peers key emoji by id or url                                                                                             |
| Local emoji too have `static_url` equal to `url`, and a status's snapshot shows `visible_in_picker: true` for an unlisted local emoji                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Kopje makes no still rendition; the snapshot keeps two elements                                                                                                                                                                                                                                                                                                                                                                                                                             | clients need still images                                                                                                |
| Disabled emoji versions' files, backup copies and rebuild transformations are kept and paid indefinitely                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Emoji are never deleted (owner decision); the cost is documented in backup.md                                                                                                                                                                                                                                                                                                                                                                                                               | the cost matters                                                                                                         |
| An imported emoji whose existing `full` is 256 KiB or more, or whose actual edges pass 1,024 while its recorded ones do not, is served until `kopje-admin media-rebuild` reports it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The Store never sees file bytes; a restore always runs the rebuild                                                                                                                                                                                                                                                                                                                                                                                                                          | imports come from untrusted dumps                                                                                        |
| A remote account's `avatar_static` and `header_static` equal `avatar` and `header` until its image is cached, and after when no still could be remuxed within the still cap; so do a local one's for images uploaded before still renditions were made, so such an animated image stays animated where a client asked for a still one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Stills are remuxed, never decoded (MEDIA-6), and a rebuild never changes an account                                                                                                                                                                                                                                                                                                                                                                                                         | clients need stills of every image                                                                                       |
| A cached file is served with a one-year immutable `Cache-Control`, so a client or a cache may keep it after the cache deleted it (a new URL, a suspension, a purge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Its capability URL is never shown again once its slot changes (MEDIA-7)                                                                                                                                                                                                                                                                                                                                                                                                                     | deleted profile images must be withdrawn from clients                                                                    |
| After a PITR restore, a cached URL the restored Store shows may answer 404 until validation reaches it (at most 100 a round)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Validation resets a missing file to be fetched again; the presenter cannot check R2                                                                                                                                                                                                                                                                                                                                                                                                         | restores happen while users browse                                                                                       |
| After a PITR restore, a remote still the restored Store names may answer 404 until validation reaches its video (its key swept before the restore, or a sweep's delete issued before it landing during it, before validation heads it), which then shows the poster and queues the still again, made anew once claims resume with budget left                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Validation does the still-only reset, keeping the video cached and playable; the presenter cannot check R2                                                                                                                                                                                                                                                                                                                                                                                  | restores happen while users browse                                                                                       |
| After a PITR restore that forgot a recorded remote still, a viewer holding its URL gets 404 once the sweep deletes it, and a new still is made for the video under a new URL once claims resume with budget left                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | A key per attempt (F9-A) leaves no stable key to adopt; the video is unaffected and no Mastodon API answer differs outside a restore                                                                                                                                                                                                                                                                                                                                                        | operators restore often                                                                                                  |
| After an unlock, a request from an unavailable requester, or from one the account blocks or whose domain it blocks, stays pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Accepting it would make a follower R1 or R21 refuses; the account can still reject it                                                                                                                                                                                                                                                                                                                                                                                                       | Mastodon's handling of such requests is matched                                                                          |
| Video and audio payload bits (slice data, AAC raw data blocks, MP3 frame data) are not proven free of hidden data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Every container-level and codec-configuration field is fixed or bounded and checked (MEDIA-9), so an honest file is served without its metadata; data can hide in the payload only if the input itself exploits ffmpeg, and the exploited process sees only that input (MEDIA-8), so it carries only bytes of the file the uploader chose to publish                                                                                                                                        | —                                                                                                                        |
| A hostile but allowlisted MP4 an exploited encoder shaped can reach viewers' native decoders                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | A remote server can already serve any MP4 to the same viewers through the cache (MEDIA-6), so uploads add no capability against them; files are served `nosniff` with a `sandbox` CSP (MEDIA-4, WEB-5)                                                                                                                                                                                                                                                                                      | —                                                                                                                        |
| A video or audio upload's raw bytes sit in `incoming/<id>` while it is processed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Needed to answer v2 before processing; never served or backed up; deleted at the end of its attempt, by the sweep within `AV_WRITE_WINDOW_MS` and the row's grace, or by the orphan pass after a restore (MEDIA-2)                                                                                                                                                                                                                                                                          | —                                                                                                                        |
| After a PITR restore, a video or audio upload reserved entirely after the bookmark keeps its objects, served at the URLs viewers were given; one reserved before it and completed after is deleted with its restored row                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Image uploads behave the same way (MEDIA-2's reconciliation deletes only tombstones and rows the Store holds)                                                                                                                                                                                                                                                                                                                                                                               | a restore-aware ledger outside the Store (DATA-8)                                                                        |
| A processed video's rotation and tone mapping are checked by tests, not at runtime (runtime checks the identity matrix and BT.709 tags)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | A wrong rendering is a correctness defect, not a disclosure                                                                                                                                                                                                                                                                                                                                                                                                                                 | —                                                                                                                        |
| One account can spend the month's video and audio upload budget (`MEDIA_UPLOAD_MONTHLY_JOBS`) for the others                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Instances are invitation-only small groups, and the cost stays bounded by the instance budget (RES-6)                                                                                                                                                                                                                                                                                                                                                                                       | a group asks for per-account shares                                                                                      |
| An imported account whose stored `followers_count` or `following_count` disagrees with its follows keeps the disagreement: an inbound `Accept` adds one to the stored `following_count` and recounts nothing. The follow API's limit (`followLimitError`, 7,500 accepted follows or 1.1 times the stored `followers_count`) then reads the stored value, so with 7,000 real followers stored as 0 a follow past 7,500 is refused (422), and a count stored above the real one allows follows the real one would refuse                                                                                                                                                                                                                                                                                                                                                                         | No Kopje writer leaves a count apart from its edges: each recounts them or changes the count by the one accepted edge it created or ended, in the same transaction, and the cutover converter recounts every local account. Only a dump whose counts disagree with its follows (edited, or made elsewhere) restores such a row, and a drift restored once is carried into every later dump. Before this, an `Accept` repaired it only when one happened to arrive                           | the import recounts local accounts' counts after restoring `follows`, or refuses a dump whose counts disagree            |

## How to use

- **PRs** list the invariant IDs they touch, and the status changes they make to this file.
- **Reviews:** the security lens of a Codex or human review checks the IDs listed for the change type above, plus
  anything this model is missing. The other lenses (correctness, design, tests) use their own criteria.
- **Tests** name the invariant in the test name or a comment where practical (for example `// VIS-4`), so `grep -rn
  'VIS-4' packages/kopje/test` shows its coverage.
- This document covers security only. It is not a correctness or design checklist.

import { type ByIds, writeEach } from "../db/by-ids";
import {
  ACCOUNTS_ID_INDEX,
  ACCOUNTS_URI_INDEX,
  COLLECTION_ITEMS_ID_INDEX,
  COLLECTIONS_ID_INDEX,
  FEATURED_TAGS_ACCOUNT_INDEX,
  FEATURED_TAGS_ID_INDEX,
  FILTER_STATUSES_ID_INDEX,
  LOCAL_ACCOUNTS_ID_INDEX,
  MEDIA_ID_INDEX,
  QUOTES_STATUS_INDEX,
  STATUSES_ID_INDEX,
  STATUSES_URI_INDEX,
} from "../db/indexes";
import type { Db } from "../db/sql";
import { INBOX_BODY_LIMIT } from "../platform/body";
import { sameOrigin } from "../platform/http-url";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import type { MaintenanceReason } from "../platform/store-errors";
import {
  isoTimeSql,
  MAX_ACCOUNT_COUNT,
  MOVED_TO_INDEX,
  nextDocumentRevisionSql,
  presentedCountSql,
  REMOTE_MEDIA_ACCOUNT_INDEX,
  REMOTE_MEDIA_OWNER_INDEX,
  statusMediaWindowSql,
  storedTime,
} from "../platform/stored-bounds";
import { jsonStringBytes } from "../security/html";
import { followActivity, followAnswerActivity, followAnswerId, followUri, recordOutbound } from "./activities";
import { instanceDomainOf } from "./actors";
import {
  activeMuteSql,
  availableLocalSql,
  availableSql,
  blockedSql,
  canView,
  followableBySql,
  foundSql,
  isDistributable,
  isPublicCollection,
  MENTION_STATUS_COLUMNS,
  mentionStatusSql,
  moveTargetHeldSql,
  type Visibility,
  REACHES_FOLLOWERS_SQL,
  removalBegunSql,
} from "./audience";
import { userReadOperation } from "./auth";
import { collectionUri, markCollectionsChanged, requestCollectionSync } from "./collection-requests";
import { severCollections } from "./collections";
import {
  beginRetraction,
  cancelFollowAnswers,
  type DeliveryEnvelope,
  FOLLOW_ANSWER_INTENTS,
  type FollowAnswer,
  type FollowAnswers,
  followAnswersOf,
  FORWARD_SUBJECT,
  retireFollow,
  stageRetraction,
  stagingRetraction,
  supersedeEarlier,
  outboundMark,
  outboundSince,
} from "./deliveries";
import { clearSenderHost } from "./delivery-hosts";
import { hideRow } from "./feature-answers";
import { acceptFeatureRequest, ourFeatureRequest, rejectFeatureRequest } from "./feature-requests";
import { recountFeatured } from "./featured-tags";
import { type FetchPreparation, fetchPreparation } from "./fetch-preparation";
import { type FollowerSigner, localFollower } from "./follower-signer";
import { insertWithFreshId, NEW_GENERATION, remoteId } from "./ids";
import { answerFeatureRequest } from "./inbound-feature-requests";
import { actorDomainBlocked, type PolicyTicket, ticketFor } from "./instance-domain-blocks";
import {
  FRESH_ATTEMPTS_SQL,
  INBOUND_JOBS,
  isolated,
  jobDueSql,
  nextJob,
  recordJobAttempt,
  resetJobAttempts,
} from "./job-attempts";
import { listsHolding } from "./lists";
import { DOOMED_AT, gcAtSet } from "./media-gc";
import { END_FOLLOW_NOTIFICATIONS_SQL, notify } from "./notifications";
import { readOperation, writeOperation } from "./operation";
import { deleteAccountVotes, deletePollVotes, hasPollVotes } from "./polls";
import {
  acceptOurQuote,
  answerQuoteRequest,
  continueRevocations,
  holdsLocalStamp,
  promoteQuote,
  quotesDue,
  quoteArrival,
  recheckStamp,
  rejectOurQuote,
  revokeStamp,
  sweepQuoteRequests,
} from "./quotes";
import {
  type RemoteActorInput,
  type RemoteProfileInput,
  type DocumentRevision,
  RetryLater,
  type ActorState,
  actorState,
  NO_ACTOR_STATE,
  upsertRemoteActor,
  upsertEmbeddedActor,
  originOf,
  SWEEP_BATCH,
  type RemoteRow,
  remoteAccount,
  isDeletedActor,
  applyRefresh,
  staleAccount,
  unavailableRemote,
  revisionHolds,
  refreshRouting,
  withDoorbell,
  type Doorbell,
} from "./remote-actors";
import {
  collectionOf,
  countOffMoveClaim,
  featureRemote,
  pinRemote,
  unfeatureRemote,
  unpinRemote,
} from "./remote-collections";
import {
  applyFeaturedCollection,
  applyFeaturedItem,
  applyLocalFeaturedItem,
  type FeaturedCollectionInput,
  type FeaturedItemInput,
  localItemByUri,
  ownCollectionByUri,
  removeFeaturedCollection,
  removeFeaturedItem,
  revokeFeatureAuthorization,
} from "./remote-featured-collections";
import { retireAccountSlots, retireStatusMediaSlots } from "./remote-media";
import { HIDE_ROWS, hideRemoteStatus, startRemoval } from "./remote-removal";
import { followersUri, type RemoteStatusInput, statusByUri, visibilityOf } from "./remote-status-reads";
import {
  hasLocalFollowers,
  MAX_STATUS_AUDIENCE,
  MAX_STATUS_MENTION_ROWS,
  firstRequestOf,
  resolutionTarget,
  type UpdateContext,
  storeRemoteStatus,
  updateRemoteStatus,
} from "./remote-statuses";
import { createWalkDue } from "./reply-walk-create";
import { fileRemoteReports } from "./reports";
import {
  canRetract,
  edgeIdOf,
  edgeSameSql,
  edgeUriSql,
  isDeleted,
  isMisskeyPairId,
  isRetracted,
  recordDeletedObject,
  retract,
  retractEdge,
  retractFollow,
  retractMatched,
  type SeekedEdge,
  type StoredEdge,
} from "./retractions";
import { RowBudget, totalChanges } from "./row-budget";
import { recountStatus, recountStatuses, UNTAG_WINDOW_SQL, withdrawLocalBoost } from "./statuses";
import { streamDelete } from "./streaming";
import { unfollowRemote } from "./unfollow";

// Inbound activities about actors and relationships, applied in one Store transaction each. The Worker has
// already verified the HTTP signature, bound the signer to the actor (ID-1), fetched and sanitized what it needed
// (HTML-1, HTML-3) and checked the shape of the activity; here the authorization table (ID-6) is applied against the
// stored state, and every effect is keyed so that a replay changes nothing twice (ID-7).
//
// ID-6, Mastodon 4.5.11's rules for the types handled here (one negative test each in test/inbox.test.ts):
//   Follow       the object is a local account (exact actor URI); the actor is the follower; refused while either
//                side blocks the other
//   Accept       the actor is the target of our matching Follow (see ourFollow); of our QuoteRequest, the quoted
//                author of our pending quote, with a result on its origin (quotes.ts acceptOurQuote;
//                test/quote-authoring.test.ts)
//   Reject       as Accept (quotes.ts rejectOurQuote)
//   Undo         the undone activity's actor is the actor; a typed Follow or Block names a local account by its object
//                (the edge from the actor to it ends whatever its id), a typed Like the status of the favourite it
//                ends, a typed Announce the actor's boost by its id or atomUri, a typed Accept a local account's
//                accepted follow of the actor by the Follow id it names (back to a request); an untyped one names a
//                Follow, a Block, a tracked Like or a boost by its id; a type given that is not a single string, or a
//                string other than Follow, Block, Announce, Accept and LIKE_TYPES, nothing (see undo, undoAccept,
//                undoInteraction)
//   Block        the object is a local account; the actor is the blocker
//   Move         the object is the actor, and the target lists the actor in alsoKnownAs (ID-4)
//   Update       of an actor: the object is the actor itself; of a status: the stored status's author is the actor
//                (and a local status never is, ID-3)
//   Delete       of an actor: the object is the actor itself; of a status or boost: its author is the actor; of
//                anything else of the actor's origin: recorded as a retraction (ID-7); of a quote's stamp
//                (QuoteAuthorization): the quoted status's author is the actor, and only the quotes naming that stamp
//                and quoting the actor's statuses are revoked (quotes.ts revokeStamp; test/quotes.test.ts); a local
//                quote holding it is forwarded the Delete only when the actor's own proof verifies; of a public or
//                unlisted status, forwarded through its kept local boosts and live local quotes likewise
//                (recordForwards; test/forward-delete.test.ts)
//   Delete       relayed by another server (its HTTP signer is not the actor, ID-1's exception): never of an actor;
//                of a stored status only with the actor's own proof (RsaSignature2017 or FEP-8b32,
//                federation/author-proof.ts), of a public or unlisted original, applied as the actor's Delete of it
//                (test/relayed-delete.test.ts); of anything else, a stamp at most: with the proof applied as the
//                actor's revocation, without one only a reason to verify the accepted quote naming it again
//                (relayedDelete; test/quotes.test.ts)
//   QuoteRequest the object is a local original of an available author, public or unlisted (else no answer); the
//                actor may quote it (R36, mayQuoteSql, else a Reject); the instrument is the actor's own status, on its
//                origin, and its stored quote names the object (else no answer); one answer per request id
//                (quotes.ts answerQuoteRequest; test/quote-requests.test.ts)
//   FeatureRequest the object is an available local account (exact actor URI, else no answer); the actor is the
//                verified signer (federation/inbound.ts, when the request names no actor); the instrument is the
//                actor's own collection on its origin (else no answer); the actor may feature the member (R45,
//                mayFeatureSql, else a Reject) (inbound-feature-requests.ts; test/federation-feature-requests.test.ts)
//   Create       the object has the actor's origin and names no other author (attributedTo)
//   Like         the object is a local status the actor may see (VIS-1); the actor is the one who likes it
//   Announce     the actor is the booster; the original is public, unlisted or the actor's own (VIS-6)
//   Add, Remove  the target is the actor's own featured or featuredTags collection, on its origin; a pinned status
//                is the actor's own (remote-collections.ts; test/remote-collections.test.ts)
//   Flag         the actor is the reporter; the reported accounts are local, or remote with a named status replying
//                to a local account, and available; the statuses are the reported accounts' own (reports.ts
//                fileRemoteReports; test/inbox-flag.test.ts)
// The status rows (Create, Update and Delete of statuses, Like, Announce) are applied in domain/remote-statuses.ts and
// below; test/inbox-statuses.test.ts has one negative test per row.
// The activity id, when present (only an Add or Remove may have none), has the actor's origin (checked by the Worker
// before anything is written, and again here).
// ID-3: no inbound activity changes a local account's own row or a local status; local follows change only as the
// relationship the remote side controls (its follow of us, our pending follow of it).
//
// A Follow has generations: a repeated Follow replaces the edge's uri, and the superseded id is recorded as retracted.
// An Undo, Accept or Reject naming a superseded or unknown id never reaches the current edge, except through the
// narrow pair fallbacks documented at ourFollow and undo.

// A stored key is trusted this long after its actor document was fetched; after that the Worker fetches it again.
// A deleted actor's own Delete is the one exception (federation/inbound.ts).
export const KEY_REFRESH_MS = 24 * 60 * 60 * 1000;
// A finished job, and with it a deleted actor's tombstone, is kept this long after it is done.
export const JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Bounds of one batch of a Move (RES-6): local followers moved, and local blocks and mutes carried over to the target.
export const MOVE_BATCH = 100;
const MOVE_MAX_CARRIED = 100;
// Rows one batch of a deleted actor's purge, or of a deleted status's removal, writes at most (RES-6).
export const PURGE_BATCH = 500;
// Rows a purge reserves for each follow it deletes: the follow, its held handshake (cascaded) and its local side's
// recount.
export const PURGED_FOLLOW_ROWS = 3;
// A remote author's proven Delete of its public or unlisted original is forwarded by at most MAX_FORWARD_OWNERS local
// accounts (recordForwards; the boosters first, then the quote owners, each by account id) through at most
// MAX_FORWARD_QUOTES quoting statuses across all owners (the first by status id, one owner may hold them all; a policy
// cap, four times the owners': Mastodon has none), and only when it serializes to at most
// FORWARD_BODY_MAX UTF-8 bytes: the bounds on the owners, references and body bytes a forward records, not on its
// fan-out (RES-4, RES-6).
export const MAX_FORWARD_OWNERS = 16;
export const MAX_FORWARD_QUOTES = 4 * MAX_FORWARD_OWNERS;
export const FORWARD_BODY_MAX = 64 * 1024;
// Job batches one runInboundJobs call does at most.
export const JOB_BATCHES_PER_RUN = 4;
// Outstanding Like ids one remote favourite tracks at most (favourite_likes; its trigger favourite_likes_cap holds the
// bound for imports too, so a favourite's delete cascades at most this many rows, RES-6). A server that replaces a
// reaction (Undo of the old Like, then a new Like) has one outstanding once its deliveries settle; more are transient,
// while reordered changes are in flight. A Like past the cap is answered 503 with nothing written (the Undos it waits
// for free the room), unless a tracked id older than LIKE_RETIRE_AFTER_MS makes room.
export const MAX_TRACKED_LIKES = 4;
// A tracked Like id this old exceeds the default Undo retry windows below: Mastodon retries a delivery 16 times with
// Sidekiq's (count^4 + 15) s backoff plus at most 50% jitter, about 3.1 days in all (ActivityPub::DeliveryWorker), and
// Misskey 12 times by default with 1 min to 8 h backoff plus at most 20% jitter, about 1.6 days (core/QueueService.ts,
// queue/QueueProcessorService.ts httpRelatedBackoff). At the cap, treat its Undo as lost: it is retired only to make
// room.
export const LIKE_RETIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// The object of an Accept, Reject or Undo: an id, or an embedded activity (id optional; atomUri: its atomUri,
// read as a status's, which an Undo of a boost falls back to).
export type ActivityRef = {
  id: string | null;
  type: string | null;
  // A type given that is no single name (an array, an object, a number, a boolean): Mastodon's Undo dispatches on the
  // value (undo.rb:4-19) and matches no branch, the reference included. Read by undo only.
  typeUnread?: true;
  actor: string | null;
  object: string | null;
  atomUri?: string | null;
};

export type InboundActivity =
  | { type: "Follow"; id: string; object: string }
  // result: an Accept of a QuoteRequest's stamp (its first value, by id).
  | { type: "Accept"; id: string; object: ActivityRef; result?: string | null }
  | { type: "Reject"; id: string; object: ActivityRef }
  | { type: "Undo"; id: string; object: ActivityRef }
  | { type: "Block"; id: string; object: string }
  // target: the verified remote target (its alsoKnownAs was checked by the Worker) with the revision read before its
  // fetch (DocumentRevision), or a local actor URI.
  | {
      type: "Move";
      id: string;
      target: { document: RemoteActorInput; revision: DocumentRevision } | { local: string };
    }
  | { type: "UpdateActor"; id: string }
  | { type: "DeleteActor"; id: string }
  // signed: the body carries an author proof the Worker has not verified; proven: the body as received, its proof
  // verified (federation/author-proof.ts), which the Store forwards for a local quote's stamp (quotes.ts revokeStamp)
  // and through the local boosts and quotes of a status (recordForwards). atomUri: the embedded object's, read as a
  // status's (namedStatus).
  // feature: the embedded FeatureAuthorization's collection and member, null for any other object.
  | {
      type: "Delete";
      id: string;
      object: string;
      atomUri?: string | null;
      feature?: { collection: string | null; member: string | null } | null;
      signed?: boolean;
      proven?: Record<string, unknown>;
    }
  // A Delete another server relayed (its HTTP signer is not the actor). proven: it carries the actor's own proof,
  // verified by the Worker (federation/author-proof.ts); body: then, the body as received, less an LD signature its
  // verified proof does not cover (author-proof.ts relayedOnward).
  | {
      type: "RelayedDelete";
      id: string;
      object: string;
      atomUri?: string | null;
      proven: boolean;
      body?: Record<string, unknown>;
    }
  // A request to quote a local status (FEP-044f): object the quoted status, instrument the quoting status, embedded
  // the instrument as the request inlined it.
  | { type: "QuoteRequest"; id: string; object: string; instrument: string; embedded: RemoteStatusInput | null }
  | { type: "Create"; id: string; object: RemoteStatusInput }
  | { type: "UpdateStatus"; id: string; object: RemoteStatusInput }
  // A Like in any spelling federation/inbound.ts reads as one (LIKE_TYPES): a favourite of `object`.
  | { type: "Like"; id: string; object: string }
  // A report of the accounts and statuses `objects` names (reports.ts fileRemoteReports), with its comment.
  | { type: "Flag"; id: string; objects: string[]; content: string }
  // An Add or Remove of a status (by its id), a Hashtag (by its name) or an embedded FEP-7aa9 collection or item to or
  // from the collection `target`; one without an id is applied as one with an id (#1693, ID-6).
  | { type: "Add"; id: string | null; target: string; object: CollectionItem }
  | { type: "Remove"; id: string | null; target: string; object: CollectionItem }
  // A remote collection updated by its owner (Update#update_collection).
  | { type: "UpdateCollection"; id: string; object: FeaturedCollectionInput }
  // A request to feature a local account (FEP-7aa9): object the account, instrument the actor's collection.
  | { type: "FeatureRequest"; id: string; object: string; instrument: string }
  // embedded: the object as the Announce carried it (used only for the actor's own status, as Mastodon does).
  | {
      type: "Announce";
      id: string;
      object: string;
      embedded: RemoteStatusInput | null;
      to: string[];
      cc: string[];
      published: string | null;
      raw: string;
    };

// What an Add or Remove names: a status by its id, or a Hashtag by its name.
type CollectionItem =
  | { status: string }
  | { hashtag: string }
  | { featuredCollection: FeaturedCollectionInput }
  | { featuredItem: FeaturedItemInput };

// Documents the Worker fetched because the Store asked for them (ReceiveResult.need), by the uri asked for: a parsed
// status or actor, or null when it could not be fetched or used; 'gone': the actor's document answered 404 or 410.
// A refresh need's failure that may pass is null too (applyRefresh).
// revisions: a refresh need's revision, by the uri asked for (Need.state); a refetched document without one is
// compared with null, so it stores nothing over a stored row.
// collections: a FeatureRequest's instrument, read as an embedded FeaturedCollection (null: not one of that id).
export type Prefetched = {
  statuses: Record<string, RemoteStatusInput | null>;
  actors: Record<string, RemoteActorInput | null | "gone">;
  collections?: Record<string, FeaturedCollectionInput | null>;
  revisions?: Record<string, DocumentRevision>;
};

export type ReceiveInput = {
  now: number;
  // This instance's origin: no URI of it is ever written as a remote actor (ID-3).
  origin: string;
  actorUri: string;
  // A fresh document of the actor to store, or null to use the stored row as it is.
  actor: RemoteActorInput | null;
  // An UpdateActor's embedded actor (docs/threat-model.md ID-1), read by the Worker as a fetched document is, its claim
  // confirmed: its profile, handle claim, movedTo and document, stored over `actor`'s or the stored row's keys and
  // inboxes (upsertEmbeddedActor). null: an embedded actor the Worker could not read, which applies nothing. Absent:
  // the Update embeds no actor, and `actor`, fetched for it, is stored as for any activity.
  profile?: RemoteProfileInput | null;
  // An LD-signed profile whose sender's context left featuredCollections undefined while it named a collection (Q4,
  // federation/inbound.ts keepingCollections): the profile carries none, and the stored collections URL is kept
  // (upsertEmbeddedActor).
  keepsCollections?: true;
  // The actor's revision as the Worker read it before it fetched `actor` (inboxGate), the same in every round: the
  // document is stored only while it holds (upsertRemoteActor), so a later round never stores it again.
  actorRevision: DocumentRevision;
  activity: InboundActivity;
  // The username of the personal inbox the activity was delivered to (null: the shared inbox).
  recipient?: string | null;
  prefetched?: Prefetched;
};

// A document the Store needs to apply an activity. signer: whose key signs the fetch: a local follower of the status's
// author, a local account by username while it is available (a QuoteRequest's instrument, fetched as the quoted
// author), or 'instance' for the instance actor; absent, the inbox's own (the recipient's for a personal inbox).
// kind 'proof': verify the Delete's author proof before forwarding (quotes.ts revokeStamp, inbox.ts recordForwards);
// uri is the actor's. kind 'collection': a FeaturedCollection, one document under COLLECTIONS_CAPS
// (inbound-feature-requests.ts).
// refresh (kind 'actor' only): the stale stored row is usable without this document, so a fetch that may pass does not
// fail the request (staleAccount, applyRefresh); state: that row's state as this answer read it, before the fetch
// (actorState): its revision, which the Worker hands back with the document (Prefetched.revisions), and its handle,
// which spares the confirmation of an unchanged claim.
export type Need = {
  kind: "status" | "actor" | "proof" | "collection";
  uri: string;
  signer?: FollowerSigner | { local: string } | "instance";
  refresh?: true;
  state?: ActorState;
};

// jobsPending: a purge, Move or status deletion has batches left; the Worker asks the Queue to continue (cron
// continues regardless). delivers: the activity recorded deliveries (an Accept, Reject, Follow or Undo) or pushes (a
// notification); the Worker rings the doorbell. need: the activity is not applied yet; the Store needs this document to
// apply it, and the Worker asks again with it in prefetched. What the round stored before it decided so (the actor's
// document or its routing, and their new revision) is committed.
export type ReceiveResult = {
  applied: boolean;
  reason: string;
  jobsPending: boolean;
  delivers?: boolean;
  need?: Need;
  // Nothing changed, and the activity may apply later (its retraction could not be recorded): answered 503.
  retry?: boolean;
};

// The signer a need's own designation names (fetchSignerOf's `by`): a local follower, a local account by username, or
// null for the instance actor.
export function designatedSigner(signer: NonNullable<Need["signer"]>): string | FollowerSigner | null {
  return signer === "instance" ? null : "local" in signer ? signer.local : signer;
}

// What receiveActivity answers: a need comes with its fetch's preparation (fetchPreparation).
export type ReceiveAnswer = Omit<ReceiveResult, "need"> & { need?: Need & { prefetch: FetchPreparation | null } };

function ignored(reason: string): ReceiveResult {
  return { applied: false, reason, jobsPending: false };
}

function retryLater(reason: string): never {
  throw new RetryLater(reason);
}

export function retryResult(error: RetryLater): ReceiveAnswer {
  return { applied: false, reason: error.reason, jobsPending: false, retry: true };
}

function applied(reason: string, jobsPending = false): ReceiveResult {
  return { applied: true, reason, jobsPending };
}

// ---------------------------------------------------------------------------------------------------------------
// Remote actors and their keys
// ---------------------------------------------------------------------------------------------------------------

// What a search resolution reads before it fetches an actor's document (federation/resolve.ts): the actor's state
// (actorState: its revision and stored handle), and the domain policy's verdict for that fetch (ticketFor), which the
// Worker spends on its next request alone, the actor's, so no response is awaited between this read and the request it
// judges (VIS-30).
export type ActorStateRead = { state: ActorState; ticket: PolicyTicket | null };

export const getActorState = readOperation<{ uri: string }, ActorStateRead>((db, { uri }) => ({
  state: actorState(db, uri),
  ticket: ticketFor(db, uri),
}));

export type StoredRemoteKey = { owner: string; pem: string; fresh: boolean };

// A stored key as the inbox gate returns it: fetchedAt is judged when the key is looked up (keyFresh), null when the
// stored time is not a number (an imported row).
export type GateKey = { owner: string; pem: string; fetchedAt: number | null };

// ID-1: a key listed within the last 24 hours.
export function keyFresh(fetchedAt: number | null, now: number): boolean {
  return fetchedAt !== null && now - fetchedAt < KEY_REFRESH_MS;
}

function remoteKeyOf(db: Db, keyId: string): GateKey | null {
  const row = db.first<{ owner: string; pem: string; fetched_at: number | null }>(
    `SELECT a.uri AS owner, k.pem,
			CASE WHEN typeof(k.fetched_at) IN ('integer', 'real') THEN k.fetched_at END AS fetched_at
		FROM remote_keys k CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = k.account_id
		WHERE k.key_id = ? AND a.domain IS NOT NULL`,
    keyId,
  );
  return row === undefined ? null : { owner: row.owner, pem: row.pem, fetchedAt: row.fetched_at };
}

// A key by its id, as a verified actor document listed it, with its owner (ID-1). fresh: listed within the last 24 hours.
export const getRemoteKey = readOperation<{ keyId: string; now: number }, StoredRemoteKey | null>(
  (db, { keyId, now }) => {
    const key = remoteKeyOf(db, keyId);
    return key === null ? null : { owner: key.owner, pem: key.pem, fresh: keyFresh(key.fetchedAt, now) };
  },
);

// ---------------------------------------------------------------------------------------------------------------
// Sweep of expired retractions, jobs and mutes (RES-4)
// ---------------------------------------------------------------------------------------------------------------

// Expired retractions are deleted one row per statement, by the full key copied in SQL (RES-4): under statistics a
// real ANALYZE took while the table was small, a batch delete by `(actor_uri, target_uri) IN (…)` planned its lookup by
// actor_uri alone and read every row, live ones included, of each actor in the batch (#1793), while an equality on the
// whole primary key is a one-row lookup. Under statistics a real ANALYZE produces, a sweep reads at most
// 2 * SWEEP_BATCH rows (RES-7).
function sweep(db: Db, now: number): void {
  for (let i = 0; i < SWEEP_BATCH; i++) {
    const written = db.run(
      `DELETE FROM inbound_retractions WHERE (actor_uri, target_uri) =
				(SELECT actor_uri, target_uri FROM inbound_retractions INDEXED BY inbound_retractions_expires
					WHERE expires_at <= ?1 ORDER BY expires_at, actor_uri, target_uri LIMIT 1)`,
      now,
    );
    // rowsWritten counts index entries too: zero only when no row was deleted.
    if (written === 0) {
      break;
    }
  }
  db.run(
    `DELETE FROM inbound_jobs WHERE (kind, key) IN
			(SELECT kind, key FROM inbound_jobs WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    now,
    SWEEP_BATCH,
  );
  // Expired mutes no longer apply (activeMuteSql); their rows go here, through the partial index on expires_at.
  db.run(
    `DELETE FROM mutes WHERE id IN
			(SELECT id FROM mutes WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    new Date(now).toISOString(),
    SWEEP_BATCH,
  );
  sweepQuoteRequests(db, now);
}

// ---------------------------------------------------------------------------------------------------------------
// Local accounts and counters
// ---------------------------------------------------------------------------------------------------------------

type LocalRow = { id: string; uri: string; locked: number; suspended: number };

// A local account by its exact actor URI (ID-5: another spelling is not this actor).
function localAccount(db: Db, uri: string | null): LocalRow | undefined {
  if (uri === null) {
    return undefined;
  }
  return db.first<LocalRow>(
    `SELECT a.id, a.uri, a.locked, NOT ${availableLocalSql("l")} AS suspended
		FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX}
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
		WHERE a.domain IS NULL AND a.uri = ?`,
    uri,
  );
}

function recountLocal(db: Db, ids: Iterable<string>): void {
  for (const id of new Set(ids)) {
    db.run(
      `UPDATE accounts SET
				followers_count = (SELECT COUNT(*) FROM follows WHERE target_account_id = ?1 AND state = 'accepted'),
				following_count = (SELECT COUNT(*) FROM follows WHERE account_id = ?1 AND state = 'accepted')
			WHERE id = ?1 AND domain IS NULL`,
      id,
    );
  }
}

// Removes a follow edge and the follow notifications it caused, as Mastodon destroys them with the follow.
function removeFollow(db: Db, followerId: string, targetId: string): boolean {
  const removed = db.run("DELETE FROM follows WHERE account_id = ? AND target_account_id = ?", followerId, targetId);
  db.run(END_FOLLOW_NOTIFICATIONS_SQL, targetId, followerId);
  return removed > 0;
}

// Accept or Reject of a remote Follow, as an outbound intent delivered to the follower's shared inbox, or its personal
// inbox without one. Its id derives from the Follow it answers (followAnswerActivity).
function recordFollowAnswer(
  db: Db,
  kind: "Accept" | "Reject",
  local: LocalRow,
  follower: RemoteRow,
  followUri: string,
  now: number,
): void {
  recordOutbound(
    db,
    local.id,
    followAnswerActivity(kind, {
      localActorUri: local.uri,
      followerUri: follower.uri,
      followerId: follower.id,
      followUri,
      edgeId: "",
    }),
    now,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The activities
// ---------------------------------------------------------------------------------------------------------------

// What the Store adds to a receive (atStoreTime): its own clock, which ages tracked Like ids (LIKE_RETIRE_AFTER_MS),
// whatever the Worker's clock (`now`) says or however late the call comes.
export type StoreReceiveInput = ReceiveInput & { storeNow: number };

// doorbell: rung by a handler's store of an account other than the sender (a boosted original's author, a Move's
// target).
type HandlerInput = StoreReceiveInput & { doorbell: Doorbell };

type Handler<T extends InboundActivity["type"]> = (
  db: Db,
  actor: RemoteRow,
  activity: Extract<InboundActivity, { type: T }>,
  input: HandlerInput,
) => ReceiveResult;

// Mastodon's ActivityPub::Activity::Follow, for a local target. A Follow whose id is past ACTIVITY_ID_LIMIT is
// ignored before anything is read, as parseActivity refuses it (RES-2, ID-7; docs/mastodon-deviations.md).
const follow: Handler<"Follow"> = (db, actor, activity, { now }) => {
  if (!withinIdentityBound(activity.id, ACTIVITY_ID_LIMIT)) {
    return ignored("id-past-bound");
  }
  const target = localAccount(db, activity.object);
  if (target === undefined || target.suspended === 1) {
    return ignored("unknown-target");
  }
  if (isRetracted(db, actor.uri, activity.id, now)) {
    return ignored("retracted");
  }
  // A follower that blocks the target is not refused: its Follow may arrive after its Block, and Mastodon's
  // Follow#perform (follow.rb:18) refuses only a follower the target blocks. The edge's id stays in SQL (#1779):
  // compared there with the new id, and counted and copied from the row (StoredEdge).
  const existing = db.first<SeekedEdge & { state: string; same: number }>(
    `SELECT CAST(id AS TEXT) AS id, state, ${edgeSameSql("?3")}, ${edgeUriSql("?4")}
		FROM follows INDEXED BY follows_pair WHERE account_id = ?1 AND target_account_id = ?2`,
    actor.id,
    target.id,
    activity.id,
    ACTIVITY_ID_LIMIT,
  );
  const blocked = db.first(`SELECT 1 AS x WHERE ${blockedSql("?1", "?2")}`, target.id, actor.id);
  if (blocked !== undefined) {
    // Refused with a Reject. The id is recorded as dead, so a replay sends no second Reject (ID-7); if it cannot be
    // recorded, no Reject is recorded either.
    if (!retractFollow(db, actor.uri, activity.id, now)) {
      return ignored("retraction-cap");
    }
    recordFollowAnswer(db, "Reject", target, actor, activity.id, now);
    return applied("follow-rejected");
  }
  if (existing?.same === 1) {
    return ignored("duplicate");
  }
  // Every Follow stored from here on defines the pair's next state (its own answer, or the owner's decision on a
  // request), so the pair's answers it replaces that are not leased, and the unexpanded ones, are cancelled and a
  // leased one is superseded (cancelFollowAnswers in deliveries.ts) once nothing below can bail out, in this
  // transaction: every Accept, and a Reject of the generation it takes over (replacedAnswer). Over the bound (RES-6):
  // 503, nothing written.
  const answers = followAnswersOf(db, target.id, actor.id, {
    id: activity.id,
    edgeId: existing?.id ?? null,
    replaces: replacedAnswer,
  });
  if (answers === null) {
    return retryLater("follow-answer-backlog");
  }
  if (existing !== undefined) {
    // A newer generation: the edge takes the new id, and the superseded one is recorded as dead, so a late Undo,
    // or a replay, of it changes nothing (ID-7). A pending request keeps waiting; an accepted follow is accepted
    // again under the new id (Mastodon's fast-forward: the follower lost track of our Accept).
    // Recorded when it is of the sender's origin and not a pair id (retractFollow's rule), checked before the
    // cancellation, so a Follow ignored at the cap cancels nothing; then it is recorded.
    const value = edgeIdOf(db, "follows", existing);
    const stored: StoredEdge | undefined =
      value !== undefined && sameOrigin(value, actor.uri) && !isMisskeyPairId(value)
        ? { table: "follows", id: existing.id }
        : undefined;
    if (stored !== undefined && !canRetract(db, actor.uri, [], now, stored)) {
      return ignored("retraction-cap");
    }
    cancelFollowAnswers(db, answers, now);
    if (stored !== undefined) {
      retractEdge(db, actor.uri, stored, now);
    }
    db.run("UPDATE follows SET uri = ? WHERE id = CAST(? AS INTEGER)", activity.id, existing.id);
    if (existing.state === "pending") {
      return applied("follow-request-updated");
    }
    recordFollowAnswer(db, "Accept", target, actor, activity.id, now);
    return applied("follow-reaccepted");
  }
  cancelFollowAnswers(db, answers, now);
  const state = target.locked === 1 ? "pending" : "accepted";
  db.run(
    "INSERT INTO follows (account_id, target_account_id, state, uri, created_at) VALUES (?, ?, ?, ?, ?)",
    actor.id,
    target.id,
    state,
    activity.id,
    new Date(now).toISOString(),
  );
  if (state === "accepted") {
    recordFollowAnswer(db, "Accept", target, actor, activity.id, now);
  }
  notify(db, {
    recipientId: target.id,
    type: state === "accepted" ? "follow" : "follow_request",
    fromId: actor.id,
    statusId: null,
    now,
  });
  recountLocal(db, [target.id]);
  return applied(state === "accepted" ? "followed" : "follow-requested");
};

// Whether a Follow replaces an unsettled answer of its pair (deliveries.ts followAnswersOf): an Accept (or an imported
// answer of no type), and a Reject of the generation the Follow takes over, one naming the new Follow's id or the
// edge's current one (`named`, compared in SQL). A Reject naming no Follow id or a Misskey pair id cannot be told from
// one of that generation, and a superseded one is never sent again, so those go too. Any other Reject ends or refuses
// an earlier generation Kopje no longer holds and is kept, one whose id is too long to test its shape (`shape` null)
// included, as SQL has shown it names another Follow: the follower's server may still hold it, as a Follow sent before
// it and delivered late cannot be told from a newer one (Mastodon's FollowService sends no new Follow while the
// follower still follows or has requested).
function replacedAnswer(answer: FollowAnswer): boolean {
  return (
    answer.type !== "Reject" ||
    answer.superseded === 1 ||
    answer.unnamed === 1 ||
    answer.named === 1 ||
    (answer.shape !== null && isMisskeyPairId(answer.shape))
  );
}

// Cancels the answers of `followerId`'s pair with the local `targetId` that an Undo of the follower's Follow `undone`
// makes stale (deliveries.ts cancelFollowAnswers): those of the generation it undoes, naming `undone` (compared in
// SQL), and for a Misskey pair id, which names every generation, all of the pair's. The follower withdrew that
// generation itself, so its Accept or Reject sent later would reach the follower's next request through the pair.
// Without a target (an Undo naming the Follow by its id alone, as Mastodon's Undo#handle_reference accepts it), the
// pairs are those of the local accounts with an answer naming `undone` (UNDONE_ANSWER_SIGNERS_SQL), and the Undo is
// refused if any local account's pair with the follower is over the intent bound, as its answers are not all read.
// Returns false over the bound of any pair (RES-6), with nothing written.
// A pair's held Reject (migration 0092_reject_replays) goes by the same rule within each pair: when `undone` names its
// Follow id, byte for byte, or is a Misskey pair id. Without a target, the pairs whose hold names `undone` count among
// the named ones too (HELD_REJECT_SIGNERS_SQL), so the set is shared: a pair id reaches only the pairs found by a
// named answer or a named hold, never another local account's pair by its shape alone. One hold per pair at most.
// `ended`, the follows row a typed Undo ends by its pair (undoRelationship, with the target given): that row's own
// generation goes too, the answers naming its uri (`named`) and a hold naming it, both compared with the stored uri in
// SQL (an import may hold a follow beside its pair's hold: its triggers do not run then, test/import-triggers.test.ts),
// and, for a row stored without one, its Accept, which names no Follow (`accept`, the id followAnswerId gives it:
// `edge_answer`). No Reject naming no Follow is tied to a stored row (Kopje deletes the row before it records its
// Reject), so none is selected by it.
function cancelUndoneAnswers(
  db: Db,
  followerId: string,
  targetId: string | undefined,
  undone: string,
  now: number,
  ended?: { id: string; accept: string | null },
): boolean {
  const pair = isMisskeyPairId(undone);
  let targets = targetId === undefined ? undefined : [targetId];
  if (targets === undefined) {
    const pairs = db.all<{ id: string; n: number; named: number }>(
      UNDONE_ANSWER_SIGNERS_SQL,
      followerId,
      undone,
      FOLLOW_ANSWER_INTENTS + 1,
    );
    if (pairs.some((p) => p.n > FOLLOW_ANSWER_INTENTS)) {
      return false;
    }
    const held = db.all<{ id: string }>(HELD_REJECT_SIGNERS_SQL, followerId, undone);
    targets = [...new Set([...pairs.filter((p) => p.named === 1).map((p) => p.id), ...held.map((h) => h.id)])];
  }
  const found: FollowAnswers[] = [];
  for (const target of targets) {
    const answers = followAnswersOf(db, target, followerId, {
      id: undone,
      edgeId: ended?.id ?? null,
      edgeAnswer: ended?.accept ?? null,
      replaces: (answer) => pair || answer.named === 1 || answer.edge_answer === 1,
    });
    if (answers === null) {
      return false;
    }
    found.push(answers);
  }
  for (const answers of found) {
    cancelFollowAnswers(db, answers, now);
  }
  for (const target of targets) {
    db.run(
      `DELETE FROM reject_replays WHERE account_id = ?1 AND follower_id = ?2
				AND (?4 OR CAST(follow_uri AS BLOB) = CAST(?3 AS BLOB)
					OR CAST(follow_uri AS BLOB) = (SELECT CAST(f.uri AS BLOB) FROM follows f WHERE f.id = CAST(?5 AS INTEGER)))`,
      target,
      followerId,
      undone,
      pair ? 1 : 0,
      ended?.id ?? null,
    );
  }
  return true;
}

// The local accounts whose held Reject of the follower ?1 names the Follow ?2, byte for byte: the follower's holds,
// one per local account at most, through reject_replays_follower.
const HELD_REJECT_SIGNERS_SQL = `SELECT account_id AS id FROM reject_replays INDEXED BY reject_replays_follower
	WHERE follower_id = ?1 AND CAST(follow_uri AS BLOB) = CAST(?2 AS BLOB)`;

// The local accounts (operator-sized, read whole) and their answers to the follower ?1: for each, how many of the pair's
// answers there are, counted up to ?3 (more than FOLLOW_ANSWER_INTENTS refuses the Undo), and whether one of its first
// ?3 names the Follow ?2, byte for byte. Each reads at most ?3 entries of outbound_activities_follow_pair, twice.
export const UNDONE_ANSWER_SIGNERS_SQL = `SELECT l.account_id AS id,
		(SELECT count(*) FROM (SELECT 1 FROM outbound_activities o INDEXED BY outbound_activities_follow_pair
			WHERE o.account_id = l.account_id AND o.follow_pair = ?1 LIMIT ?3)) AS n,
		EXISTS (SELECT 1 FROM (SELECT o.object_uri FROM outbound_activities o INDEXED BY outbound_activities_follow_pair
			WHERE o.account_id = l.account_id AND o.follow_pair = ?1 ORDER BY o.id LIMIT ?3) a WHERE a.object_uri = ?2) AS named
	FROM local_accounts l`;

// Our follow of `actor` that an Accept or Reject answers (ID-6: only the followed side answers), sought as Mastodon's
// Accept and Reject seek it (accept.rb:5-13, reject.rb:5-14):
//   - first by the id: the edge whose uri is the answer's object id, with the actor as its target, whatever else the
//     object says (its type, its members), before the object is read as an answer to anything else (ourFollowById);
//   - then, the object not being one of our QuoteRequests (isQuoteAnswer), by the pair: the edge has no uri (it never
//     named an id: local follows made before outbound delivery existed, and migrated rows), and the embedded Follow
//     (typed so, or untyped) names its follower and the actor (ourFollowByPair).
// An id that names another generation of the edge (the edge has a different uri) answers nothing. The one exception is
// a Reject with Misskey's pair-shaped id (`/follows/<follower>/<followee>`): Misskey rejects a follower it removes with
// the pair, not with our Follow's id, so for a Reject (pairReject) the pair matches our follow whatever its uri. As
// with the pair Undo, a redelivered pair Reject cannot be told from a new one, and ends a later generation too.
type OurFollow = { id: string; follower: string };

// By the id, the local accounts drive, each one's follow of the actor sought by follows_pair (no index holds a follow's
// uri; local accounts are operator-sized: docs/threat-model.md, "Deployment assumptions"). The uri is not unique (an
// import may repeat it): the follow of the follower the object names is probed first by its pair, and only when it does
// not carry the uri does the oldest under the uri answer: the smallest id among the local accounts' point lookups, each
// a scalar subquery so that no statistics can plan a walk of follows (RES-7), the chosen row then read by its key.
function ourFollowById(db: Db, actor: RemoteRow, ref: ActivityRef): OurFollow | undefined {
  if (ref.id === null) {
    return undefined;
  }
  const named = localAccount(db, ref.actor);
  return (
    (named === undefined
      ? undefined
      : db.first<OurFollow>(
          `SELECT CAST(id AS TEXT) AS id, account_id AS follower FROM follows INDEXED BY follows_pair
					WHERE account_id = ? AND target_account_id = ? AND uri = ?`,
          named.id,
          actor.id,
          ref.id,
        )) ??
    db.first<OurFollow>(
      `SELECT CAST(o.id AS TEXT) AS id, o.account_id AS follower FROM follows o
				WHERE o.id = (SELECT min((SELECT f.id FROM follows f INDEXED BY follows_pair
						WHERE f.account_id = l.account_id AND f.target_account_id = ?2 AND f.uri = ?1))
					FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX})`,
      ref.id,
      actor.id,
    )
  );
}

function ourFollowByPair(
  db: Db,
  actor: RemoteRow,
  ref: ActivityRef,
  pairReject = false,
): OurFollow | "not-target" | null {
  if (ref.object !== null && ref.object !== actor.uri) {
    return "not-target";
  }
  if (ref.object === null || (ref.type !== null && ref.type !== "Follow")) {
    return null;
  }
  const follower = localAccount(db, ref.actor);
  if (follower === undefined) {
    return null;
  }
  const anyGeneration = pairReject && ref.id !== null && isMisskeyPairId(ref.id);
  const edge = db.first<{ id: string }>(
    `SELECT CAST(id AS TEXT) AS id FROM follows WHERE account_id = ? AND target_account_id = ?
			AND (uri IS NULL OR ?)`,
    follower.id,
    actor.id,
    anyGeneration ? 1 : 0,
  );
  return edge === undefined ? null : { id: edge.id, follower: follower.id };
}

const accept: Handler<"Accept"> = (db, actor, activity, { now }) => {
  const named = ourFollowById(db, actor, activity.object);
  if (named === undefined && isQuoteAnswer(activity.object)) {
    return acceptOurQuote(db, actor, activity.object.id, activity.result ?? null, now)
      ? applied("quote-accepted")
      : ignored("quote-unchanged");
  }
  // Then our FeatureRequest by its id, before an embedded Follow (accept.rb:4-13, feature-requests.ts).
  const requested = named === undefined ? ourFeatureRequest(db, actor, activity.object.id) : undefined;
  if (requested !== undefined) {
    const outcome = acceptFeatureRequest(db, actor, requested, activity.result ?? null, now);
    // A check of the result is queued due now (feature-requests.ts), which only the job rounds run.
    return outcome === null ? ignored("feature-unchanged") : applied(`feature-${outcome}`, outcome === "check");
  }
  const edge = named ?? ourFollowByPair(db, actor, activity.object);
  if (edge === null || edge === "not-target") {
    return ignored(edge ?? "unknown-follow");
  }
  // The follow takes the acceptance as its time, as Mastodon's accept_follow! creates the Follow then
  // (accept.rb:27-34, follow_request.rb:33-45); the pending guard keeps a duplicate or a replay from moving it.
  const changed = db.run(
    "UPDATE follows SET state = 'accepted', created_at = ? WHERE id = CAST(? AS INTEGER) AND state = 'pending'",
    new Date(now).toISOString(),
    edge.id,
  );
  if (changed === 0) {
    return ignored("duplicate");
  }
  // The one edge it accepted, not a recount of the follower's edges (RES-7): the follower is local (both lookups find
  // only local followers), the target remote, whose counts are its server's. The stored count as presented, so the
  // result is an integer within storedCount's range whatever an import stored (docs/threat-model.md, "account counts").
  db.run(
    `UPDATE accounts SET following_count = min(${presentedCountSql("following_count")} + 1, ${MAX_ACCOUNT_COUNT})
			WHERE id = ? AND domain IS NULL`,
    edge.follower,
  );
  return applied("follow-accepted");
};

// Mastodon's Reject removes our Follow, including an accepted one; quote handling: quotes.ts rejectOurQuote.
const reject: Handler<"Reject"> = (db, actor, activity, { now }) => {
  const named = ourFollowById(db, actor, activity.object);
  if (named === undefined && isQuoteAnswer(activity.object)) {
    return rejectOurQuote(db, actor, activity.object.id, now) ? applied("quote-rejected") : ignored("quote-unchanged");
  }
  // Then our FeatureRequest by its id, before an embedded Follow (reject.rb:4-14, feature-requests.ts).
  const requested = named === undefined ? ourFeatureRequest(db, actor, activity.object.id) : undefined;
  if (requested !== undefined) {
    return rejectFeatureRequest(db, requested, now) ? applied("feature-rejected") : ignored("feature-unchanged");
  }
  const edge = named ?? ourFollowByPair(db, actor, activity.object, true);
  if (edge === null || edge === "not-target") {
    return ignored(edge ?? "unknown-follow");
  }
  db.run("DELETE FROM follows WHERE id = CAST(? AS INTEGER)", edge.id);
  recountLocal(db, [edge.follower]);
  return applied("follow-rejected");
};

// An answer to our QuoteRequest: an inlined QuoteRequest, or its id (the quoting status's uri with #quote-request,
// activities.ts quoteRequestUri), which no Follow of ours carries, untyped or typed with a name Mastodon reads as a
// blank node (an LD-signed body whose context leaves QuoteRequest undefined, ld-signed-body.ts namedAsCompacted:
// Mastodon's Accept and Reject seek the quote by the id whatever the type). Either is matched by its id only (quotes.ts
// answeredQuote), so an inlined QuoteRequest under another id changes nothing (quote-unchanged).
function isQuoteAnswer(ref: ActivityRef): boolean {
  const untyped = ref.type === null || ref.type.startsWith("_:");
  return ref.type === "QuoteRequest" || (untyped && ref.id !== null && ref.id.endsWith("#quote-request"));
}

// The undone types an Undo acts on, as Mastodon's Undo dispatches (undo.rb:4-19): any other type, or one given that is
// no single string (ActivityRef.typeUnread), matches no branch there, a reference by id included, and changes nothing.
// The names read as a Like (LIKE_TYPES) arrive as "Like".
const UNDONE_TYPES: ReadonlySet<string> = new Set(["Follow", "Block", "Like", "Announce", "Accept"]);

// ID-6, as Mastodon's Undo: a Follow or a Block named by its type is sought by the local account its object names, the
// edge from the actor to it whatever its id (undoRelationship); a Like by the status its object names, and an Announce
// by its id or atomUri (undoInteraction); an Accept by the Follow its object names (undoAccept); an undone activity
// given without a type, by its id among the actor's own follows, blocks, tracked Likes and boosts (handle_reference).
// The id must be a string on the actor's origin.
//
// A pair id names every generation of a follow, so it is never recorded as retracted itself: the generation it undid
// is (that Follow's own id), and a later Follow and its Undo by the same pair id work again. The limit: a pair Undo
// delivered again after a new Follow cannot be told from a new Undo, and undoes the new follow.
const undo: Handler<"Undo"> = (db, actor, activity, { now }) => {
  const ref = activity.object;
  // ID-6: only the actor of the undone activity may undo it.
  if (ref.actor !== null && ref.actor !== actor.uri) {
    return ignored("not-own");
  }
  if (ref.id === null) {
    return ignored("unknown-object");
  }
  if (!sameOrigin(ref.id, actor.uri)) {
    return ignored("foreign-object");
  }
  // Decided before anything is read or written: nothing is recorded or cancelled for an Undo that ends nothing.
  if (ref.typeUnread === true || (ref.type !== null && !UNDONE_TYPES.has(ref.type))) {
    return ignored("unsupported-undo");
  }
  if (ref.type === "Follow" || ref.type === "Block") {
    return undoRelationship(db, actor, { ...ref, id: ref.id }, ref.type, now);
  }
  if (ref.type === "Accept") {
    return undoAccept(db, actor, ref.object);
  }
  // A Like named by its type is sought by its object (undo.rb:103-106), which must be a single IRI.
  if (ref.type === "Like" && ref.object === null) {
    return ignored("unknown-target");
  }
  // A retracted id that a favourite or boost still holds is undone all the same (a Delete of it may have recorded the
  // retraction first), so no interaction is stranded behind its own tombstone.
  const held = interactionOf(db, actor, ref.id);
  if (!held && isRetracted(db, actor.uri, ref.id, now)) {
    // A Follow Kopje ended or refused is recorded as retracted too, and its Undo by id still cancels its answers.
    if (ref.type === null && !cancelUndoneAnswers(db, actor.id, localAccount(db, ref.object)?.id, ref.id, now)) {
      return retryLater("follow-answer-backlog");
    }
    return ignored("retracted");
  }
  if (ref.type !== null || held) {
    return undoInteraction(db, actor, { ...ref, id: ref.id }, now);
  }
  type Edge = { target: string };
  // The actor's follows and blocks by uri are walked through their pair indexes: the inbox writes only ones with a local
  // target, but an import does not hold them to it, and no index holds their uri (#1481). The uri is not unique (an
  // import may repeat it): the follow of the account the Undo names, local or not, is probed first by its pair, and only
  // when it does not carry the uri does the oldest under the uri go.
  const named =
    ref.object === null
      ? undefined
      : db.first<{ id: string }>(`SELECT id FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX} WHERE uri = ?`, ref.object);
  const edge =
    (named === undefined
      ? undefined
      : db.first<Edge>(
          `SELECT target_account_id AS target FROM follows INDEXED BY follows_pair
					WHERE account_id = ? AND target_account_id = ? AND uri = ?`,
          actor.id,
          named.id,
          ref.id,
        )) ??
    db.first<Edge>(
      `SELECT target_account_id AS target FROM follows INDEXED BY follows_pair WHERE account_id = ?1 AND uri = ?2
				ORDER BY id LIMIT 1`,
      actor.id,
      ref.id,
    );
  // Everything this Undo records as retracted must fit, or nothing changes (ID-7). The undone activity's type is
  // decided first: a stored block with the id makes it a Block's Undo, always recorded, whatever its id's shape. Only a
  // Follow's pair id names every generation, so it is never recorded. A follow found carries the id itself (both
  // lookups match it), so the id is all there is to record.
  const undoesBlock =
    edge === undefined &&
    db.first("SELECT 1 AS x FROM blocks INDEXED BY blocks_pair WHERE account_id = ? AND uri = ?", actor.id, ref.id) !==
      undefined;
  const retracted = !undoesBlock && isMisskeyPairId(ref.id) ? [] : [ref.id];
  if (!canRetract(db, actor.uri, retracted, now)) {
    // An Undo that matches nothing stored may name a Like or Announce still on its way: answered 503, so its tombstone
    // is not lost (ID-7). One that names a stored follow or block keeps its answer.
    return edge === undefined && !undoesBlock ? retryLater("retraction-cap") : ignored("retraction-cap");
  }
  // The undone generation's answers go (cancelUndoneAnswers), whether or not its edge is still stored.
  if (
    !undoesBlock &&
    !cancelUndoneAnswers(db, actor.id, edge?.target ?? localAccount(db, ref.object)?.id, ref.id, now)
  ) {
    return retryLater("follow-answer-backlog");
  }
  let undone = false;
  if (edge !== undefined) {
    undone = removeFollow(db, actor.id, edge.target);
    recountLocal(db, [edge.target]);
  }
  if (!undone) {
    undone = db.run("DELETE FROM blocks INDEXED BY blocks_pair WHERE account_id = ? AND uri = ?", actor.id, ref.id) > 0;
  }
  // Recorded whether or not the target was found: an Undo that overtook its activity keeps it from applying later,
  // and a replay of an undone activity does not restore it (ID-7). Likes and Announces check it too.
  for (const uri of retracted) {
    retract(db, actor.uri, uri, now);
  }
  return undone ? applied("undone") : applied("retraction-recorded");
};

// Undo of an Accept of a local account's Follow (ID-6, #1775), as Mastodon's undo_accept (undo.rb:85-87): the accepted
// follow of the actor (the Follow's target) whose uri is, byte for byte, the Follow id the Accept's object names goes
// back to a request, as revoke_request! (follow.rb:40-43) makes a FollowRequest of it (at the follower's follow limit
// too, where that FollowRequest fails its FollowLimitValidator and Mastodon changes nothing: mastodon-deviations.md):
// the row stays pending with its id, options and time, and what the follow's destroy ends there goes, the follower's
// list membership of the actor (list_accounts' cascade), its endorsement (remove_endorsements) and its one edge from
// the follower's following count. The time kept is the latest acceptance's, where revoke_request! dates the new
// request by the revocation, so a pending row's time is its first request's or its latest acceptance's. The Follow is
// retired (retireFollow), so nothing sends it again. A pending follow, an id-less one, or none: nothing. Nothing is
// recorded either way (no delete_later!), so the Accept delivered again accepts the follow again, as on Mastodon, and
// takes its own time as the acceptance (accept). The uri is not unique (an import may repeat it), so the oldest follow
// carrying it answers: each local account's follow of the actor is read by its pair (follows_pair, one row) in a scalar
// subquery, a point lookup per local account (operator-sized: docs/threat-model.md, "Deployment assumptions") that no
// plan makes a walk of follows or a Bloom filter over it under stale statistics (RES-7).
function undoAccept(db: Db, actor: RemoteRow, followUri: string | null): ReceiveResult {
  if (followUri === null) {
    return ignored("unknown-follow");
  }
  const follow = db.first<OurFollow>(
    `WITH candidates AS MATERIALIZED (
				SELECT l.account_id AS follower, (SELECT f.id FROM follows f INDEXED BY follows_pair
						WHERE f.account_id = l.account_id AND f.target_account_id = ?2 AND f.uri = ?1 AND f.state = 'accepted') AS id
				FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX})
			SELECT CAST(id AS TEXT) AS id, follower FROM candidates WHERE id IS NOT NULL ORDER BY candidates.id LIMIT 1`,
    followUri,
    actor.id,
  );
  if (follow === undefined) {
    return ignored("unknown-follow");
  }
  db.run("UPDATE follows SET state = 'pending' WHERE id = CAST(? AS INTEGER)", follow.id);
  retireFollow(db, follow.follower, followUri);
  db.run(
    `DELETE FROM list_accounts WHERE account_id = ?2
			AND list_id IN (SELECT id FROM lists INDEXED BY lists_account WHERE account_id = ?1)`,
    follow.follower,
    actor.id,
  );
  db.run("DELETE FROM account_pins WHERE account_id = ? AND target_account_id = ?", follow.follower, actor.id);
  db.run(
    "UPDATE accounts SET following_count = max(following_count - 1, 0) WHERE id = ? AND domain IS NULL",
    follow.follower,
  );
  return applied("follow-unaccepted");
}

// Undo of a Follow or a Block named by its type (ID-6, #1773), as Mastodon's (undo.rb:89-101, :116-126): the local
// account the undone activity's object names, by its exact actor URI, else nothing is changed or recorded (Mastodon
// returns before its delete_later!); then the edge from the actor (the verified sender, the pair's first element) to
// that account, whatever id it carries, unless the undone id has a live retraction (ID-7: a generation Kopje saw end
// is not reached by its late Undo). An edge stored without an id (an import's) ends so too. The undone id and the
// ended edge's are recorded, a Follow's pair id excepted, and with a Follow the answers of both generations go, the
// Accept of an id-less edge included (cancelUndoneAnswers).
function undoRelationship(
  db: Db,
  actor: RemoteRow,
  ref: ActivityRef & { id: string },
  type: "Follow" | "Block",
  now: number,
): ReceiveResult {
  const target = localAccount(db, ref.object);
  if (target === undefined) {
    return ignored("unknown-target");
  }
  const follow = type === "Follow";
  if (isRetracted(db, actor.uri, ref.id, now)) {
    // A Follow Kopje ended or refused is recorded as retracted too, and its Undo still cancels its answers.
    if (follow && !cancelUndoneAnswers(db, actor.id, target.id, ref.id, now)) {
      return retryLater("follow-answer-backlog");
    }
    return ignored("retracted");
  }
  // The edge's uri is classified whole, read only within ACTIVITY_ID_LIMIT bytes, the bound of a stored activity id;
  // its bytes stay in SQL (an import's may be malformed UTF-8, which decodes lossily): whether it is the undone id is
  // compared there, and its retraction is copied from the row (retractEdge). A uri past the bound (an import's, or a
  // Follow or Block an earlier release stored before the inbox bounded their ids) is not recorded, nor taken for a
  // pair id: the edge ends, and only the undone id is recorded (docs/threat-model.md, accepted risks).
  const edge = db.first<{ id: string; unnamed: number; same: number; uri: string | null }>(
    `SELECT CAST(id AS TEXT) AS id, uri IS NULL AS unnamed, coalesce(CAST(uri AS BLOB) = CAST(?3 AS BLOB), 0) AS same,
			CASE WHEN length(CAST(uri AS BLOB)) <= ?4 THEN CAST(uri AS TEXT) END AS uri
			FROM ${follow ? "follows INDEXED BY follows_pair" : "blocks INDEXED BY blocks_pair"}
			WHERE account_id = ?1 AND target_account_id = ?2`,
    actor.id,
    target.id,
    ref.id,
    ACTIVITY_ID_LIMIT,
  );
  const undone = follow && isMisskeyPairId(ref.id) ? [] : [ref.id];
  const stored: StoredEdge | undefined =
    edge !== undefined &&
    edge.uri !== null &&
    edge.same === 0 &&
    sameOrigin(edge.uri, actor.uri) &&
    !(follow && isMisskeyPairId(edge.uri))
      ? { table: follow ? "follows" : "blocks", id: edge.id }
      : undefined;
  if (!canRetract(db, actor.uri, undone, now, stored)) {
    return ignored("retraction-cap");
  }
  if (
    follow &&
    !cancelUndoneAnswers(
      db,
      actor.id,
      target.id,
      ref.id,
      now,
      edge === undefined
        ? undefined
        : {
            id: edge.id,
            accept:
              edge.unnamed === 1
                ? followAnswerId("Accept", { localActorUri: target.uri, followUri: null, edgeId: edge.id })
                : null,
          },
    )
  ) {
    return retryLater("follow-answer-backlog");
  }
  // Recorded whether or not an edge was found (Mastodon's delete_later!): an Undo that overtook its activity keeps it
  // from applying later, and a replay of an undone activity does not restore it (ID-7). The edge's own uri is copied
  // from its row before the row goes.
  if (stored !== undefined) {
    retractEdge(db, actor.uri, stored, now);
  }
  if (edge !== undefined) {
    if (follow) {
      removeFollow(db, actor.id, target.id);
      recountLocal(db, [target.id]);
    } else {
      db.run(
        "DELETE FROM blocks INDEXED BY blocks_pair WHERE account_id = ? AND target_account_id = ?",
        actor.id,
        target.id,
      );
    }
  }
  for (const uri of undone) {
    retract(db, actor.uri, uri, now);
  }
  return edge === undefined ? applied("retraction-recorded") : applied("undone");
}

// Mastodon's ActivityPub::Activity::Block (block.rb:14-16): the blocker's accepted follow ends with a Reject, as
// UnfollowService#unfollow! answers a remote follower of a local account (unfollow_service.rb:35-36), the local
// account's follow and request end, then the block is recorded. The blocker's pending request stays, for the owner to
// authorize or reject as any other. The ended follow's id is recorded as retracted, so a replayed Follow does not
// restore it (ID-7), and its Reject withdraws it: an Accept of it still waiting is superseded, never sent (NET-2).
const block: Handler<"Block"> = (db, actor, activity, { now }) => {
  if (!withinIdentityBound(activity.id, ACTIVITY_ID_LIMIT)) {
    return ignored("id-past-bound");
  }
  const target = localAccount(db, activity.object);
  if (target === undefined) {
    return ignored("unknown-target");
  }
  if (isRetracted(db, actor.uri, activity.id, now)) {
    return ignored("retracted");
  }
  // The edges' ids stay in SQL (#1779): compared there with the new id, and counted and copied from the row
  // (StoredEdge).
  const existing = db.first<SeekedEdge & { same: number }>(
    `SELECT CAST(id AS TEXT) AS id, ${edgeSameSql("?3")}, ${edgeUriSql("?4")}
		FROM blocks INDEXED BY blocks_pair WHERE account_id = ?1 AND target_account_id = ?2`,
    actor.id,
    target.id,
    activity.id,
    ACTIVITY_ID_LIMIT,
  );
  if (existing !== undefined) {
    if (existing.same === 1) {
      return ignored("duplicate");
    }
    // A new id for the same block: the old one is recorded as retracted first, so a redelivery of it after an Undo
    // of the new one does not bring the block back (ID-7). If it cannot be recorded (not TEXT, another origin, or
    // the cap), nothing changes.
    if (existing.form !== "none") {
      const value = edgeIdOf(db, "blocks", existing);
      const stored: StoredEdge = { table: "blocks", id: existing.id };
      if (value === undefined || !sameOrigin(value, actor.uri) || !canRetract(db, actor.uri, [], now, stored)) {
        return ignored("retraction-cap");
      }
      retractEdge(db, actor.uri, stored, now);
    }
    db.run("UPDATE blocks SET uri = ? WHERE id = CAST(? AS INTEGER)", activity.id, existing.id);
    return applied("block-updated");
  }
  const accepted = db.first<SeekedEdge>(
    `SELECT CAST(id AS TEXT) AS id, ${edgeUriSql("?3")} FROM follows INDEXED BY follows_pair
		WHERE account_id = ?1 AND target_account_id = ?2 AND state = 'accepted'`,
    actor.id,
    target.id,
    ACTIVITY_ID_LIMIT,
  );
  if (accepted !== undefined) {
    // The ended follow's generation must be recorded, or the Block changes nothing (ID-7): a pair id needs no record
    // (retractFollow's rule), and an id of another origin or not TEXT cannot be. The id is read once, and the Reject
    // names it as read; one whose JSON form is past the inbox body bound (only an import's) is refused before any
    // write, as no Follow could have carried it.
    const value = edgeIdOf(db, "follows", accepted);
    if (accepted.form !== "none") {
      if (value === undefined) {
        return ignored("retraction-cap");
      }
      const stored: StoredEdge | undefined = isMisskeyPairId(value) ? undefined : { table: "follows", id: accepted.id };
      if (stored !== undefined && (!sameOrigin(value, actor.uri) || !canRetract(db, actor.uri, [], now, stored))) {
        return ignored("retraction-cap");
      }
      if (jsonStringBytes(value) > INBOX_BODY_LIMIT) {
        return ignored("id-past-bound");
      }
      if (stored !== undefined) {
        retractEdge(db, actor.uri, stored, now);
      }
    }
    removeFollow(db, actor.id, target.id);
    recordOutbound(
      db,
      target.id,
      followAnswerActivity("Reject", {
        localActorUri: target.uri,
        followerUri: actor.uri,
        followerId: actor.id,
        followUri: value ?? null,
        edgeId: accepted.id,
      }),
      now,
      { withdraws: true },
    );
  }
  // Mastodon's UnfollowService: the local account's follow of the blocker ends, and is undone there too.
  unfollowRemote(db, target, actor, now);
  db.run(
    "INSERT INTO blocks (account_id, target_account_id, uri, created_at) VALUES (?, ?, ?, ?)",
    actor.id,
    target.id,
    activity.id,
    new Date(now).toISOString(),
  );
  recountLocal(db, [target.id]);
  return applied("blocked");
};

// Mastodon's ActivityPub::Activity::Move and MoveWorker. The Move is a job keyed by its id: the first delivery fixes
// the target and the newest follow it covers (bound), carries local blocks and mutes over, and moves the first batch;
// later batches come from the Queue or cron. A replay continues the job and never moves a follow made after it.
const move: Handler<"Move"> = (db, actor, activity, input) => {
  const { now, origin, doorbell } = input;
  const job = db.first<{ done_at: number | null }>(
    "SELECT done_at FROM inbound_jobs WHERE kind = 'move' AND key = ?",
    activity.id,
  );
  if (job !== undefined) {
    if (job.done_at !== null) {
      return ignored("duplicate");
    }
    return applied("moved", runJobBatch(db, { kind: "move", key: activity.id }, now) === "advanced");
  }
  let targetId: string;
  if ("local" in activity.target) {
    const local = localAccount(db, activity.target.local);
    const aliases = db.first<{ also_known_as: string }>(
      "SELECT also_known_as FROM local_accounts WHERE account_id = ?",
      local?.id ?? "",
    );
    // ID-4: a local target must list the actor among its aliases.
    if (local === undefined || local.suspended === 1 || aliases === undefined) {
      return ignored("unknown-target");
    }
    if (!(JSON.parse(aliases.also_known_as) as unknown[]).includes(actor.uri)) {
      return ignored("not-alias");
    }
    targetId = local.id;
  } else {
    // A target stored since the Worker read its revision (ID-1): the alias check was made on a document that is no
    // longer current, so the Move waits for a retry, which fetches the target again (ID-4).
    const remote = upsertRemoteActor(db, activity.target.document, origin, now, activity.target.revision);
    if (remote === "superseded") {
      retryLater("target-changed");
    }
    if (remote === undefined) {
      return ignored("unknown-target");
    }
    targetId = remote.id;
    // The target's fresh document asked for its sync (its collections, or its own move left pending): rung for.
    doorbell.syncWaiting ||= remote.syncWaiting;
  }
  if (targetId === actor.id) {
    return ignored("self-move");
  }
  // A target that has moved, or whose move its fresh document left being resolved, takes no follower
  // (moveTargetHeldSql): the job covers none ('0') and ends at its first batch.
  const held = db.first(`SELECT 1 AS x WHERE ${moveTargetHeldSql("?1")}`, targetId) !== undefined;
  const bound = held
    ? "0"
    : (db.first<{ bound: string | null }>(
        "SELECT CAST(max(id) AS TEXT) AS bound FROM follows WHERE target_account_id = ? AND state = 'accepted'",
        actor.id,
      )?.bound ?? "0");
  db.run(
    `INSERT INTO inbound_jobs (kind, key, actor_uri, target_account_id, bound, cursor, created_at)
		VALUES ('move', ?, ?, ?, ?, '0', ?)`,
    activity.id,
    actor.uri,
    targetId,
    bound,
    now,
  );
  // The source shows the move (Mastodon's move.rb:18), set once, when the job is first written: a replay of a known
  // Move writes nothing, and a later document of the source sets or clears it again (upsertRemoteActor). It issues a
  // new revision of the source (DocumentRevision), so a document of it fetched before the Move never clears it (ID-4),
  // and ends a move its document left pending (move_pending, which the bound of 0125_account_move_pending requires 0
  // beside a move): the collection sync never resolves the older declaration; the claim the pending move opened is
  // counted off first (countOffMoveClaim).
  countOffMoveClaim(db, actor.id);
  db.run(
    `UPDATE accounts SET moved_to_account_id = ?2, move_pending = 0,
			document_revision = ${nextDocumentRevisionSql("document_revision")}
		WHERE id = ?1 AND domain IS NOT NULL AND ?2 <> ?1`,
    actor.id,
    targetId,
  );
  const carried = [new Date(now).toISOString(), MOVE_MAX_CARRIED] as const;
  const blockers = db.all<{ account_id: string }>(
    `INSERT INTO blocks (account_id, target_account_id, created_at)
		SELECT b.account_id, ?2, ?3 FROM blocks b JOIN local_accounts l ON l.account_id = b.account_id
		WHERE b.target_account_id = ?1 AND b.account_id <> ?2 ORDER BY b.id LIMIT ?4
		ON CONFLICT DO NOTHING
		RETURNING account_id`,
    actor.id,
    targetId,
    ...carried,
  );
  // MoveWorker#carry_blocks_over! carries a block by BlockService, whose handle_collections ends the blocker's
  // memberships in the target's collections and the target's in the blocker's: a newly carried block severs them as a
  // local block does (#1589's D25, threat-model.md ID-9), each pair within severCollections' bound (one row a
  // collection of either account), at most MOVE_MAX_CARRIED pairs.
  let severed = false;
  for (const { account_id } of blockers) {
    severed = severCollections(db, account_id, targetId, now) || severed;
  }
  db.run(
    `INSERT INTO mutes (account_id, target_account_id, hide_notifications, expires_at, created_at)
		SELECT m.account_id, ?2, m.hide_notifications, m.expires_at, ?3 FROM mutes m
		WHERE m.target_account_id = ?1 AND m.account_id <> ?2 AND ${activeMuteSql("m", "?3")} ORDER BY m.id LIMIT ?4
		ON CONFLICT (account_id, target_account_id) DO UPDATE SET hide_notifications = excluded.hide_notifications,
			expires_at = excluded.expires_at, created_at = excluded.created_at
		WHERE NOT ${activeMuteSql("mutes", "?3")}`,
    actor.id,
    targetId,
    ...carried,
  );
  return applied("moved", runJobBatch(db, { kind: "move", key: activity.id }, now) === "advanced" || severed);
};

// Moves the next MOVE_BATCH local followers covered by the Move. Returns whether any remain.
function moveBatch(db: Db, key: string, now: number): boolean {
  const job = db.first<{ actor_uri: string; target_account_id: string; bound: string; cursor: string }>(
    "SELECT actor_uri, target_account_id, bound, cursor FROM inbound_jobs WHERE kind = 'move' AND key = ? AND done_at IS NULL",
    key,
  );
  const source = job === undefined ? undefined : remoteAccount(db, job.actor_uri);
  const target =
    job === undefined
      ? undefined
      : db.first<{ id: string; uri: string; local: number; locked: number; held: number }>(
          `SELECT id, uri, domain IS NULL AS local, locked, ${moveTargetHeldSql("?1")} AS held
					FROM accounts WHERE id = ?1`,
          job.target_account_id,
        );
  // Checked before every batch: a Move whose source or target has since deleted itself, or whose source has become
  // unavailable (R38: suspended), ends here, before it changes anything (ID-7: a purged actor gets no new follows); so
  // does one whose target has since moved or has a move being resolved (moveTargetHeldSql), so the followers left keep
  // the source.
  if (
    job === undefined ||
    source === undefined ||
    target === undefined ||
    isDeletedActor(db, source.uri, now) ||
    db.first(`SELECT 1 AS x WHERE ${availableSql("?1")}`, source.id) === undefined ||
    (target.local === 0 && isDeletedActor(db, target.uri, now)) ||
    target.held === 1
  ) {
    finishJob(db, "move", key, now);
    return false;
  }
  const followers = db.all<{
    edge: string;
    id: string;
    show_reblogs: number;
    notify: number;
    languages: string | null;
  }>(
    `SELECT CAST(f.id AS TEXT) AS edge, f.account_id AS id, f.show_reblogs, f.notify, f.languages FROM follows f
		JOIN local_accounts l ON l.account_id = f.account_id
		WHERE f.target_account_id = ? AND f.state = 'accepted'
			AND f.id > CAST(? AS INTEGER) AND f.id <= CAST(? AS INTEGER)
		ORDER BY f.id LIMIT ?`,
    source.id,
    job.cursor,
    job.bound,
    MOVE_BATCH,
  );
  const changed: string[] = [target.id];
  for (const follower of followers) {
    changed.push(follower.id);
    // FollowService: a follow the follower could not make itself is not made for it, and then nothing changes for
    // this follower: Mastodon's FollowMigrationService raises before its UnfollowService runs (UnfollowFollowWorker
    // rescues it), so the follow of the source and its list memberships stay.
    if (db.first(`SELECT 1 AS x WHERE ${followableBySql("?2", "?1")}`, follower.id, target.id) === undefined) {
      continue;
    }
    // The follower's lists that hold the source, read before the unfollow takes it out of them (migration
    // 0007_list_members): FollowMigrationService#migrate_list_accounts! puts the target in them.
    const lists = listsHolding(db, follower.id, source.id);
    // Mastodon's MoveWorker: UnfollowService for the source (undone there), FollowService for the target.
    const local = db.first<LocalRow>(
      "SELECT a.id, a.uri, a.locked, 0 AS suspended FROM accounts a WHERE a.id = ?",
      follower.id,
    );
    if (local !== undefined) {
      unfollowRemote(db, local, source, now);
    }
    const state = target.local === 1 && target.locked === 0 ? "accepted" : "pending";
    const edge = db.first<{ id: string }>(
      `INSERT INTO follows (account_id, target_account_id, state, show_reblogs, notify, languages, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING CAST(id AS TEXT) AS id`,
      follower.id,
      target.id,
      state,
      follower.show_reblogs,
      follower.notify,
      follower.languages,
      new Date(now).toISOString(),
    );
    // The target is followed now, or was already (followed or asked), so it may be a member of those lists.
    db.run(
      "INSERT OR IGNORE INTO list_accounts (list_id, account_id) SELECT value, ? FROM json_each(?)",
      target.id,
      JSON.stringify(lists),
    );
    if (edge === undefined) {
      continue;
    }
    if (target.local === 1) {
      const type = state === "accepted" ? "follow" : "follow_request";
      notify(db, { recipientId: target.id, type, fromId: follower.id, statusId: null, now });
    } else if (local !== undefined) {
      // A Follow of the remote target, pending until its Accept (as the follow API records it).
      const uri = followUri(local.uri, edge.id);
      db.run("UPDATE follows SET uri = ? WHERE id = CAST(? AS INTEGER)", uri, edge.id);
      recordOutbound(
        db,
        local.id,
        followActivity({ followUri: uri, actorUri: local.uri, targetUri: target.uri, targetId: target.id }),
        now,
      );
    }
  }
  recountLocal(db, changed);
  const last = followers.at(-1)?.edge ?? job.bound;
  const more = db.first(
    `SELECT 1 AS x FROM follows f JOIN local_accounts l ON l.account_id = f.account_id
		WHERE f.target_account_id = ? AND f.state = 'accepted' AND f.id > CAST(? AS INTEGER) AND f.id <= CAST(? AS INTEGER)`,
    source.id,
    last,
    job.bound,
  );
  if (more === undefined) {
    finishJob(db, "move", key, now);
    return false;
  }
  db.run("UPDATE inbound_jobs SET cursor = ? WHERE kind = 'move' AND key = ?", last, key);
  return true;
}

// A finished job is fresh again: its attempts counted failures since its last advance.
function finishJob(db: Db, kind: JobKind, key: string, now: number): void {
  db.run(
    `UPDATE inbound_jobs SET done_at = ?, expires_at = ?, ${FRESH_ATTEMPTS_SQL}
		WHERE kind = ? AND key = ? AND done_at IS NULL`,
    now,
    now + JOB_RETENTION_MS,
    kind,
    key,
  );
}

// The actor document itself was stored before the handler ran (input.actor, or the embedded profile over it or over
// the stored row: input.profile); receive answers retryLater instead of running it when that store was superseded
// (upsertRemoteActor, upsertEmbeddedActor), so a document reaching it was stored. An embedded actor the Worker could
// not read applies nothing (profile null), as Mastodon's ProcessAccountService drops it.
const updateActor: Handler<"UpdateActor"> = (_db, _actor, _activity, input) =>
  input.profile === null
    ? ignored("invalid-actor")
    : input.actor === null && input.profile === undefined
      ? ignored("no-document")
      : applied("actor-updated");

// Mastodon's DeleteAccountService for a remote account, as a durable job: the purge job (the actor's tombstone) is
// written with the first batch, and each batch removes a bounded part of what the account has (purgeBatch); the
// account row goes with the last one. The account is unavailable from this transaction on (accounts.deleted_at,
// availableSql), so nothing of it is shown while the batches remove it, whatever order they remove it in. Started by
// the actor's own Delete (deleteActor) and by a 410 at its URI (actorGone). Returns whether a batch is left.
function startActorDeletion(db: Db, actor: { id: string; uri: string }, now: number): boolean {
  // A finished purge whose tombstone expired before the sweep removed it (the actor was stored again since) starts
  // over, so this purge runs to its end and renews the tombstone.
  db.run(
    `INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('purge', ?1, ?1, ?2)
		ON CONFLICT (kind, key) DO UPDATE SET cursor = NULL, done_at = NULL, expires_at = NULL,
			created_at = excluded.created_at, ${FRESH_ATTEMPTS_SQL}
		WHERE done_at IS NOT NULL`,
    actor.uri,
    now,
  );
  // A move its document left pending ends here, before the purge's first batch deletes its sync (purgeBatch), so no
  // account is pending without a sync to end it (0125_account_move_pending).
  db.run(
    "UPDATE accounts SET deleted_at = COALESCE(deleted_at, ?), move_pending = 0 WHERE id = ? AND domain IS NOT NULL",
    new Date(now).toISOString(),
    actor.id,
  );
  return runJobBatch(db, { kind: "purge", key: actor.uri }, now) === "advanced";
}

const deleteActor: Handler<"DeleteActor"> = (db, actor, _activity, { now }) =>
  applied("actor-deleted", startActorDeletion(db, actor, now));

// As Mastodon's FetchRemoteActorService#queue_deletion! (v4.7.5): a stored remote actor whose own URI answered 410,
// with no redirect (federation/actor-gone.ts decides that), is deleted as by its Delete (startActorDeletion), only
// while the revision the Worker read before that fetch holds (ID-1's fence, revisionHolds): a 410 fetched before
// another store of the actor committed changes nothing. No row (no tombstone for an actor never stored), a local row
// (ID-3) or one whose deletion has started: nothing. jobsPending asks the Worker for a round.
export type ActorGoneInput = { uri: string; revision: DocumentRevision; now: number };

export const actorGone = writeOperation<ActorGoneInput, { jobsPending: boolean }>((db, { uri, revision, now }) => {
  if (!revisionHolds(db, uri, revision)) {
    return { jobsPending: false };
  }
  const actor = db.first<{ id: string }>(
    `SELECT a.id FROM accounts a WHERE a.uri = ? AND a.domain IS NOT NULL AND ${foundSql("a")}`,
    uri,
  );
  return { jobsPending: actor !== undefined && startActorDeletion(db, { id: actor.id, uri }, now) };
});

// One batch of a deleted actor's purge (RES-6). Every row the batch writes counts against PURGE_BATCH, measured with
// SQLite's total_changes() so that nothing escapes the count: deletions, counter recounts, and the Undo intent of a
// local boost and its target chunks. Each step is limited beforehand to what is left, so a batch never writes more
// than PURGE_BATCH rows:
//   1. the account's list memberships, the endorsements of it and the notes on it, its follows, notifications,
//      mentions, favourites (their tracked Like ids first) and keys, with the counters they counted;
//   2. local boosts of its statuses, each original's forwards staged first (stageForwards, the status's own delete
//      job may hold them): each boost's Undo is recorded once (withdrawLocalBoost; the job's cursor keeps
//      the boost being withdrawn), its targets are written a chunk per row over as many batches as they need
//      (stageRetraction), and the delivery rounds expand them in their own bounded steps; then the boost is deleted
//      like any status, its receipts included, and its booster's count recounted;
//   3. remote boosts of its statuses, then its own statuses;
//   4. once nothing else of it is left, the blocks and mutes of it, which filter what remains until then.
// A status is deleted only once its children (edits, media, mentions, tags, favourites and their tracked Like ids,
// bookmarks, notifications, receipts, boosts and the reply links to it) are gone, so deleting it cascades nothing.
// Local media is detached for the media sweep, never deleted here. Returns
// whether anything remains; when nothing does, the account row goes and the job is done.
export function purgeBatch(db: Db, uri: string, now: number, budget = new JobBudget(db, PURGE_BATCH)): boolean {
  const account = remoteAccount(db, uri);
  if (account === undefined) {
    finishJob(db, "purge", uri, now);
    return false;
  }
  const id = account.id;
  // Its cached files (remote-media.ts: profile images, and its attachments' files and icons): every slot retired, its
  // object doomed, before anything else; the next batch resumes while one remains.
  if (budget.progress(() => retireAccountSlots(db, id, budget, now)) === "more") {
    return true;
  }
  purgeRelationships(db, id, budget);
  withdrawLocalBoosts(db, { kind: "purge", key: uri }, "o.account_id", id, budget, now);
  while (budget.left() > 0) {
    const status = db.first<{ id: string }>(
      `SELECT r.id FROM statuses o INDEXED BY statuses_account
				CROSS JOIN statuses r INDEXED BY statuses_reblog ON r.reblog_of_id = o.id
				LEFT JOIN local_accounts l ON l.account_id = r.account_id
			WHERE o.account_id = ?1 AND r.reblog_of_id IS NOT NULL AND l.account_id IS NULL
			UNION ALL SELECT * FROM (SELECT id FROM statuses WHERE account_id = ?1 ORDER BY id)
			LIMIT 1`,
      id,
    );
    // Barrier 2: the forwards of each of its statuses, which that status's delete job recorded, are staged before it
    // goes (a remote boost of them holds none: one seek of its job).
    if (
      status === undefined ||
      !stageForwards(db, status.id, budget) ||
      !deleteStatusWithin(db, status.id, budget, now)
    ) {
      break;
    }
  }
  // Blocks and mutes of the account go last, once nothing they filter is left: no status, mention, reply link or
  // notification of it.
  const others = accountHasRows(db, id, false);
  if (!others) {
    spend(
      db,
      budget,
      {
        ids: `SELECT CAST(id AS TEXT) AS id FROM (SELECT id FROM blocks INDEXED BY blocks_pair WHERE account_id = ?1
				UNION ALL SELECT id FROM blocks INDEXED BY blocks_target WHERE target_account_id = ?1) LIMIT ?2`,
        each: "DELETE FROM blocks WHERE id = CAST(?1 AS INTEGER)",
      },
      id,
    );
    spend(
      db,
      budget,
      {
        ids: "SELECT CAST(id AS TEXT) AS id FROM mutes INDEXED BY mutes_target WHERE target_account_id = ?1 LIMIT ?2",
        each: "DELETE FROM mutes WHERE id = CAST(?1 AS INTEGER)",
      },
      id,
    );
  }
  // The final account delete, its account_trend_reviews row (cascaded, one at most) and the job's completion are three
  // more rows.
  if (others || budget.left() < 3 || accountHasRows(db, id)) {
    return true;
  }
  budget.progress(() => db.run("DELETE FROM accounts WHERE id = ? AND domain IS NOT NULL", id));
  finishJob(db, "purge", uri, now);
  return false;
}

// The rows a purge or delete batch may still write (PURGE_BATCH less every row changed since the batch began), and
// whether the batch advanced its job: the rows changed by its progress writes, every spend() and each write
// wrapped in progress(). A progress write changes a row only when it moves the job on: it deletes, detaches, hides
// or stages what is still there, or moves a cursor forward (stageRetraction saves its staging's cursor only when it
// moved), so a batch that repeats it over unchanged state counts none. Recounts, the cursor's reset, the job's end
// and its attempts are not progress. A pending batch without progress stalled (runJobBatch).
class JobBudget extends RowBudget {
  #progress = 0;

  // No write wrapped in progress() calls progress() itself, so each row is counted once.
  progress<T>(write: () => T): T {
    const before = totalChanges(this.db);
    try {
      return write();
    } finally {
      this.#progress += totalChanges(this.db) - before;
    }
  }

  advanced(): boolean {
    return this.#progress > 0;
  }
}

// Runs a write limited to the rows left, a progress write: `write` (a statement, or a ByIds write's selection) takes
// the row limit as its last parameter, so it writes only what is still to remove.
function spend(db: Db, budget: JobBudget, write: string | ByIds, ...params: SqlStorageValue[]): number {
  const left = budget.left();
  if (left === 0) {
    return 0;
  }
  return budget.progress(() =>
    typeof write === "string" ? db.run(write, ...params, left) : writeEach(db, write, ...params, left),
  );
}

// The first ?2 reports of the account ?1 in the order reports_target_state holds them (resolution state, then id), so
// the window is one bounded range of the index (purgeRelationships).
const REPORT_WINDOW = `SELECT id FROM reports INDEXED BY reports_target_state WHERE target_account_id = ?1
	ORDER BY (action_taken_at IS NULL), id LIMIT ?2`;

// The first ?2 reports by the account ?1, in reports_account_state's order, as REPORT_WINDOW.
const REPORTER_WINDOW = `SELECT id FROM reports INDEXED BY reports_account_state WHERE account_id = ?1
	ORDER BY (action_taken_at IS NULL), id LIMIT ?2`;

// The first ?2 notifications from the account ?1 by id, one bounded range of notifications_from.
const SENDER_WINDOW = `SELECT id FROM notifications INDEXED BY notifications_from WHERE from_account_id = ?1
	ORDER BY id LIMIT ?2`;

// The reports of a window (REPORT_WINDOW, REPORTER_WINDOW) of the account ?1, child-first so no delete cascades, as
// Mastodon's DeleteAccountService destroys an account's reports and targeted_reports: the pushes of their admin.report
// notifications (as many as the budget has left), then the notifications (one per report and recipient, migration
// 0040_report_notifications), then the reports. Each statement reads only the window, as many reports as the budget
// has left, and takes what it deletes from them: a report waits until its notifications are gone, a notification
// until its pushes are, so every row written is counted and none is read past the window, however many reports the
// account has or made.
function purgeReports(db: Db, budget: JobBudget, id: string, window: string): void {
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(d.id AS TEXT) AS id FROM (${window}) w
				CROSS JOIN notifications n INDEXED BY notifications_report ON n.report_id = w.id
				CROSS JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = n.id LIMIT ?2`,
      each: "DELETE FROM push_deliveries WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(n.id AS TEXT) AS id FROM (${window}) w
				CROSS JOIN notifications n INDEXED BY notifications_report ON n.report_id = w.id
			WHERE NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.notification_id = n.id) LIMIT ?2`,
      each: "DELETE FROM notifications WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(w.id AS TEXT) AS id FROM (${window}) w
			WHERE NOT EXISTS (SELECT 1 FROM notifications n WHERE n.report_id = w.id) LIMIT ?2`,
      each: "DELETE FROM reports WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
}

// The first ?2 items of the account ?1 in any collection, one bounded range of collection_items_account.
const MEMBER_ITEMS_WINDOW =
  "SELECT id FROM collection_items INDEXED BY collection_items_account WHERE account_id = ?1 LIMIT ?2";

// The first ?2 items of the collections of the account ?1 (MAX_STORED_ITEMS each), by collection.
const OWNED_ITEMS_WINDOW = `SELECT i.id FROM collections c INDEXED BY collections_account
	CROSS JOIN collection_items i INDEXED BY collection_items_order ON i.collection_id = c.id
	WHERE c.account_id = ?1 LIMIT ?2`;

// The first ?2 collections of the account ?1 (MAX_STORED_COLLECTIONS).
const OWNED_COLLECTIONS_WINDOW =
  "SELECT id FROM collections INDEXED BY collections_account WHERE account_id = ?1 LIMIT ?2";

// The tables a collection's delete cascades to, which purgeCollectionRows empties first for a window of collections
// (and for its items, with OWNED_ITEMS_WINDOW), so the purge's delete of a collection cascades nothing;
// test/cascade-guard.test.ts checks the list against the schema.
export const COLLECTION_CHILDREN: readonly string[] = [
  "push_deliveries",
  "notifications",
  "collection_items",
  "status_collections",
];

// The items or collections of a window of the account ?1 (`key` the notifications column naming them), child-first
// so no delete cascades, as purgeReports: the pushes of their notifications (as many as the budget has left), then the
// notifications left without one (notifications_collection_item, notifications_collection), then for collections the
// statuses' references to them (status_collections_collection: MAX_TAGGING_STATUSES a collection), then the rows of
// the window: its items, whose one notification each (0107) the step before deleted, as it leaves the budget empty
// while one remains, or its collections left without an item, a notification or a reference. Each statement reads only
// the window and takes what the budget has left.
function purgeCollectionRows(
  db: Db,
  budget: JobBudget,
  id: string,
  window: string,
  key: "collection_item_id" | "collection_id",
): void {
  const index = key === "collection_item_id" ? "notifications_collection_item" : "notifications_collection";
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(d.id AS TEXT) AS id FROM (${window}) w
				CROSS JOIN notifications n INDEXED BY ${index} ON n.${key} = w.id
				CROSS JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = n.id LIMIT ?2`,
      each: "DELETE FROM push_deliveries WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(n.id AS TEXT) AS id FROM (${window}) w
				CROSS JOIN notifications n INDEXED BY ${index} ON n.${key} = w.id
			WHERE NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.notification_id = n.id) LIMIT ?2`,
      each: "DELETE FROM notifications WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  if (key === "collection_id") {
    spend(
      db,
      budget,
      {
        ids: `SELECT json_array(r.status_id, r.collection_id) AS id FROM (${window}) w
					CROSS JOIN status_collections r INDEXED BY status_collections_collection ON r.collection_id = w.id LIMIT ?2`,
        each: "DELETE FROM status_collections WHERE status_id = ?1 ->> 0 AND collection_id = ?1 ->> 1",
      },
      id,
    );
  }
  const notified = `EXISTS (SELECT 1 FROM notifications n INDEXED BY ${index} WHERE n.${key} = w.id)`;
  spend(
    db,
    budget,
    key === "collection_item_id"
      ? {
          ids: `SELECT w.id FROM (${window}) w LIMIT ?2`,
          each: `DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id = ?1`,
        }
      : {
          ids: `SELECT w.id FROM (${window}) w
				WHERE NOT EXISTS (SELECT 1 FROM collection_items i INDEXED BY collection_items_order WHERE i.collection_id = w.id)
					AND NOT ${notified}
					AND NOT EXISTS (SELECT 1 FROM status_collections r INDEXED BY status_collections_collection
						WHERE r.collection_id = w.id) LIMIT ?2`,
          each: `DELETE FROM collections INDEXED BY ${COLLECTIONS_ID_INDEX} WHERE id = ?1`,
        },
    id,
  );
}

// The first ?2 favourites of the account ?1 by id (favourites_account), so the purge reads one bounded range for
// their tracked Like ids and for the favourites themselves, however many the account has (purgeRelationships).
const FAVOURITE_WINDOW = "SELECT id, status_id FROM favourites WHERE account_id = ?1 ORDER BY id LIMIT ?2";

function purgeRelationships(db: Db, id: string, budget: JobBudget): void {
  // The account's list memberships and endorsements go before its follows: a follow's delete also deletes the followed
  // account's rows in the follower's lists and its endorsement (migrations 0007_list_members and
  // 0014_account_notes_and_pins), and with them gone it deletes none, so a follow stays within PURGED_FOLLOW_ROWS.
  // Until they are all gone, the budget is spent and no follow is read.
  spend(
    db,
    budget,
    `DELETE FROM list_accounts WHERE account_id = ?1
			AND list_id IN (SELECT list_id FROM list_accounts WHERE account_id = ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    `DELETE FROM account_pins WHERE target_account_id = ?1
			AND account_id IN (SELECT account_id FROM account_pins WHERE target_account_id = ?1 LIMIT ?2)`,
    id,
  );
  // Local users' private notes on the account.
  spend(
    db,
    budget,
    `DELETE FROM account_notes WHERE target_account_id = ?1
			AND account_id IN (SELECT account_id FROM account_notes WHERE target_account_id = ?1 LIMIT ?2)`,
    id,
  );
  // Local users' dismissals of the account from their suggestions (migration 0050_follow_recommendation_mutes).
  spend(
    db,
    budget,
    `DELETE FROM follow_recommendation_mutes WHERE target_account_id = ?1
			AND account_id IN (SELECT account_id FROM follow_recommendation_mutes WHERE target_account_id = ?1 LIMIT ?2)`,
    id,
  );
  // The accounts that name it as their move (PURGED_ACCOUNT_REFERENCES), each cleared by its key.
  for (const reference of PURGED_ACCOUNT_REFERENCES) {
    if (reference.retire) continue;
    spend(
      db,
      budget,
      {
        ids: `SELECT id FROM ${reference.table} INDEXED BY ${reference.index} WHERE ${reference.column} = ?1 LIMIT ?2`,
        each: `UPDATE ${reference.table} SET ${reference.column} = NULL WHERE id = ?1`,
      },
      id,
    );
  }
  // Its held Rejects (migration 0092_reject_replays), one per local account at most, each deleted by its key and
  // cascading nothing, so the account's delete cascades none.
  spend(
    db,
    budget,
    {
      ids: "SELECT CAST(id AS TEXT) AS id FROM reject_replays INDEXED BY reject_replays_follower WHERE follower_id = ?1 LIMIT ?2",
      each: "DELETE FROM reject_replays WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  // A follow's delete, the held handshake it cascades to (migration 0088_handshake_replays, one at most) and its local
  // side's recount: PURGED_FOLLOW_ROWS each at most.
  // Its follows of either side, each side through its own index (an OR of the two lets statistics older than the
  // Store's growth scan the follows: RES-7), the first of both in the order of their ids as text.
  const follows = db.all<{ id: string; other: string }>(
    `SELECT id, other FROM (
			SELECT * FROM (SELECT CAST(id AS TEXT) AS id, target_account_id AS other FROM follows INDEXED BY follows_pair
				WHERE account_id = ?1 ORDER BY 1 LIMIT ?2)
			UNION ALL SELECT * FROM (SELECT CAST(id AS TEXT), account_id FROM follows INDEXED BY follows_target
				WHERE target_account_id = ?1 ORDER BY 1 LIMIT ?2))
		ORDER BY id LIMIT ?2`,
    id,
    Math.floor(budget.left() / PURGED_FOLLOW_ROWS),
  );
  budget.progress(() => {
    for (const follow of follows) {
      db.run("DELETE FROM follows WHERE id = CAST(? AS INTEGER)", follow.id);
    }
  });
  recountLocal(
    db,
    follows.map((f) => f.other),
  );
  // The tracked Like ids of its first favourites (FAVOURITE_WINDOW), at most MAX_TRACKED_LIKES each; then each
  // favourite of the window that tracks none: its delete and its status's recount, two rows, cascading nothing.
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(l.id AS TEXT) AS id FROM (${FAVOURITE_WINDOW}) w
				CROSS JOIN favourite_likes l INDEXED BY favourite_likes_favourite ON l.favourite_id = w.id LIMIT ?2`,
      each: "DELETE FROM favourite_likes WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  const favourites = db.all<{ id: string; status: string }>(
    `SELECT CAST(w.id AS TEXT) AS id, w.status_id AS status FROM (${FAVOURITE_WINDOW}) w
		WHERE NOT EXISTS (SELECT 1 FROM favourite_likes l WHERE l.favourite_id = w.id)`,
    id,
    Math.floor(budget.left() / 2),
  );
  budget.progress(() => {
    for (const favourite of favourites) {
      db.run("DELETE FROM favourites WHERE id = CAST(? AS INTEGER)", favourite.id);
    }
  });
  for (const status of new Set(favourites.map((f) => f.status))) {
    recountStatus(db, status);
  }
  // The reports of the account and by it (migrations 0022_reports and 0054_remote_reports), each window child-first
  // (purgeReports), before its other notifications: a report's admin.report is from its reporter.
  purgeReports(db, budget, id, REPORT_WINDOW);
  purgeReports(db, budget, id, REPORTER_WINDOW);
  // Its other notifications, child-first from its first ones by id (SENDER_WINDOW): their pushes (as many as the
  // budget has left), then each notification left without one, so no delete cascades.
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(d.id AS TEXT) AS id FROM (${SENDER_WINDOW}) w
				CROSS JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = w.id LIMIT ?2`,
      each: "DELETE FROM push_deliveries WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(w.id AS TEXT) AS id FROM (${SENDER_WINDOW}) w
			WHERE NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.notification_id = w.id) LIMIT ?2`,
      each: "DELETE FROM notifications WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  // The local users' notification permissions for the account, its requests to them and the jobs of those answered
  // (migration 0020_notification_policies), any number of each.
  spend(
    db,
    budget,
    `DELETE FROM notification_permissions WHERE from_account_id = ?1
			AND account_id IN (SELECT account_id FROM notification_permissions WHERE from_account_id = ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(id AS TEXT) AS id FROM notification_requests INDEXED BY notification_requests_from
				WHERE from_account_id = ?1 LIMIT ?2`,
      each: "DELETE FROM notification_requests WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  spend(
    db,
    budget,
    {
      ids: `SELECT CAST(id AS TEXT) AS id FROM notification_request_jobs INDEXED BY notification_request_jobs_from
				WHERE from_account_id = ?1 LIMIT ?2`,
      each: "DELETE FROM notification_request_jobs WHERE id = CAST(?1 AS INTEGER)",
    },
    id,
  );
  // Its pins and featured hashtags, at most MAX_REMOTE_PINS and MAX_FEATURED_TAGS, the sync of them that waits
  // and its pending pinned statuses (migration 0025_remote_collections).
  spend(
    db,
    budget,
    `DELETE FROM status_pins WHERE account_id = ?1
			AND status_id IN (SELECT status_id FROM status_pins WHERE account_id = ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    `DELETE FROM featured_tags INDEXED BY ${FEATURED_TAGS_ID_INDEX}
			WHERE id IN (SELECT id FROM featured_tags INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX} WHERE account_id = ? LIMIT ?)`,
    id,
  );
  spend(
    db,
    budget,
    `DELETE FROM collection_pins_pending WHERE account_id = ?1
			AND uri IN (SELECT uri FROM collection_pins_pending WHERE account_id = ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    "DELETE FROM collection_syncs WHERE account_id IN (SELECT account_id FROM collection_syncs WHERE account_id = ? LIMIT ?)",
    id,
  );
  // Its items in any collection, then the items of its collections (MAX_STORED_ITEMS each), then each of its
  // collections (MAX_STORED_COLLECTIONS) left without one, so no delete cascades (migration 0103_collections); each
  // window child-first (purgeCollectionRows): its notifications' pushes, then those notifications (migration
  // 0107_collection_notifications), then the rows left without one.
  purgeCollectionRows(db, budget, id, MEMBER_ITEMS_WINDOW, "collection_item_id");
  purgeCollectionRows(db, budget, id, OWNED_ITEMS_WINDOW, "collection_item_id");
  purgeCollectionRows(db, budget, id, OWNED_COLLECTIONS_WINDOW, "collection_id");
  // Its collections' item-check quota (domain/collection-checks.ts): one row at most.
  spend(
    db,
    budget,
    `DELETE FROM collection_check_quotas
			WHERE account_id IN (SELECT account_id FROM collection_check_quotas WHERE account_id = ? LIMIT ?)`,
    id,
  );
  // Its profile link verification (domain/remote-field-links.ts): one row at most.
  spend(
    db,
    budget,
    `DELETE FROM remote_field_links
			WHERE account_id IN (SELECT account_id FROM remote_field_links WHERE account_id = ? LIMIT ?)`,
    id,
  );
  // Its votes (the polls keep their counts).
  budget.progress(() => deleteAccountVotes(db, id, budget.left()));
  spend(
    db,
    budget,
    `DELETE FROM status_mentions WHERE account_id = ?1
			AND status_id IN (SELECT status_id FROM status_mentions WHERE account_id = ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET in_reply_to_account_id = NULL
		WHERE id IN (SELECT id FROM statuses INDEXED BY statuses_in_reply_to_account
			WHERE in_reply_to_account_id = ?1 AND account_id <> ?1 LIMIT ?2)`,
    id,
  );
  spend(
    db,
    budget,
    `DELETE FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id IN (SELECT id FROM media_attachments
			INDEXED BY media_attachments_account WHERE account_id = ? AND status_id IS NULL AND file_token IS NULL LIMIT ?)
			AND ${NO_MEDIA_SLOT}`,
    id,
  );
  spend(
    db,
    budget,
    "DELETE FROM remote_keys WHERE key_id IN (SELECT key_id FROM remote_keys WHERE account_id = ? LIMIT ?)",
    id,
  );
  spend(
    db,
    budget,
    `DELETE FROM inbound_jobs WHERE kind = 'move' AND key IN
			(SELECT key FROM inbound_jobs WHERE kind = 'move' AND target_account_id = ? LIMIT ?)`,
    id,
  );
}

type JobKind = "purge" | "move" | "delete";

// Local boosts of the originals `column` = `id` selects (an account's statuses, or one status), each original's
// forwards staged before any of its boosts is touched (stageForwards: on the status's delete job and on its author's
// purge alike, so no forward is left when either removes the boosts), each boost withdrawn once
// (the job's cursor holds the boost whose Undo is recorded; a boost its booster unboosted is withdrawn already, its
// Undo recorded by statuses.ts removeReblog), then deleted like any status (its receipts a batch at a time), and its
// booster's statuses_count recounted. The originals drive, each one's boosts, withdrawn ones included, sought through
// statuses_reblog (RES-7).
function withdrawLocalBoosts(
  db: Db,
  job: { kind: JobKind; key: string },
  column: "o.account_id" | "o.id",
  id: string,
  budget: JobBudget,
  now: number,
): void {
  while (budget.left() > 0) {
    const cursor = db.first<{ cursor: string | null }>(
      "SELECT cursor FROM inbound_jobs WHERE kind = ? AND key = ?",
      job.kind,
      job.key,
    )?.cursor;
    const boost = db.first<{ id: string; uri: string; booster: string; withdrawn: number; original: string }>(
      `SELECT r.id, r.uri, r.account_id AS booster, r.withdrawn, o.id AS original
			FROM statuses o INDEXED BY ${column === "o.id" ? STATUSES_ID_INDEX : "statuses_account"}
				CROSS JOIN statuses r INDEXED BY statuses_reblog ON r.reblog_of_id = o.id
				CROSS JOIN local_accounts l ON l.account_id = r.account_id
			WHERE ${column} = ? AND r.reblog_of_id IS NOT NULL ORDER BY r.id = ? DESC, r.id LIMIT 1`,
      id,
      cursor ?? "",
    );
    if (boost === undefined) {
      return;
    }
    // The original's forwards are staged before any of its boosts, withdrawn ones included, is touched (VIS-3).
    if (!stageForwards(db, boost.original, budget)) {
      return;
    }
    // A boost is withdrawn once by whichever reaches it first (its booster's unboost, a status's deletion or its
    // author's purge): the boost row's own marker says its Undo is recorded, however long the intent itself lives (it goes once its
    // deliveries settle), and both jobs wait for the intent to finish staging before they delete the receipts and
    // the boost, which takes the marker with it.
    if (cursor !== boost.id && boost.withdrawn === 0) {
      // The Undo intent and the earlier intents about the boost it supersedes, then the marker (with the copy on a
      // quote row of the boost an import marked local, migration 0091_live_local_quotes) and the cursor.
      const withdrawn = budget.progress(() => {
        if (!withdrawLocalBoost(db, boost.id, now, budget.left() - 3)) {
          return false;
        }
        db.run("UPDATE statuses SET withdrawn = 1 WHERE id = ?", boost.id);
        db.run("UPDATE inbound_jobs SET cursor = ? WHERE kind = ? AND key = ?", boost.id, job.kind, job.key);
        return true;
      });
      if (!withdrawn) {
        return;
      }
    }
    // Its targets, a chunk per row, over as many batches as they need; the receipts stay until all are written.
    if (!budget.progress(() => stageRetraction(db, boost.booster, boost.uri, budget.left()))) {
      return;
    }
    // The boost's deletion, its booster's recount and the cursor's reset.
    if (!deleteStatusWithin(db, boost.id, budget, now, 2)) {
      return;
    }
    recountStatuses(db, boost.booster);
    db.run("UPDATE inbound_jobs SET cursor = NULL WHERE kind = ? AND key = ?", job.kind, job.key);
  }
}

// That no cache slot (remote-media.ts) names the attachment row a delete takes: a remote row goes only once its slots
// are retired, so none is left naming a row that is gone.
const NO_MEDIA_SLOT = `NOT EXISTS (SELECT 1 FROM remote_media r INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX}
	WHERE r.owner_id = media_attachments.id AND r.kind IN ('attachment', 'thumbnail'))`;

// The tables whose rows name a status (a foreign key to statuses.id that cascades or sets null), each with its
// column and its bounded delete or detach statements, in order: `?1` the status id, `?2` the row limit.
// deleteStatusWithin spends each statement and deletes the status only once none of these tables names it, so a new
// child table goes here, or its rows would go in the status's delete unbounded; test/cascade-guard.test.ts checks the
// list against the schema. A table below another child (`parent`, whose rows it names by `column`) comes before it,
// with the existence check (`exists`, of `?1`) that joins through it. A table that names a child's rows without a
// foreign key (`references`, a logical reference no delete cascades to) comes right before it, with its existence
// check and its `retire` step, a progress write within the budget's rows. Votes (deletePollVotes) and the status's
// replies and boosts have their own steps.
export const STATUS_CHILDREN: readonly {
  table: string;
  column: string;
  parent?: string;
  references?: string;
  exists?: string;
  retire?: (db: Db, statusId: string, budget: { left(): number }, now: number) => void;
  remove: readonly (string | ByIds)[];
}[] = [
  {
    table: "status_edits",
    column: "status_id",
    remove: [
      {
        ids: "SELECT CAST(id AS TEXT) AS id FROM status_edits INDEXED BY status_edits_status WHERE status_id = ?1 LIMIT ?2",
        each: "DELETE FROM status_edits WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  // The cache slots of its remote attachments (remote-media.ts retireStatusMediaSlots): each retired, its object
  // doomed, before the attachment row it names may go.
  {
    table: "remote_media",
    column: "owner_id",
    references: "media_attachments",
    // Within the window the retire step reads: a slot past it names a row the media entry's check still finds.
    exists: `EXISTS (SELECT 1 FROM (${statusMediaWindowSql("?1")}) w
			CROSS JOIN remote_media r INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX} ON r.owner_id = w.id
			WHERE w.file_token IS NULL AND r.kind IN ('attachment', 'thumbnail'))`,
    // A call, not the function: its binding is read as it runs, whatever order the modules load in.
    retire: (db, statusId, budget, now) => retireStatusMediaSlots(db, statusId, budget, now),
    remove: [],
  },
  // Local uploads, also those an edit dropped, are detached for the media sweep, which deletes their R2 objects
  // (gc_at DOOMED_AT: due at once; media-gc.ts imports nothing that reaches this module, so the list can be built as the
  // module loads); remote rows only name URLs, and one goes once no cache slot names it.
  {
    table: "media_attachments",
    column: "status_id",
    remove: [
      `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX}
			SET status_id = NULL, position = 0, shown = 1, ${gcAtSet("DOOMED")}
			WHERE id IN (SELECT id FROM media_attachments INDEXED BY media_attachments_status
				WHERE status_id = ?1 AND file_token IS NOT NULL LIMIT ?2)`,
      `DELETE FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX}
			WHERE id IN (SELECT id FROM media_attachments INDEXED BY media_attachments_status
				WHERE status_id = ? AND file_token IS NULL LIMIT ?)
				AND ${NO_MEDIA_SLOT}`,
    ],
  },
  {
    table: "status_mentions",
    column: "status_id",
    remove: [
      `DELETE FROM status_mentions WHERE status_id = ?1
			AND account_id IN (SELECT account_id FROM status_mentions WHERE status_id = ?1 LIMIT ?2)`,
    ],
  },
  {
    table: "status_tags",
    column: "status_id",
    remove: [
      "DELETE FROM status_tags WHERE status_id = ?1 AND name IN (SELECT name FROM status_tags WHERE status_id = ?1 LIMIT ?2)",
    ],
  },
  // The collections it tags (migration 0120_tagged_collections): MAX_TAGGED_COLLECTIONS at most, by key.
  {
    table: "status_collections",
    column: "status_id",
    remove: [
      `DELETE FROM status_collections WHERE status_id = ?1
			AND collection_id IN (SELECT collection_id FROM status_collections WHERE status_id = ?1 LIMIT ?2)`,
    ],
  },
  // The tracked Like ids of the status's favourites (migration 0052_favourite_likes), at most MAX_TRACKED_LIKES per
  // favourite, read from the status's first favourites; then the favourites that track none, so none cascades.
  {
    table: "favourite_likes",
    column: "favourite_id",
    parent: "favourites",
    exists:
      "EXISTS (SELECT 1 FROM favourites f JOIN favourite_likes l ON l.favourite_id = f.id WHERE f.status_id = ?1)",
    remove: [
      {
        ids: `SELECT CAST(l.id AS TEXT) AS id FROM
					(SELECT id FROM favourites INDEXED BY favourites_status WHERE status_id = ?1 ORDER BY id LIMIT ?2) w
					CROSS JOIN favourite_likes l INDEXED BY favourite_likes_favourite ON l.favourite_id = w.id LIMIT ?2`,
        each: "DELETE FROM favourite_likes WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  {
    table: "favourites",
    column: "status_id",
    remove: [
      {
        ids: `SELECT CAST(w.id AS TEXT) AS id
					FROM (SELECT id FROM favourites INDEXED BY favourites_status WHERE status_id = ?1 ORDER BY id LIMIT ?2) w
					WHERE NOT EXISTS (SELECT 1 FROM favourite_likes l WHERE l.favourite_id = w.id)`,
        each: "DELETE FROM favourites WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  {
    table: "bookmarks",
    column: "status_id",
    remove: [
      {
        ids: "SELECT CAST(id AS TEXT) AS id FROM bookmarks INDEXED BY bookmarks_pair WHERE status_id = ?1 LIMIT ?2",
        each: "DELETE FROM bookmarks WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  // The pushes of the status's notifications (migration 0002_web_push), read from its first notifications by id, as
  // many as the batch has rows left, however many one notification holds; then the notifications that hold none, so
  // none cascades (as the purge's sender window, purgeRelationships).
  {
    table: "push_deliveries",
    column: "notification_id",
    parent: "notifications",
    exists:
      "EXISTS (SELECT 1 FROM notifications n JOIN push_deliveries d ON d.notification_id = n.id WHERE n.status_id = ?1)",
    remove: [
      {
        ids: `SELECT CAST(d.id AS TEXT) AS id FROM
					(SELECT id FROM notifications INDEXED BY notifications_status WHERE status_id = ?1 ORDER BY id LIMIT ?2) w
					CROSS JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = w.id LIMIT ?2`,
        each: "DELETE FROM push_deliveries WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  {
    table: "notifications",
    column: "status_id",
    remove: [
      {
        ids: `SELECT CAST(w.id AS TEXT) AS id FROM
					(SELECT id FROM notifications INDEXED BY notifications_status WHERE status_id = ?1 ORDER BY id LIMIT ?2) w
					WHERE NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.notification_id = w.id)`,
        each: "DELETE FROM notifications WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  // Pins of the status (migrations 0018_status_pins_and_conversation_mutes and 0025_remote_collections): only its
  // author pins it, so one row at most.
  {
    table: "status_pins",
    column: "status_id",
    remove: [
      `DELETE FROM status_pins WHERE status_id = ?1
			AND account_id IN (SELECT account_id FROM status_pins WHERE status_id = ?1 LIMIT ?2)`,
    ],
  },
  // Filters naming the status (migration 0012_filters): any number of them, of any accounts.
  {
    table: "filter_statuses",
    column: "status_id",
    remove: [
      `DELETE FROM filter_statuses INDEXED BY ${FILTER_STATUSES_ID_INDEX}
			WHERE id IN (SELECT id FROM filter_statuses INDEXED BY filter_statuses_status WHERE status_id = ? LIMIT ?)`,
    ],
  },
  // Notification requests whose last status it is (migration 0020_notification_policies): one per recipient and
  // sender, any number of recipients; the request stays, without a last status (ON DELETE SET NULL, as Mastodon's
  // foreign key nullifies it).
  {
    table: "notification_requests",
    column: "last_status_id",
    remove: [
      {
        ids: `SELECT CAST(id AS TEXT) AS id FROM notification_requests INDEXED BY notification_requests_last_status
					WHERE last_status_id = ?1 LIMIT ?2`,
        each: "UPDATE notification_requests SET last_status_id = NULL WHERE id = CAST(?1 AS INTEGER)",
      },
    ],
  },
  // Receipts of a withdrawn local boost are deleted here, a batch at a time, after its Undo has taken them as targets.
  {
    table: "outbound_receipts",
    column: "status_id",
    remove: [
      `DELETE FROM outbound_receipts WHERE status_id = ?1
			AND inbox_url IN (SELECT inbox_url FROM outbound_receipts WHERE status_id = ?1 LIMIT ?2)`,
    ],
  },
  // The conversations holding the status (migration 0009_conversations): one row per conversation, which a status
  // can join again under other participants after an Update, so any number. Each delete fires the trigger
  // conversation_statuses_removed, which writes that conversation once (AccountConversation.remove_status) and, when
  // its owner streams `direct`, the owner's mark before it and the mark's journal row (migration 0032_streaming_lists),
  // so a batch takes a fourth of the rows left.
  {
    table: "conversation_statuses",
    column: "status_id",
    remove: [
      `DELETE FROM conversation_statuses WHERE status_id = ?1
			AND conversation_id IN (SELECT conversation_id FROM conversation_statuses WHERE status_id = ?1 LIMIT CAST(?2 / 4 AS INTEGER))`,
    ],
  },
  // Quotes of the status (migration 0033_quotes): any number, of any accounts. Each is detached, an accepted one
  // becoming deleted in the same statement (the quotes CHECK refuses an accepted quote without its target), its work
  // ended; an accepted one also takes itself off this status's count (the trigger quotes_count_changed) and, for a
  // quote of a local status, has Kopje's authorization retired (the trigger quotes_authorization_retired records it in
  // quote_revocations) and its state change journaled for its quoting status (the trigger stream_quote_state, while
  // someone listens), so a batch takes a fourth of the rows left. A quote in another state keeps it: nothing journaled.
  {
    table: "quotes",
    column: "quoted_status_id",
    remove: [
      `UPDATE quotes INDEXED BY ${QUOTES_STATUS_INDEX}
			SET quoted_status_id = NULL, quoted_account_id = NULL, generation = ${NEW_GENERATION}, lease_until = NULL,
				state = CASE state WHEN 'accepted' THEN 'deleted' ELSE state END, verify_after = NULL, authorization_id = NULL
			WHERE status_id IN (SELECT status_id FROM quotes WHERE quoted_status_id = ?1 LIMIT CAST(?2 / 4 AS INTEGER))`,
    ],
  },
  // The status's own quote, one row at most: deleted before the status, so it never cascades, with the count of its
  // target when it was accepted (the trigger quotes_count_deleted) and, for a quote of a local status still holding
  // Kopje's authorization (a purge: a Delete of the status retires it first, retireQuoteOf), its quote_revocations row
  // (quotes_authorization_deleted), so it takes a third of the rows left. With fewer than three rows left it deletes
  // nothing, and the next batch takes it.
  {
    table: "quotes",
    column: "status_id",
    remove: [
      `DELETE FROM quotes INDEXED BY ${QUOTES_STATUS_INDEX}
			WHERE status_id IN (SELECT status_id FROM quotes WHERE status_id = ?1 LIMIT CAST(?2 / 3 AS INTEGER))`,
    ],
  },
  // A replies walk's scan cursor of the status, and the debts it is the root or the owed status of (migration
  // 0106_reply_walk_debts, reply-walk-debts.ts): a root's debts by its primary key, a status's by
  // reply_walk_debts_depth.
  {
    table: "reply_walk_cursors",
    column: "status_id",
    remove: [
      "DELETE FROM reply_walk_cursors WHERE status_id IN (SELECT status_id FROM reply_walk_cursors WHERE status_id = ?1 LIMIT ?2)",
    ],
  },
  {
    table: "reply_walk_debts",
    column: "root_id",
    remove: [
      "DELETE FROM reply_walk_debts WHERE root_id = ?1 AND status_id IN (SELECT status_id FROM reply_walk_debts WHERE root_id = ?1 LIMIT ?2)",
    ],
  },
  {
    table: "reply_walk_debts",
    column: "status_id",
    remove: [
      "DELETE FROM reply_walk_debts WHERE status_id = ?1 AND root_id IN (SELECT root_id FROM reply_walk_debts INDEXED BY reply_walk_debts_depth WHERE status_id = ?1 LIMIT ?2)",
    ],
  },
];

const STATUS_CHILDREN_EXIST = STATUS_CHILDREN.map(
  (child) => child.exists ?? `EXISTS (SELECT 1 FROM ${child.table} WHERE ${child.column} = ?1)`,
).join(" OR ");

// Deletes a status's children within the budget, and the status itself once none remain (so nothing cascades).
// `after` is how many rows the caller writes once the status is gone. Returns whether the status is gone.
function deleteStatusWithin(db: Db, statusId: string, budget: JobBudget, now: number, after = 0): boolean {
  const row = db.first<{ parent: string | null; original: string | null }>(
    "SELECT in_reply_to_id AS parent, reblog_of_id AS original FROM statuses WHERE id = ?",
    statusId,
  );
  if (row === undefined) {
    return true;
  }
  // The votes in its poll; the poll itself, one row, goes with the status.
  budget.progress(() => deletePollVotes(db, statusId, budget.left()));
  for (const child of STATUS_CHILDREN) {
    const retire = child.retire;
    if (retire !== undefined) {
      budget.progress(() => retire(db, statusId, budget, now));
    }
    for (const write of child.remove) {
      spend(db, budget, write, statusId);
    }
  }
  spend(
    db,
    budget,
    `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET in_reply_to_id = NULL
		WHERE id IN (SELECT id FROM statuses INDEXED BY statuses_in_reply_to WHERE in_reply_to_id = ? LIMIT ?)`,
    statusId,
  );
  const children = db.first(
    `SELECT 1 AS x WHERE ${STATUS_CHILDREN_EXIST}
			OR EXISTS (SELECT 1 FROM statuses INDEXED BY statuses_in_reply_to WHERE in_reply_to_id = ?1)
			OR EXISTS (SELECT 1 FROM statuses INDEXED BY statuses_reblog WHERE reblog_of_id = ?1)`,
    statusId,
  );
  // The status's delete writes at most seven rows: the status, its poll, its trend_statuses, status_trend_reviews and
  // status_cards rows (cascaded, one each at most), the account's last status (moved back by the trigger of migration
  // 0021_directory when it is the account's newest), and the recount of its parent or of its original (a status is
  // never both a reply and a boost); `after` is the caller's rows after it.
  if (children !== undefined || hasPollVotes(db, { statusId }) || budget.left() < 7 + after) {
    return false;
  }
  budget.progress(() => db.run("DELETE FROM statuses WHERE id = ?", statusId));
  recountStatus(db, row.parent);
  // An original being removed itself (removalBegunSql) is not recounted: each recount reads all its boosts and
  // favourites, so removing its boosts one by one would read their square.
  if (
    row.original !== null &&
    db.first(
      `SELECT 1 AS x FROM statuses o JOIN accounts a ON a.id = o.account_id
			WHERE o.id = ? AND ${removalBegunSql("o", "a")}`,
      row.original,
    ) === undefined
  ) {
    recountStatus(db, row.original);
  }
  return true;
}

// What of a remote account its purge removes before the account row (a foreign key to accounts.id that cascades or
// sets null), each with the condition on `?1`, the account id, that finds a row left. accountHasRows tests them all,
// and the purge deletes the account only once none holds, so a new table naming accounts goes here, or its rows would
// go in the account's delete unbounded; test/cascade-guard.test.ts checks the list against the schema. `filter`
// marks the blocks and mutes, which go last (see purgeBatch). Votes are checked apart (hasPollVotes).
export const PURGED_ACCOUNT_CHILDREN: readonly { table: string; check: string; filter?: true }[] = [
  { table: "statuses", check: "account_id = ?1" },
  { table: "favourites", check: "account_id = ?1" },
  { table: "favourite_likes", check: "favourite_id IN (SELECT id FROM favourites WHERE account_id = ?1)" },
  { table: "follows", check: "account_id = ?1" },
  { table: "follows", check: "target_account_id = ?1" },
  { table: "reject_replays", check: "follower_id = ?1" },
  { table: "blocks", check: "account_id = ?1", filter: true },
  { table: "blocks", check: "target_account_id = ?1", filter: true },
  { table: "mutes", check: "target_account_id = ?1", filter: true },
  { table: "list_accounts", check: "account_id = ?1" },
  { table: "account_pins", check: "target_account_id = ?1" },
  { table: "account_notes", check: "target_account_id = ?1" },
  { table: "follow_recommendation_mutes", check: "target_account_id = ?1" },
  { table: "notifications", check: "from_account_id = ?1" },
  { table: "notification_permissions", check: "from_account_id = ?1" },
  { table: "notification_requests", check: "from_account_id = ?1" },
  { table: "notification_request_jobs", check: "from_account_id = ?1" },
  { table: "status_mentions", check: "account_id = ?1" },
  { table: "statuses", check: "in_reply_to_account_id = ?1" },
  { table: "media_attachments", check: "account_id = ?1" },
  { table: "remote_keys", check: "account_id = ?1" },
  { table: "inbound_jobs", check: "target_account_id = ?1" },
  { table: "reports", check: "target_account_id = ?1" },
  { table: "reports", check: "account_id = ?1" },
  { table: "status_pins", check: "account_id = ?1" },
  { table: "featured_tags", check: "account_id = ?1" },
  { table: "collection_syncs", check: "account_id = ?1" },
  { table: "remote_field_links", check: "account_id = ?1" },
  { table: "collection_pins_pending", check: "account_id = ?1" },
  { table: "collection_items", check: "account_id = ?1" },
  { table: "collections", check: "account_id = ?1" },
  { table: "collection_check_quotas", check: "account_id = ?1" },
];

// What names a remote account without a foreign key (logical references, which no delete of the account cascades to):
// the purge clears each (purgeRelationships) through its partial index, before the account row goes, and the
// completion check (ACCOUNT_CHILDREN_EXIST) keeps the row while any remains. test/cascade-guard.test.ts checks each
// column has no foreign key and its index exists.
// `retire`: rows the purge retires through their own step (remote-media.ts retireAccountSlots), never cleared.
export const PURGED_ACCOUNT_REFERENCES: readonly { table: string; column: string; index: string; retire?: true }[] = [
  { table: "accounts", column: "moved_to_account_id", index: MOVED_TO_INDEX },
  { table: "remote_media", column: "account_id", index: REMOTE_MEDIA_ACCOUNT_INDEX, retire: true },
];

const ACCOUNT_CHILDREN_EXIST = [
  ...PURGED_ACCOUNT_CHILDREN.map((child) => {
    const exists = `EXISTS (SELECT 1 FROM ${child.table} WHERE ${child.check})`;
    return child.filter ? `(?2 AND ${exists})` : exists;
  }),
  ...PURGED_ACCOUNT_REFERENCES.map(
    (reference) => `EXISTS (SELECT 1 FROM ${reference.table} INDEXED BY ${reference.index}
			WHERE ${reference.column} = ?1)`,
  ),
].join(" OR ");

// Whether rows of the account remain; with filters false, rows other than its blocks and mutes.
function accountHasRows(db: Db, id: string, filters = true): boolean {
  return (
    hasPollVotes(db, { accountId: id }) ||
    db.first(`SELECT 1 AS x WHERE ${ACCOUNT_CHILDREN_EXIST}`, id, filters ? 1 : 0) !== undefined
  );
}

type NamedStatus = {
  id: string;
  account_id: string;
  reblog_of_id: string | null;
  visibility: Visibility;
  withdrawn: number;
};

const NAMED_STATUS = "SELECT id, account_id, reblog_of_id, visibility, withdrawn FROM statuses WHERE uri = ?1";
const OWN_STATUS = `${NAMED_STATUS} AND account_id = ?2`;
const OWN_BOOST = `${OWN_STATUS} AND reblog_of_id IS NOT NULL`;

// The status a Delete or an Undo of a boost names (Mastodon's Delete#delete_status and Undo#undo_announce, both
// lookups scoped to the actor): the actor's own status (boost, for an Undo) by the object's id, else, when the object
// carries another atomUri of the actor's origin, the actor's own by it; only then a status of another author under the
// object's id, which a Delete refuses as not-author. matched: that atomUri when the status was found by it, else null;
// the removal then retracts both (retractMatched, ID-7). An atomUri of another origin matches nothing: it could not be
// recorded as the actor's retraction (retractions.ts).
function namedStatus(
  db: Db,
  actor: { id: string; uri: string },
  object: string,
  atomUri: string | null | undefined,
  boost: boolean,
): { status: NamedStatus; matched: string | null } | undefined {
  const byId = boost ? db.first<NamedStatus>(OWN_BOOST, object, actor.id) : db.first<NamedStatus>(NAMED_STATUS, object);
  if (byId?.account_id === actor.id) {
    return { status: byId, matched: null };
  }
  if (atomUri !== null && atomUri !== undefined && atomUri !== object && sameOrigin(atomUri, actor.uri)) {
    const byAtomUri = db.first<NamedStatus>(boost ? OWN_BOOST : OWN_STATUS, atomUri, actor.id);
    if (byAtomUri !== undefined) {
      return { status: byAtomUri, matched: atomUri };
    }
  }
  return byId === undefined ? undefined : { status: byId, matched: null };
}

// A Delete of something other than the actor (Mastodon's Delete#delete_object). The retraction is recorded so that
// the object cannot appear afterwards (ID-7), whether or not it was seen before, for any id of the actor's origin.
// A stored status or boost is removed only by its author (ID-6; a local status never has a remote author, ID-3): a
// boost at once, a status in bounded batches (deleteStatusBatch). One found by the object's atomUri (namedStatus) is
// removed as by its id and retracted under both ids (retractMatched); only its own uri is recorded as deleted.
// The removal needs its retraction: at the per-actor cap nothing changes and the Delete is answered 503, to be
// delivered again (a Delete of an unknown object at the cap is not recorded, and answered 202).
//
// A proven Delete of a public or unlisted original that local accounts boosted or quoted is forwarded through each of
// them (recordForwards, VIS-3, ID-1): the Worker is asked to verify the author proof (need 'proof') before anything is
// written, only while a forward could still be recorded (forwardable), and the round after the verification decides
// everything again.
const deleteObject: Handler<"Delete"> = (db, actor, activity, { now }) => {
  if (!sameOrigin(activity.object, actor.uri)) {
    return ignored("foreign-object");
  }
  // A member's Delete of its feature authorization revokes its item, or is recorded for its coming answer (#1589,
  // remote-featured-collections.ts).
  const feature = revokeFeatureAuthorization(db, actor, activity.object, activity.feature ?? null, now);
  if (feature !== null) {
    return applied(`feature-${feature}`);
  }
  const named = namedStatus(db, actor, activity.object, activity.atomUri, false);
  if (named !== undefined && named.status.account_id !== actor.id) {
    return ignored("not-author");
  }
  if (named === undefined) {
    // A Delete of a local quote's stamp carrying an author proof is forwarded only once the Worker has verified it:
    // asked for before anything is written.
    if (activity.signed === true && activity.proven === undefined && holdsLocalStamp(db, actor, activity.object)) {
      return { ...ignored("need-proof"), need: { kind: "proof", uri: actor.uri } };
    }
    return retractUnknown(db, actor, activity.object, now, activity.proven ?? null);
  }
  const { status, matched } = named;
  if (activity.signed === true && activity.proven === undefined && forwardable(db, status)) {
    return { ...ignored("need-proof"), need: { kind: "proof", uri: actor.uri } };
  }
  if (!retractMatched(db, actor.uri, activity.object, matched, now)) {
    return retryLater("retraction-cap");
  }
  // The tombstone for every actor names the stored status's own uri only: an object id it was found under by atomUri
  // was never stored or shown to be the actor's, so it stays the actor's retraction alone, as an unknown object's
  // (ID-7); naming it for everyone would let the actor suppress another actor's later status of its origin.
  recordDeletedObject(db, matched ?? activity.object, now);
  if (status.reblog_of_id !== null) {
    return applied("boost-deleted", removeBoost(db, actor, { id: status.id, original: status.reblog_of_id }, now));
  }
  const created = startRemoval(db, status.id, actor.uri, now);
  // The forwards are recorded by the request that created the job only, and staged before any of their evidence goes
  // (stageForwards and its barriers); so this transaction runs no batch once it recorded one.
  if (
    created &&
    status.reblog_of_id === null &&
    activity.proven !== undefined &&
    isDistributable(status.visibility) &&
    recordForwards(db, status.id, activity.proven, now)
  ) {
    return applied("status-deleted", true);
  }
  return applied("status-deleted", runJobBatch(db, { kind: "delete", key: status.id }, now) === "advanced");
};

// Whether a proven Delete of `status` could still record a forward, so its proof is worth verifying (Mastodon's
// forwardable?: a distributable status, here with a kept local boost or a live local quote): an original, public or
// unlisted, not withdrawn (its removal not begun: an unhidden job of an older build is caught by the job's key), with a
// kept local boost (one seek of statuses_account_reblogs_kept per local account, KEPT_LOCAL_BOOSTS) or a live local
// quote (one seek of quotes_local_live, LIVE_LOCAL_QUOTES).
function forwardable(
  db: Db,
  status: { id: string; reblog_of_id: string | null; visibility: Visibility; withdrawn: number },
): boolean {
  return (
    status.reblog_of_id === null &&
    isDistributable(status.visibility) &&
    status.withdrawn === 0 &&
    db.first("SELECT 1 AS x FROM inbound_jobs WHERE kind = 'delete' AND key = ?", status.id) === undefined &&
    (db.first(`${KEPT_LOCAL_BOOSTS} LIMIT 1`, status.id) !== undefined ||
      db.first(`${LIVE_LOCAL_QUOTES} LIMIT 1`, status.id) !== undefined)
  );
}

// The kept local boosts of the original ?1 that forward it (their owner and id), in owner order: the local accounts
// drive, each one's boost sought by the unique statuses_account_reblogs_kept (its WHERE terms repeated), so the raw
// candidates are at most the local accounts and no remote or withdrawn boost is read (RES-7). A direct or limited
// boost (a converted one: Kopje writes none) forwards nothing: its booster's followers may not see it (VIS-3).
const KEPT_LOCAL_BOOSTS = `SELECT l.account_id AS owner, CAST(r.id AS TEXT) AS id FROM local_accounts l
	CROSS JOIN statuses r INDEXED BY statuses_account_reblogs_kept
		ON r.account_id = l.account_id AND r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0
	WHERE r.visibility IN ${REACHES_FOLLOWERS_SQL}
	ORDER BY l.account_id`;

// The local quotes of the original ?1 whose quoting status is not withdrawn (quotes.withdrawn, migration
// 0091_live_local_quotes), in quoting status order, in any state: one seek of quotes_local_live, which holds no
// received or withdrawn quote, so a window from it is filled by live local quotes alone (RES-7).
const LIVE_LOCAL_QUOTES = `SELECT status_id FROM quotes INDEXED BY quotes_local_live
	WHERE quoted_status_id = ?1 AND local = 1 AND withdrawn = 0 ORDER BY status_id`;

// The first ?2 rows of LIVE_LOCAL_QUOTES, the raw candidates, each with its quoting status's owner and class read by
// key outside the window: owner NULL for a status found withdrawn or not a local account's; reaches 1 when its
// visibility reaches its author's followers (REACHES_FOLLOWERS_SQL), else (direct, limited) 0.
const LIVE_QUOTE_WINDOW = `SELECT w.status_id AS id, CASE WHEN s.withdrawn = 0 THEN l.account_id END AS owner,
		s.visibility IN ${REACHES_FOLLOWERS_SQL} AS reaches
	FROM (${LIVE_LOCAL_QUOTES} LIMIT ?2) w
		LEFT JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = w.status_id
		LEFT JOIN local_accounts l ON l.account_id = s.account_id
	ORDER BY w.status_id`;

// The proven Delete `proven` of the remote original `statusId` (public or unlisted before its hide), forwarded through
// its kept local boosts and live local quotes (VIS-3, ID-1; Mastodon's ActivityPub::Forwarder, with the departures in
// docs/mastodon-deviations.md): one intent per owner, at most MAX_FORWARD_OWNERS (the boosters first by account id,
// then the owners of the first MAX_FORWARD_QUOTES quotes by account id, so a quote never takes a booster's place; a
// suspended owner's too, a retraction), signed by it, immutable (`proven` serialized once by JSON.stringify: its
// members and values as the Worker parsed them, not the request's bytes; a relay's without an LD signature its proof
// does not cover, author-proof.ts relayedOnward), its audience its references (Audience.shares: its boost and its
// quoting statuses that reach its followers; receiptShares: its direct and limited ones, their class fixed here, as a
// quoting status's own deletion rewrites it to direct), its targets staged before their evidence goes (stageForwards).
// The quote window's overflow is decided on its raw candidates. The intents' ids go into the job's bound
// (FORWARDS_BOUND). Nothing is recorded for a body over FORWARD_BODY_MAX UTF-8 bytes as serialized, or holding a number
// JSON cannot carry (1e400 parses to Infinity), which re-serializing would change. Writes at most MAX_FORWARD_OWNERS
// intents and the bound, outside the batch's budget; returns whether it recorded any.
function recordForwards(db: Db, statusId: string, proven: Record<string, unknown>, now: number): boolean {
  let finite = true;
  const s = JSON.stringify(proven, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      finite = false;
    }
    return value;
  });
  const bytes = new TextEncoder().encode(s).byteLength;
  if (!finite || bytes > FORWARD_BODY_MAX) {
    // DATA-5: the reason and the size, nothing of the body.
    console.warn({ event: "kopje.inbox.forward_skipped", reason: finite ? "size" : "number", bytes });
    return false;
  }
  const boosts = db.all<{ owner: string; id: string }>(
    `${KEPT_LOCAL_BOOSTS} LIMIT ?2`,
    statusId,
    MAX_FORWARD_OWNERS + 1,
  );
  const window = db.all<{ id: string; owner: string | null; reaches: number | null }>(
    LIVE_QUOTE_WINDOW,
    statusId,
    MAX_FORWARD_QUOTES + 1,
  );
  // Each owner's references: its boost and follower-reaching quotes (shares), its direct and limited ones.
  const owners = new Map<string, { shares: string[]; receiptShares: string[] }>();
  const of = (owner: string) => {
    let references = owners.get(owner);
    if (references === undefined) {
      references = { shares: [], receiptShares: [] };
      owners.set(owner, references);
    }
    return references;
  };
  for (const boost of boosts) {
    of(boost.owner).shares.push(boost.id);
  }
  for (const quote of window.slice(0, MAX_FORWARD_QUOTES)) {
    if (quote.owner !== null) {
      (quote.reaches === 1 ? of(quote.owner).shares : of(quote.owner).receiptShares).push(quote.id);
    }
  }
  const capped = {
    ...(owners.size > MAX_FORWARD_OWNERS ? { owners: MAX_FORWARD_OWNERS } : {}),
    ...(window.length > MAX_FORWARD_QUOTES ? { quotes: MAX_FORWARD_QUOTES } : {}),
  };
  if (Object.keys(capped).length > 0) {
    // DATA-5: the caps, no identity.
    console.warn({ event: "kopje.inbox.forward_capped", ...capped });
  }
  // The boosters (KEPT_LOCAL_BOOSTS' owner order) take the places first; the quote-only owners fill the rest.
  const boosters = boosts.map((boost) => boost.owner);
  const quoters = [...owners.keys()].filter((owner) => !boosters.includes(owner)).toSorted();
  const intents: string[] = [];
  for (const owner of [...boosters, ...quoters].slice(0, MAX_FORWARD_OWNERS)) {
    const { shares, receiptShares } = owners.get(owner)!;
    const envelope: DeliveryEnvelope = {
      activity: proven,
      audience: { followers: false, accounts: [], shares, ...(receiptShares.length > 0 ? { receiptShares } : {}) },
      immutable: true,
    };
    intents.push(beginRetraction(db, owner, envelope, now, 1, "bounded")!);
  }
  if (intents.length === 0) {
    return false;
  }
  db.run(
    "UPDATE inbound_jobs SET bound = ? WHERE kind = 'delete' AND key = ?",
    JSON.stringify({ forwards: intents }),
    statusId,
  );
  return true;
}

// A remote status's delete job keeps its forwards' intent ids in bound as {"forwards": [id, ...]}: TEXT ids (DATA-6),
// at most MAX_FORWARD_OWNERS, distinct, in at most FORWARDS_BOUND_BYTES; no local status's job bound (an ISO time: its
// media's deadline) starts with `{`. The bound is read by the job's key, its raw bytes measured in SQL and the value
// read only within them (an imported one may hold anything).
const FORWARDS_BOUND_BYTES = 512;
const FORWARDS_BOUND = `SELECT length(CAST(bound AS BLOB)) AS bytes, substr(bound, 1, 1) = '{' AS forwards,
	CASE WHEN length(CAST(bound AS BLOB)) <= ?2 THEN bound END AS bound
	FROM inbound_jobs WHERE kind = 'delete' AND key = ?1`;
// An intent id as SQLite spells an INTEGER key in canonical form: zero, or a signed integer with no leading zero, within
// the 64-bit range (a restored store's keys may be zero or negative, and new ones follow them).
const INTENT_ID = /^(?:0|-?[1-9][0-9]{0,18})$/;
const MIN_INTENT_ID = -9223372036854775808n;
const MAX_INTENT_ID = 9223372036854775807n;

// The forward intent ids the job of the original `originalId` names, or none: also when its bound is not a valid list,
// which is logged (DATA-5: its size only) and leaves the boosts' withdrawal to go on without forwards. The intents such a
// bound names stay staging for good: its ids are untrusted, so none is given up or released on their word.
function forwardIdsOf(db: Db, originalId: string): string[] {
  const row = db.first<{ bytes: number | null; forwards: number | null; bound: string | null }>(
    FORWARDS_BOUND,
    originalId,
    FORWARDS_BOUND_BYTES,
  );
  if (row === undefined || row.bytes === null || row.forwards !== 1) {
    return [];
  }
  let ids: unknown;
  try {
    ids = row.bound === null ? null : (JSON.parse(row.bound) as { forwards?: unknown }).forwards;
  } catch {
    ids = null;
  }
  const valid =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= MAX_FORWARD_OWNERS &&
    new Set(ids).size === ids.length &&
    ids.every(
      (id) =>
        typeof id === "string" && INTENT_ID.test(id) && BigInt(id) >= MIN_INTENT_ID && BigInt(id) <= MAX_INTENT_ID,
    );
  if (!valid) {
    console.warn({ event: "kopje.inbox.forward_bound_invalid", bytes: row.bytes });
    return [];
  }
  return ids as string[];
}

// The intents among `ids` (?1, from forwardIdsOf) still staging, each sought by its key and checked to be a local
// account's forward (?3 is FORWARD_SUBJECT) of the status ?2, sought by its key (RES-7; +retracts: by its key, never
// through outbound_activities_staging).
const FORWARD_INTENTS = `SELECT CAST(o.id AS TEXT) AS id, o.account_id AS owner, o.object_uri AS subject
	FROM json_each(?1) f CROSS JOIN outbound_activities o ON o.id = CAST(f.value AS INTEGER)
		CROSS JOIN local_accounts l ON l.account_id = o.account_id
		CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = ?2
	WHERE o.object_uri = ?3 || s.uri AND +o.retracts = 1 AND o.staged IS NOT NULL
	ORDER BY f.key`;

// Stages the targets of the forwards of the original `originalId` (recordForwards), within the budget: the barrier
// every step that removes or suppresses a forward's evidence passes first, so each forward reads its references'
// receipts and Announce or Create rows before they go: the original's delete job before its local boosts' withdrawal
// and its removal (deleteStatusBatch, barrier 1), its author's purge before each of its statuses is deleted
// (purgeBatch, barrier 2), each boost's withdrawal (withdrawLocalBoosts), and a local quoting status's own deletion
// before its Delete supersedes or stages anything (deleteLocalStatusBatch, barrier 3). Returns whether every forward
// is staged.
function stageForwards(db: Db, originalId: string, budget: JobBudget): boolean {
  const ids = forwardIdsOf(db, originalId);
  if (ids.length === 0) {
    return true;
  }
  const intents = db.all<{ id: string; owner: string; subject: string }>(
    FORWARD_INTENTS,
    JSON.stringify(ids),
    originalId,
    FORWARD_SUBJECT,
  );
  for (const intent of intents) {
    if (!budget.progress(() => stageRetraction(db, intent.owner, intent.subject, budget.left(), intent.id))) {
      return false;
    }
  }
  return true;
}

// A Delete relayed by another server (federation/inbound.ts, ID-1's exception), never applied to an actor. Of a stored
// status (by id, or the actor's own by atomUri: namedStatus): only with the actor's own proof, of a public or unlisted
// original (never a boost), applied as the actor's own Delete (deleteObject, which also requires the status's author to
// be the actor and its uri the actor's origin); all read in this transaction, whatever the Worker saw when it
// verified the proof (Mastodon's verify_account! and Activity::Delete#delete_status). Of anything else, at most a
// stamp: with the proof it revokes as the actor's Delete does; without one it changes no state and only has the
// accepted quote naming the stamp verified again (Mastodon drops such a relay; Kopje lets the stamp's own server
// answer).
const relayedDelete: Handler<"RelayedDelete"> = (db, actor, activity, input) => {
  const { now } = input;
  if (!sameOrigin(activity.object, actor.uri)) {
    return ignored("foreign-object");
  }
  // A member's Delete of its feature authorization that the collection's owner relays (Mastodon's
  // RevokeCollectionItemService distributes it so): applied as the member's own, read from the proven body only.
  if (activity.proven && activity.body !== undefined) {
    const feature = provenFeature(activity.body);
    const outcome = feature === null ? null : revokeFeatureAuthorization(db, actor, activity.object, feature, now);
    if (outcome !== null) {
      return applied(`feature-${outcome}`);
    }
  }
  const status = namedStatus(db, actor, activity.object, activity.atomUri, false)?.status;
  if (status !== undefined) {
    if (!activity.proven || activity.body === undefined) {
      return ignored("unproven-status");
    }
    if (status.reblog_of_id !== null) {
      return ignored("relayed-boost");
    }
    if (!isDistributable(status.visibility)) {
      return ignored("not-distributable");
    }
    const { id, object, body: proven } = activity;
    return deleteObject(db, actor, { type: "Delete", id, object, atomUri: activity.atomUri ?? null, proven }, input);
  }
  if (db.first("SELECT 1 AS x FROM accounts WHERE uri = ?", activity.object) !== undefined) {
    return ignored("not-a-stamp");
  }
  if (!activity.proven) {
    return recheckStamp(db, actor, activity.object, now) ? applied("stamp-rechecked") : ignored("unknown-stamp");
  }
  return retractUnknown(db, actor, activity.object, now, activity.body ?? null);
};

// The embedded FeatureAuthorization's collection and member in a proven relayed Delete's body (the mastodonFeature
// profile admits only string values there), or null for any other object.
function provenFeature(body: Record<string, unknown>): { collection: string | null; member: string | null } | null {
  const object = body.object;
  if (typeof object !== "object" || object === null || Array.isArray(object)) {
    return null;
  }
  const fields = object as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return fields.type === "FeatureAuthorization"
    ? { collection: text(fields.interactingObject), member: text(fields.interactionTarget) }
    : null;
}

// The actor's Delete of an object Kopje holds no status of: recorded as a retraction (ID-7) and, when it is the stamp
// of a quote of the actor's status, as a revocation for good whether or not the retraction could be (quote_revocations
// is bounded by the quotes stored), its first batch within PURGE_BATCH (quotes.ts revokeStamp). proven: the body as
// received, its author proof verified, forwarded for a local quote that holds the stamp.
function retractUnknown(
  db: Db,
  actor: { id: string; uri: string },
  object: string,
  now: number,
  proven: Record<string, unknown> | null,
): ReceiveResult {
  const recorded = retract(db, actor.uri, object, now);
  const budget = new RowBudget(db, PURGE_BATCH);
  const revocation = revokeStamp(db, actor, object, () => budget.left(), now, proven);
  if (revocation !== null) {
    return applied("stamp-revoked", revocation);
  }
  return recorded ? applied("retraction-recorded") : ignored("retraction-cap");
}

// One batch of a deleted status's removal (Mastodon's RemoveStatusService, RES-6), at most PURGE_BATCH rows in all. A
// remote status (its author's Delete): the status was hidden by the Delete's request (no content and no audience
// but its author: hideRemoteStatus), so it is gone from every view at once however many batches the rest takes; its
// mentions are removed, then its forwards staged and its local boosts withdrawn (their Undo recorded once, see
// withdrawLocalBoosts) and deleted, then remote boosts, then the status's children and the status itself
// (deleteStatusWithin, so nothing cascades). A local status was hidden by
// its DELETE, a local boost by its unboost (statuses.ts deleteStatus, removeReblog): deleteLocalStatusBatch. Returns
// whether anything remains.
export function deleteStatusBatch(
  db: Db,
  statusId: string,
  now: number,
  budget = new JobBudget(db, PURGE_BATCH),
): boolean {
  const status = db.first<{ account_id: string; uri: string; local: number }>(
    `SELECT s.account_id, s.uri, l.account_id IS NOT NULL AS local FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
			LEFT JOIN local_accounts l ON l.account_id = s.account_id
		WHERE s.id = ?`,
    statusId,
  );
  if (status === undefined) {
    finishJob(db, "delete", statusId, now);
    return false;
  }
  if (status.local === 1) {
    return deleteLocalStatusBatch(db, { id: statusId, author: status.account_id, uri: status.uri }, budget, now);
  }
  spend(
    db,
    budget,
    `DELETE FROM status_mentions WHERE status_id = ?1
			AND account_id IN (SELECT account_id FROM status_mentions WHERE status_id = ?1 LIMIT ?2)`,
    statusId,
  );
  // The Delete's request hid the status already (deleteObject); a job of an older build may not have, which this
  // does with the room. Every later batch passes here again, writing nothing more for the status.
  if (budget.left() >= HIDE_ROWS) {
    budget.progress(() => hideRemoteStatus(db, statusId));
    // No longer public, so its hashtags leave the index tag reads walk (status_tags.public), among its first by name
    // as many as the budget has left (UNTAG_WINDOW_SQL), the rest as the next batches delete them from the front (a
    // remote status holds MAX_STATUS_TAGS of them, an imported one any number).
    spend(db, budget, UNTAG_WINDOW_SQL, statusId);
  }
  // Barrier 1: its forwards are staged before its boosts are withdrawn and before it, and so its quotes' links, go.
  if (!stageForwards(db, statusId, budget)) {
    return true;
  }
  withdrawLocalBoosts(db, { kind: "delete", key: statusId }, "o.id", statusId, budget, now);
  return finishStatusRemoval(db, statusId, budget, now);
}

// A removal's last steps: the status's remote boosts, then its children and the status itself, and the job's end.
function finishStatusRemoval(db: Db, statusId: string, budget: JobBudget, now: number): boolean {
  while (budget.left() > 0) {
    const boost = db.first<{ id: string }>(
      `SELECT r.id FROM statuses r LEFT JOIN local_accounts l ON l.account_id = r.account_id
			WHERE r.reblog_of_id = ? AND l.account_id IS NULL LIMIT 1`,
      statusId,
    );
    if (boost === undefined || !deleteStatusWithin(db, boost.id, budget, now)) {
      break;
    }
  }
  if (deleteStatusWithin(db, statusId, budget, now, 1)) {
    finishJob(db, "delete", statusId, now);
    return false;
  }
  return true;
}

// One batch of a local status's removal after its DELETE (statuses.ts deleteStatus) hid it, recorded its Delete and
// wrote this job, or of a local boost's after its unboost (removeReblog) hid it and recorded its Undo, at most
// PURGE_BATCH rows in all, each step within what the budget has left and the next step taken only once it is done (for
// a natively written boost steps 1, 2, 5 and 6 find nothing; a boost of a boost, which only a Store restored before
// restore refused one holds, cannot be removed and stalls the job, which parks: #1247, RES-6):
//   1. the hashtags its DELETE left on the tag index (an imported status's past MAX_STATUS_TAGS), among its first
//      hashtags by name as many as the budget has left (the window step 2 then deletes from, so it moves on), and the
//      pins of it by others (an import's);
//   2. its hashtags, two rows each: a hashtag its author features is counted again (featured-tags.ts recountFeatured),
//      the status hidden, before its row goes (the status_tags entry of STATUS_CHILDREN then finds none);
//   3. the forwards of the remote original it quotes (stageForwards, barrier 3), before anything below supersedes,
//      stages or deletes their evidence of it: once its Delete has finished staging, a Create of it completed later
//      records no receipt, and a forward's evidence walk skips the Delete's own targets (VIS-3); then the earlier
//      activities about it its DELETE did not supersede (past DELETE_SUPERSEDES), those recorded before its Delete
//      only;
//   4. its Delete's, or its Undo's, targets (stageRetraction), over as many batches as they need, while what they are
//      read from stays: its mentions, boosts, quotes, votes and receipts;
//   5. its local boosts' Undo and their removal (withdrawLocalBoosts);
//   6. the media its DELETE did not detach (an edit's, an import's past MAX_STATUS_MEDIA), its local uploads given the
//      job's bound (the deadline its DELETE gave the media it answered with: a valid ISO time, else doomed at once);
//   7. its remote boosts, its children and the status itself (finishStatusRemoval).
// Returns whether anything remains.
function deleteLocalStatusBatch(
  db: Db,
  status: { id: string; author: string; uri: string },
  budget: JobBudget,
  now: number,
): boolean {
  const id = status.id;
  spend(db, budget, UNTAG_WINDOW_SQL, id);
  spend(
    db,
    budget,
    `DELETE FROM status_pins WHERE status_id = ?1
			AND account_id IN (SELECT account_id FROM status_pins WHERE status_id = ?1 LIMIT ?2)`,
    id,
  );
  if (budget.left() === 0) {
    return true;
  }
  // The same first hashtags by name, each counted again, then deleted: two rows each at most.
  const tags = Math.floor(budget.left() / 2);
  recountFeatured(db, status.author, id, tags);
  budget.progress(() =>
    db.run(
      `DELETE FROM status_tags WHERE status_id = ?1
				AND name IN (SELECT name FROM status_tags WHERE status_id = ?1 ORDER BY name LIMIT ?2)`,
      id,
      tags,
    ),
  );
  if (db.first("SELECT 1 AS x FROM status_tags WHERE status_id = ? LIMIT 1", id) !== undefined) {
    return true;
  }
  // Barrier 3: the original its quote names, by the primary key. A cleared link means the original's removal passed
  // barrier 1 or 2 already.
  const quoted = db.first<{ quoted: string | null }>(
    "SELECT quoted_status_id AS quoted FROM quotes WHERE status_id = ? AND local = 1",
    id,
  )?.quoted;
  if (quoted !== undefined && quoted !== null && !stageForwards(db, quoted, budget)) {
    return true;
  }
  const intent = stagingRetraction(db, status.author, status.uri);
  if (
    intent !== null &&
    budget.progress(() => supersedeEarlier(db, status.author, status.uri, Math.floor(budget.left() / 2), intent))
  ) {
    return true;
  }
  if (!budget.progress(() => stageRetraction(db, status.author, status.uri, budget.left()))) {
    return true;
  }
  withdrawLocalBoosts(db, { kind: "delete", key: id }, "o.id", id, budget, now);
  spend(
    db,
    budget,
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX}
		SET status_id = NULL, position = 0, shown = 1,
			${gcAtSet({ sql: `COALESCE((SELECT ${isoTimeSql("j.bound")} FROM inbound_jobs j WHERE j.kind = 'delete' AND j.key = ?1), '${DOOMED_AT}')` })}
		WHERE id IN (SELECT id FROM media_attachments INDEXED BY media_attachments_status
			WHERE status_id = ?1 AND file_token IS NOT NULL LIMIT ?2)`,
    id,
  );
  return finishStatusRemoval(db, id, budget, now);
}

// ---------------------------------------------------------------------------------------------------------------
// Statuses, favourites and boosts
// ---------------------------------------------------------------------------------------------------------------

// The local account whose personal inbox received the activity, by its exact username (ID-5).
function deliveredTo(db: Db, recipient: string | null | undefined): string | null {
  if (recipient === null || recipient === undefined) {
    return null;
  }
  return (
    db.first<{ id: string }>(
      `SELECT a.id FROM accounts a INDEXED BY accounts_local_username
			CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
			WHERE a.domain IS NULL AND lower(a.username) = lower(?1) AND a.username = ?1 AND ${availableLocalSql("l")}`,
      recipient,
    )?.id ?? null
  );
}

function storeContext(db: Db, input: StoreReceiveInput): UpdateContext {
  return {
    now: input.now,
    storeNow: input.storeNow,
    origin: input.origin,
    deliveredTo: deliveredTo(db, input.recipient),
    fetched: false,
    readReplies: { storeNow: input.storeNow },
  };
}

function outcome(result: { applied: boolean; reason: string }): ReceiveResult {
  return result.applied ? applied(result.reason) : ignored(result.reason);
}

const create: Handler<"Create"> = (db, actor, activity, input) =>
  outcome(storeRemoteStatus(db, actor, activity.object, storeContext(db, input)));

const updateStatus: Handler<"UpdateStatus"> = (db, actor, activity, input) =>
  outcome(updateRemoteStatus(db, actor, activity.object, storeContext(db, input)));

// A QuoteRequest for a local status (quotes.ts answerQuoteRequest), answered in this one transaction. The instrument,
// when neither stored nor inlined by the actor, is asked of the Worker (need) before anything is written.
const quoteRequest: Handler<"QuoteRequest"> = (db, actor, activity, input) => {
  const answer = answerQuoteRequest(
    db,
    actor,
    activity,
    {
      now: input.now,
      origin: input.origin,
      deliveredTo: deliveredTo(db, input.recipient),
      prefetched: input.prefetched?.statuses[activity.instrument],
      storeNow: input.storeNow,
    },
    storeRemoteStatus,
  );
  switch (answer.kind) {
    case "need":
      return { ...ignored("need-instrument"), need: { kind: "status", uri: answer.uri, signer: { local: answer.as } } };
    case "ignored":
      return ignored(answer.reason);
    case "answered":
      return applied(answer.reason);
  }
};

// What an inbound Like or Announce of a status requires of its actor: that it may see the status by itself (canView, as
// a remote viewer). So an author who blocks the actor (VIS-13) or its domain (VIS-15) refuses both. Mastodon's Like and
// Announce handlers do not check the read rule; Kopje does.
function mayInteract(db: Db, actor: RemoteRow, statusId: string): boolean {
  return canView(db, actor.id, statusId);
}

// Mastodon's ActivityPub::Activity::Like: a favourite of a local status, once per account, unless an Undo of this Like
// arrived first (ID-7), by an actor that may interact with it (mayInteract). Its outstanding Like ids (favourite_likes
// rows and a retained favourites.uri, at most MAX_TRACKED_LIKES) and their admission: ID-7. A further Like of a
// favourited status notifies nothing (VIS-10).
const like: Handler<"Like"> = (db, actor, activity, { now, storeNow }) => {
  const status = originalByUri(db, activity.object);
  if (status?.local !== 1) {
    return ignored("unknown-object");
  }
  if (isRetracted(db, actor.uri, activity.id, now)) {
    return ignored("retracted");
  }
  if (!mayInteract(db, actor, status.id)) {
    return ignored("not-visible");
  }
  if (!withinIdentityBound(activity.id, ACTIVITY_ID_LIMIT)) {
    return ignored("id-past-bound");
  }
  if (
    db.first(
      `SELECT 1 AS x FROM favourite_likes WHERE uri = ?1
			UNION ALL SELECT 1 FROM favourites INDEXED BY favourites_like_uri WHERE uri = ?1 LIMIT 1`,
      activity.id,
    ) !== undefined
  ) {
    return ignored("duplicate");
  }
  // Outstanding: the tracked ids and the retained one.
  // Favourite and Like ids are read as TEXT and bound back with CAST (DATA-6).
  const favourite = db.first<{ id: string; outstanding: number }>(
    `SELECT CAST(f.id AS TEXT) AS id, (SELECT count(*) FROM favourite_likes l WHERE l.favourite_id = f.id) + (f.uri IS NOT NULL)
			AS outstanding
		FROM favourites f WHERE f.account_id = ? AND f.status_id = ?`,
    actor.id,
    status.id,
  );
  if (favourite !== undefined) {
    if (favourite.outstanding >= MAX_TRACKED_LIKES) {
      retireStaleLike(db, actor, favourite.id, now, storeNow);
    }
    trackLike(db, favourite.id, activity.id, storeNow);
    return applied("favourite-kept");
  }
  const inserted = db.first<{ id: string }>(
    "INSERT INTO favourites (account_id, status_id, created_at) VALUES (?, ?, ?) RETURNING CAST(id AS TEXT) AS id",
    actor.id,
    status.id,
    new Date(now).toISOString(),
  )!;
  trackLike(db, inserted.id, activity.id, storeNow);
  recountStatus(db, status.id);
  notify(db, { recipientId: status.account_id, type: "favourite", fromId: actor.id, statusId: status.id, now });
  return applied("favourited");
};

type Original = { id: string; account_id: string; visibility: Visibility; local: number };

// The original (never a boost) whose `column` is the parameter, and whether its author is local, through that column's
// index.
function originalSql(column: "uri" | "id"): string {
  return `SELECT s.id, s.account_id, s.visibility, l.account_id IS NOT NULL AS local
		FROM statuses s INDEXED BY ${column === "uri" ? STATUSES_URI_INDEX : STATUSES_ID_INDEX}
		LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = s.account_id
		WHERE s.${column} = ? AND s.reblog_of_id IS NULL`;
}

const ORIGINAL_BY_URI = originalSql("uri");
const ORIGINAL_BY_ID = originalSql("id");

function originalByUri(db: Db, uri: string): Original | undefined {
  return db.first<Original>(ORIGINAL_BY_URI, uri);
}

// The original of a stored status's id (StatusOutcome.statusId), which names the status a store matched, by its id or
// by the object's atomUri, where the stored document's own id may name no row.
function originalById(db: Db, id: string): Original | undefined {
  return db.first<Original>(ORIGINAL_BY_ID, id);
}

// The followers collection a fetched actor document names (collection-requests.ts collectionUri).
export function followersOf(raw: string | null): string | null {
  return raw === null ? null : collectionUri((JSON.parse(raw) as { followers?: unknown }).followers);
}

// Mastodon's Announce#visibility_from_audience.
function boostVisibility(db: Db, actor: RemoteRow, to: readonly string[], cc: readonly string[]): Visibility {
  if (to.some(isPublicCollection)) {
    return "public";
  }
  if (cc.some(isPublicCollection)) {
    return "unlisted";
  }
  const followers = followersUri(db, actor.id);
  return followers !== null && to.includes(followers) ? "private" : "direct";
}

// VIS-6 (StatusPolicy#reblog? as Mastodon's Announce#announceable? applies it): a boost wraps a public or unlisted
// original, or the booster's own.
function announceable(authorId: string, actorId: string, visibility: Visibility): boolean {
  return authorId === actorId || isDistributable(visibility);
}

// The author of a status fetched by its id (Mastodon's FetchRemoteStatusService, which fetches an unknown or stale
// author first), for the boosted original and the walks of replies collections (reply-walks.ts): a stored author is
// used, a stale one is refetched first (applyRefresh, under the revision the need carried: a refresh is not content,
// so the caller's checks then read the refreshed row), and an unknown one is fetched (need) and stored by `store`
// (upsertRemoteActor), which the caller runs once its own checks pass, so a status it refuses stores no author.
// followers: the author's followers collection, which VIS-6 reads. The caller has refused an author whose deletion has
// started (isDeletedActor, ID-7) first. `doorbell` is rung when the refresh, or `store`, leaves a sync of the author
// waiting (StoredActor.syncWaiting).
export type FetchedAuthor = { followers: string | null; store: () => RemoteRow | undefined };

export function fetchedAuthor(
  db: Db,
  authorUri: string,
  prefetched: Prefetched | undefined,
  origin: string,
  now: number,
  doorbell: Doorbell,
): FetchedAuthor | ReceiveResult {
  const stored = remoteAccount(db, authorUri);
  const document = prefetched?.actors[authorUri];
  if (stored === undefined) {
    if (document === undefined) {
      return { ...ignored("need-author"), need: { kind: "actor", uri: authorUri } };
    }
    if (document === null || document === "gone" || document.uri !== authorUri) {
      return ignored("unfetchable");
    }
    return {
      followers: followersOf(document.raw),
      store: () => {
        const stored = upsertRemoteActor(db, document, origin, now);
        doorbell.syncWaiting ||= stored?.syncWaiting === true;
        return stored;
      },
    };
  }
  let author = stored;
  if (document !== undefined) {
    const refreshed = applyRefresh(db, author, document, origin, now, prefetched?.revisions?.[authorUri] ?? null);
    if (refreshed.kind === "refused") {
      return ignored("unfetchable");
    }
    author = refreshed.author;
    doorbell.syncWaiting ||= refreshed.syncWaiting;
  } else if (staleAccount(db, author.id, now)) {
    return {
      ...ignored("need-author-refresh"),
      need: { kind: "actor", uri: authorUri, refresh: true, state: actorState(db, authorUri) },
    };
  }
  return { followers: followersUri(db, author.id), store: () => author };
}

// The boosted original of an Announce that is not stored yet, stored now if it may be boosted: the actor's own
// embedded status (Mastodon's status_from_object), or the original fetched by its id with its author (asked of the
// Worker through `need`). VIS-6: whether it may be boosted is decided before anything is stored, so a boost of a
// private, direct or limited object, or of one that cannot be fetched, stores nothing.
function newOriginal(
  db: Db,
  actor: RemoteRow,
  activity: Extract<InboundActivity, { type: "Announce" }>,
  input: HandlerInput,
): Original | ReceiveResult {
  const { now, origin } = input;
  const context = { now, origin, deliveredTo: null, fetched: true, readReplies: { storeNow: input.storeNow } };
  const embedded = activity.embedded;
  if (embedded !== null && embedded.uri === activity.object && embedded.attributedTo === actor.uri) {
    const stored = storeRemoteStatus(db, actor, embedded, context);
    const original = stored.statusId === undefined ? undefined : originalById(db, stored.statusId);
    return original ?? ignored(stored.reason);
  }
  const fetched = input.prefetched?.statuses[activity.object];
  if (fetched === undefined) {
    return { ...ignored("need-object"), need: { kind: "status", uri: activity.object } };
  }
  if (fetched === null) {
    return ignored("unfetchable");
  }
  const authorUri = fetched.attributedTo;
  if (authorUri === null || !sameOrigin(authorUri, fetched.uri)) {
    return ignored("unusable-object");
  }
  // Nothing new of an author whose deletion has started is stored, its stored row or not (ID-7).
  if (isDeletedActor(db, authorUri, now)) {
    return ignored("author-deleted");
  }
  const known = originalByUri(db, fetched.uri);
  if (known !== undefined) {
    return known;
  }
  const found = fetchedAuthor(db, authorUri, input.prefetched, origin, now, input.doorbell);
  if ("reason" in found) {
    return found;
  }
  if (authorUri !== actor.uri && !isDistributable(visibilityOf(fetched, found.followers))) {
    return ignored("not-announceable");
  }
  const author = found.store();
  if (author === undefined) {
    return ignored("unknown-author");
  }
  const stored = storeRemoteStatus(db, author, fetched, context);
  return (stored.statusId === undefined ? undefined : originalById(db, stored.statusId)) ?? ignored(stored.reason);
}

// Mastodon's ActivityPub::Activity::Announce: a boost row (reblog_of_id) by the actor, once per original (ID-7), only
// when it concerns this instance (a local follower of the booster, or a local original), only of an original it may
// wrap (VIS-6), and by an actor that may interact with it (mayInteract). The local author is notified.
const announce: Handler<"Announce"> = (db, actor, activity, input) => {
  const { now } = input;
  if (isDeleted(db, actor.uri, activity.id, now)) {
    return ignored("retracted");
  }
  if (statusByUri(db, activity.id) !== undefined) {
    return ignored("duplicate");
  }
  let original = originalByUri(db, activity.object);
  if (original?.local !== 1 && !hasLocalFollowers(db, actor.id)) {
    return ignored("unrelated");
  }
  if (original === undefined) {
    if (originOf(activity.object) === input.origin) {
      return ignored("unknown-object");
    }
    const resolved = newOriginal(db, actor, activity, input);
    if ("reason" in resolved) {
      return resolved;
    }
    original = resolved;
  }
  if (!announceable(original.account_id, actor.id, original.visibility)) {
    return ignored("not-announceable");
  }
  // An original whose author is being deleted is on its way out with its boosts: none is added.
  if (authorDeleted(db, original.account_id, now)) {
    return ignored("author-deleted");
  }
  if (!mayInteract(db, actor, original.id)) {
    return ignored("not-visible");
  }
  const originalId = original.id;
  if (
    db.first(
      `SELECT 1 AS x FROM statuses INDEXED BY statuses_reblog
			WHERE reblog_of_id = ?2 AND account_id = ?1 AND reblog_of_id IS NOT NULL`,
      actor.id,
      originalId,
    ) !== undefined
  ) {
    return ignored("duplicate");
  }
  // A boosted original arrives as a root, cached or not: a cached one's quote is promoted here (a new one's work was
  // recorded as it was stored).
  if (original.local !== 1) {
    promoteQuote(db, originalId, quoteArrival(db, original.account_id, null), now);
  }
  // A time it cannot store (none, unreadable, ahead of the clock or outside years 0 to 9999) is the arrival.
  const published = Date.parse(activity.published ?? "");
  const publishedAt = (published > now ? null : storedTime(published)) ?? new Date(now).toISOString();
  const boostId = insertWithFreshId(
    "statuses",
    () => remoteId(publishedAt, now),
    (id) => {
      db.run(
        `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at, raw, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        activity.id,
        actor.id,
        originalId,
        boostVisibility(db, actor, activity.to, activity.cc),
        publishedAt,
        activity.raw,
        new Date(now).toISOString(),
      );
      return id;
    },
  );
  // The wrapper's own audience: known accounts it addresses are its silent recipients (bounded, local first), so the
  // audience rule decides who may see the boost, its reblog notification included (notifications.ts). Each is sought
  // through the URI index (RES-7); past the cap, local accounts first, then by id.
  const addressed = db.all<{ id: string }>(
    `SELECT a.id FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX} LEFT JOIN local_accounts l ON l.account_id = a.id
		WHERE a.uri IN (SELECT value FROM json_each(?)) AND a.id <> ?
		ORDER BY l.account_id IS NULL, a.id LIMIT ?`,
    JSON.stringify([...activity.to, ...activity.cc].slice(0, MAX_STATUS_AUDIENCE)),
    actor.id,
    MAX_STATUS_MENTION_ROWS,
  );
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		SELECT ?1, value, 1, ${mentionStatusSql("?1")} FROM json_each(?2) WHERE true`,
    boostId,
    JSON.stringify(addressed.map((row) => row.id)),
  );
  recountStatus(db, originalId);
  // The local author hears of the boost only if they may see it (notify applies the rule to the wrapper too).
  notify(db, { recipientId: original.account_id, type: "reblog", fromId: actor.id, statusId: originalId, now });
  return applied("boosted");
};

// Whether the remote account `id` deleted itself (its tombstone, as isDeletedActor).
function authorDeleted(db: Db, id: string, now: number): boolean {
  const uri = db.first<{ uri: string }>("SELECT uri FROM accounts WHERE id = ? AND domain IS NOT NULL", id)?.uri;
  return uri !== undefined && isDeletedActor(db, uri, now);
}

// received_at: the Store's clock (StoreReceiveInput).
function trackLike(db: Db, favouriteId: string, uri: string, storeNow: number): void {
  db.run(
    "INSERT INTO favourite_likes (favourite_id, uri, received_at) VALUES (CAST(? AS INTEGER), ?, ?)",
    favouriteId,
    uri,
    storeNow,
  );
}

// Makes room at the cap: the earliest tracked id (by row id) the Store received at least LIKE_RETIRE_AFTER_MS ago, by
// its own clock, goes and is recorded as retracted, so a replay of its Like does not bring the favourite back (ID-7);
// a retained favourites.uri has no time of receipt and is never retired. The favourite keeps the new Like, so its
// count and notification stay. Without such an id, or without room for its retraction, nothing is written and the
// Like is answered 503.
function retireStaleLike(db: Db, actor: RemoteRow, favouriteId: string, now: number, storeNow: number): void {
  const stale = db.first<{ id: string; uri: string }>(
    `SELECT CAST(id AS TEXT) AS id, uri FROM favourite_likes WHERE favourite_id = CAST(? AS INTEGER) AND received_at <= ?
		ORDER BY favourite_likes.id LIMIT 1`,
    favouriteId,
    storeNow - LIKE_RETIRE_AFTER_MS,
  );
  if (stale === undefined) {
    retryLater("like-tracking-cap");
  }
  if (!canRetract(db, actor.uri, [stale.uri], now)) {
    retryLater("retraction-cap");
  }
  db.run("DELETE FROM favourite_likes WHERE id = CAST(? AS INTEGER)", stale.id);
  retract(db, actor.uri, stale.uri, now);
}

type TrackedLike = { id: string; favourite: string; status_id: string };

// The actor's favourite tracking the Like id `uri`: one row at most (favourite_likes_uri is unique), found by that
// index, then its favourite by the whole key of favourites_account (account_id, id), never by a range of the actor's
// favourites, which are any number.
function trackedLike(db: Db, actorId: string, uri: string): TrackedLike | undefined {
  return db.first<TrackedLike>(
    `SELECT CAST(l.id AS TEXT) AS id, CAST(f.id AS TEXT) AS favourite, f.status_id
			FROM favourite_likes l INDEXED BY favourite_likes_uri
			CROSS JOIN favourites f INDEXED BY favourites_account ON f.id = l.favourite_id
		WHERE l.uri = ? AND f.account_id = ?`,
    uri,
    actorId,
  );
}

// The actor's id-less favourite of the status `uri`, local or remote: one with no tracked Like id and no retained one
// (a cutover stores none). A favourite with an id of its own, tracked or retained, goes only by that id's Undo, so an
// Undo that overtakes its Like never removes it. The status first (CROSS JOIN keeps the order), then its favourite by
// the pair.
type LegacyFavourite = { id: string; status_id: string };

function legacyFavourite(db: Db, actorId: string, uri: string): LegacyFavourite | undefined {
  return db.first<LegacyFavourite>(
    `SELECT CAST(f.id AS TEXT) AS id, f.status_id FROM statuses s INDEXED BY ${STATUSES_URI_INDEX}
		CROSS JOIN favourites f INDEXED BY favourites_pair ON f.status_id = s.id
		WHERE s.uri = ? AND f.account_id = ? AND f.uri IS NULL
			AND NOT EXISTS (SELECT 1 FROM favourite_likes l WHERE l.favourite_id = f.id)`,
    uri,
    actorId,
  );
}

// The actor's favourite whose retained Like id (favourites.uri, kept from before migration 0052_favourite_likes) is
// `uri`, tracked ids or not: it stays outstanding until its own Undo. By favourites_like_uri (uri, account_id), one
// seek, never a range of the actor's favourites; owner-scoped, so a local favourite's own id is never matched.
function retainedLike(db: Db, actorId: string, uri: string): LegacyFavourite | undefined {
  return db.first<LegacyFavourite>(
    `SELECT CAST(f.id AS TEXT) AS id, f.status_id FROM favourites f INDEXED BY favourites_like_uri
		WHERE f.uri = ? AND f.account_id = ? LIMIT 1`,
    uri,
    actorId,
  );
}

// Whether the favourite `id` still has an outstanding Like id: a tracked one, or its retained one.
function outstanding(db: Db, id: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM favourite_likes WHERE favourite_id = ?1
			UNION ALL SELECT 1 FROM favourites WHERE id = ?1 AND uri IS NOT NULL LIMIT 1`,
      id,
    ) !== undefined
  );
}

// A favourite or boost the actor made under this id.
function interactionOf(db: Db, actor: RemoteRow, uri: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM favourite_likes l INDEXED BY favourite_likes_uri
					JOIN favourites f ON f.id = l.favourite_id WHERE l.uri = ?2 AND f.account_id = ?1)
				OR EXISTS (SELECT 1 FROM favourites INDEXED BY favourites_like_uri WHERE uri = ?2 AND account_id = ?1)
				OR EXISTS (SELECT 1 FROM statuses WHERE account_id = ?1 AND uri = ?2 AND reblog_of_id IS NOT NULL)`,
      actor.id,
      uri,
    ) !== undefined
  );
}

function removeFavourite(db: Db, actorId: string, favourite: { id: string; status_id: string }): void {
  db.run("DELETE FROM favourites WHERE id = CAST(? AS INTEGER)", favourite.id);
  recountStatus(db, favourite.status_id);
  // The favourite's notification, whoever holds it (the writers notify the status author, but an import may hold others):
  // each local account's (a notification's recipient is one: its foreign key) sought by the natural key, never through
  // the actor's notifications, which are any number; local accounts are operator-sized (docs/threat-model.md,
  // "Deployment assumptions").
  db.run(
    `DELETE FROM notifications INDEXED BY notifications_natural
			WHERE account_id IN (SELECT account_id FROM local_accounts INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX})
				AND type = 'favourite' AND from_account_id = ?1 AND IFNULL(status_id, '') = ?2`,
    actorId,
    favourite.status_id,
  );
}

// The removal of a remote boost by its booster (its Delete, or the Undo of its Announce). A boost Kopje writes has no
// children but its recipients (bounded) and its reblog notification, which names the original, so it goes at once.
// One that a status boosts (an import's: no Kopje writer boosts a boost, #1247), or that has a delete job already
// (an earlier delivery's), goes through that job instead: hidden here as the job's first step hides a status
// (hideRemoteStatus, so withdrawn: no recount counts it), the job written once (an existing row keeps its retry
// state), its original recounted and its reblog notification deleted, and the bounded batches remove the rest,
// where a chain the batches cannot remove parks the job instead of failing the request (RES-6). A delivery that finds
// the job writes nothing more. R32: the streaming delete is captured once, before the boost is hidden or goes.
// Returns whether the job may run a batch now (jobsPending).
function removeBoost(
  db: Db,
  actor: { id: string; uri: string },
  boost: { id: string; original: string },
  now: number,
): boolean {
  const job = db.first<{ pending: number; due: number }>(
    `SELECT done_at IS NULL AS pending, done_at IS NULL AND ${jobDueSql()} AS due
		FROM inbound_jobs WHERE kind = 'delete' AND key = ?2`,
    now,
    boost.id,
  );
  if (job !== undefined) {
    // A pending job's status stays hidden whatever its batches did (hideRemoteDeletion).
    if (job.pending === 1) {
      hideRemoteDeletion(db, boost.id);
    }
    return job.due === 1;
  }
  streamDelete(db, boost.id, now);
  const boosted =
    db.first("SELECT 1 AS x FROM statuses INDEXED BY statuses_reblog WHERE reblog_of_id = ? LIMIT 1", boost.id) !==
    undefined;
  if (boosted) {
    hideRemoteStatus(db, boost.id);
    db.run(
      "INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('delete', ?, ?, ?) ON CONFLICT DO NOTHING",
      boost.id,
      actor.uri,
      now,
    );
  } else {
    db.run("DELETE FROM status_mentions WHERE status_id = ?", boost.id);
    db.run("DELETE FROM statuses WHERE id = ?", boost.id);
  }
  recountStatus(db, boost.original);
  // The boost's notification, whoever holds it, as removeFavourite's.
  db.run(
    `DELETE FROM notifications INDEXED BY notifications_natural
			WHERE account_id IN (SELECT account_id FROM local_accounts INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX})
				AND type = 'reblog' AND from_account_id = ?1 AND IFNULL(status_id, '') = ?2`,
    actor.id,
    boost.original,
  );
  return boosted;
}

// Undo of a Like or an Announce, by the undone activity's id (ID-7). For a Like, in this order:
//   - the actor's favourite tracking the id, or retaining it (favourites.uri, retainedLike), typed or untyped: the id
//     goes (its row, or the retained uri cleared), and the favourite with its last outstanding one (removeFavourite).
//     A typed Like's id matches only the favourite of the status its object names (the undo handler requires one), as
//     Mastodon's undo_like seeks the actor's favourite of that status (undo.rb:103-110, #1773);
//   - for a typed Like naming a status the actor has an id-less favourite of (legacyFavourite: no tracked or retained
//     id, a converted one): that favourite goes, as Mastodon's undo_like finds the actor's favourite of the object;
//   - for a typed Like naming anything but a local original: nothing (Mastodon's undo_like). A server sends a
//     reaction's Undo to the reactor's followers too, and these would spend the actor's retraction cap;
//   - otherwise the id is recorded as retracted, so a Like that arrives after its Undo does not apply.
// The stored matches come before that check: a converted favourite may be of a remote status. An Announce is found by
// its id, else by the object's atomUri (namedStatus). Whatever changes, the Undo's id is recorded as retracted; if it
// cannot be (the per-actor cap), nothing changes and the Undo is answered 503.
function undoInteraction(db: Db, actor: RemoteRow, ref: ActivityRef & { id: string }, now: number): ReceiveResult {
  const object = ref.type === "Like" ? ref.object : null;
  // By the status's primary key: one row.
  const ofObject = (favourite: { status_id: string }) =>
    object === null ||
    db.first("SELECT 1 AS x FROM statuses WHERE id = ? AND uri = ?", favourite.status_id, object) !== undefined;
  const found = ref.type === "Announce" ? undefined : trackedLike(db, actor.id, ref.id);
  const tracked = found !== undefined && ofObject(found) ? found : undefined;
  const kept = tracked !== undefined || ref.type === "Announce" ? undefined : retainedLike(db, actor.id, ref.id);
  const retained = kept !== undefined && ofObject(kept) ? kept : undefined;
  const legacy =
    tracked === undefined && retained === undefined && object !== null
      ? legacyFavourite(db, actor.id, object)
      : undefined;
  const named = ref.type === "Like" ? undefined : namedStatus(db, actor, ref.id, ref.atomUri, true);
  const boost = named === undefined ? undefined : { id: named.status.id, original: named.status.reblog_of_id! };
  if (
    object !== null &&
    tracked === undefined &&
    retained === undefined &&
    legacy === undefined &&
    originalByUri(db, object)?.local !== 1
  ) {
    return ignored("unrelated");
  }
  // Recorded first (the id has the actor's origin, checked by undo), with the boost's own id when it was found by the
  // object's atomUri (retractMatched): at the cap nothing is written and the Undo is answered 503, the transaction
  // rolled back.
  if (!retractMatched(db, actor.uri, ref.id, named?.matched ?? null, now)) {
    return retryLater("retraction-cap");
  }
  let reason = "retraction-recorded";
  const undone = tracked === undefined ? retained : { id: tracked.favourite, status_id: tracked.status_id };
  if (tracked !== undefined) {
    db.run("DELETE FROM favourite_likes WHERE id = CAST(? AS INTEGER)", tracked.id);
  } else if (retained !== undefined) {
    db.run("UPDATE favourites SET uri = NULL WHERE id = CAST(? AS INTEGER)", retained.id);
  }
  if (undone !== undefined) {
    reason = "like-undone";
    if (!outstanding(db, undone.id)) {
      removeFavourite(db, actor.id, undone);
      reason = "undone";
    }
  } else if (legacy !== undefined) {
    removeFavourite(db, actor.id, legacy);
    reason = "undone";
  }
  if (boost !== undefined) {
    return applied("undone", removeBoost(db, actor, boost, now));
  }
  return applied(reason);
}

// Mastodon's ActivityPub::Activity::Add and Remove (remote-collections.ts): the target is the actor's own featured
// collection (a status, or a Hashtag) or featuredTags collection (a Hashtag; Mastodon sends a featured hashtag's Add to
// the featured collection, Kopje accepts either), on its own origin; anything else is ignored. A status is the actor's
// own on its origin; one not stored yet is fetched (Add#status_from_object) only for an actor with local followers.
// The actor's featuredCollections collection and its stored remote collections take FEP-7aa9 collections and items
// (remote-featured-collections.ts, #1589's D21), embedded only (nothing is fetched for one given by URI). Whether the
// activity has an id changes none of these rules or the caps (#1693: Mastodon 4.7.5 sends every Add and Remove
// without one); the effect is keyed by nature, the pin by its status, the hashtag by its name, the collection and the
// item by their uri (ID-7).
const add: Handler<"Add"> = (db, actor, activity, input) => {
  const collection = collectionOf(db, actor.id, activity.target);
  const { object } = activity;
  if (collection === "featuredCollections" || collection === null) {
    return addFeatured(db, actor, activity, input);
  }
  if ("hashtag" in object) {
    return featureRemote(db, actor.id, object.hashtag, input.now) ? applied("featured") : ignored("not-featured");
  }
  if (collection !== "featured" || !("status" in object)) {
    return ignored("not-collection");
  }
  if (!sameOrigin(object.status, actor.uri)) {
    return ignored("foreign-object");
  }
  let statusId = statusByUri(db, object.status)?.id;
  if (statusId === undefined) {
    if (!hasLocalFollowers(db, actor.id)) {
      return ignored("unrelated");
    }
    const fetched = input.prefetched?.statuses[object.status];
    if (fetched === undefined) {
      // Signed by a local follower, as Mastodon's status_from_object fetches on behalf of one, so a status for the
      // author's followers is served.
      return {
        ...ignored("need-object"),
        need: { kind: "status", uri: object.status, signer: localFollower(db, actor.id) ?? "instance" },
      };
    }
    if (fetched === null) {
      return ignored("unfetchable");
    }
    const stored = storeRemoteStatus(db, actor, fetched, {
      now: input.now,
      origin: input.origin,
      deliveredTo: null,
      fetched: true,
      readReplies: { storeNow: input.storeNow },
    });
    // The status stored, or the one it matched by its atomUri (its own id may name no row); a document of another id
    // than the one asked for pins nothing.
    statusId = fetched.uri === object.status ? stored.statusId : undefined;
  }
  if (statusId === undefined) {
    return ignored("unknown-object");
  }
  if (!pinRemote(db, actor.id, statusId, input.now)) {
    return ignored("not-pinned");
  }
  // A pinned status arrives as a root, cached or not: a cached one's quote is promoted (quotes.ts).
  promoteQuote(db, statusId, quoteArrival(db, actor.id, null), input.now);
  return applied("pinned");
};

// Add#add_collection and #add_collection_item: an embedded collection to the actor's featuredCollections collection,
// or an embedded item to one of its stored remote collections (remote-featured-collections.ts applies every rule).
// Either is a change of the actor's collections that a sync's read under way does not hold (markCollectionsChanged).
function addFeatured(
  db: Db,
  actor: { id: string; uri: string },
  activity: { target: string; object: CollectionItem },
  input: StoreReceiveInput,
): ReceiveResult {
  const { object } = activity;
  if (collectionOf(db, actor.id, activity.target) === "featuredCollections") {
    if (!("featuredCollection" in object)) {
      return ignored("not-embedded");
    }
    markCollectionsChanged(db, actor.id);
    const { collection, queued } = applyFeaturedCollection(
      db,
      actor,
      object.featuredCollection,
      input.origin,
      input.now,
      { kind: "push" },
    );
    // Its items' checks, queued due now, are the job rounds'.
    return collection === null ? ignored("not-applied") : applied("collection-added", queued);
  }
  const owned = ownCollectionByUri(db, actor.id, activity.target);
  if (owned === undefined) {
    return ignored("not-collection");
  }
  if (!("featuredItem" in object)) {
    return ignored("not-embedded");
  }
  markCollectionsChanged(db, actor.id);
  if (sameOrigin(object.featuredItem.object, input.origin)) {
    const local = applyLocalFeaturedItem(db, actor, owned, object.featuredItem, input.now);
    return local === null ? ignored("not-applied") : applied(`item-${local}`);
  }
  const queued = applyFeaturedItem(db, actor, owned, object.featuredItem, input.origin, input.now);
  return queued === null ? ignored("not-applied") : applied("item-added", queued);
}

const remove: Handler<"Remove"> = (db, actor, activity, { now }) => {
  const collection = collectionOf(db, actor.id, activity.target);
  const { object } = activity;
  if (collection === "featuredCollections" || collection === null) {
    return removeFeatured(db, actor, activity, now);
  }
  if ("hashtag" in object) {
    return unfeatureRemote(db, actor.id, object.hashtag) ? applied("unfeatured") : ignored("not-featured");
  }
  if (collection !== "featured" || !("status" in object)) {
    return ignored("not-collection");
  }
  return unpinRemote(db, actor.id, object.status) ? applied("unpinned") : ignored("not-pinned");
};

// Remove#remove_collection and #remove_collection_item: the actor's collection (with its items) from its
// featuredCollections collection, or an item from one of its stored remote collections, by the object's id. An item
// the collection does not hold is recorded as the owner's retraction of it (ID-7), so its Add processed after the
// Remove is refused (Mastodon processes each in a job of its own); at the per-actor cap the Remove is answered 503.
// Either is a change of the actor's collections that a sync's read under way does not hold, whether Kopje held the
// object or not (markCollectionsChanged). A collection's Remove records the owner's retraction of it whether Kopje
// holds it or not, before it deletes it (#1589's D21: a request's instrument fetched before the Remove and applied
// after it stores nothing, remote-featured-collections.ts applyFeaturedCollection), and at the cap answers 503 with
// nothing written, held or not; the delete takes a local member's accepted row with it, the Remove being the evidence
// that its grant ended (removeFeaturedCollection, threat-model.md ID-9). An item that is a local member's row (the
// owner's item that last listed it) is hidden rather than deleted (it names only an item uri, which a re-accept may
// have replaced while the member's grant stands, feature-answers.ts), its retraction recorded, and a read of the
// owner's collections requested.
function removeFeatured(
  db: Db,
  actor: { id: string; uri: string },
  activity: { target: string; object: CollectionItem },
  now: number,
): ReceiveResult {
  const { object } = activity;
  const uri =
    "status" in object
      ? object.status
      : "featuredCollection" in object
        ? object.featuredCollection.id
        : "featuredItem" in object
          ? object.featuredItem.id
          : null;
  if (uri === null) {
    return ignored("not-collection");
  }
  const own = sameOrigin(uri, actor.uri);
  if (collectionOf(db, actor.id, activity.target) === "featuredCollections") {
    markCollectionsChanged(db, actor.id);
    if (own && !retract(db, actor.uri, uri, now)) {
      return retryLater("retraction-cap");
    }
    return removeFeaturedCollection(db, actor.id, uri)
      ? applied("collection-removed")
      : own
        ? applied("collection-retracted")
        : ignored("not-held");
  }
  const owned = ownCollectionByUri(db, actor.id, activity.target);
  if (owned === undefined) {
    return ignored("not-collection");
  }
  markCollectionsChanged(db, actor.id);
  const local = localItemByUri(db, owned.id, uri);
  if (local !== undefined) {
    if (own && !retract(db, actor.uri, uri, now)) {
      return retryLater("retraction-cap");
    }
    hideRow(db, local, now);
    // The read that reconciles the hidden row: rung for once due.
    return applied("item-hidden", requestCollectionSync(db, actor.id, now));
  }
  if (removeFeaturedItem(db, owned.id, uri)) {
    return applied("item-removed");
  }
  if (!own) {
    return ignored("foreign-object");
  }
  return retract(db, actor.uri, uri, now) ? applied("item-retracted") : retryLater("retraction-cap");
}

// Update#update_collection: the actor's collection, by its id, stored or updated from the embedded document as an Add
// stores one (ProcessFeaturedCollectionService's find_or_initialize_by; remote-featured-collections.ts applies every
// rule, the owner and MAX_REMOTE_COLLECTIONS included); no sync is asked. It is a change of the actor's collections
// that a sync's read under way does not hold (markCollectionsChanged).
const updateCollection: Handler<"UpdateCollection"> = (db, actor, activity, input) => {
  markCollectionsChanged(db, actor.id);
  const { collection, queued } = applyFeaturedCollection(db, actor, activity.object, input.origin, input.now, {
    kind: "push",
  });
  return collection === null ? ignored("not-applied") : applied("collection-updated", queued);
};

// ActivityPub::Activity::FeatureRequest: the decision and its answer (inbound-feature-requests.ts). The instrument the
// Store does not hold is fetched once, signed by the instance actor (a remote collection is public).
const featureRequest: Handler<"FeatureRequest"> = (db, actor, activity, input) => {
  const answer = answerFeatureRequest(
    db,
    actor,
    activity,
    input.prefetched?.collections?.[activity.instrument],
    input.origin,
    input.now,
  );
  switch (answer.kind) {
    case "need":
      return { ...ignored("need-instrument"), need: { kind: "collection", uri: answer.uri, signer: "instance" } };
    case "ignored":
      return ignored(answer.reason);
    case "answered":
      return applied(answer.reason, answer.jobsPending);
  }
};

// R34: receive an inbound Flag, as Mastodon's ActivityPub::Activity::Flag (reports.ts fileRemoteReports).
const flag: Handler<"Flag"> = (db, actor, activity, { now }) => {
  const filed = fileRemoteReports(db, actor, activity, now);
  return filed.filed ? applied(filed.reason) : ignored(filed.reason);
};

const HANDLERS: { [T in InboundActivity["type"]]: Handler<T> } = {
  Follow: follow,
  Accept: accept,
  Reject: reject,
  Undo: undo,
  Block: block,
  Move: move,
  UpdateActor: updateActor,
  DeleteActor: deleteActor,
  Delete: deleteObject,
  RelayedDelete: relayedDelete,
  QuoteRequest: quoteRequest,
  Create: create,
  UpdateStatus: updateStatus,
  Like: like,
  Announce: announce,
  Add: add,
  Remove: remove,
  Flag: flag,
  UpdateCollection: updateCollection,
  FeatureRequest: featureRequest,
};

const receiveWithDoorbell = withDoorbell(receive);

export const receiveActivity = writeOperation.atStoreTime("storeNow")<StoreReceiveInput, ReceiveAnswer>((db, input) => {
  const before = outboundMark(db);
  const { need, ...result } = receiveWithDoorbell(db, input);
  const answer = { ...result, delivers: outboundSince(db, before) };
  if (need === undefined) {
    return answer;
  }
  // The need's fetch, prepared in the transaction that decided it, signed as the need designates (DATA-7).
  const by = need.signer === undefined ? (input.recipient ?? null) : designatedSigner(need.signer);
  return { ...answer, need: { ...need, prefetch: fetchPreparation(db, by, need.uri) } };
});

// What an unavailable actor's activity may still do (R38): its Deletes, a DeleteActor, an Undo and a Reject, which only
// remove state. A Reject ending our follow of it must apply, since local follows of a suspended account are kept (R38).
// Mastodon also admits Update (process_collection_service.rb:59-61); Kopje does not, as nothing of an unavailable
// account's profile is refreshed (R38).
const SUSPENDED_ADMITS: ReadonlySet<InboundActivity["type"]> = new Set([
  "Delete",
  "RelayedDelete",
  "DeleteActor",
  "Undo",
  "Reject",
]);

function receive(doorbell: Doorbell, db: Db, input: StoreReceiveInput): ReceiveResult {
  const { activity, actorUri, now, origin } = input;
  sweep(db, now);
  // ID-1/ID-3, again where it is written: a remote actor only, and an activity id, when present, of its origin.
  if (originOf(actorUri) === null || originOf(actorUri) === origin) {
    return ignored("local-actor");
  }
  if (activity.id !== null && !sameOrigin(activity.id, actorUri)) {
    return ignored("foreign-id");
  }
  // The embedded actor is the UpdateActor's alone.
  const profile = activity.type === "UpdateActor" ? (input.profile ?? null) : null;
  if ((input.actor !== null && input.actor.uri !== actorUri) || (profile !== null && profile.uri !== actorUri)) {
    return ignored("actor-mismatch");
  }
  // A deleted actor does nothing more while its tombstone lasts; a repeated Delete only continues the purge.
  if (isDeletedActor(db, actorUri, now)) {
    return activity.type === "DeleteActor"
      ? { ...ignored("duplicate"), jobsPending: pendingPurge(db, actorUri, now) }
      : ignored("actor-deleted");
  }
  // R38, VIS-30: the inbound gate, in every round. An unavailable actor (individually suspended) first takes a routing
  // refresh from its fetched document (never from an embedded one); then only its cleanups apply, with its stored row
  // and no upsert (SUSPENDED_ADMITS), and anything else is ignored. An actor an instance domain block covers is held the
  // same way, without the refresh; one with no stored row has nothing to clean up, and nothing of it is stored.
  // The routing refresh and the upsert store the document (and an UpdateActor's embedded profile) only while the
  // revision the inbox gate read before the request's first fetch holds (DocumentRevision), so a round after the first,
  // or a document fetched before another store committed, stores nothing (ID-1). A non-Update activity was verified
  // against that document, and applies with the stored row; an Update(Person) whose store was superseded is answered
  // 503, and its retry reads the state again.
  const held = unavailableRemote(db, actorUri);
  if (held === undefined && actorDomainBlocked(db, actorUri)) {
    return ignored("actor-suspended");
  }
  if (held !== undefined) {
    if (input.actor !== null && revisionHolds(db, actorUri, input.actorRevision)) {
      refreshRouting(db, held.id, input.actor);
    }
    if (!SUSPENDED_ADMITS.has(activity.type)) {
      return ignored("actor-suspended");
    }
  }
  const documented = input.actor !== null || profile !== null;
  const upserted =
    held !== undefined || activity.type === "DeleteActor"
      ? undefined
      : profile !== null
        ? upsertEmbeddedActor(
            db,
            profile,
            input.actor,
            origin,
            now,
            input.actorRevision,
            input.keepsCollections === true,
          )
        : input.actor !== null
          ? upsertRemoteActor(db, input.actor, origin, now, input.actorRevision)
          : undefined;
  if (upserted === "superseded" && activity.type === "UpdateActor") {
    retryLater("actor-changed");
  }
  const actor =
    held ??
    (!documented || activity.type === "DeleteActor" || upserted === "superseded"
      ? remoteAccount(db, actorUri)
      : upserted);
  if (actor === undefined && activity.type === "DeleteActor" && input.actor !== null) {
    // Verified against the actor's current document, but never stored: the tombstone alone keeps it from being
    // stored by a late activity (ID-7).
    db.run(
      `INSERT INTO inbound_jobs (kind, key, actor_uri, done_at, expires_at, created_at)
			VALUES ('purge', ?1, ?1, ?2, ?3, ?2)
			ON CONFLICT (kind, key) DO UPDATE SET done_at = excluded.done_at, expires_at = excluded.expires_at,
				created_at = excluded.created_at`,
      actorUri,
      now,
      now + JOB_RETENTION_MS,
    );
    return applied("actor-deleted");
  }
  if (actor === undefined) {
    return ignored("unknown-actor");
  }
  // RES-5: an activity from the actor, after the profile it brings is stored, makes its stored inbox's host available
  // again (delivery-hosts.ts clearSenderHost), as Mastodon's inbox resets its signer's inbox host.
  clearSenderHost(db, actor.id);
  const handler = HANDLERS[activity.type] as Handler<typeof activity.type>;
  const result = handler(db, actor, activity, { ...input, doorbell });
  // A sync of the actor's collections was asked for, or quotes have verification work due, or a create walk is, or an
  // actor this call stored (a boosted original's author, a Move's target) left a sync waiting (only the job rounds
  // verify, walk and sync them): the Worker asks the Queue for a round (cron runs one regardless).
  doorbell.syncWaiting = ("syncWaiting" in actor && actor.syncWaiting === true) || doorbell.syncWaiting;
  const otherWorkDue = !doorbell.syncWaiting && (quotesDue(db, now) || createWalkDue(db, input.storeNow));
  return otherWorkDue ? { ...result, jobsPending: true } : result;
}

// Whether the actor's purge has a batch that may run now (a backing-off or parked one waits for its round).
function pendingPurge(db: Db, uri: string, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM inbound_jobs WHERE kind = 'purge' AND key = ?2 AND done_at IS NULL AND ${jobDueSql()}`,
      now,
      uri,
    ) !== undefined
  );
}

// The hide of a remote status whose delete job is pending, outside the batch's savepoint (VIS-1): a job of an older
// build or an import may name one never hidden, and a hide inside a batch that fails would be rolled back with it, so
// a job that fails or parks would leave the status shown. Each call writes HIDE_ROWS at most (hideRemoteStatus), and
// none while the status stays as hidden; an Update after its retraction expired rewrites the hidden status's content
// (withdrawn stays 1), so the next call clears it again: no once-per-job write. runJobBatch charges what it wrote to
// the batch's PURGE_BATCH. The batch's own hide (deleteStatusBatch) then writes nothing. A local status was hidden by
// its DELETE or unboost.
function hideRemoteDeletion(db: Db, statusId: string): void {
  const remote = db.first(
    `SELECT 1 AS x FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		WHERE s.id = ? AND NOT EXISTS (SELECT 1 FROM local_accounts l WHERE l.account_id = s.account_id)`,
    statusId,
  );
  if (remote !== undefined) {
    hideRemoteStatus(db, statusId);
  }
}

// What one batch of a job did: 'done' it finished the job; 'advanced' it moved the job on and work is left;
// 'stalled' work is left and it moved nothing (JobBudget; a Move's cursor), 'failed' it threw and its writes were
// rolled back: either is recorded on the job (recordJobAttempt), which backs off and parks after MAX_JOB_ATTEMPTS;
// 'not-due' nothing ran: the job is done, parked or backing off.
type BatchOutcome = "done" | "advanced" | "stalled" | "failed" | "not-due";

// Runs one batch of the job in its own savepoint (isolated), its budget created inside it. A failure is rolled back
// to that savepoint and its attempt written in the enclosing operation's transaction, so the attempt commits or rolls
// back with that operation: a request's activity, retraction and hide commit with it, and an operation rolled back
// whole (an uncatchable error) records no attempt (RES-5).
function runJobBatch(db: Db, job: { kind: JobKind; key: string }, now: number): BatchOutcome {
  const row = db.first<{ attempts: number; due: number; cursor: string | null }>(
    `SELECT attempts, ${jobDueSql()} AS due, CAST(cursor AS TEXT) AS cursor FROM inbound_jobs
		WHERE kind = ?2 AND key = ?3 AND done_at IS NULL`,
    now,
    job.kind,
    job.key,
  );
  if (row === undefined) {
    return "not-due";
  }
  const before = totalChanges(db);
  if (job.kind === "delete") {
    hideRemoteDeletion(db, job.key);
  }
  // The hide's rows count against the batch's PURGE_BATCH; the attempt's row stays apart.
  const hidden = totalChanges(db) - before;
  if (row.due !== 1) {
    return "not-due";
  }
  const key = [job.kind, job.key] as const;
  const result = isolated(db, (): "done" | "advanced" | "stalled" => {
    if (job.kind === "move") {
      if (!moveBatch(db, job.key, now)) {
        return "done";
      }
      // A Move advances by its cursor alone, compared in SQL (ids past 2^53, DATA-6): its batch writes recounts
      // whether or not a follower moved.
      const moved = db.first<{ advanced: number }>(
        `SELECT CAST(cursor AS INTEGER) > CAST(?3 AS INTEGER) AS advanced FROM inbound_jobs
				WHERE kind = ?1 AND key = ?2`,
        ...key,
        row.cursor,
      );
      return moved?.advanced === 1 ? "advanced" : "stalled";
    }
    const budget = new JobBudget(db, PURGE_BATCH - hidden);
    const more =
      job.kind === "purge" ? purgeBatch(db, job.key, now, budget) : deleteStatusBatch(db, job.key, now, budget);
    return !more ? "done" : budget.advanced() ? "advanced" : "stalled";
  });
  if (!result.ok) {
    recordJobAttempt(db, INBOUND_JOBS, key, now, { outcome: "error", error: result.error });
    return "failed";
  }
  if (result.value === "stalled") {
    recordJobAttempt(db, INBOUND_JOBS, key, now, { outcome: "stall" });
  } else if (result.value === "advanced" && row.attempts > 0) {
    resetJobAttempts(db, INBOUND_JOBS, key);
  }
  return result.value;
}

// One round of pending jobs (the Queue and cron call it): at most JOB_BATCHES_PER_RUN batches in all, failed and
// stalled ones included, each of the next job (nextJob: the first due retry, else the oldest fresh job), so one job's
// failure or stall holds back no other (RES-6). Returns whether a job may still run a batch now.
export const runInboundJobs = writeOperation<{ now: number }, { pending: boolean; delivers: boolean }>(
  (db, { now }) => {
    const before = outboundMark(db);
    sweep(db, now);
    for (let batch = 0; batch < JOB_BATCHES_PER_RUN; batch++) {
      const job = nextJob<{ kind: JobKind; key: string }>(db, INBOUND_JOBS, now);
      if (job === undefined) {
        break;
      }
      runJobBatch(db, job, now);
    }
    // A batch of the stamp revocations still being applied (quotes.ts), within PURGE_BATCH rows.
    const budget = new RowBudget(db, PURGE_BATCH);
    const revoking = continueRevocations(db, () => budget.left(), now);
    return {
      pending: revoking || nextJob(db, INBOUND_JOBS, now) !== undefined,
      delivers: outboundSince(db, before),
    };
  },
);

// Whether a personal inbox path names a local account with its exact stored username.
function ownerExists(db: Db, username: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM accounts a INDEXED BY accounts_local_username
			CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
			WHERE a.domain IS NULL AND lower(a.username) = lower(?1) AND a.username = ?1`,
      username,
    ) !== undefined
  );
}

export const inboxOwnerExists = readOperation<{ username: string }, boolean>((db, { username }) =>
  ownerExists(db, username),
);

// What a search resolution (federation/resolve.ts) is decided on before any network work, in one read, in this order:
// the credential (as checkCredential judges it, so a failing token is answered first); then whether writes are refused
// (`refused`, decided by Store.resolutionGate in the same transaction), which answers the reason and reads nothing more,
// so no signer or key is read for a request that cannot store what it would fetch (OPS-8); then the instance domain
// (null before /setup: nothing is resolved) and the preparation of the resolution's first request (resolutionTarget),
// signed by the instance actor (DATA-7), none for a query that fetches nothing. Advisory: resolveSearch is authorized
// and admitted again in its own transaction.
export type ResolutionStart = { domain: string | null; prefetch: FetchPreparation | null };
export type ResolutionDecision = ({ refused: null } & ResolutionStart) | { refused: MaintenanceReason };

export const resolutionGate = userReadOperation<
  { query: string; refused: MaintenanceReason | null },
  ResolutionDecision
>((db, { query, refused }) => {
  if (refused !== null) {
    return { refused };
  }
  const domain = instanceDomainOf(db);
  const target = domain === null ? null : resolutionTarget(query.trim(), domain);
  return {
    refused: null,
    domain,
    prefetch: target === null || target.kind === "local" ? null : fetchPreparation(db, null, firstRequestOf(target)),
  };
});

// now: judges the stored key only to decide whether a fetch follows (verification judges it again at its lookup,
// federation/inbound.ts lookupKey). fetches: the URL the activity's handling fetches first whatever the key
// (federation/inbound.ts fetchesFirst), or null.
// target: the target a Move's envelope names, whose revision is read with the actor's.
export type InboxGateInput = {
  username: string | null;
  actor: string | null;
  keyId: string | null;
  now: number;
  fetches: string | null;
  target: string | null;
};

export type InboxGate = {
  domain: string | null;
  // null: a shared inbox.
  ownerExists: boolean | null;
  // null: the envelope names no usable actor.
  domainBlocked: boolean | null;
  // null: the request names no key id the Worker could read.
  key: { keyId: string; stored: GateKey | null } | null;
  // The preparation of the request's first fetch, for the inbox's signer (the recipient's, DATA-7): only when a fetch
  // follows, the key's (missing or stale) or the activity's own; null otherwise, so a warm request carries no key.
  prefetch: FetchPreparation | null;
  // The states of the actor and of the Move's target (actorState; no row for none named), read before any of their
  // documents is fetched: the expectations their stores compare (DocumentRevision), and the stored handles their
  // claims are compared with (D4).
  states: { actor: ActorState; target: ActorState };
};

// What an inbound request is judged on before it is verified (federation/inbox.ts processInbox), in one read: the
// same lookups as instanceDomain, inboxOwnerExists, actorDomainBlocked and remoteKey, and the first fetch's preparation
// when the request gets that far (set up, an inbox of someone, an actor no block covers, a signature). Advisory:
// receiveActivity decides again in its own transaction (receive's gate, the recipient, the local-actor rule).
export const inboxGate = readOperation<InboxGateInput, InboxGate>((db, input) => {
  const { username, actor, keyId } = input;
  const domain = instanceDomainOf(db);
  const owner = username === null ? null : ownerExists(db, username);
  const domainBlocked = actor === null ? null : actorDomainBlocked(db, actor);
  const stored = keyId === null ? null : remoteKeyOf(db, keyId);
  const target =
    keyId === null ? null : stored === null || !keyFresh(stored.fetchedAt, input.now) ? keyId : input.fetches;
  return {
    domain,
    ownerExists: owner,
    domainBlocked,
    key: keyId === null ? null : { keyId, stored },
    prefetch:
      domain !== null && owner !== false && domainBlocked === false && target !== null
        ? fetchPreparation(db, username, target)
        : null,
    states: {
      actor: actor === null ? NO_ACTOR_STATE : actorState(db, actor),
      target: input.target === null ? NO_ACTOR_STATE : actorState(db, input.target),
    },
  };
});

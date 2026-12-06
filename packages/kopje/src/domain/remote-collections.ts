import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import { storedCount } from "../platform/stored-bounds";
import { availableSql, requiresMention, type Visibility } from "./audience";
import { actorCollections, type ActorCollections, fetchableMove, namedMove } from "./collection-requests";
import { outboundMark, outboundSince } from "./deliveries";
import {
  displayName,
  featurableName,
  featuredTagNamed,
  featuresMost,
  MAX_FEATURED_TAGS,
  writeFeatured,
} from "./featured-tags";
import { type FollowerSigner, localFollower } from "./follower-signer";
import { isIntegerText } from "./ids";
import { instanceDomainOf } from "./instance-domain";
import { writeOperation } from "./operation";
import {
  type ActorState,
  actorState,
  NO_ACTOR_STATE,
  type DocumentRevision,
  moveTarget,
  type RemoteActorInput,
  upsertRemoteActor,
} from "./remote-actors";
import {
  applyFeaturedCollection,
  deleteUnlisted,
  type FeaturedCollectionInput,
  holdableCollection,
  MAX_REMOTE_COLLECTIONS,
} from "./remote-featured-collections";
import { removeGone } from "./remote-removal";
import { type RemoteStatusInput, statusByUri } from "./remote-status-reads";
import { storeFetchedStatus } from "./remote-statuses";
import { isHashtagName } from "./status-text";
import { normalizeTag } from "./tag-name";

// What Kopje learns of a remote account's collections (Mastodon 4.5's ActivityPub::ProcessAccountService,
// SynchronizeFeaturedCollectionWorker and SynchronizeFeaturedTagsCollectionWorker with their Fetch*Service, and
// ActivityPub::Activity::Add and Remove), stored in the rows a local account's go in, so the profile reads serve a
// remote account through the same rules. A collection is read, and an item fetched, only on the actor's own host.

// Mastodon keeps any number of remote pins but reads only the collection's first page; Kopje bounds them, so the
// pinned read of a remote profile stays bounded.
export const MAX_REMOTE_PINS = 20;
export const MAX_SYNC_ATTEMPTS = 3;
export const SYNC_LEASE_MS = 10 * 60 * 1000;
export const SYNC_RETRY_MS = 15 * 60 * 1000;

// The move part's streak has one claim more than MAX_SYNC_ATTEMPTS, its first, where the move part goes first.
export function moveOpened(parts: number): boolean {
  return parts === 0;
}

function readAttempts(parts: number): number {
  return MAX_SYNC_ATTEMPTS + (moveOpened(parts) ? 1 : 0);
}

// Only an integer count is lowered: an edited dump may hold a fractional one, which collection_syncs' CHECK takes and
// the lowered value would not pass.
export function countOffMoveClaim(db: Db, accountId: string): boolean {
  return (
    db.run(
      `UPDATE collection_syncs SET attempts = attempts - 1
			WHERE account_id = ?1 AND typeof(attempts) = 'integer' AND attempts > 0 AND refresh = 0
				AND generation > read_through AND parts_read = 0
				AND collections_read = 0 AND (SELECT move_pending FROM accounts WHERE id = ?1) = 1`,
      accountId,
    ) > 0
  );
}

// Each part is read, applied and recorded on its own, so a round makes progress whatever the others cost. A round
// reads them as parts_read | (collections_read << 3) | ((move_pending = 0) << 4).
export const PART_FEATURED = 1;
export const PART_NETWORK = 2;
export const PART_TAGS = 4;
export const PART_COLLECTIONS = 8;
export const PART_MOVED = 16;
export const ALL_PARTS = PART_FEATURED | PART_NETWORK | PART_TAGS | PART_COLLECTIONS | PART_MOVED;
const STORED_PARTS = PART_FEATURED | PART_NETWORK | PART_TAGS;

// Add#perform and Remove#perform compare it with the account's featured_collection_url and collections_url.
export function collectionOf(
  db: Db,
  accountId: string,
  target: string,
): "featured" | "featuredTags" | "featuredCollections" | null {
  const row = db.first<{ uri: string; raw: string | null }>(
    "SELECT uri, raw FROM accounts WHERE id = ? AND domain IS NOT NULL",
    accountId,
  );
  if (row === undefined || !sameOrigin(target, row.uri)) {
    return null;
  }
  const collections = actorCollections(row.raw);
  return target === collections.featured
    ? "featured"
    : target === collections.featuredTags
      ? "featuredTags"
      : target === collections.featuredCollections
        ? "featuredCollections"
        : null;
}

type Pinnable = { id: string; uri: string; account_id: string; reblog_of_id: string | null; visibility: Visibility };

// Whether the account may pin the status (StatusPinValidator): its own original, neither direct nor limited.
function pinnable<T extends Omit<Pinnable, "uri">>(status: T | undefined, accountId: string): status is T {
  return (
    status !== undefined &&
    status.account_id === accountId &&
    status.reblog_of_id === null &&
    !requiresMention(status.visibility)
  );
}

function pinnableStatus(db: Db, statusId: string): Pinnable | undefined {
  return db.first<Pinnable>(
    "SELECT id, uri, account_id, reblog_of_id, visibility FROM statuses WHERE id = ?",
    statusId,
  );
}

// Add#add_featured.
// A pin a sync left pending for the same status becomes this pin: its slot is converted, not added to.
export function pinRemote(db: Db, accountId: string, statusId: string, now: number): boolean {
  const status = pinnableStatus(db, statusId);
  if (!pinnable(status, accountId) || !pinsBelowCap(db, accountId, status.uri)) {
    return false;
  }
  db.run("DELETE FROM collection_pins_pending WHERE account_id = ? AND uri = ?", accountId, status.uri);
  return (
    db.run(
      "INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      accountId,
      statusId,
      new Date(now).toISOString(),
    ) > 0
  );
}

// A window past MAX_REMOTE_PINS holds an imported excess and counts as full, so it can only refuse a pin, never admit
// one past the cap.
function pinsBelowCap(db: Db, accountId: string, uri: string): boolean {
  const used = db.first<{ pins: number; raw: number; pending: number | null }>(
    `SELECT (SELECT count(*) FROM (SELECT 1 FROM status_pins WHERE account_id = ?1 LIMIT ?3)) AS pins, w.raw, w.pending
		FROM (SELECT count(*) AS raw, sum(refresh = 0) AS pending
			FROM (SELECT refresh FROM collection_pins_pending WHERE account_id = ?1 AND uri <> ?2 LIMIT ?3 + 1)) w`,
    accountId,
    uri,
    MAX_REMOTE_PINS,
  );
  if (used === undefined) {
    return true;
  }
  const pending = used.raw > MAX_REMOTE_PINS ? MAX_REMOTE_PINS : (used.pending ?? 0);
  return used.pins + pending < MAX_REMOTE_PINS;
}

// Remove#remove_featured: the account's pin of its status, if any.
// A pending pin or refresh row of the status goes too, so a later round does not pin it again.
export function unpinRemote(db: Db, accountId: string, statusUri: string): boolean {
  const pending = db.run("DELETE FROM collection_pins_pending WHERE account_id = ? AND uri = ?", accountId, statusUri);
  const pinned = db.run(
    `DELETE FROM status_pins WHERE account_id = ?1
		AND status_id = (SELECT id FROM statuses WHERE uri = ?2 AND account_id = ?1)`,
    accountId,
    statusUri,
  );
  return pending + pinned > 0;
}

// FeaturedTag's normalization (Tag::HASHTAG_NAME_RE); an invalid name or one past the list bound is skipped without
// an error.
function featuredName(name: string): string | null {
  const display = displayName(name);
  return display !== "" && isHashtagName(display) && normalizeTag(display) !== "" && featurableName(display)
    ? display
    : null;
}

// Add#add_featured_tags: the account features the hashtag, unless it does already or features MAX_FEATURED_TAGS.
export function featureRemote(db: Db, accountId: string, name: string, now: number): boolean {
  const display = featuredName(name);
  if (
    display === null ||
    featuredTagNamed(db, accountId, normalizeTag(display)) !== undefined ||
    featuresMost(db, accountId)
  ) {
    return false;
  }
  return writeFeatured(db, accountId, display, now) !== null;
}

// Remove#remove_featured_tags: the account's featured hashtag of that name (FeaturedTag.by_name), if any.
export function unfeatureRemote(db: Db, accountId: string, name: string): boolean {
  const display = displayName(name);
  return (
    display !== "" &&
    db.run("DELETE FROM featured_tags WHERE account_id = ? AND name = ?", accountId, normalizeTag(display)) > 0
  );
}

// ---- Syncs
// A sync has two phases with durable state between them, read (the parts) and pins (the listed statuses), as
// Mastodon's FetchFeaturedCollectionService fetches every listed status at every sync (v4.7.5
// fetch_featured_collection_service.rb:27-41). MAX_SYNC_ATTEMPTS claims without progress give a part up. A refresh
// first refetches the account's document, as Mastodon's AccountRefreshWorker. The move part settles move_pending only
// while the claim's token, the document revision and the bit all still hold.

// FetchFeaturedCollectionService#local_follower signs the fetches (the first available one), else the instance actor.
export type CollectionSync = ActorCollections & {
  accountUri: string;
  generation: string;
  token: string;
  phase: "read" | "pins" | "document";
  state: ActorState;
  parts: number;
  movedTo: string | null;
  sourceRevision: number | null;
  attempt: number;
  uris: string[];
  signer: FollowerSigner | null;
  pending: boolean;
};

// generation is read as TEXT and compared in SQL (DATA-6).
type SyncRow = {
  account_id: string;
  attempts: number;
  generation: string;
  unread: number;
  parts_read: number;
  collections_read: number;
  refresh: number;
};

function claimable(db: Db, now: number): SyncRow | undefined {
  return db.first<SyncRow>(
    `SELECT account_id, attempts, CAST(generation AS TEXT) AS generation, generation > read_through AS unread, parts_read,
			collections_read, refresh
		FROM collection_syncs
		WHERE due_at <= ? ORDER BY due_at LIMIT 1`,
    now,
  );
}

// The first listed has the latest pin time.
function pendingUris(db: Db, accountId: string): string[] {
  return db
    .all<{ uri: string }>(
      "SELECT uri FROM collection_pins_pending WHERE account_id = ? ORDER BY pinned_at DESC LIMIT ?",
      accountId,
      MAX_REMOTE_PINS,
    )
    .map((row) => row.uri);
}

function dropSync(db: Db, accountId: string): void {
  db.run("DELETE FROM collection_pins_pending WHERE account_id = ?", accountId);
  db.run("DELETE FROM collection_syncs WHERE account_id = ?", accountId);
  giveUpMove(db, accountId);
}

// The claim is the one place a pending move ends without a result, so none outlives the read that was to resolve it.
function giveUpMove(db: Db, accountId: string): void {
  db.run("UPDATE accounts SET move_pending = 0 WHERE id = ? AND move_pending = 1", accountId);
}

// ProcessAccountService schedules none for a suspended account, so a sync of one no longer an available remote
// account is dropped; at most MAX_SYNC_ATTEMPTS + 1 rows are read.
export const claimCollectionSync = writeOperation<{ now: number }, CollectionSync | "more" | null>((db, { now }) => {
  for (let round = 0; round <= MAX_SYNC_ATTEMPTS; round++) {
    const row = claimable(db, now);
    if (row === undefined) {
      return null;
    }
    const account = db.first<{
      uri: string;
      raw: string | null;
      invalid: number;
      move_pending: number;
      revision: number | null;
    }>(
      `SELECT a.uri, a.raw, substr(a.username, 1, 2) = '! ' AS invalid, a.move_pending,
				CASE WHEN typeof(a.document_revision) = 'integer' THEN a.document_revision END AS revision
			FROM accounts a WHERE a.id = ?1 AND a.domain IS NOT NULL AND ${availableSql("?1")}`,
      row.account_id,
    );
    // The prefix test is accounts.ts shownHandle's on the stored username.
    const refresh = row.refresh === 1 && account?.invalid === 1 && row.attempts < MAX_SYNC_ATTEMPTS;
    if (row.refresh === 1 && !refresh) {
      db.run("UPDATE collection_syncs SET refresh = 0, attempts = 0 WHERE account_id = ?", row.account_id);
      row.attempts = 0;
    }
    let read = row.unread === 1;
    const reconciled =
      read && !refresh && account !== undefined && account.move_pending === 1
        ? pendingMove(db, row.account_id, account)
        : { movedTo: null, countedOff: false };
    const pending = reconciled.movedTo;
    row.attempts -= reconciled.countedOff ? 1 : 0;
    const parts = row.parts_read | (row.collections_read << 3) | (pending === null ? PART_MOVED : 0);
    let limit = read ? readAttempts(parts) : MAX_SYNC_ATTEMPTS;
    const left = read && row.attempts >= limit ? pendingUris(db, row.account_id) : [];
    if (left.length > 0) {
      db.run(
        `UPDATE collection_syncs SET read_through = generation, parts_read = 0, collections_read = 0, attempts = 0
				WHERE account_id = ?`,
        row.account_id,
      );
      giveUpMove(db, row.account_id);
      read = false;
      row.attempts = 0;
      limit = MAX_SYNC_ATTEMPTS;
    }
    const uris = read || refresh ? [] : left.length > 0 ? left : pendingUris(db, row.account_id);
    if (account === undefined || row.attempts >= limit || (!refresh && !read && uris.length === 0)) {
      dropSync(db, row.account_id);
      continue;
    }
    const movedTo = read ? pending : null;
    const token = crypto.randomUUID();
    db.run(
      `UPDATE collection_syncs SET due_at = ?, token = ?, attempts = attempts + 1, collections_changed = 0
			WHERE account_id = ?`,
      now + SYNC_LEASE_MS,
      token,
      row.account_id,
    );
    return {
      accountUri: account.uri,
      generation: row.generation,
      token,
      phase: refresh ? "document" : read ? "read" : "pins",
      state: refresh ? actorState(db, account.uri) : NO_ACTOR_STATE,
      parts: parts | (movedTo === null ? PART_MOVED : 0),
      movedTo,
      sourceRevision: movedTo === null ? null : account.revision,
      attempt: row.attempts + 1,
      uris,
      ...actorCollections(account.raw),
      signer: localFollower(db, row.account_id),
      pending: claimable(db, now) !== undefined,
    };
  }
  return claimable(db, now) === undefined ? null : "more";
});

function pendingMove(
  db: Db,
  accountId: string,
  account: { uri: string; raw: string | null },
): { movedTo: string | null; countedOff: boolean } {
  const domain = instanceDomainOf(db);
  const named = namedMove(account.raw, account.uri);
  const fetchable = fetchableMove(named, domain === null ? "" : `https://${domain}`);
  const target = moveTarget(db, named, accountId);
  if (fetchable !== null && target === null) {
    return { movedTo: fetchable, countedOff: false };
  }
  const countedOff = countOffMoveClaim(db, accountId);
  db.run(
    "UPDATE accounts SET moved_to_account_id = ?2, move_pending = 0 WHERE id = ?1 AND move_pending = 1",
    accountId,
    target,
  );
  return { movedTo: null, countedOff };
}

function endRound(db: Db, accountId: string, generation: string, progressed: boolean, now: number): boolean {
  const row = db.first<{ done: number; requested: number }>(
    `SELECT generation <= read_through AND refresh = 0 AS done, generation IS NOT CAST(?2 AS INTEGER) AS requested
		FROM collection_syncs WHERE account_id = ?1`,
    accountId,
    isIntegerText(generation) ? generation : null,
  );
  const pinsLeft = db.first("SELECT 1 AS x FROM collection_pins_pending WHERE account_id = ?", accountId) !== undefined;
  if (row !== undefined && row.done === 1 && !pinsLeft) {
    db.run("DELETE FROM collection_syncs WHERE account_id = ?", accountId);
  } else if (row !== undefined) {
    const renewed = progressed || row.requested === 1;
    db.run(
      `UPDATE collection_syncs SET due_at = ?, token = NULL, attempts = CASE WHEN ? THEN 0 ELSE attempts END
			WHERE account_id = ?`,
      renewed ? now : now + SYNC_RETRY_MS,
      renewed ? 1 : 0,
      accountId,
    );
  }
  return claimable(db, now) !== undefined;
}

type RoundInput = { now: number; origin: string; accountUri: string; generation: string; token: string };

function roundAccount(db: Db, input: RoundInput): { id: string; uri: string } | null {
  const account = db.first<{ id: string; uri: string; available: number }>(
    `SELECT a.id, a.uri, ${availableSql("a.id")} AS available
		FROM accounts a JOIN collection_syncs c ON c.account_id = a.id AND c.token = ?
		WHERE a.uri = ? AND a.domain IS NOT NULL`,
    input.token,
    input.accountUri,
  );
  if (account === undefined) {
    return null;
  }
  if (account.available !== 1) {
    dropSync(db, account.id);
    return null;
  }
  return account;
}

// null: that part's data was not read, and stays as it is. collections.complete alone deletes the stored ones not
// listed.
export type CollectionReadInput = RoundInput & {
  parts: number;
  movedTo?: string | null;
  sourceRevision?: number | null;
  move?: MoveOutcome | null;
  pins: { uris: string[] } | null;
  tags: string[] | null;
  hideCollections: boolean | null;
  counts: CollectionCounts;
  collections: { listed: FeaturedCollectionInput[]; complete: boolean } | null;
};

export type CollectionCounts = { statuses: number | null; following: number | null; followers: number | null };

export type MoveOutcome = { kind: "moved"; document: RemoteActorInput } | { kind: "failed"; final: boolean };

// Phase 1's end (FetchFeaturedCollectionService#process_note_items and #process_hashtag_items,
// FetchFeaturedTagsCollectionService#process_items, ProcessAccountService#set_fetchable_attributes!). hide_collections
// and the counts are written only for the sync's current generation, so a round that read an older document never
// overwrites what a newer one learns; collections are not applied over an inbound change since the claim.
export const completeCollectionRead = writeOperation<CollectionReadInput, { pending: boolean; delivers: boolean }>(
  (db, input) => {
    const account = roundAccount(db, input);
    if (account === null) {
      return { pending: claimable(db, input.now) !== undefined, delivers: false };
    }
    const mark = outboundMark(db);
    if (input.pins !== null) {
      replacePins(db, account, input.pins.uris, input.now);
    }
    if (input.tags !== null) {
      replaceFeaturedTags(db, account.id, input.tags, input.now);
    }
    const outdated =
      input.collections !== null &&
      db.first<{ changed: number }>(
        "SELECT collections_changed AS changed FROM collection_syncs WHERE account_id = ?",
        account.id,
      )?.changed === 1;
    if (input.collections !== null && !outdated) {
      const claimed = db.first<{ at: number }>(
        "SELECT due_at - ?3 AS at FROM collection_syncs WHERE account_id = ?1 AND token = ?2",
        account.id,
        input.token,
        SYNC_LEASE_MS,
      );
      replaceCollections(db, account, input.collections, input.origin, input.now, claimed?.at ?? input.now);
    }
    const before = isIntegerText(input.generation)
      ? db.first<{ parts_read: number }>(
          `SELECT parts_read | (collections_read << 3) | ((SELECT move_pending = 0 FROM accounts WHERE id = ?1) << 4)
					AS parts_read FROM collection_syncs
				WHERE account_id = ?1 AND generation = CAST(?2 AS INTEGER)`,
          account.id,
          input.generation,
        )
      : undefined;
    const move = settleMove(db, account.id, input);
    // The move part's bit is the account's (move_pending), never the round's own claim of it.
    const moved =
      db.first<{ pending: number }>("SELECT move_pending AS pending FROM accounts WHERE id = ?", account.id)
        ?.pending === 0
        ? PART_MOVED
        : 0;
    const parts =
      ((before?.parts_read ?? 0) & ~PART_MOVED) |
      (input.parts & (outdated ? ALL_PARTS & ~PART_COLLECTIONS & ~PART_MOVED : ALL_PARTS & ~PART_MOVED)) |
      moved;
    if (before !== undefined) {
      if (input.hideCollections !== null) {
        db.run("UPDATE accounts SET hide_collections = ? WHERE id = ?", input.hideCollections ? 1 : 0, account.id);
      }
      writeCounts(db, account.id, input.counts);
      db.run(
        `UPDATE collection_syncs SET parts_read = CASE WHEN ?1 = ?3 THEN 0 ELSE ?1 & ?4 END,
				collections_read = CASE WHEN ?1 = ?3 THEN 0 ELSE (?1 & ?5) >> 3 END,
				read_through = CASE WHEN ?1 = ?3 THEN max(read_through, generation) ELSE read_through END
			WHERE account_id = ?2 AND generation = CAST(?6 AS INTEGER)`,
        parts,
        account.id,
        ALL_PARTS,
        STORED_PARTS,
        PART_COLLECTIONS,
        input.generation,
      );
    }
    const progressed = move.settled || (before !== undefined && parts !== before.parts_read);
    if (move.store !== null) {
      storeDestination(db, account.id, move.store, input.origin, input.now);
    }
    return {
      pending: endRound(db, account.id, input.generation, progressed, input.now),
      delivers: outboundSince(db, mark),
    };
  },
);

function settleMove(
  db: Db,
  accountId: string,
  input: CollectionReadInput,
): { settled: boolean; store: RemoteActorInput | null } {
  const { move, movedTo, sourceRevision } = input;
  if (move === undefined || move === null || movedTo === undefined || movedTo === null || sourceRevision == null) {
    return { settled: false, store: null };
  }
  const fetched = move.kind === "moved" && move.document.uri === movedTo ? move.document : null;
  const target = fetched === null ? moveTarget(db, movedTo, accountId) : null;
  if (fetched === null && target === null && !(move.kind === "moved" || move.final)) {
    return { settled: false, store: null };
  }
  const settled =
    db.run(
      `UPDATE accounts SET move_pending = 0, moved_to_account_id = ?2
			WHERE id = ?1 AND move_pending = 1 AND document_revision = ?3`,
      accountId,
      target,
      sourceRevision,
    ) > 0;
  return { settled, store: settled ? fetched : null };
}

// ID-1. Stored after the parts are recorded: storing it may invalidate a handle the source holds, which starts a new
// generation of the source's sync.
function storeDestination(db: Db, accountId: string, document: RemoteActorInput, origin: string, now: number): void {
  upsertRemoteActor(db, document, origin, now, null);
  const target = moveTarget(db, document.uri, accountId);
  if (target !== null) {
    db.run(
      `UPDATE accounts SET moved_to_account_id = ?2
			WHERE id = ?1 AND domain IS NOT NULL AND moved_to_account_id IS NULL AND move_pending = 0`,
      accountId,
      target,
    );
  }
}

// ProcessAccountService#set_fetchable_attributes!: Mastodon keeps a count it is not given.
function writeCounts(db: Db, accountId: string, counts: CollectionCounts): void {
  const statuses = storedCount(counts.statuses);
  const following = storedCount(counts.following);
  const followers = storedCount(counts.followers);
  if (statuses === null && following === null && followers === null) {
    return;
  }
  db.run(
    `UPDATE accounts SET statuses_count = coalesce(?2, statuses_count), following_count = coalesce(?3, following_count),
			followers_count = coalesce(?4, followers_count)
		WHERE id = ?1 AND domain IS NOT NULL`,
    accountId,
    statuses,
    following,
    followers,
  );
}

export type PinFetchesInput = RoundInput & { fetched: Record<string, RemoteStatusInput | "gone" | null> };

// As Mastodon's FetchRemoteStatusService with expected_actor_uri: a document of another author changes nothing.
// No quote budget (quoteHops 0), so a sync stores only the account's own statuses and leads to no other author, sync
// or status (RES-6).
export const completePinFetches = writeOperation.atStoreTime("storeNow")<
  PinFetchesInput & { storeNow: number },
  { pending: boolean; jobsPending: boolean }
>((db, input) => {
  const account = roundAccount(db, input);
  if (account === null) {
    return { pending: claimable(db, input.now) !== undefined, jobsPending: false };
  }
  let done = 0;
  let removed = false;
  for (const [uri, fetched] of Object.entries(input.fetched)) {
    const row = db.first<{ pinned_at: string; refresh: number }>(
      "SELECT pinned_at, refresh FROM collection_pins_pending WHERE account_id = ? AND uri = ?",
      account.id,
      uri,
    );
    if (row === undefined) {
      continue;
    }
    if (fetched === "gone") {
      removed = removeGone(db, uri, input.now) || removed;
    } else if (fetched !== null && fetched.uri === uri) {
      const stored = storeFetchedStatus(db, account, fetched, {
        now: input.now,
        storeNow: input.storeNow,
        origin: input.origin,
        deliveredTo: null,
        fetched: true,
        quoteHops: 0,
      });
      if (row.refresh === 0) {
        const status = stored.statusId === undefined ? undefined : pinnableStatus(db, stored.statusId);
        if (pinnable(status, account.id) && pinsBelowCap(db, account.id, uri)) {
          db.run(
            "INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
            account.id,
            status.id,
            row.pinned_at,
          );
        }
      }
    }
    done += db.run("DELETE FROM collection_pins_pending WHERE account_id = ? AND uri = ?", account.id, uri);
  }
  return { pending: endRound(db, account.id, input.generation, done > 0, input.now), jobsPending: removed };
});

export type DocumentRefreshInput = RoundInput & {
  revision: DocumentRevision;
  document: RemoteActorInput | "gone" | "transient" | null;
};

export const completeDocumentRefresh = writeOperation<DocumentRefreshInput, boolean>((db, input) => {
  const account = roundAccount(db, input);
  if (account === null) {
    return claimable(db, input.now) !== undefined;
  }
  const { document } = input;
  if (document === "transient") {
    return endRound(db, account.id, input.generation, false, input.now);
  }
  if (document !== null && document !== "gone" && document.uri === account.uri) {
    upsertRemoteActor(db, document, input.origin, input.now, input.revision);
  }
  db.run("UPDATE collection_syncs SET refresh = 0 WHERE account_id = ?", account.id);
  return endRound(db, account.id, input.generation, true, input.now);
});

// Every listed status on the origin gets a row for phase 2, as Mastodon's FetchFeaturedCollectionService fetches each
// before it decides the pins; each pin takes the time of its position, so the profile shows the collection's order.
function replacePins(db: Db, account: { id: string; uri: string }, uris: readonly string[], now: number): void {
  const pinned: { id: string; at: string }[] = [];
  const rows: { uri: string; at: string; refresh: 0 | 1 }[] = [];
  [...new Set(uris)].slice(0, MAX_REMOTE_PINS).forEach((uri, i) => {
    if (!sameOrigin(uri, account.uri)) {
      return;
    }
    const at = new Date(now - i).toISOString();
    const status = statusByUri(db, uri);
    rows.push({ uri, at, refresh: status === undefined ? 0 : 1 });
    if (pinnable(status, account.id)) {
      pinned.push({ id: status.id, at });
    }
  });
  db.run(
    "DELETE FROM status_pins WHERE account_id = ? AND status_id NOT IN (SELECT value FROM json_each(?))",
    account.id,
    JSON.stringify(pinned.map((pin) => pin.id)),
  );
  for (const pin of pinned) {
    db.run(
      `INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?)
			ON CONFLICT DO UPDATE SET created_at = excluded.created_at`,
      account.id,
      pin.id,
      pin.at,
    );
  }
  db.run("DELETE FROM collection_pins_pending WHERE account_id = ?", account.id);
  for (const row of rows) {
    db.run(
      "INSERT INTO collection_pins_pending (account_id, uri, pinned_at, refresh) VALUES (?, ?, ?, ?)",
      account.id,
      row.uri,
      row.at,
      row.refresh,
    );
  }
}

function replaceCollections(
  db: Db,
  account: { id: string; uri: string },
  read: NonNullable<CollectionReadInput["collections"]>,
  origin: string,
  now: number,
  since: number,
): void {
  const listed = read.listed.slice(0, MAX_REMOTE_COLLECTIONS);
  if (read.complete) {
    deleteUnlisted(
      db,
      account.id,
      listed.filter((input) => holdableCollection(account, input)).map((input) => input.id),
    );
  }
  for (const input of listed) {
    applyFeaturedCollection(db, account, input, origin, now, { kind: "read", since });
  }
}

function replaceFeaturedTags(db: Db, accountId: string, names: readonly string[], now: number): void {
  const listed = new Map<string, string>();
  for (const name of names) {
    const display = featuredName(name);
    if (display !== null && !listed.has(normalizeTag(display))) {
      listed.set(normalizeTag(display), display);
    }
    if (listed.size >= MAX_FEATURED_TAGS) {
      break;
    }
  }
  db.run(
    "DELETE FROM featured_tags WHERE account_id = ? AND name NOT IN (SELECT value FROM json_each(?))",
    accountId,
    JSON.stringify([...listed.keys()]),
  );
  for (const [name, display] of listed) {
    if (featuredTagNamed(db, accountId, name) === undefined) {
      writeFeatured(db, accountId, display, now);
    } else {
      db.run("UPDATE featured_tags SET display_name = ? WHERE account_id = ? AND name = ?", display, accountId, name);
    }
  }
}

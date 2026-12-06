import { ACCOUNTS_ID_INDEX, ACCOUNTS_URI_INDEX, COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { COLLECTION_ITEM_STATES } from "../platform/stored-bounds";
import { recordOutbound } from "./activities";
import { availableSql } from "./audience";
import { authorizedItemOf, featureAnswerEnvelope, featureDeleteActivity } from "./collection-documents";

// A local account's rows in remote collections (Mastodon 4.7.5's ActivityPub::Activity::FeatureRequest answered by a
// local member). A row is created accepted by the member's consent (inbound-feature-requests.ts) and serves its
// authorization while accepted. The row is the member's consent, lasting until the member revokes it or blocks the
// owner, or the collection or either account is removed: no listing of the owner's ends it, so an Accept the owner
// processes late always finds it (threat-model.md ID-9). What the owner lists decides only who else sees the row (R45:
// its uri, the owner's item that last listed it, NULL while unlisted):
// - An owner's listing naming the row's authorization sets its uri: its Add of the item (unless the owner retracted
//   that item, ID-7), a read of its collections whatever the retractions, and an embedded listing (an Add or Update of
//   the collection, a request's instrument, a search).
// - Only a read hides: an untruncated listing not naming the accepted row clears its uri, unless the row changed at or
//   after the read's claim (remote-featured-collections.ts applyListing). So does the owner's Remove of the row's item
//   (inbox.ts removeFeatured), which also requests a read.
// - A listing naming a member unavailable to every read (suspended) leaves its row as it is, as does a read's omission.
// - An owner's listing naming an authorization of the member that Kopje serves in no collection is answered with the
//   member's Delete of it (answerUnserved), to the sender alone, once per listing, nothing stored. Answers to requests
//   are ordinary deliveries (answerRequest), as Mastodon's DeliveryWorker sends them.

// `changed`: updated_at at or after `since`, compared as stored (the CHECK's 24-byte ISO times order as their
// instants). `available`: to every read (availableSql).
export type LocalRow = {
  id: string;
  account_id: string;
  state: number;
  uri: string | null;
  changed: number;
  available: number;
};

// At most MAX_STORED_ITEMS through collection_items_order, in position order.
export function localRows(db: Db, collection: string, since: number): LocalRow[] {
  return db.all<LocalRow>(
    `SELECT i.id, i.account_id, i.state, i.uri, i.updated_at >= ?2 AS changed, ${availableSql("i.account_id")} AS available
		FROM collection_items i INDEXED BY collection_items_order
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE i.collection_id = ?1 AND m.domain IS NULL
		ORDER BY i.position, i.id`,
    collection,
    new Date(since).toISOString(),
  );
}

// Any state: a complete read keeps such a collection whole (remote-featured-collections.ts deleteUnlisted, ID-9). At
// most MAX_STORED_ITEMS rows through collection_items_order, one account probe each, stopping at the first local
// member's.
export function holdsLocalMember(collection: string): string {
  return `EXISTS (SELECT 1 FROM collection_items i INDEXED BY collection_items_order
					CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
				WHERE i.collection_id = ${collection} AND m.domain IS NULL)`;
}

// Kept rather than hidden: not accepted (its cleanup ends it), not listed already, member unavailable (no listing
// changes its row), or changed at or after the read's claim (the documents read predate the change). No read deletes a
// local member's row (ID-9).
export function keptUnlisted(row: LocalRow): boolean {
  return row.state !== COLLECTION_ITEM_STATES.accepted || row.uri === null || row.available !== 1 || row.changed !== 0;
}

// The local member (an available local account by its exact uri) and an authorization Kopje writes for that member
// (authorizedItemOf); null otherwise, which the listing skips: nothing is answered for an authorization the member
// never could have issued, or for a member that cannot act.
export type LocalListing = { member: { id: string; uri: string }; authorization: string; item: string };

export function localListing(db: Db, object: string, authorization: string | null): LocalListing | null {
  if (authorization === null) {
    return null;
  }
  const member = db.first<{ id: string; uri: string }>(
    `SELECT a.id, a.uri FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX}
		WHERE a.uri = ?1 AND a.domain IS NULL AND ${availableSql("a.id")}`,
    object,
  );
  const item = member === undefined ? null : authorizedItemOf(member.uri, authorization);
  return member === undefined || item === null ? null : { member, authorization, item };
}

export function serves(row: Pick<LocalRow, "id" | "account_id" | "state">, listing: LocalListing): boolean {
  return (
    row.account_id === listing.member.id && row.state === COLLECTION_ITEM_STATES.accepted && row.id === listing.item
  );
}

// `uri` is an Add's or a listing's item of the row's collection (remote-featured-collections.ts isItemOf). An item uri
// another row holds names no row of a local member: the row is left as it is (a later item of the listing may list it,
// else a read may hide it). updated_at moves only when the uri does, so a read claimed before a change of who is shown
// keeps the row (its fence), and a listing naming the row as already listed fences nothing.
export function markListed(db: Db, row: string, uri: string, now: number, position: number | null = null): boolean {
  return (
    db.first(
      `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			SET uri = ?2, updated_at = CASE WHEN uri IS NOT ?2 THEN ?3 ELSE updated_at END, position = coalesce(?4, position)
		WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM collection_items o INDEXED BY collection_items_uri
				WHERE o.uri = ?2 AND o.id <> ?1)
		RETURNING 1 AS x`,
      row,
      uri,
      new Date(now).toISOString(),
      position,
    ) !== undefined
  );
}

// R45: hidden from everyone but its member. State, authorization and consent stay (ID-9: an omission hides, never
// deletes).
export function hideRow(db: Db, row: string, now: number): void {
  db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET uri = NULL, updated_at = ?2
		WHERE id = ?1 AND uri IS NOT NULL`,
    row,
    new Date(now).toISOString(),
  );
}

// To the sender's personal inbox alone, immutable (the member's LD-signed revocation body without its signature, byte
// for byte: no personal copy rewrites its addressing). A retraction while Kopje holds the authorization's row (any
// state) and the sender owns the row's collection, else an ordinary intent (deliveries.ts OutboundOptions.answer): a
// retraction is never refused, so only a held row's one owner draws one, and anyone else's listing is new work under
// RES-4's caps, like an authorization Kopje never issued (threat-model.md F8). Nothing is sent for an authorization
// Kopje serves, in whatever collection: a Mastodon server revokes its own collection's item by the Delete's
// authorization and signer alone (delete.rb:80), so a Delete to another owner there would end the membership it serves.
export function answerUnserved(
  db: Db,
  sender: { id: string },
  collectionUri: string,
  listing: LocalListing,
  now: number,
): boolean {
  const held = db.first<{ state: number; owned: number }>(
    `SELECT i.state, c.account_id = ?3 AS owned FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			WHERE i.id = ?1 AND i.account_id = ?2`,
    listing.item,
    listing.member.id,
    sender.id,
  );
  if (held?.state === COLLECTION_ITEM_STATES.accepted) {
    return false;
  }
  recordOutbound(
    db,
    listing.member.id,
    {
      activity: featureDeleteActivity(listing.member.uri, listing.authorization, collectionUri),
      audience: { followers: false, accounts: [sender.id] },
      immutable: true,
    },
    now,
    { answer: held?.owned === 1 ? "retraction" : "ordinary", audienceOnly: true, personalInbox: true },
  );
  return true;
}

// An ordinary delivery to the owner's personal inbox. `n`: the answer's id (featureAnswerEnvelope).
export function answerRequest(
  db: Db,
  kind: "Accept" | "Reject",
  member: { id: string; uri: string },
  owner: { id: string; uri: string },
  request: string,
  n: string,
  result: string | null,
  now: number,
): void {
  recordOutbound(db, member.id, featureAnswerEnvelope(kind, member, owner, request, n, result), now, {
    personalInbox: true,
  });
}

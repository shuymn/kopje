import { ACCOUNTS_ID_INDEX, ACCOUNTS_URI_INDEX, COLLECTION_ITEMS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import {
  COLLECTION_ITEM_STATES,
  COLLECTION_MAX_ITEMS,
  COLLECTION_URI_BYTES,
  MAX_STORED_ITEMS,
} from "../platform/stored-bounds";
import { availableSql, mayFeatureSql } from "./audience";
import { featureAuthorizationUri } from "./collection-documents";
import { storableUrl } from "./collection-presenter";
import { notifyAdded } from "./collections";
import { answerRequest } from "./feature-answers";
import { allocateLocalId, insertWithFreshId } from "./ids";
import {
  applyFeaturedCollection,
  type FeaturedCollectionInput,
  ownCollectionByUri,
} from "./remote-featured-collections";
import { isRetracted } from "./retractions";

// An owner's FeatureRequest for a local account (Mastodon 4.7.5's ActivityPub::Activity::FeatureRequest), answered by
// the member's row (R45, ID-7); a suspended member's is ignored (R38). An accepted row is answered without re-checking
// the member's policy, which Mastodon re-checks on every copy (docs/mastodon-deviations.md).

export type FeatureRequestActivity = { id: string; object: string; instrument: string };

export type FeatureRequestAnswer =
  | { kind: "need"; uri: string }
  | { kind: "ignored"; reason: string }
  | { kind: "answered"; reason: string; jobsPending: boolean };

type Row = { id: string; state: number; activity_uri: string | null };

// undefined: not asked yet; null: not readable as a FeaturedCollection of that id.
export function answerFeatureRequest(
  db: Db,
  owner: { id: string; uri: string },
  activity: FeatureRequestActivity,
  prefetched: FeaturedCollectionInput | null | undefined,
  origin: string,
  now: number,
): FeatureRequestAnswer {
  const member = db.first<{ id: string; uri: string }>(
    `SELECT a.id, a.uri FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX}
		WHERE a.uri = ?1 AND a.domain IS NULL AND ${availableSql("a.id")}`,
    activity.object,
  );
  if (member === undefined) {
    return { kind: "ignored", reason: "unknown-object" };
  }
  if (!storableUrl(activity.id, COLLECTION_URI_BYTES)) {
    return { kind: "ignored", reason: "unstorable-id" };
  }
  let checksQueued = false;
  const answered = (reason: string): FeatureRequestAnswer => ({ kind: "answered", reason, jobsPending: checksQueued });
  let collection = ownCollectionByUri(db, owner.id, activity.instrument);
  if (collection === undefined) {
    if (!sameOrigin(activity.instrument, owner.uri)) {
      return { kind: "ignored", reason: "foreign-instrument" };
    }
    if (isRetracted(db, owner.uri, activity.instrument, now)) {
      return { kind: "ignored", reason: "retracted-instrument" };
    }
    if (prefetched === undefined) {
      return { kind: "need", uri: activity.instrument };
    }
    if (prefetched === null || prefetched.id !== activity.instrument) {
      return { kind: "ignored", reason: "unknown-instrument" };
    }
    const applied = applyFeaturedCollection(db, owner, prefetched, origin, now, { kind: "instrument" });
    if (applied.collection === null) {
      if (!applied.full) {
        return { kind: "ignored", reason: "unknown-instrument" };
      }
      answerRequest(db, "Reject", member, owner, activity.id, allocateLocalId(db, now), null, now);
      return answered("feature-collections-full");
    }
    checksQueued = applied.queued;
    collection = { id: applied.collection, uri: activity.instrument };
  }
  const row = db.first<Row>(
    `SELECT id, state, activity_uri FROM collection_items INDEXED BY collection_items_member
		WHERE collection_id = ?1 AND account_id = ?2`,
    collection.id,
    member.id,
  );
  if (row === undefined) {
    const consented = db.first(`SELECT 1 AS x WHERE ${mayFeatureSql("?1", "?2")}`, owner.id, member.id) !== undefined;
    const position = consented ? takeSlot(db, collection.id) : null;
    if (position === null) {
      answerRequest(db, "Reject", member, owner, activity.id, allocateLocalId(db, now), null, now);
      return answered(consented ? "feature-full" : "feature-refused");
    }
    const at = new Date(now).toISOString();
    const item = insertWithFreshId(
      "collection_items",
      () => allocateLocalId(db, now),
      (fresh) => {
        db.run(
          `INSERT INTO collection_items (id, collection_id, account_id, state, position, activity_uri, created_at,
						updated_at)
					VALUES (?, ?, ?, ${COLLECTION_ITEM_STATES.accepted}, ?, ?, ?, ?)`,
          fresh,
          collection.id,
          member.id,
          position,
          activity.id,
          at,
          at,
        );
        return fresh;
      },
    );
    notifyAdded(db, owner.id, member.id, item, now);
    accept(db, member, owner, activity.id, item, now);
    return answered("feature-accepted");
  }
  if (row.state !== COLLECTION_ITEM_STATES.accepted) {
    answerRequest(db, "Reject", member, owner, activity.id, row.id, null, now);
    return answered("feature-retired");
  }
  if (row.activity_uri === activity.id) {
    accept(db, member, owner, activity.id, row.id, now);
    return answered("feature-repeated");
  }
  db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET activity_uri = ?2, uri = NULL, updated_at = ?3
		WHERE id = ?1`,
    row.id,
    activity.id,
    new Date(now).toISOString(),
  );
  accept(db, member, owner, activity.id, row.id, now);
  return answered("feature-reaccepted");
}

function accept(
  db: Db,
  member: { id: string; uri: string },
  owner: { id: string; uri: string },
  request: string,
  row: string,
  now: number,
): void {
  answerRequest(db, "Accept", member, owner, request, row, featureAuthorizationUri(member.uri, row), now);
}

// Deletes at most one live item and one retired row (the early eviction, threat-model.md F8).
function takeSlot(db: Db, collection: string): number | null {
  const counts = db.first<{ live: number; total: number; last: number | null }>(
    `SELECT count(*) FILTER (WHERE state IN (0, 1)) AS live, count(*) AS total, max(position) AS last
		FROM collection_items INDEXED BY collection_items_order WHERE collection_id = ?`,
    collection,
  );
  let total = counts?.total ?? 0;
  if ((counts?.live ?? 0) >= COLLECTION_MAX_ITEMS) {
    const freed = db.run(
      `DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id =
				(SELECT i.id FROM collection_items i INDEXED BY collection_items_order
					LEFT JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
				WHERE i.collection_id = ?1 AND i.state IN (0, 1) AND (i.account_id IS NULL OR m.domain IS NOT NULL)
				ORDER BY i.position DESC, i.id DESC LIMIT 1)`,
      collection,
    );
    if (freed === 0) {
      return null;
    }
    total -= 1;
  }
  if (total >= MAX_STORED_ITEMS) {
    db.run(
      `DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id =
				(SELECT id FROM collection_items INDEXED BY collection_items_order
					WHERE collection_id = ? AND state IN (2, 3) ORDER BY updated_at, id LIMIT 1)`,
      collection,
    );
  }
  return Math.min((counts?.last ?? 0) + 1, 2_147_483_647);
}

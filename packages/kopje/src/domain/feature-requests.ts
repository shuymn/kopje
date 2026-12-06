import { COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import { COLLECTION_ITEM_STATES, COLLECTION_URI_BYTES } from "../platform/stored-bounds";
import { recordItemAdd } from "./collection-documents";
import { storableUrl } from "./collection-presenter";
import { isRetracted } from "./retractions";

// A remote member's answer to Kopje's FeatureRequest (Mastodon 4.7.5's Accept#accept_feature_request! and
// Reject#reject_feature_request!): only the item's own account answers it (ID-6), and the member's retraction of its
// result holds (ID-7). Mastodon accepts the item whatever its state (docs/mastodon-deviations.md, "Collections").

type Requested = { id: string; collection: string; state: number; candidate: string | null; retracted: string | null };

// collection_items_activity is not unique (an import may repeat an activity_uri): an id two rows hold answers nothing.
export function ourFeatureRequest(db: Db, actor: { id: string }, request: string | null): Requested | undefined {
  if (request === null) {
    return undefined;
  }
  const rows = db.all<Requested & { ours: number }>(
    `SELECT r.id, r.collection, r.state, r.candidate, r.retracted, r.account_id = ?2 AND c.local = 1 AS ours
		FROM (SELECT id, collection_id AS collection, state, candidate_approval_uri AS candidate,
				retracted_approval_uri AS retracted, account_id
			FROM collection_items INDEXED BY collection_items_activity WHERE activity_uri = ?1 LIMIT 2) r
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = r.collection`,
    request,
    actor.id,
  );
  return rows.length === 1 && rows[0]!.ours === 1 ? rows[0] : undefined;
}

export type AcceptOutcome = "accepted" | "revoked" | "check";

export function acceptFeatureRequest(
  db: Db,
  actor: { id: string; uri: string },
  item: Requested,
  result: string | null,
  now: number,
): AcceptOutcome | null {
  if (
    !storableUrl(result, COLLECTION_URI_BYTES) ||
    !sameOrigin(result, actor.uri) ||
    item.state !== COLLECTION_ITEM_STATES.pending ||
    item.candidate !== null
  ) {
    return null;
  }
  const held = db.first(
    `SELECT 1 AS x FROM collection_items INDEXED BY collection_items_approval
			WHERE account_id = ?1 AND approval_uri = ?2 AND id <> ?3`,
    actor.id,
    result,
    item.id,
  );
  if (held !== undefined) {
    return null;
  }
  const at = new Date(now).toISOString();
  if (item.retracted === result || isRetracted(db, actor.uri, result, now)) {
    db.run(
      `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
				SET state = ${COLLECTION_ITEM_STATES.revoked}, retracted_approval_uri = NULL, updated_at = ?2
			WHERE id = ?1`,
      item.id,
      at,
    );
    return "revoked";
  }
  if (item.retracted === null) {
    db.run(
      `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
				SET state = ${COLLECTION_ITEM_STATES.accepted}, approval_uri = ?2, updated_at = ?3
			WHERE id = ?1`,
      item.id,
      result,
      at,
    );
    recordItemAdd(db, { id: item.id, collection: item.collection }, now);
    return "accepted";
  }
  db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			SET retracted_approval_uri = NULL, candidate_approval_uri = ?2, check_due_at = ?3, check_attempts = 0,
				check_token = NULL, updated_at = ?4
		WHERE id = ?1`,
    item.id,
    result,
    now,
    at,
  );
  return "check";
}

export function rejectFeatureRequest(db: Db, item: Requested, now: number): boolean {
  if (item.state !== COLLECTION_ITEM_STATES.pending && item.state !== COLLECTION_ITEM_STATES.accepted) {
    return false;
  }
  db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			SET state = ${COLLECTION_ITEM_STATES.rejected}, retracted_approval_uri = NULL, updated_at = ?2,
				candidate_approval_uri = NULL, check_due_at = NULL, check_token = NULL
		WHERE id = ?1`,
    item.id,
    new Date(now).toISOString(),
  );
  return true;
}

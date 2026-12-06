import { ACCOUNTS_ID_INDEX, COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { COLLECTION_CHECK_ATTEMPTS, COLLECTION_ITEM_STATES } from "../platform/stored-bounds";
import { recordItemAdd } from "./collection-documents";
import { type CollectionOwner, collectionOwnerSql, localCollectionUri } from "./collection-presenter";
import { outboundMark, outboundSince } from "./deliveries";
import { writeOperation } from "./operation";

// Checks of remote members' feature authorizations (Mastodon 4.7.5's ActivityPub::VerifyFeaturedItemService), once per
// revision where Mastodon verifies on every processing of the collection. A claim is charged when it is made, so
// whatever an owner does its collections cost at most OWNER_CHECKS_PER_DAY claims a UTC day.

export const ITEM_CHECK_CANDIDATES = 16;
export const ITEM_CHECKS_PER_ROUND = 4;
export const CHECK_LEASE_MS = 10 * 60 * 1000;
export const CHECK_BACKOFF_MS = 15 * 60 * 1000;
// One full account's items; collection_check_quotas' CHECK holds the same number.
export const OWNER_CHECKS_PER_DAY = 250;
export const DAY_MS = 86_400_000;

export type ItemCheck = { item: string; token: string; authorization: string; collection: string; member: string };

// A final refusal is a 4xx other than 401, 408 and 429.
export type ItemCheckOutcome = "match" | "gone" | "mismatch" | "transient";

type Candidate = CollectionOwner & {
  id: string;
  attempts: number;
  candidate: string | null;
  owner: string | null;
  local: number | null;
  collection_id: string;
  collection: string | null;
  member: string | null;
  member_local: number | null;
};

const DUE = `SELECT i.id, i.check_attempts AS attempts, i.candidate_approval_uri AS candidate, c.account_id AS owner,
		c.local, i.collection_id, c.uri AS collection, ${collectionOwnerSql("o")}, a.uri AS member,
		a.domain IS NULL AS member_local
	FROM (SELECT id FROM collection_items INDEXED BY collection_items_check
		WHERE check_due_at >= 0 AND check_due_at <= ?1 ORDER BY check_due_at, id LIMIT ?2) w
	CROSS JOIN collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} ON i.id = w.id
	LEFT JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
	LEFT JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
	LEFT JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = i.account_id
	ORDER BY i.check_due_at, i.id`;

function checkedCollection(row: Candidate): string | null {
  if (row.local === 1) {
    return localCollectionUri(row.owner_uri, row.collection_id);
  }
  return row.local === 0 ? row.collection : null;
}

function checksDue(db: Db, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM collection_items INDEXED BY collection_items_check
				WHERE check_due_at >= 0 AND check_due_at <= ? LIMIT 1`,
      now,
    ) !== undefined
  );
}

export function dayOf(now: number): number {
  return Math.floor(now / DAY_MS);
}

function endCheck(db: Db, id: string): void {
  db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET check_due_at = NULL, check_token = NULL
		WHERE id = ?`,
    id,
  );
}

export const claimItemChecks = writeOperation<{ now: number }, { checks: ItemCheck[]; pending: boolean }>(
  (db, { now }) => {
    const today = dayOf(now);
    const checks: ItemCheck[] = [];
    for (const row of db.all<Candidate>(DUE, now, ITEM_CHECK_CANDIDATES)) {
      if (checks.length >= ITEM_CHECKS_PER_ROUND) {
        break;
      }
      const collection = checkedCollection(row);
      if (
        row.owner === null ||
        collection === null ||
        row.member === null ||
        row.member_local !== 0 ||
        row.candidate === null ||
        row.attempts >= COLLECTION_CHECK_ATTEMPTS
      ) {
        endCheck(db, row.id);
        continue;
      }
      // A quota row of a later day counts as today's, so no clock makes room for more.
      const quota = db.first<{ day: number; used: number }>(
        "SELECT day, used FROM collection_check_quotas WHERE account_id = ?",
        row.owner,
      );
      const day = Math.max(today, quota?.day ?? today);
      const used = quota !== undefined && quota.day >= today ? quota.used : 0;
      if (used >= OWNER_CHECKS_PER_DAY) {
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET check_due_at = ?2, check_token = NULL
					WHERE id = ?1`,
          row.id,
          (day + 1) * DAY_MS,
        );
        continue;
      }
      const token = crypto.randomUUID();
      db.run(
        `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
					SET check_token = ?2, check_due_at = ?3, check_attempts = check_attempts + 1
				WHERE id = ?1`,
        row.id,
        token,
        now + CHECK_LEASE_MS,
      );
      db.run(
        `INSERT INTO collection_check_quotas (account_id, day, used) VALUES (?1, ?2, 1)
				ON CONFLICT (account_id) DO UPDATE SET used = CASE WHEN day >= excluded.day THEN used + 1 ELSE 1 END,
					day = max(day, excluded.day)`,
        row.owner,
        today,
      );
      checks.push({
        item: row.id,
        token,
        authorization: row.candidate,
        collection,
        member: row.member,
      });
    }
    return { checks, pending: checksDue(db, now) };
  },
);

export type ItemCheckResult = { item: string; token: string; outcome: ItemCheckOutcome };

const CLAIMED = `WHERE id = ?1 AND check_token = ?2 AND state = ${COLLECTION_ITEM_STATES.pending}`;

type ItemChecksEnded = { pending: boolean; delivers: boolean };
export const completeItemChecks = writeOperation<{ now: number; results: ItemCheckResult[] }, ItemChecksEnded>(
  (db, { now, results }) => {
    const mark = outboundMark(db);
    const at = new Date(now).toISOString();
    for (const { item, token, outcome } of results) {
      const row = db.first<{
        account_id: string | null;
        candidate: string | null;
        attempts: number;
        collection: string;
        local: number | null;
        retracted: number;
      }>(
        `SELECT account_id, candidate_approval_uri AS candidate, check_attempts AS attempts, collection_id AS collection,
					(SELECT local FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX} WHERE c.id = collection_id) AS local,
					EXISTS (SELECT 1 FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
						CROSS JOIN inbound_retractions r ON r.actor_uri = a.uri AND r.target_uri = candidate_approval_uri
						WHERE a.id = account_id AND r.expires_at > ?3) AS retracted
				FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} ${CLAIMED}`,
        item,
        token,
        now,
      );
      if (row === undefined) {
        continue;
      }
      const local = row.local === 1;
      if (row.retracted === 1) {
        // Revoked whatever the fetch found (ID-7): a member's server may serve a withdrawn authorization from a cache
        // (Mastodon 4.7.5's FeatureAuthorizationsController, 30 seconds public).
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
						SET state = ${COLLECTION_ITEM_STATES.revoked}, check_token = NULL, check_due_at = NULL, updated_at = ?3
					${CLAIMED}`,
          item,
          token,
          at,
        );
      } else if (outcome === "transient") {
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET check_token = NULL, check_due_at = ?3
					${CLAIMED}`,
          item,
          token,
          now + CHECK_BACKOFF_MS * 4 ** Math.max(row.attempts - 1, 0),
        );
      } else if (outcome === "gone") {
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
						SET state = ?4, check_token = NULL, check_due_at = NULL, updated_at = ?3
					${CLAIMED}`,
          item,
          token,
          at,
          local ? COLLECTION_ITEM_STATES.revoked : COLLECTION_ITEM_STATES.rejected,
        );
      } else if (
        outcome === "match" &&
        row.account_id !== null &&
        row.candidate !== null &&
        db.first(
          `SELECT 1 AS x FROM collection_items INDEXED BY collection_items_approval
						WHERE account_id = ?1 AND approval_uri = ?2 AND id <> ?3`,
          row.account_id,
          row.candidate,
          item,
        ) === undefined
      ) {
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
						SET state = ${COLLECTION_ITEM_STATES.accepted}, approval_uri = candidate_approval_uri, check_token = NULL,
							check_due_at = NULL, updated_at = ?3
					${CLAIMED}`,
          item,
          token,
          at,
        );
        if (local) {
          recordItemAdd(db, { id: item, collection: row.collection }, now);
        }
      } else {
        db.run(
          `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} SET check_token = NULL, check_due_at = NULL
					${CLAIMED}`,
          item,
          token,
        );
      }
    }
    return { pending: checksDue(db, now), delivers: outboundSince(db, mark) };
  },
);

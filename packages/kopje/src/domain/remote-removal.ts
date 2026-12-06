import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { isDistributable, type Visibility } from "./audience";
import { deleteCard } from "./link-cards";
import { retireQuoteOf } from "./quotes";
import { streamDelete } from "./streaming";

// The start of a remote status's removal (RES-6, VIS-1), for its author's Delete (inbox.ts deleteObject) and for a 404
// at its own URI (removeGone): its delete job, the streamed delete, the hide and the end of its quote, each outside the
// batch's budget; the job's batches remove the rest (inbox.ts runJobBatch). The caller decides whether a batch runs in
// its own transaction.

// VIS-1: the hide writes the status, the account's last status (moved back by migration 0021_directory's trigger),
// deletes its card, and copies withdrawn onto its own quote row when that row is marked local (only an import marks a
// remote status's quote so). Withdrawn refuses a local unboost (statuses.ts unboostableId) and skips recounts
// (deleteStatusWithin).
export const HIDE_ROWS = 4;
export function hideRemoteStatus(db: Db, statusId: string): void {
  db.run(
    `UPDATE statuses SET withdrawn = 1, visibility = 'direct', content = '', spoiler_text = '', search_text = NULL,
			filter_text_units = NULL
		WHERE id = ? AND (withdrawn = 0 OR visibility <> 'direct' OR content <> '' OR spoiler_text <> ''
			OR search_text IS NOT NULL)`,
    statusId,
  );
  deleteCard(db, statusId);
}

// Whether this call created the job: a status whose removal runs already gets no second job, streamed delete or hide.
export function startRemoval(db: Db, statusId: string, actorUri: string, now: number): boolean {
  // R32: the streaming delete is captured when the job is created, before the first batch removes its mentions; the job
  // row is the marker, so a redelivered Delete or a later batch captures nothing more.
  const created = db.first(
    `INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('delete', ?, ?, ?) ON CONFLICT DO NOTHING
		RETURNING key`,
    statusId,
    actorUri,
    now,
  );
  // VIS-1: the hide follows the capture (which reads the audience it ends), before any batch removes a mention: from
  // here no one sees, boosts or unboosts the status, so its kept local boosts are fixed in this transaction.
  if (created !== undefined) {
    streamDelete(db, statusId, now);
    hideRemoteStatus(db, statusId);
  }
  // VIS-27, VIS-28: the accepted quote ends before any batch, so neither the quotes list nor its target's count shows
  // it and no stamp is served while the removal runs.
  retireQuoteOf(db, statusId, now);
  return created !== undefined;
}

// Mastodon's FetchRemoteStatusService#fetch_status (v4.7.5 fetch_remote_status_service.rb:86-98): a 404 at a status's
// own URI, to a pin sync's fetch or a replies walk's fetch of a non-root node, removes the status stored under that
// URI, by whichever author (its origin is the URI's, ID-2), when it is a remote original (ID-3), public or unlisted and
// not withdrawn. No retraction recorded and nothing forwarded: Mastodon's RemoveStatusService keeps no tombstone, so a
// later Create stores it again once the removal ended.
export function removeGone(db: Db, uri: string, now: number): boolean {
  const status = db.first<{
    id: string;
    reblog_of_id: string | null;
    in_reply_to_id: string | null;
    visibility: Visibility;
    withdrawn: number;
    author_uri: string;
    local: number;
  }>(
    `SELECT s.id, s.reblog_of_id, s.in_reply_to_id, s.visibility, s.withdrawn,
			(SELECT a.uri FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE a.id = s.account_id) AS author_uri,
			EXISTS (SELECT 1 FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} WHERE l.account_id = s.account_id)
				AS local
		FROM statuses s WHERE s.uri = ?`,
    uri,
  );
  if (
    status === undefined ||
    status.local === 1 ||
    status.reblog_of_id !== null ||
    !isDistributable(status.visibility) ||
    status.withdrawn !== 0
  ) {
    return false;
  }
  const created = startRemoval(db, status.id, status.author_uri, now);
  // Mastodon's RemoveStatusService decrements the parent's replies_count at once; the removal's last batch recounts it
  // to the same value.
  if (created && status.in_reply_to_id !== null) {
    db.run(
      `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET replies_count = max(replies_count - 1, 0) WHERE id = ?`,
      status.in_reply_to_id,
    );
  }
  return created;
}

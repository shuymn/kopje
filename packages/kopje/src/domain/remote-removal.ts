import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { isDistributable, type Visibility } from "./audience";
import { deleteCard } from "./link-cards";
import { retireQuoteOf } from "./quotes";
import { streamDelete } from "./streaming";

// The start of a remote status's removal (RES-6, VIS-1); the job's batches remove the rest.

// VIS-1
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
  // R32: captured when the job is created, before the first batch removes its mentions.
  const created = db.first(
    `INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('delete', ?, ?, ?) ON CONFLICT DO NOTHING
		RETURNING key`,
    statusId,
    actorUri,
    now,
  );
  // VIS-1: the hide follows the capture, which reads the audience it ends.
  if (created !== undefined) {
    streamDelete(db, statusId, now);
    hideRemoteStatus(db, statusId);
  }
  // VIS-27, VIS-28
  retireQuoteOf(db, statusId, now);
  return created !== undefined;
}

// Mastodon's FetchRemoteStatusService#fetch_status (v4.7.5 fetch_remote_status_service.rb:86-98); ID-2, ID-3.
// Mastodon's RemoveStatusService keeps no tombstone, so a later Create stores it again once the removal ended.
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
  // Mastodon's RemoveStatusService decrements the parent's replies_count at once.
  if (created && status.in_reply_to_id !== null) {
    db.run(
      `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET replies_count = max(replies_count - 1, 0) WHERE id = ?`,
      status.in_reply_to_id,
    );
  }
  return created;
}

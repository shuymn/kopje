import { all, one } from "./sql";
import { removeStatus, rowOf } from "./statuses";

const DAY_MS = 86_400_000;
const DEDUP_TTL_MS = 7 * DAY_MS;
const UPLOAD_TTL_MS = DAY_MS;
const REMOTE_TTL_MS = 30 * DAY_MS;

const EXPIRING = ["web_sessions", "oauth_codes", "status_idempotency", "tombstones"];

// An upload an edit took off its status stays referenced by that status's earlier versions in edits_json.
const ABANDONED_UPLOADS = `
  DELETE FROM media_attachments
  WHERE status_id IS NULL AND created_at <= ?
    AND id NOT IN (SELECT m.value FROM scheduled_statuses s, json_each(s.media_ids_json) m)
    AND NOT EXISTS (
      SELECT 1 FROM statuses s, json_each(s.edits_json) version, json_each(version.value, '$.media_attachments') shown
      WHERE s.account_id = media_attachments.account_id AND s.edited_at IS NOT NULL
        AND json_extract(shown.value, '$.id') = media_attachments.id)
  RETURNING storage_key, preview_key`;

// Every NOT IN subquery must exclude NULL, or the predicate is NULL for every row and nothing is collected.
const STALE_STATUSES = `
  SELECT s.id FROM statuses s
  WHERE s.is_local = 0 AND s.visibility <> 'direct' AND COALESCE(s.fetched_at, s.created_at) <= ?
    AND s.id NOT IN (SELECT status_id FROM favourites)
    AND s.id NOT IN (SELECT status_id FROM status_flags)
    AND s.id NOT IN (SELECT status_id FROM notifications WHERE status_id IS NOT NULL)
    AND s.id NOT IN (SELECT last_status_id FROM conversations WHERE last_status_id IS NOT NULL)
    AND s.id NOT IN (SELECT reblog_of_id FROM statuses WHERE reblog_of_id IS NOT NULL)
    AND s.id NOT IN (SELECT in_reply_to_id FROM statuses WHERE in_reply_to_id IS NOT NULL)
    AND s.id NOT IN (SELECT quote_id FROM statuses WHERE quote_id IS NOT NULL)
    AND s.id NOT IN (
      SELECT named.value FROM scheduled_statuses scheduled, json_each(json_array(
        json_extract(scheduled.params_json, '$.status.inReplyToId'),
        json_extract(scheduled.params_json, '$.status.quotedStatusId'))) named
      WHERE named.value IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM statuses named
      WHERE named.id IN (s.reblog_of_id, s.in_reply_to_id, s.quote_id) AND named.is_local = 1)`;

const STALE_ACCOUNTS = `
  DELETE FROM accounts
  WHERE is_local = 0 AND COALESCE(fetched_at, updated_at) <= ?
    AND id NOT IN (SELECT account_id FROM statuses)
    AND id NOT IN (SELECT follower_id FROM follows)
    AND id NOT IN (SELECT target_id FROM follows)
    AND id NOT IN (SELECT account_id FROM account_relations)
    AND id NOT IN (SELECT target_id FROM account_relations)
    AND id NOT IN (SELECT actor_id FROM notifications)
    AND id NOT IN (SELECT account_id FROM favourites)
    AND id NOT IN (SELECT p.value FROM conversations c, json_each(c.participant_ids_json) p)`;

function collect(sql: SqlStorage, now: number): string[] {
  for (const table of EXPIRING) {
    sql.exec(`DELETE FROM ${table} WHERE expires_at <= ?`, now);
  }
  sql.exec("DELETE FROM activity_dedup WHERE received_at <= ?", now - DEDUP_TTL_MS);
  const uploads = all<{ storage_key: string | null; preview_key: string | null }>(
    sql,
    ABANDONED_UPLOADS,
    now - UPLOAD_TTL_MS,
  );
  for (const { id } of all<{ id: string }>(sql, STALE_STATUSES, now - REMOTE_TTL_MS)) {
    const row = rowOf(sql, id);
    if (row !== null) {
      removeStatus(sql, row);
    }
  }
  sql.exec(STALE_ACCOUNTS, now - REMOTE_TTL_MS);
  return uploads.flatMap((upload) => [upload.storage_key, upload.preview_key]).flatMap((key) => key ?? []);
}

export function collectGarbage(sql: SqlStorage, now: number): string[] {
  const last = one<{ last_gc_at: number | null }>(sql, "SELECT last_gc_at FROM instance_config WHERE id = 1");
  if (now - (last?.last_gc_at ?? 0) < DAY_MS) {
    return [];
  }
  sql.exec("UPDATE instance_config SET last_gc_at = ? WHERE id = 1", now);
  return collect(sql, now);
}

import type { NotificationType, StatusRow } from "../core/model";
import type { FollowState } from "../core/reducers/follow";
import { mentionedIds } from "../core/stored";
import { all } from "./sql";

// The notifications table's writes. Only a local account is told, never of what it did itself, and once per event:
// each statement inserts through the accounts table and leaves a repeated dedup_key alone.

type Event = { accountId: string; type: NotificationType; actorId: string; statusId: string | null };

// `occurrence` tells apart events one actor repeats on one status: each of its edits.
function keyOf({ type, actorId, statusId }: Event, occurrence: number | null = null): string {
  return [type, actorId, statusId ?? "", ...(occurrence === null ? [] : [occurrence])].join(":");
}

export function notify(sql: SqlStorage, nextId: () => string, event: Event, occurrence: number | null = null): void {
  sql.exec(
    `INSERT INTO notifications (id, account_id, type, actor_id, status_id, dedup_key, created_at)
     SELECT ?, id, ?, ?, ?, ?, ? FROM accounts WHERE id = ? AND is_local = 1 AND id <> ?
     ON CONFLICT (account_id, dedup_key) DO NOTHING`,
    nextId(),
    event.type,
    event.actorId,
    event.statusId,
    keyOf(event, occurrence),
    Date.now(),
    event.accountId,
    event.actorId,
  );
}

// Takes back the notification of an event that was undone.
export function unnotify(sql: SqlStorage, event: Event): void {
  sql.exec("DELETE FROM notifications WHERE account_id = ? AND dedup_key = ?", event.accountId, keyOf(event));
}

type Mentioning = Pick<StatusRow, "id" | "account_id" | "mentions_json">;

// Tells the accounts a status mentions, leaving out those `before` (its text until an edit) already did.
export function notifyMentions(sql: SqlStorage, nextId: () => string, status: Mentioning, before = "[]"): void {
  const told = new Set(mentionedIds(before));
  for (const accountId of mentionedIds(status.mentions_json)) {
    if (!told.has(accountId)) {
      notify(sql, nextId, { accountId, type: "mention", actorId: status.account_id, statusId: status.id });
    }
  }
}

// Tells the accounts that favourited or boosted a status, or that it mentioned before, of its edit at `editedAt`.
export function notifyEdit(sql: SqlStorage, nextId: () => string, status: Mentioning, editedAt: number): void {
  const interested = all<{ id: string }>(
    sql,
    `SELECT id FROM accounts WHERE is_local = 1 AND (
       id IN (SELECT account_id FROM favourites WHERE status_id = ?)
       OR id IN (SELECT account_id FROM statuses WHERE reblog_of_id = ?)
       OR id IN (SELECT json_extract(value, '$.id') FROM json_each(?)))`,
    status.id,
    status.id,
    status.mentions_json,
  );
  for (const { id } of interested) {
    notify(sql, nextId, { accountId: id, type: "update", actorId: status.account_id, statusId: status.id }, editedAt);
  }
}

// The one notification a follow relation has: of the request while it waits, of the follow once it is accepted, and
// none after it ended.
export function notifyFollow(
  sql: SqlStorage,
  nextId: () => string,
  targetId: string,
  followerId: string,
  state: FollowState | null,
): void {
  sql.exec(
    "DELETE FROM notifications WHERE account_id = ? AND actor_id = ? AND type IN ('follow', 'follow_request')",
    targetId,
    followerId,
  );
  if (state !== null) {
    const type = state === "accepted" ? "follow" : "follow_request";
    notify(sql, nextId, { accountId: targetId, type, actorId: followerId, statusId: null });
  }
}

import type { NotificationType, StatusRow } from "../core/model";
import type { FollowState } from "../core/reducers/follow";
import { mentionedIds } from "../core/stored";
import { all } from "./sql";
import { silences } from "./viewer";

// What a commit tells local accounts: the notifications table's writes, and a direct status's place in its
// participants' conversations. Only a local account is told, never of a notification for what it did itself, once
// per event (each statement inserts through the accounts table and leaves a repeated dedup_key alone), and never of
// what it silenced (db/viewer.ts). The end of a poll is the one event its own author is told of.

type Event = { accountId: string; type: NotificationType; actorId: string; statusId: string | null };

// `occurrence` tells apart events one actor repeats on one status: each of its edits.
function keyOf({ type, actorId, statusId }: Event, occurrence: number | null = null): string {
  return [type, actorId, statusId ?? "", ...(occurrence === null ? [] : [occurrence])].join(":");
}

export function notify(sql: SqlStorage, nextId: () => string, event: Event, occurrence: number | null = null): void {
  if (silences(sql, event.accountId, event.actorId, event.statusId)) {
    return;
  }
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
    event.type === "poll" ? "" : event.actorId,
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

// Moves a direct status to the top of each local participant's conversation with the others, unread for all of
// them but its author. A participant that silenced the author keeps its conversations as they were.
function trackConversation(sql: SqlStorage, nextId: () => string, status: Mentioning): void {
  const participants = [...new Set([status.account_id, ...mentionedIds(status.mentions_json)])];
  const locals = all<{ id: string }>(
    sql,
    "SELECT id FROM accounts WHERE is_local = 1 AND id IN (SELECT value FROM json_each(?))",
    JSON.stringify(participants),
  );
  for (const { id: accountId } of locals) {
    const own = accountId === status.account_id;
    if (!own && silences(sql, accountId, status.account_id, null)) {
      continue;
    }
    const others = participants.filter((id) => id !== accountId).toSorted();
    sql.exec(
      `INSERT INTO conversations (id, account_id, scope_key, participant_ids_json, last_status_id, unread, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, scope_key) DO UPDATE
       SET last_status_id = excluded.last_status_id, unread = excluded.unread, updated_at = excluded.updated_at`,
      nextId(),
      accountId,
      others.join(","),
      JSON.stringify(others),
      status.id,
      own ? 0 : 1,
      Date.now(),
    );
  }
}

// A new status as the accounts here learn of it: each one it mentions is notified, and a direct one takes its place
// in its participants' conversations.
export function tellOfStatus(
  sql: SqlStorage,
  nextId: () => string,
  status: Mentioning & Pick<StatusRow, "visibility">,
): void {
  notifyMentions(sql, nextId, status);
  if (status.visibility === "direct") {
    trackConversation(sql, nextId, status);
  }
}

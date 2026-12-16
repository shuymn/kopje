import type { InboundActivity, InteractionAction, LiveEvent, StatusRow } from "../core/model";
import { isFollowing } from "./follows";
import { readConversations, readNotifications } from "./notifications";
import { all, one } from "./sql";
import { canRead, recordsOf, rowOf } from "./statuses";
import { hiddenIds } from "./viewer";

// What the streams are told of. CoreStore notes what each commit changed and keeps the notes in memory until the
// Worker drains them, presents them and hands them to UserStream; a note lost with the instance costs one live
// event and nothing a timeline or a notification list does not still say.

export type LiveChange =
  | { kind: "status"; id: string; edited: boolean }
  | { kind: "delete"; row: StatusRow }
  | { kind: "notification" | "conversation"; id: string; accountId: string };

// Ids only grow, so what a commit made has an id above `floor`, the highest id before it. `watched` are statuses as
// they stood before the commit, which may have edited or deleted them (including cascade-deleted boosts).
export function changesSince(sql: SqlStorage, floor: string, watched: readonly StatusRow[]): LiveChange[] {
  const created = all<{ id: string }>(sql, "SELECT id FROM statuses WHERE id > ? ORDER BY id ASC", floor);
  const changes: LiveChange[] = created.map(({ id }) => ({ kind: "status", id, edited: false }));
  for (const before of watched) {
    const now = rowOf(sql, before.id);
    if (now === null) {
      changes.push({ kind: "delete", row: before });
    } else if (now.edits_json !== before.edits_json) {
      changes.push({ kind: "status", id: now.id, edited: true });
    }
  }
  type Told = { id: string; account_id: string };
  const told = all<Told>(sql, "SELECT id, account_id FROM notifications WHERE id > ? ORDER BY id ASC", floor);
  // A conversation moves with the direct status the commit made.
  const moved =
    created.length === 0
      ? []
      : all<Told>(sql, "SELECT id, account_id FROM conversations WHERE last_status_id > ?", floor);
  return [
    ...changes,
    ...told.map((row): LiveChange => ({ kind: "notification", id: row.id, accountId: row.account_id })),
    ...moved.map((row): LiveChange => ({ kind: "conversation", id: row.id, accountId: row.account_id })),
  ];
}

export function withBoosts(sql: SqlStorage, rows: readonly StatusRow[]): StatusRow[] {
  const seen = new Set<string>();
  const keep = (row: StatusRow) => (seen.has(row.id) ? false : (seen.add(row.id), true));
  return rows
    .flatMap((row) => [row, ...all<StatusRow>(sql, "SELECT * FROM statuses WHERE reblog_of_id = ?", row.id)])
    .filter(keep);
}

export function boostNamedBy(sql: SqlStorage, action: InteractionAction): StatusRow[] {
  if (action.kind !== "unreblog") {
    return [];
  }
  const named = rowOf(sql, action.statusId);
  const targetId = named?.reblog_of_id ?? named?.id;
  const boost =
    targetId === undefined
      ? null
      : one<StatusRow>(
          sql,
          "SELECT * FROM statuses WHERE account_id = ? AND reblog_of_id = ?",
          action.accountId,
          targetId,
        );
  return boost === null ? [] : [boost];
}

// The statuses an inbound activity may edit or delete, as they stand before the commit: a note's, a Delete's (or a
// deleted remote actor's posts and their boosts), or the boost an Undo takes back.
export function statusesNamedBy(sql: SqlStorage, activity: InboundActivity): StatusRow[] {
  switch (activity.kind) {
    case "note": {
      const note = rowOf(sql, activity.note.status.uri, "uri");
      return note === null ? [] : [note];
    }
    case "delete": {
      const note = rowOf(sql, activity.targetUri, "uri");
      if (note !== null) {
        return withBoosts(sql, [note]);
      }
      return activity.targetUri === activity.actorUri
        ? withBoosts(
            sql,
            all<StatusRow>(
              sql,
              "SELECT s.* FROM statuses s JOIN accounts a ON a.id = s.account_id WHERE a.uri = ? AND a.is_local = 0",
              activity.actorUri,
            ),
          )
        : [];
    }
    case "undo": {
      const boost = rowOf(sql, activity.objectUri, "uri");
      return boost === null ? [] : [boost];
    }
    default:
      return [];
  }
}

// One event for each local account that may read the status and hides neither its author nor, for a boost, the
// author of its original; a status that is gone again tells nothing.
function statusEvents(sql: SqlStorage, change: Extract<LiveChange, { kind: "status" | "delete" }>): LiveEvent[] {
  const row = change.kind === "delete" ? change.row : rowOf(sql, change.id);
  if (row === null) {
    return [];
  }
  const original = row.reblog_of_id === null ? null : rowOf(sql, row.reblog_of_id);
  const authors = [row.account_id, ...(original === null ? [] : [original.account_id])];
  const locals = all<{ id: string }>(sql, "SELECT id FROM accounts WHERE is_local = 1");
  return locals.flatMap(({ id: accountId }): LiveEvent[] => {
    const hidden = hiddenIds(sql, accountId, true);
    if (!canRead(sql, row, accountId) || authors.some((author) => hidden.has(author))) {
      return [];
    }
    // As the home timeline lists it (db/timelines.ts).
    const follows = row.visibility !== "direct" && isFollowing(sql, accountId, row.account_id);
    const home = row.account_id === accountId || follows;
    if (change.kind === "delete") {
      return [{ event: "delete", accountId, home, status: row }];
    }
    const status = recordsOf(sql, [row], accountId)[0];
    return status === undefined ? [] : [{ event: change.edited ? "status.update" : "update", accountId, home, status }];
  });
}

export function liveEvents(sql: SqlStorage, change: LiveChange): LiveEvent[] {
  if (change.kind === "status" || change.kind === "delete") {
    return statusEvents(sql, change);
  }
  const { accountId, id } = change;
  const bounds = { maxId: null, sinceId: null, minId: null, limit: 1 };
  if (change.kind === "conversation") {
    return readConversations(sql, { accountId, id, ...bounds }).conversations.map((conversation) => ({
      event: "conversation",
      accountId,
      conversation,
    }));
  }
  const query = { accountId, id, types: null, excludeTypes: [], fromAccountId: null, ...bounds };
  return readNotifications(sql, query).notifications.map((notification) => ({
    event: "notification",
    accountId,
    notification,
  }));
}

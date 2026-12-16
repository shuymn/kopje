import type {
  ConversationRecord,
  NotificationPage,
  NotificationQuery,
  NotificationRecord,
  NotificationType,
} from "../core/model";
import type { ConversationAction, ConversationPage, ConversationQuery } from "../core/relations";
import { findAccount } from "./accounts";
import { all, type SqlValue } from "./sql";
import { readStatus } from "./statuses";

// What a local account was told and now reads (db/notify.ts writes both): its notifications, newest first and paged
// by their ids, and its conversations, latest first and paged by the id of each one's latest status.

export type NotificationRow = {
  id: string;
  type: NotificationType;
  actor_id: string;
  status_id: string | null;
  created_at: number;
};

export const NOTIFICATION_COLUMNS = "id, type, actor_id, status_id, created_at";

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

// A notification whose status the account may no longer read is left out.
function recordOf(sql: SqlStorage, row: NotificationRow, accountId: string): NotificationRecord | null {
  const account = findAccount(sql, "id", row.actor_id);
  const status = row.status_id === null ? null : readStatus(sql, row.status_id, accountId);
  return account === null || (row.status_id !== null && status === null)
    ? null
    : { id: row.id, type: row.type, created_at: row.created_at, account, status };
}

export function notificationsWhere(query: Omit<NotificationQuery, "limit">): { where: string; args: SqlValue[] } {
  const where = ["account_id = ?"];
  const args: SqlValue[] = [query.accountId];
  const add = (condition: string, ...values: SqlValue[]) => {
    where.push(condition);
    args.push(...values);
  };
  if (query.id !== null) {
    add("id = ?", query.id);
  }
  if (query.types !== null) {
    add(`type IN (${marks(query.types)})`, ...query.types);
  }
  if (query.excludeTypes.length > 0) {
    add(`type NOT IN (${marks(query.excludeTypes)})`, ...query.excludeTypes);
  }
  if (query.fromAccountId !== null) {
    add("actor_id = ?", query.fromAccountId);
  }
  if (query.maxId !== null) {
    add("id < ?", query.maxId);
  }
  const above = query.minId ?? query.sinceId;
  if (above !== null) {
    add("id > ?", above);
  }
  return { where: where.join(" AND "), args };
}

export function readNotifications(sql: SqlStorage, query: NotificationQuery): NotificationPage {
  const { where, args } = notificationsWhere(query);
  const ascending = query.minId !== null;
  const rows = all<NotificationRow>(
    sql,
    `SELECT ${NOTIFICATION_COLUMNS} FROM notifications
     WHERE ${where} ORDER BY id ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  if (ascending) {
    page.reverse();
  }
  return {
    notifications: page.flatMap((row) => recordOf(sql, row, query.accountId) ?? []),
    more: rows.length > query.limit,
  };
}

// Deletes one notification of the account, or every one for null; answers how many went.
export function dismissNotifications(sql: SqlStorage, accountId: string, id: string | null): number {
  const gone = all<{ id: string }>(
    sql,
    "DELETE FROM notifications WHERE account_id = ? AND (? IS NULL OR id = ?) RETURNING id",
    accountId,
    id,
    id,
  );
  return gone.length;
}

type ConversationRow = {
  id: string;
  account_id: string;
  participant_ids_json: string;
  last_status_id: string | null;
  unread: number;
  cursor: string;
};

// A conversation whose latest status was deleted keeps the place its own id gives it.
const CURSOR = "COALESCE(last_status_id, id)";

function conversationOf(sql: SqlStorage, row: ConversationRow): ConversationRecord {
  const others = JSON.parse(row.participant_ids_json) as string[];
  const shown = others.length === 0 ? [row.account_id] : others;
  return {
    id: row.id,
    unread: row.unread === 1,
    accounts: shown.flatMap((id) => findAccount(sql, "id", id) ?? []),
    lastStatus: row.last_status_id === null ? null : readStatus(sql, row.last_status_id, row.account_id),
    cursor: row.cursor,
  };
}

export function readConversations(sql: SqlStorage, query: ConversationQuery): ConversationPage {
  const where = ["account_id = ?"];
  const args: SqlValue[] = [query.accountId];
  const add = (condition: string, value: SqlValue) => {
    where.push(condition);
    args.push(value);
  };
  if (query.id !== null) {
    add("id = ?", query.id);
  }
  if (query.maxId !== null) {
    add(`${CURSOR} < ?`, query.maxId);
  }
  const above = query.minId ?? query.sinceId;
  if (above !== null) {
    add(`${CURSOR} > ?`, above);
  }
  const ascending = query.minId !== null;
  const rows = all<ConversationRow>(
    sql,
    `SELECT id, account_id, participant_ids_json, last_status_id, unread, ${CURSOR} AS cursor FROM conversations
     WHERE ${where.join(" AND ")} ORDER BY cursor ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    query.limit,
  );
  if (ascending) {
    rows.reverse();
  }
  return {
    conversations: rows.map((row) => conversationOf(sql, row)),
    newest: rows[0]?.cursor ?? null,
    oldest: rows.at(-1)?.cursor ?? null,
  };
}

// The conversation as it stands after being marked read, or as it was before it was removed. null when the account
// has none of that id.
export function updateConversation(sql: SqlStorage, action: ConversationAction): ConversationRecord | null {
  const { accountId, id } = action;
  const change =
    action.kind === "read"
      ? "UPDATE conversations SET unread = 0 WHERE account_id = ? AND id = ?"
      : "DELETE FROM conversations WHERE account_id = ? AND id = ?";
  const bounds = { maxId: null, sinceId: null, minId: null, limit: 1 };
  const [found] = readConversations(sql, { accountId, id, ...bounds }).conversations;
  if (found === undefined) {
    return null;
  }
  sql.exec(change, accountId, id);
  return action.kind === "read" ? { ...found, unread: false } : found;
}

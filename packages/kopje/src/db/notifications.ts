import type { NotificationPage, NotificationQuery, NotificationRecord, NotificationType } from "../core/model";
import { findAccount } from "./accounts";
import { all, type SqlValue } from "./sql";
import { readStatus } from "./statuses";

// The notifications a local account reads and dismisses (db/notify.ts writes them): newest first, paged by their ids.

type NotificationRow = {
  id: string;
  type: NotificationType;
  actor_id: string;
  status_id: string | null;
  created_at: number;
};

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

// A notification whose status the account may no longer read is left out.
function recordOf(sql: SqlStorage, row: NotificationRow, accountId: string): NotificationRecord | null {
  const account = findAccount(sql, "id", row.actor_id);
  const status = row.status_id === null ? null : readStatus(sql, row.status_id, accountId);
  return account === null || (row.status_id !== null && status === null)
    ? null
    : { id: row.id, type: row.type, created_at: row.created_at, account, status };
}

export function readNotifications(sql: SqlStorage, query: NotificationQuery): NotificationPage {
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
  const ascending = query.minId !== null;
  const rows = all<NotificationRow>(
    sql,
    `SELECT id, type, actor_id, status_id, created_at FROM notifications
     WHERE ${where.join(" AND ")} ORDER BY id ${ascending ? "ASC" : "DESC"} LIMIT ?`,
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

import type { NotificationQuery } from "../core/model";
import {
  groupKeyOf,
  type GroupSelector,
  groupSelector,
  type NotificationGroupPage,
  type NotificationGroupQuery,
  type NotificationGroupRecord,
  SAMPLE_ACCOUNTS,
} from "../core/notification-groups";
import { findAccount } from "./accounts";
import { NOTIFICATION_COLUMNS, type NotificationRow, notificationsWhere } from "./notifications";
import { all, one, type SqlValue } from "./sql";
import { readStatus } from "./statuses";

const MAX_SCANNED = 2000;

// As in Mastodon, a page ends at the notification that begins its last group; the next page answers what is left
// of each group under the same key.
function pageRows(sql: SqlStorage, query: NotificationGroupQuery): NotificationRow[] {
  const { where, args } = notificationsWhere(query);
  const ascending = query.minId !== null;
  const cursor = sql.exec<NotificationRow>(
    `SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE ${where} ORDER BY id ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    MAX_SCANNED,
  );
  const rows: NotificationRow[] = [];
  const keys = new Set<string>();
  for (const row of cursor) {
    rows.push(row);
    keys.add(groupKeyOf(row, query.groupedTypes));
    if (keys.size === query.limit) {
      break;
    }
  }
  return ascending ? rows.toReversed() : rows;
}

type GroupRows = { key: string; rows: NotificationRow[]; count: number; paged: boolean };

function recordOf(
  sql: SqlStorage,
  { key, rows, count, paged }: GroupRows,
  accountId: string,
  sampleSize: number,
): NotificationGroupRecord | null {
  const head = rows[0];
  const tail = rows.at(-1);
  if (head === undefined || tail === undefined) {
    return null;
  }
  const status = head.status_id === null ? null : readStatus(sql, head.status_id, accountId);
  const actorIds = [...new Set(rows.map((row) => row.actor_id))].slice(0, sampleSize);
  const accounts = actorIds.flatMap((id) => findAccount(sql, "id", id) ?? []);
  if (accounts.length === 0 || (head.status_id !== null && status === null)) {
    return null;
  }
  return {
    key,
    type: head.type,
    count,
    mostRecentId: head.id,
    page: paged ? { minId: tail.id, maxId: head.id, latestAt: head.created_at } : null,
    accounts,
    status,
  };
}

export function readNotificationGroups(sql: SqlStorage, query: NotificationGroupQuery): NotificationGroupPage {
  const rows = pageRows(sql, query);
  const groups = Map.groupBy(rows, (row) => groupKeyOf(row, query.groupedTypes));
  return {
    groups: [...groups].flatMap(([key, members]) => {
      const group = { key, rows: members, count: members.length, paged: true };
      return recordOf(sql, group, query.accountId, SAMPLE_ACCOUNTS) ?? [];
    }),
    newest: rows[0]?.id ?? null,
    oldest: rows.at(-1)?.id ?? null,
  };
}

function selected(accountId: string, selector: GroupSelector): { where: string; args: SqlValue[] } {
  if ("id" in selector) {
    return { where: "account_id = ? AND id = ?", args: [accountId, selector.id] };
  }
  return selector.statusId === null
    ? { where: "account_id = ? AND type = ?", args: [accountId, selector.type] }
    : { where: "account_id = ? AND type = ? AND status_id = ?", args: [accountId, selector.type, selector.statusId] };
}

export function readNotificationGroup(
  sql: SqlStorage,
  accountId: string,
  key: string,
  sampleSize: number,
): NotificationGroupRecord | null {
  const selector = groupSelector(key);
  if (selector === null) {
    return null;
  }
  const { where, args } = selected(accountId, selector);
  const rows = all<NotificationRow>(
    sql,
    `SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE ${where} ORDER BY id DESC LIMIT ?`,
    ...args,
    MAX_SCANNED,
  );
  const counted = one<{ n: number }>(sql, `SELECT count(*) AS n FROM notifications WHERE ${where}`, ...args);
  return recordOf(sql, { key, rows, count: counted?.n ?? rows.length, paged: false }, accountId, sampleSize);
}

export function dismissNotificationGroup(sql: SqlStorage, accountId: string, key: string): number {
  const selector = groupSelector(key);
  if (selector === null) {
    return 0;
  }
  const { where, args } = selected(accountId, selector);
  return all<{ id: string }>(sql, `DELETE FROM notifications WHERE ${where} RETURNING id`, ...args).length;
}

export function countNotifications(sql: SqlStorage, query: NotificationQuery, groupedTypes: string[] | null): number {
  if (groupedTypes !== null) {
    return new Set(pageRows(sql, { ...query, groupedTypes }).map((row) => groupKeyOf(row, groupedTypes))).size;
  }
  const { where, args } = notificationsWhere(query);
  const counted = one<{ n: number }>(
    sql,
    `SELECT count(*) AS n FROM (SELECT 1 FROM notifications WHERE ${where} LIMIT ?)`,
    ...args,
    query.limit,
  );
  return counted?.n ?? 0;
}

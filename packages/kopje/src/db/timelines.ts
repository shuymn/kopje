import type { StatusRow } from "../core/model";
import type { TimelinePage, TimelineQuery, TimelineScope } from "../core/timeline";
import { profileVisibilities } from "../core/visibility";
import { ACCEPTED_TARGETS, isFollowing } from "./follows";
import { all, type SqlValue } from "./sql";
import { recordsOf } from "./statuses";

type Filter = { from: string; where: string[]; args: SqlValue[] };

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

function scopeFilter(sql: SqlStorage, scope: TimelineScope, viewerId: string | null): Filter {
  switch (scope.kind) {
    case "home":
      return {
        from: "statuses s",
        where: [`(s.account_id = ? OR (s.visibility <> 'direct' AND s.account_id IN (${ACCEPTED_TARGETS})))`],
        args: [scope.accountId, scope.accountId],
      };
    case "public":
      return { from: "statuses s", where: ["s.visibility = 'public'"], args: [] };
    case "tag":
      return {
        from: "status_tags t JOIN statuses s ON s.id = t.status_id",
        where: ["t.tag = ?", "s.visibility = 'public'"],
        args: [scope.tag],
      };
    case "account": {
      const follows = viewerId !== null && isFollowing(sql, viewerId, scope.accountId);
      const visibilities = profileVisibilities(scope.accountId, viewerId, follows);
      const filter: Filter = {
        from: "statuses s",
        where: ["s.account_id = ?", `s.visibility IN (${marks(visibilities)})`],
        args: [scope.accountId, ...visibilities],
      };
      if (scope.tagged !== null) {
        filter.where.push("s.id IN (SELECT status_id FROM status_tags WHERE tag = ?)");
        filter.args.push(scope.tagged);
      }
      return filter;
    }
    case "replies":
      return {
        from: "statuses s",
        where: ["s.in_reply_to_id = ?", "s.visibility IN ('public', 'unlisted')"],
        args: [scope.statusId],
      };
  }
}

export function readTimeline(sql: SqlStorage, query: TimelineQuery): TimelinePage {
  const { from, where, args } = scopeFilter(sql, query.scope, query.viewerId);
  const add = (condition: string, value?: SqlValue) => {
    where.push(condition);
    if (value !== undefined) {
      args.push(value);
    }
  };
  if (query.origin !== null) {
    add("s.is_local = ?", query.origin === "local" ? 1 : 0);
  }
  if (query.excludeReplies) {
    // Mastodon keeps an author's replies to themselves (threads) among their posts.
    add("(s.in_reply_to_account_id IS NULL OR s.in_reply_to_account_id = s.account_id)");
  }
  if (query.excludeReblogs) {
    add("s.reblog_of_id IS NULL");
  }
  const oldestFirst = query.scope.kind === "replies";
  // min_id reads the page just above it and max_id the page just below it, whichever way the list runs.
  const ascending = oldestFirst ? query.maxId === null : query.minId !== null;
  if (query.maxId !== null) {
    add("s.id < ?", query.maxId);
  }
  const above = query.minId ?? query.sinceId;
  if (above !== null) {
    add("s.id > ?", above);
  }
  const rows = all<StatusRow>(
    sql,
    `SELECT s.* FROM ${from} WHERE ${where.join(" AND ")} ORDER BY s.id ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  if (ascending !== oldestFirst) {
    page.reverse();
  }
  return { statuses: recordsOf(sql, page, query.viewerId), more: rows.length > query.limit };
}

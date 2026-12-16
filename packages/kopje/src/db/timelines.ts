import type { StatusRow } from "../core/model";
import type { TimelinePage, TimelineQuery, TimelineScope } from "../core/timeline";
import { profileVisibilities } from "../core/visibility";
import { ACCEPTED_TARGETS, isFollowing } from "./follows";
import { all, type SqlValue } from "./sql";
import { canRead, recordsOf } from "./statuses";
import { hiddenFrom, isBlocking } from "./viewer";

// `cursor` is the column a page is ordered and bounded by: the statuses' ids unless a scope names another.
type Filter = { from: string; where: string[]; args: SqlValue[]; cursor?: string };

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

const NOTHING: Filter = { from: "statuses s", where: ["0"], args: [] };
const ORIGINAL_AUTHOR = "(SELECT o.account_id FROM statuses o WHERE o.id = s.reblog_of_id)";

// The lists that leave out the accounts the viewer blocks or mutes, and the boosts of their statuses.
const HIDING: ReadonlySet<TimelineScope["kind"]> = new Set(["home", "public", "tag"]);
// A mark outlives the right to read what it names: a followers-only status after an unfollow.
const MARKED: ReadonlySet<TimelineScope["kind"]> = new Set(["favourites", "bookmarks"]);

function flagged(kind: "bookmark" | "pin", accountId: string): Filter {
  return {
    from: "status_flags f JOIN statuses s ON s.id = f.status_id",
    where: ["f.account_id = ?", "f.kind = ?"],
    args: [accountId, kind],
    cursor: "f.id",
  };
}

type Listed = Pick<Filter, "where" | "args">;

// What an account's profile lists for the viewer: nothing for a viewer the account blocks.
function profileFilter(sql: SqlStorage, accountId: string, viewerId: string | null): Listed | null {
  if (viewerId !== null && isBlocking(sql, accountId, viewerId)) {
    return null;
  }
  const follows = viewerId !== null && isFollowing(sql, viewerId, accountId);
  const visibilities = profileVisibilities(accountId, viewerId, follows);
  return { where: [`s.visibility IN (${marks(visibilities)})`], args: [...visibilities] };
}

function scopeFilter(sql: SqlStorage, scope: TimelineScope, viewerId: string | null): Filter {
  switch (scope.kind) {
    case "home":
      return {
        from: "statuses s",
        where: [`(s.account_id = ? OR (s.visibility <> 'direct' AND s.account_id IN (${ACCEPTED_TARGETS})))`],
        args: [scope.accountId, scope.accountId],
      };
    case "public":
      return { from: "statuses s", where: ["s.visibility = 'public'", "s.reblog_of_id IS NULL"], args: [] };
    case "tag":
      return {
        from: "status_tags t JOIN statuses s ON s.id = t.status_id",
        where: ["t.tag = ?", "s.visibility = 'public'"],
        args: [scope.tag],
      };
    case "account": {
      const listed = profileFilter(sql, scope.accountId, viewerId);
      if (listed === null) {
        return NOTHING;
      }
      const filter: Filter = {
        from: "statuses s",
        where: ["s.account_id = ?", ...listed.where],
        args: [scope.accountId, ...listed.args],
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
    case "favourites":
      return {
        from: "favourites f JOIN statuses s ON s.id = f.status_id",
        where: ["f.account_id = ?"],
        args: [scope.accountId],
        cursor: "f.id",
      };
    case "bookmarks":
      return flagged("bookmark", scope.accountId);
    case "pinned": {
      const listed = profileFilter(sql, scope.accountId, viewerId);
      const pins = flagged("pin", scope.accountId);
      return listed === null
        ? NOTHING
        : { ...pins, where: [...pins.where, ...listed.where], args: [...pins.args, ...listed.args] };
    }
  }
}

export function readTimeline(sql: SqlStorage, query: TimelineQuery): TimelinePage {
  const { from, where, args, cursor = "s.id" } = scopeFilter(sql, query.scope, query.viewerId);
  const add = (condition: string, value?: SqlValue) => {
    where.push(condition);
    if (value !== undefined) {
      args.push(value);
    }
  };
  if (query.viewerId !== null && HIDING.has(query.scope.kind)) {
    const hidden = hiddenFrom(query.viewerId, true);
    where.push(`s.account_id NOT IN (${hidden.ids})`);
    where.push(`(s.reblog_of_id IS NULL OR ${ORIGINAL_AUTHOR} NOT IN (${hidden.ids}))`);
    args.push(...hidden.args, ...hidden.args);
  }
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
  if (query.onlyMedia) {
    add("EXISTS (SELECT 1 FROM media_attachments m WHERE m.status_id = s.id)");
  }
  const oldestFirst = query.scope.kind === "replies";
  // min_id reads the page just above it and max_id the page just below it, whichever way the list runs.
  const ascending = oldestFirst ? query.maxId === null : query.minId !== null;
  if (query.maxId !== null) {
    add(`${cursor} < ?`, query.maxId);
  }
  const above = query.minId ?? query.sinceId;
  if (above !== null) {
    add(`${cursor} > ?`, above);
  }
  const rows = all<StatusRow & { cursor_id: string }>(
    sql,
    `SELECT s.*, ${cursor} AS cursor_id FROM ${from} WHERE ${where.join(" AND ")}
     ORDER BY ${cursor} ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  if (ascending !== oldestFirst) {
    page.reverse();
  }
  const cursors = page.map((row) => row.cursor_id).toSorted();
  const readable = MARKED.has(query.scope.kind) ? page.filter((row) => canRead(sql, row, query.viewerId)) : page;
  const statuses = readable.map(({ cursor_id: _cursor, ...row }) => row);
  return {
    statuses: recordsOf(sql, statuses, query.viewerId),
    more: rows.length > query.limit,
    newest: cursors.at(-1) ?? null,
    oldest: cursors[0] ?? null,
  };
}

import type { StatusRow } from "../core/model";
import type { TimelinePage, TimelineQuery, TimelineScope } from "../core/timeline";
import { profileVisibilities } from "../core/visibility";
import { ACCEPTED_TARGETS, isFollowing, listsOf } from "./follows";
import { all, type SqlValue } from "./sql";
import { canRead, recordsOf } from "./statuses";
import { hiddenFrom, isBlocking } from "./viewer";

// `cursor` is the column a page is ordered and bounded by: the statuses' ids unless a scope names another.
type Filter = { from: string; where: string[]; args: SqlValue[]; cursor?: string };

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

const NOTHING: Filter = { from: "statuses s", where: ["0"], args: [] };
const ORIGINAL_AUTHOR = "(SELECT o.account_id FROM statuses o WHERE o.id = s.reblog_of_id)";

// The members of any of the account's exclusive lists.
const EXCLUSIVE_MEMBERS = `SELECT m.value FROM lists l, json_each(l.member_ids_json) m
  WHERE l.account_id = ? AND l.exclusive = 1`;
const FOLLOWED_TAG_STATUSES = `SELECT t.status_id FROM status_tags t WHERE t.tag IN (
  SELECT json_extract(f.value, '$.name') FROM local_credentials c, json_each(c.followed_tags_json) f
  WHERE c.account_id = ?)`;
const LISTED = "SELECT value FROM json_each(?)";

// The lists that leave out the accounts the viewer blocks or mutes, and the boosts of their statuses.
const HIDING: ReadonlySet<TimelineScope["kind"]> = new Set(["home", "list", "public", "tag", "quotes"]);
// The lists whose statuses are each checked against the viewer: a mark outlives the right to read what it names (a
// followers-only status after an unfollow), and a quote may be followers-only.
const RECHECKED: ReadonlySet<TimelineScope["kind"]> = new Set(["favourites", "bookmarks", "quotes"]);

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

// As core/lists.ts listShows decides for one status.
function listFilter(sql: SqlStorage, accountId: string, listId: string): Filter {
  const [list] = listsOf(sql, accountId, listId);
  if (list === undefined) {
    return NOTHING;
  }
  const replies = ["s.in_reply_to_account_id IS NULL", "s.in_reply_to_account_id IN (s.account_id, ?)"];
  const args: SqlValue[] = [list.member_ids_json, accountId];
  if (list.replies_policy === "list") {
    replies.push(`s.in_reply_to_account_id IN (${LISTED})`);
    args.push(list.member_ids_json);
  } else if (list.replies_policy === "followed") {
    replies.push(`s.in_reply_to_account_id IN (${ACCEPTED_TARGETS})`);
    args.push(accountId);
  }
  return {
    from: "statuses s",
    where: ["s.visibility <> 'direct'", `s.account_id IN (${LISTED})`, `(${replies.join(" OR ")})`],
    args,
  };
}

function scopeFilter(sql: SqlStorage, scope: TimelineScope, viewerId: string | null): Filter {
  switch (scope.kind) {
    case "home":
      return {
        from: "statuses s",
        where: [
          `(s.account_id = ?
            OR (s.visibility <> 'direct' AND s.account_id IN (${ACCEPTED_TARGETS})
              AND s.account_id NOT IN (${EXCLUSIVE_MEMBERS}))
            OR (s.visibility = 'public' AND s.reblog_of_id IS NULL AND s.id IN (${FOLLOWED_TAG_STATUSES})))`,
        ],
        args: [scope.accountId, scope.accountId, scope.accountId, scope.accountId],
      };
    case "list":
      return listFilter(sql, scope.accountId, scope.listId);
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
    case "quotes":
      return {
        from: "statuses s",
        where: [
          "s.quote_id = ?",
          "s.quote_state = 'accepted'",
          "s.reblog_of_id IS NULL",
          viewerId === null ? "s.visibility IN ('public', 'unlisted')" : "s.visibility <> 'direct'",
        ],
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
  const readable = RECHECKED.has(query.scope.kind) ? page.filter((row) => canRead(sql, row, query.viewerId)) : page;
  const statuses = readable.map(({ cursor_id: _cursor, ...row }) => row);
  return {
    statuses: recordsOf(sql, statuses, query.viewerId),
    more: rows.length > query.limit,
    newest: cursors.at(-1) ?? null,
    oldest: cursors[0] ?? null,
  };
}

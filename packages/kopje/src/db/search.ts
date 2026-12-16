import type { SearchHits, SearchQuery, StatusRow } from "../core/model";
import { findAccount } from "./accounts";
import { all } from "./sql";
import { canRead, recordsOf } from "./statuses";
import { hiddenIds } from "./viewer";

// What a search finds among the rows CoreStore holds: accounts by address, name or URL, statuses by URL or by the
// text of the viewer's own and of indexable accounts' public ones, and hashtags by prefix. Nothing of an account
// the viewer blocks or is blocked by.

const ACCOUNTS = `
  SELECT id FROM accounts
  WHERE uri = ? OR url = ?
    OR (? = '' AND (instr(lower(username), ?) = 1 OR instr(lower(display_name), ?) > 0))
    OR (lower(username) = ? AND COALESCE(lower(domain), ?) = ?)
  ORDER BY is_local DESC, id LIMIT ?`;

const STATUSES = `
  SELECT s.* FROM statuses s JOIN accounts a ON a.id = s.account_id
  WHERE s.uri = ? OR s.url = ?
    OR (instr(lower(s.content_raw), ?) > 0 AND (s.account_id = ? OR (s.visibility = 'public' AND a.indexable = 1)))
  ORDER BY s.id DESC LIMIT ?`;

export function search(sql: SqlStorage, query: SearchQuery, localDomain: string): SearchHits {
  const { text, limit, viewerId } = query;
  const [name = "", domain = ""] = text.replace(/^@/, "").toLowerCase().split("@");
  const accounts = all<{ id: string }>(sql, ACCOUNTS, text, text, domain, name, name, name, localDomain, domain, limit);
  const statuses = all<StatusRow>(sql, STATUSES, text, text, text.toLowerCase(), viewerId ?? "", limit);
  const hashtags = all<{ tag: string }>(
    sql,
    "SELECT DISTINCT tag FROM status_tags WHERE instr(tag, ?) = 1 ORDER BY tag LIMIT ?",
    query.tag,
    limit,
  );
  const hidden = viewerId === null ? new Set<string>() : hiddenIds(sql, viewerId, false);
  return {
    accounts: accounts.flatMap((row) => (hidden.has(row.id) ? [] : (findAccount(sql, "id", row.id) ?? []))),
    statuses: recordsOf(
      sql,
      statuses.filter((row) => !hidden.has(row.account_id) && canRead(sql, row, viewerId)),
      viewerId,
    ),
    hashtags: hashtags.map((row) => row.tag),
  };
}

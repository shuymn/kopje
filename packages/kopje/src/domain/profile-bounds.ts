import { boundedHref } from "../platform/http-url";
import { ACTOR_URI_LIMIT, REMOTE_USERNAME_LIMIT } from "../platform/identity-bounds";
import { cutSql, PROFILE_URL_LIMIT } from "../platform/stored-bounds";

// RES-2. Imports only leaves, so modules that build SQL at load (status-rows.ts) can use it whatever the import order.

export { cutSql, DISPLAY_NAME_LIMIT, PROFILE_URL_LIMIT } from "../platform/stored-bounds";
// Mastodon's remote usernames are short; a longer one is refused as stored (RES-1).
export const USERNAME_LIMIT = REMOTE_USERNAME_LIMIT;
// RES-6, in UTF-8 bytes.
export { ACTOR_URI_LIMIT };

// A row converted before the cutover may hold a nonconforming username, cut so its escaped JSON stays within
// USERNAME_LIMIT. SQLite's length() and GLOB stop at an embedded NUL, so the fast path also compares byte length. A
// route username (ID-5) is shown whole; one with `~` past USERNAME_LIMIT stays cut as any other nonconforming name.
const NONCONFORMING_USERNAME_LIMIT = Math.floor(USERNAME_LIMIT / 6);
export function usernameSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) = length(${column}) AND ${column} NOT GLOB '*[^A-Za-z0-9_.-]*'
	THEN ${cutSql(column, USERNAME_LIMIT)}
	WHEN typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${USERNAME_LIMIT}
		AND length(CAST(${column} AS BLOB)) = length(${column}) AND ${column} NOT GLOB '*[^A-Za-z0-9_.~-]*'
	THEN ${column} ELSE substr(${column}, 1, ${NONCONFORMING_USERNAME_LIMIT}) END`;
}

// An identity, so never cut into another actor's id: '' past `limit`. Only a converted row can hold a longer one.
export function actorUriSql(column: string, limit = ACTOR_URI_LIMIT): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${limit} THEN ${column} ELSE '' END`;
}

// Mastodon stores `url || @uri` (process_account_service.rb:228) (HTML-3, RES-2).
export function remoteAccountUrl(
  row: { url: string | null; uri: string },
  href: (value: string | null) => string | null = (value) => boundedHref(value, PROFILE_URL_LIMIT),
): string | null {
  return href(row.url) ?? href(row.uri);
}

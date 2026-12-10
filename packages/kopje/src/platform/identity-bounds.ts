// RES-2: the bounds of the identities Kopje stores, an actor's id and a status's uri, in UTF-8 bytes as JSON writes
// them (escapes included), which bounds the bytes the projections measure too. Ingestion, the cutover's conversion and
// its verification refuse an identity past them (withinIdentityBound); an identity is never cut.
// No relative imports: the cutover runs it from the sources on Node (cli/lib/cutover/kopje-runtime.js).

export const ACTOR_URI_LIMIT = 2048;
export const STATUS_URI_LIMIT = 4096;
// An activity id Kopje stores: a Like id (favourite_likes.uri, migration 0052_favourite_likes) and a Flag id
// (reports.uri, migration 0054_remote_reports), each held by a CHECK for imports too; and an inbound Follow or Block
// id (follows.uri, blocks.uri), checked at ingestion only, with no CHECK (an import or the cutover may hold a longer
// one). Bounded as a status's uri is. Mastodon sets no bound; the inbox's body bound is 1 MiB.
export const ACTIVITY_ID_LIMIT = 4096;

// The accounts a local status addresses at most (its mentions that are not silent, which its Note's to or cc lists
// and its Create repeats): with each actor id within ACTOR_URI_LIMIT, its Create stays within an outbox page's byte
// bound (RES-3, docs/threat-model.md "Maxima of presented units"). A post names at most about 170 within its 500
// characters; the cutover's conversion refuses a legacy status past it rather than drop any of them.
export const MAX_LOCAL_ADDRESSED = 1000;

const ENCODER = new TextEncoder();

// A remote username: Mastodon's remote format (Account::USERNAME_ONLY_RE, app/models/account.rb:75,78,115, v4.5.0;
// same language as USERNAME_RE), ASCII, capped at REMOTE_USERNAME_LIMIT (RES-1); Mastodon v5.0.0 caps it at 2048
// (USERNAME_LENGTH_HARD_LIMIT, account.rb:91,131).
// Without the m flag, JavaScript's `$` matches only the string end, unlike Ruby's, so a trailing newline fails. Written
// in an equivalent form matched in linear time; domain-name.ts USERNAME is the same pattern (each module is loaded
// alone by the cutover CLI), and test/username.test.ts holds both to that language.
export const REMOTE_USERNAME_LIMIT = 255;

// A domain name as an address shows it, in UTF-8 bytes: a DNS name is at most 253.
export const DOMAIN_BYTES = 253;
const REMOTE_USERNAME = /^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?$/i;

export function isRemoteUsername(value: string): boolean {
  return value.length <= REMOTE_USERNAME_LIMIT && REMOTE_USERNAME.test(value);
}

// ID-5: a local username as the actor route serves it, its collection routes, a local collection's address, the
// rollback drain, the profile page's forward and the cutover take it: RFC 3986 unreserved characters, 1 to 255, not a
// dot segment, which the URL parser removes. Fedify's Router routes and builds exactly these unchanged.
const ROUTE_USERNAME = /^[A-Za-z0-9._~-]{1,255}$/;

export function isRouteUsername(value: string): boolean {
  return value !== "." && value !== ".." && ROUTE_USERNAME.test(value);
}

// A path of a local account's document on the raw URL.pathname: its first capture is the username, served only when it
// is a route username.
export function routed(pattern: RegExp, path: string): RegExpExecArray | null {
  const match = pattern.exec(path);
  return match !== null && isRouteUsername(match[1]!) ? match : null;
}

// The id of a local status's object in its URI <origin>/ap/o/<id>: a uuid, or the legacy id it was migrated with.
export const LOCAL_OBJECT_ID_PATTERN = "[0-9A-Za-z-]{1,64}";
export const LOCAL_OBJECT_ID = new RegExp(`^${LOCAL_OBJECT_ID_PATTERN}$`);

export function withinIdentityBound(value: string, limit: number): boolean {
  return value.length <= limit && ENCODER.encode(JSON.stringify(value)).length - 2 <= limit;
}

// Whether an actor id is one Kopje stores: its serialized URL is within ACTOR_URI_LIMIT, and so is its spelling as
// stored (the cutover keeps legacy's spelling, which the projection measures).
export function isStorableActorId(id: string): boolean {
  let href: string;
  try {
    href = new URL(id).href;
  } catch {
    return false;
  }
  return withinIdentityBound(href, ACTOR_URI_LIMIT) && withinIdentityBound(id, ACTOR_URI_LIMIT);
}

// ID-5: whether a local username is the instance domain, so the account would hold the instance actor's handle.
// Compared as local usernames are looked up, by SQLite's lower(), which folds ASCII letters only.
export function localUsernameIsDomain(username: string, domain: string): boolean {
  return sqliteLower(username) === sqliteLower(domain);
}

// SQLite's lower() without ICU: ASCII A-Z to a-z, every other code unit unchanged.
export function sqliteLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

// The local account a username names (one seek of the unique index accounts_local_username), or none.
export const LOCAL_USERNAME_SEEK_SQL =
  "SELECT id, username FROM accounts INDEXED BY accounts_local_username WHERE domain IS NULL AND lower(username) = lower(?)";

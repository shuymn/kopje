import type { Db } from "../db/sql";
import { fetchableHref, httpUrl } from "../platform/http-url";
import { ACTOR_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { requireExactIncrement } from "./ids";

// ProcessAccountService#check_featured_collection! and #check_featured_tags_collection!. One request per account
// waits at a time, as Sidekiq's until_executed lock keeps one job.
export function requestCollectionSync(db: Db, accountId: string, now: number, refresh = false): boolean {
  const row = db.first<{ due: number; exact: number }>(
    `INSERT INTO collection_syncs (account_id, due_at, refresh) VALUES (?1, ?2, ?3)
		ON CONFLICT (account_id) DO UPDATE SET generation = generation + 1, parts_read = 0, collections_read = 0, attempts = 0,
			refresh = max(refresh, excluded.refresh),
			due_at = CASE WHEN token IS NOT NULL AND due_at > ?2 THEN due_at ELSE min(due_at, ?2) END
		RETURNING due_at <= ?2 AS due, typeof(generation) = 'integer' AS exact`,
    accountId,
    now,
    refresh ? 1 : 0,
  );
  requireExactIncrement(row?.exact ?? 1, "a collection sync's generation");
  return row?.due === 1;
}

export function markCollectionsChanged(db: Db, accountId: string): void {
  db.run("UPDATE collection_syncs SET collections_changed = 1 WHERE account_id = ?", accountId);
}

// Mastodon 4.7.5's ProcessAccountService#valid_collection_uri (process_account_service.rb:235-245): addressing and
// quote policies compare with the URI Mastodon stores; none is '', so `[[F]]` is ''.
export function collectionRead(value: unknown): CollectionRead {
  const uri = collectionValue(value);
  return uri === null ? NONE : storedCollectionUri(uri);
}

// The only place an actor member's array is unwrapped.
export function collectionValue(value: unknown): string | null {
  let uri: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof uri === "object" && uri !== null && !Array.isArray(uri)) {
    uri = (uri as { id?: unknown }).id;
  }
  return typeof uri === "string" ? uri : null;
}

const NONE = "";

// No reader may read it as more than Mastodon may (docs/mastodon-deviations.md).
export const UNREADABLE = Symbol("an unreadable collection");
export type CollectionRead = string | typeof UNREADABLE;

// An unreadable collection is null, so a status addressed to it is direct, never more visible than in Mastodon.
export function collectionUri(value: unknown): string | null {
  const read = collectionRead(value);
  return read === UNREADABLE ? null : read;
}

// Ruby's [[:space:]] on a UTF-8 string: JavaScript's \s with U+0085 and without U+FEFF.
const RUBY_SPACE = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
// What Addressable refuses in a host (Addressable::URI#validate), and inside an IP literal's brackets anything but
const HOST_REFUSED = new RegExp(`[<>{}/\\\\?#@"${RUBY_SPACE}]`, "u");
const BLANK = new RegExp(`^[${RUBY_SPACE}]*$`, "u");
const IP_LITERAL = /^[A-Za-z0-9\-._~!$&'()*+,;=:]*$/;
const UNREADABLE_CHARACTER = /[\0\uD800-\uDFFF\uFFFD]/u;

// What Addressable 2.9.2's URI.parse, #validate and #to_s give for `uri`, as Mastodon 4.7.5's valid_collection_uri
// stores it; the scheme is case-sensitive. UNREADABLE where Kopje cannot tell: a NUL (PostgreSQL refuses it), a lone
// surrogate or U+FFFD (the Store's JSON functions read a lone surrogate's escape as U+FFFD), or a line feed in the
// authority or the decoded port (Ruby's `^` and `$` match at it).
function storedCollectionUri(uri: string): CollectionRead {
  if (UNREADABLE_CHARACTER.test(uri)) {
    return UNREADABLE;
  }
  const parts = /^(https?:\/\/)([^/?#]*)([^]*)$/.exec(uri);
  if (parts === null) {
    return NONE;
  }
  const [, scheme = "", authority = "", rest = ""] = parts;
  if (authority.includes("\n")) {
    return UNREADABLE;
  }
  const userinfo = /^([^[\]]*)@/.exec(authority)?.[1];
  const host = authority.replace(/^[^[\]]*@/, "").replace(/:[^:@[\]]*$/, "");
  const literal = /^\[([^]*)\]$/.exec(host)?.[1];
  if (BLANK.test(host) || HOST_REFUSED.test(host) || (literal !== undefined && !IP_LITERAL.test(literal))) {
    return NONE;
  }
  let port = /:([^:@[\]]*)$/.exec(authority)?.[1] ?? "";
  port = port.replace(/%[0-9a-f]{2}/gi, (code) => String.fromCharCode(Number.parseInt(code.slice(1), 16)));
  if (!/^\d*$/.test(port)) {
    return port.includes("\n") ? UNREADABLE : NONE;
  }
  port = port.replace(/^0+/, "");
  const user = userinfo === undefined ? "" : `${userinfo.replace(/^[\t\v\f\r ]+|[\t\v\f\r ]+$/g, "")}@`;
  const hash = rest.indexOf("#");
  const cut = hash === -1 ? -1 : rest.indexOf("\n", hash);
  return `${scheme}${user}${host}${port === "" ? "" : `:${port}`}${cut === -1 ? rest : rest.slice(0, cut)}`;
}

// The last member of a duplicate key, as JSON.parse and Ruby's parser keep it.
export function collectionSql(raw: string, member: "followers" | "following"): string {
  return `(SELECT CASE m.type WHEN 'text' THEN m.value
			WHEN 'object' THEN (SELECT CASE i.type WHEN 'text' THEN i.value END FROM json_each(m.value) AS i
				WHERE i.key = 'id' ORDER BY i.id DESC LIMIT 1)
			WHEN 'array' THEN (SELECT CASE f.type WHEN 'text' THEN f.value
					WHEN 'object' THEN (SELECT CASE i.type WHEN 'text' THEN i.value END FROM json_each(f.value) AS i
						WHERE i.key = 'id' ORDER BY i.id DESC LIMIT 1) END
				FROM json_each(m.value) AS f WHERE f.key = 0) END
		FROM json_each(${raw}) AS m WHERE m.key = '${member}' ORDER BY m.id DESC LIMIT 1)`;
}

// featuredCollections is FEP-7aa9's (Mastodon 4.7.7's collections_url, process_account_service.rb:249).
export type ActorCollections = {
  featured: string | null;
  featuredCollections: string | null;
  featuredTags: string | null;
  followers: string | null;
  following: string | null;
  outbox: string | null;
};

export function collectionHref(value: unknown): string | null {
  return httpUrl(collectionUri(value))?.href ?? null;
}

function storedDocument(raw: string | null): Record<string, unknown> | null {
  try {
    const parsed = raw === null ? null : (JSON.parse(raw) as unknown);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function actorCollections(raw: string | null): ActorCollections {
  const document = storedDocument(raw) ?? {};
  return {
    featured: collectionHref(document.featured),
    featuredCollections: collectionHref(document.featuredCollections),
    featuredTags: collectionHref(document.featuredTags),
    followers: collectionHref(document.followers),
    following: collectionHref(document.following),
    outbox: collectionHref(document.outbox),
  };
}

// Refused before the URL parser, which would repair or encode it.
const MOVE_PREFIX = /^https?:\/\/[^/?#]/i;
// oxlint-disable-next-line no-control-regex
const MOVE_REFUSED = /[\s\\\u0000-\u001f\u007f-\u009f]|%(?![0-9a-f]{2})/i;

// ID-4: the literal `@json['movedTo']`, as Mastodon 4.7.5 reads it (process_account_service.rb:293), with no JSON-LD
// context; an array or an object is read where Mastodon fails (docs/mastodon-deviations.md).
export function namedMove(raw: string | null, uri: string): string | null {
  const named = collectionValue(storedDocument(raw)?.movedTo);
  if (named === null || !MOVE_PREFIX.test(named) || MOVE_REFUSED.test(named)) {
    return null;
  }
  const href = httpUrl(named)?.href ?? null;
  return href !== null && withinIdentityBound(href, ACTOR_URI_LIMIT) && href !== uri ? href : null;
}

// NET-1's shape, no fragment (the document fetched would have another id), and not on this instance (ID-3).
export function fetchableMove(named: string | null, origin: string): string | null {
  return named !== null && fetchableHref(named) !== null && !named.includes("#") && new URL(named).origin !== origin
    ? named
    : null;
}

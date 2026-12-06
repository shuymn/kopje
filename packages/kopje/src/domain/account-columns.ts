import { type ColumnMap, fixedColumns, fixedNumeric, sameBytesAs } from "../db/columns";
import { LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import { DOMAIN_BYTES } from "../platform/identity-bounds";
import {
  ACCOUNT_EMOJIS_BYTES,
  boundedLocalFieldsSql,
  byteBoundSql,
  byteCut,
  displayNameReadSql,
  EMOJI_CACHE_BYTES,
  emojiCacheSql,
  isoTimeSql,
  MOVED_TO_ID_BYTES,
  presentedCountSql,
  presentedLocalFieldsSql,
  REMOTE_FIELD_INDEXES,
  REMOTE_FIELD_LINKS_BYTES,
  REMOTE_VERIFIED_SHOWN,
  STATIC_URL_LIMIT,
  statusPublishedSql,
  textCut,
} from "../platform/stored-bounds";
import { availableJoinedSql, presentedMediaRejectedSql, REACHES_FOLLOWERS_SQL } from "./audience";
import { REMOTE_FIELD_SOURCE_BYTES } from "./field-verification";
import { actorUriSql, cutSql, USERNAME_LIMIT, usernameSql } from "./profile-bounds";

// Imports only leaves, so modules that build SQL at load (status-rows.ts) can use it whatever the import order.

// PropertyValue attachments (ProcessAccountService#property_values): the name as plain text, the value as sanitized
// HTML (HTML-1, links http(s) only, HTML-3). Kopje's bounds (RES-2): at most MAX_REMOTE_FIELDS, names cut at 255 code
// units, values at FIELD_VALUE_RAW_LIMIT before sanitizing, and REMOTE_FIELDS_BYTES in all. Mastodon keeps 50 fields
// (MAX_PROFILE_FIELDS) and 2,047 characters of each (Account::Field::MAX_CHARACTERS_COMPAT).
export const MAX_REMOTE_FIELDS = REMOTE_FIELD_INDEXES;
export const FIELD_NAME_LIMIT = 255;
export const FIELD_VALUE_RAW_LIMIT = 4096;
// Applied in SQL (REMOTE_ATTACHMENT_SQL) and again when shown (remoteFields). An answer of many accounts (a list's
// members with limit=0, familiar followers) stays within ANSWER_BYTES in all.
export const REMOTE_FIELDS_BYTES = 32 * 1024;

// Chosen and cut in SQL so the stored actor document (up to 2 MiB) never reaches the isolate: at most MAX_REMOTE_FIELDS
// {name, value} entries in document order, name cut (cutSql) at FIELD_NAME_LIMIT and value at FIELD_VALUE_RAW_LIMIT
// code points, only the leading entries whose JSON fits REMOTE_FIELDS_BYTES. The bound is in bytes because escaping
// inflates characters up to six times. An entry counts when it is an object whose `type` is 'PropertyValue' or a list
// holding it, with string name and value; one object counts as a list of one. SQLite counts code points where
// JavaScript counts code units, so remoteFields cuts again.
// `eligibility` (ingestion only, remote-field-links.ts): each kept entry also carries `src`, its uncut value, only when
// Mastodon would read the field (property_values, 4.7.7: type exactly the text 'PropertyValue') and the value is text
// of at most REMOTE_FIELD_SOURCE_BYTES with no NUL (so within MAX_CHARACTERS_COMPAT, uncut); remoteFieldLink judges it.
export function remoteAttachmentSql({ eligibility }: { eligibility: boolean }): string {
  const value = "e.value ->> '$.value'";
  const src = eligibility
    ? `, CASE WHEN json_type(e.value, '$.type') = 'text'
				AND e.value ->> '$.type' = 'PropertyValue' AND length(CAST(${value} AS BLOB)) <= ${REMOTE_FIELD_SOURCE_BYTES}
				AND instr(CAST(${value} AS BLOB), x'00') = 0 THEN ${value} END AS src`
    : "";
  const entry = eligibility
    ? "CASE WHEN k.src IS NULL THEN k.entry ELSE json_insert(k.entry, '$.src', k.src) END"
    : "k.entry";
  return `CASE WHEN a.domain IS NOT NULL THEN (
		SELECT '[' || COALESCE(group_concat(${entry}, ',' ORDER BY k.key), '') || ']'
		FROM (SELECT c.key, c.entry${eligibility ? ", c.src" : ""},
				1 + sum(length(CAST(c.entry AS BLOB)) + 1) OVER (ORDER BY c.key) AS size
			FROM (SELECT e.key, json_object('name', ${cutSql("e.value ->> '$.name'", FIELD_NAME_LIMIT)},
					'value', ${cutSql(value, FIELD_VALUE_RAW_LIMIT)}) AS entry${src}
				FROM json_each(CASE json_type(a.raw, '$.attachment') WHEN 'array' THEN a.raw -> '$.attachment'
					ELSE json_array(a.raw -> '$.attachment') END) e
				WHERE e.type = 'object' AND json_type(e.value, '$.name') = 'text' AND json_type(e.value, '$.value') = 'text'
					AND json_type(e.value, '$.type') IN ('text', 'array')
					AND EXISTS (SELECT 1 FROM json_each(e.value, '$.type') t WHERE t.type = 'text' AND t.value = 'PropertyValue')
				ORDER BY e.key LIMIT ${MAX_REMOTE_FIELDS}) c) k
		WHERE k.size <= ${REMOTE_FIELDS_BYTES}) END`;
}
const REMOTE_ATTACHMENT_SQL = remoteAttachmentSql({ eligibility: false });

// A remote account's verification times (migration 0068), projected so no stored value past its bound reaches the
// Worker: the links when text of at most REMOTE_FIELD_LINKS_BYTES with no NUL and valid JSON, then of the first
// REMOTE_VERIFIED_SHOWN entries those with an integer index below REMOTE_FIELD_INDEXES and a 24-byte ISO time, as
// [index, time] (test/status-bounds.test.ts derives the bound). null for a local account or a remote one with no row.
export const REMOTE_VERIFIED_JSON_BYTES = 129;
const REMOTE_VERIFIED_SQL = `CASE WHEN a.domain IS NOT NULL THEN (SELECT CASE WHEN typeof(r.links) = 'text'
		AND length(CAST(r.links AS BLOB)) <= ${REMOTE_FIELD_LINKS_BYTES} AND instr(CAST(r.links AS BLOB), x'00') = 0
		AND json_valid(r.links) AND json_type(r.links) = 'array'
	THEN (SELECT json_group_array(json_array(rt.i, rt.t) ORDER BY rt.k) FROM (SELECT e.key AS k, e.value ->> '$[0]' AS i,
			e.value ->> '$[2]' AS t FROM json_each(r.links) e
			WHERE e.type = 'array' AND json_type(e.value, '$[0]') = 'integer' AND json_type(e.value, '$[2]') = 'text'
			ORDER BY e.key LIMIT ${REMOTE_VERIFIED_SHOWN}) rt
		WHERE rt.i BETWEEN 0 AND ${REMOTE_FIELD_INDEXES - 1} AND ${isoTimeSql("rt.t")} IS NOT NULL) END
	FROM remote_field_links r WHERE r.account_id = a.id) END`;

// RES-2: stored bounds: platform/stored-bounds.ts; username and actor id projections: profile-bounds.ts. The display
// name is read by its stored bytes, and it, the note and the image descriptions are bounded again after decoding;
// display settings are read as stored (0097's triggers bound them). Maxima: docs/threat-model.md, "Maxima of presented
// units".
export const ACCOUNT_COLUMN_MAP = {
  id: "a.id",
  uri: actorUriSql("a.uri"),
  username: usernameSql("a.username"),
  domain: "a.domain",
  actor_type: "a.actor_type",
  display_name: displayNameReadSql("a.display_name"),
  note: "a.note",
  url: "a.url",
  avatar_url: "a.avatar_url",
  header_url: "a.header_url",
  avatar_static_url: "a.avatar_static_url",
  header_static_url: "a.header_static_url",
  avatar_description: "a.avatar_description",
  header_description: "a.header_description",
  locked: "a.locked",
  discoverable: "a.discoverable",
  indexable: "a.indexable",
  show_featured: "a.show_featured",
  show_media: "a.show_media",
  show_media_replies: "a.show_media_replies",
  feature_policy: "a.feature_policy",
  followers_count: presentedCountSql("a.followers_count"),
  following_count: presentedCountSql("a.following_count"),
  statuses_count: presentedCountSql("a.statuses_count"),
  // The row heap estimate measures the stored column (sameBytesAs).
  created_at: sameBytesAs(createdAtSql("a.created_at"), "a.created_at"),
  available: availableJoinedSql("a", "l"),
  last_status_at: lastStatusAtSql("a"),
  local_fields: presentedLocalFieldsSql("l.fields"),
  verified_links: `CASE WHEN ${boundedLocalFieldsSql("l.fields")} IS NOT NULL THEN l.verified_links END`,
  hide_collections: "COALESCE(l.hide_collections, a.hide_collections)",
  attachment: REMOTE_ATTACHMENT_SQL,
  remote_verified: REMOTE_VERIFIED_SQL,
  emojis: "a.emojis",
  emoji_cache: emojiCacheSql("a.emojis", "a.domain"),
  moved_to_account_id: "a.moved_to_account_id",
  // Whether a domain block's reject_media withholds its media, read live.
  media_rejected: fixedNumeric(presentedMediaRejectedSql("a")),
} as const satisfies ColumnMap;

// Sought by its key whatever the Store's statistics say (RES-7).
export const LOCAL_ROW_JOIN = `LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id`;

// Its bytes are judged first, from the record header (octet_length), so a longer imported value is never loaded
// (RES-3).
export function storedTimeSql(column: string): string {
  return `CASE WHEN octet_length(${column}) = 24 THEN ${isoTimeSql(column)} END`;
}

// Presented at midnight UTC as Mastodon's serializers do (created_at.midnight); NULL for a non-time, which is presented
// as stored.
function createdDaySql(column: string): string {
  return `substr(${storedTimeSql(column)}, 1, 10)`;
}

// REST::AccountSerializer#created_at. Both forms are 24 bytes for a stored time, so it has the stored column's bytes.
function createdAtSql(column: string): string {
  return `COALESCE(${createdDaySql(column)} || 'T00:00:00.000Z', ${column})`;
}

function lastStatusAtSql(a: string): string {
  return `(SELECT substr(${statusPublishedSql("s")}, 1, 10) FROM statuses s
		WHERE s.account_id = ${a}.id AND s.visibility IN ${REACHES_FOLLOWERS_SQL} ORDER BY s.id DESC LIMIT 1)`;
}

// Account#moved (docs/mastodon-deviations.md, "Accounts"): identity, counts and display settings, no note, fields or
// image descriptions, and only the emojis its cut display name references, so no target is read past what it shows
// (RES-3). Every text is cut in SQL by raw UTF-8 bytes (an imported value may be malformed UTF-8, which SQLite's substr
// counts as fewer characters), then by its decoded limit in presentMovedAccount. The uri and URLs read as unset past
// MOVED_URL_LIMIT bytes (the statics past STATIC_URL_LIMIT); emojis are the stored snapshot (ACCOUNT_EMOJIS_BYTES),
// shown within MOVED_EMOJIS_BYTES of JSON. A target whose domain passes DOMAIN_BYTES is not read (no `moved`).
export const MOVED_DISPLAY_NAME_LIMIT = 100;
export const MOVED_URL_LIMIT = 512;
export const MOVED_EMOJIS_BYTES = 2048;
// In code points (an ISO time, a date).
export const MOVED_CREATED_AT_LIMIT = 24;
export const MOVED_LAST_STATUS_AT_LIMIT = 10;
// A code point is at most four UTF-8 bytes.
const POINT_BYTES = 4;

const movedFlag = (column: string) => `CASE ${column} WHEN 1 THEN 1 WHEN 0 THEN 0 END`;

const MOVED_COLUMN_MAP = {
  id: "m.id",
  uri: actorUriSql("m.uri", MOVED_URL_LIMIT),
  username: textCut(usernameSql("m.username"), POINT_BYTES * USERNAME_LIMIT),
  domain: "m.domain",
  actor_type: "CASE WHEN m.actor_type IN ('Service', 'Application', 'Group') THEN m.actor_type ELSE 'Person' END",
  display_name: textCut("m.display_name", POINT_BYTES * MOVED_DISPLAY_NAME_LIMIT),
  url: byteBoundSql("m.url", MOVED_URL_LIMIT),
  avatar_url: byteBoundSql("m.avatar_url", MOVED_URL_LIMIT),
  header_url: byteBoundSql("m.header_url", MOVED_URL_LIMIT),
  avatar_static_url: byteBoundSql("m.avatar_static_url", STATIC_URL_LIMIT),
  header_static_url: byteBoundSql("m.header_static_url", STATIC_URL_LIMIT),
  locked: movedFlag("m.locked"),
  discoverable: movedFlag("m.discoverable"),
  indexable: movedFlag("m.indexable"),
  show_featured: movedFlag("m.show_featured"),
  show_media: movedFlag("m.show_media"),
  show_media_replies: movedFlag("m.show_media_replies"),
  feature_policy: "m.feature_policy",
  followers_count: presentedCountSql("m.followers_count"),
  following_count: presentedCountSql("m.following_count"),
  statuses_count: presentedCountSql("m.statuses_count"),
  // Judged on the stored value, before the cut: a value the cut would make a stored time is not one.
  created_at: textCut(createdAtSql("m.created_at"), POINT_BYTES * MOVED_CREATED_AT_LIMIT),
  available: availableJoinedSql("m", "ml"),
  last_status_at: byteCut(lastStatusAtSql("m"), POINT_BYTES * MOVED_LAST_STATUS_AT_LIMIT),
  hide_collections: movedFlag("COALESCE(ml.hide_collections, m.hide_collections)"),
  emojis: "m.emojis",
  emoji_cache: emojiCacheSql("m.emojis", "m.domain"),
  // The target's own verdict, by its stored domain.
  media_rejected: presentedMediaRejectedSql("m"),
} as const satisfies ColumnMap;

// 0 for a number; the row heap rests on these.
export const MOVED_ACCOUNT_CAPS: { readonly [K in keyof typeof MOVED_COLUMN_MAP]: number } = {
  id: MOVED_TO_ID_BYTES,
  uri: MOVED_URL_LIMIT,
  username: POINT_BYTES * USERNAME_LIMIT,
  domain: DOMAIN_BYTES,
  actor_type: "Application".length,
  display_name: POINT_BYTES * MOVED_DISPLAY_NAME_LIMIT,
  url: MOVED_URL_LIMIT,
  avatar_url: MOVED_URL_LIMIT,
  header_url: MOVED_URL_LIMIT,
  avatar_static_url: STATIC_URL_LIMIT,
  header_static_url: STATIC_URL_LIMIT,
  locked: 0,
  discoverable: 0,
  indexable: 0,
  show_featured: 0,
  show_media: 0,
  show_media_replies: 0,
  feature_policy: 0,
  followers_count: 0,
  following_count: 0,
  statuses_count: 0,
  created_at: POINT_BYTES * MOVED_CREATED_AT_LIMIT,
  available: 0,
  last_status_at: POINT_BYTES * MOVED_LAST_STATUS_AT_LIMIT,
  hide_collections: 0,
  emojis: ACCOUNT_EMOJIS_BYTES,
  emoji_cache: EMOJI_CACHE_BYTES,
  media_rejected: 0,
};

export const MOVED_ACCOUNT_COLUMNS = fixedColumns(MOVED_COLUMN_MAP, MOVED_ACCOUNT_CAPS);

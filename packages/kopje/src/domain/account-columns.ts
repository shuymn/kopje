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

// ProcessAccountService#property_values (RES-2, HTML-1, HTML-3). Mastodon keeps 50 fields (MAX_PROFILE_FIELDS) and
// 2,047 characters of each (Account::Field::MAX_CHARACTERS_COMPAT).
export const MAX_REMOTE_FIELDS = REMOTE_FIELD_INDEXES;
export const FIELD_NAME_LIMIT = 255;
export const FIELD_VALUE_RAW_LIMIT = 4096;
// An answer of many accounts stays within ANSWER_BYTES in all.
export const REMOTE_FIELDS_BYTES = 32 * 1024;

// Cut in SQL so the stored actor document (up to 2 MiB) never reaches the isolate; in bytes because escaping inflates
// characters up to six times. SQLite counts code points where JavaScript counts code units, so remoteFields cuts again.
// `src` only where Mastodon 4.7.7's property_values reads the field (type exactly the text 'PropertyValue').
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

// RES-2. Maxima: docs/threat-model.md, "Maxima of presented units".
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
  media_rejected: fixedNumeric(presentedMediaRejectedSql("a")),
} as const satisfies ColumnMap;

// RES-7.
export const LOCAL_ROW_JOIN = `LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id`;

// Its bytes are judged first, from the record header, so a longer imported value is never loaded (RES-3).
export function storedTimeSql(column: string): string {
  return `CASE WHEN octet_length(${column}) = 24 THEN ${isoTimeSql(column)} END`;
}

// Mastodon's serializers present created_at.midnight.
function createdDaySql(column: string): string {
  return `substr(${storedTimeSql(column)}, 1, 10)`;
}

// REST::AccountSerializer#created_at.
function createdAtSql(column: string): string {
  return `COALESCE(${createdDaySql(column)} || 'T00:00:00.000Z', ${column})`;
}

function lastStatusAtSql(a: string): string {
  return `(SELECT substr(${statusPublishedSql("s")}, 1, 10) FROM statuses s
		WHERE s.account_id = ${a}.id AND s.visibility IN ${REACHES_FOLLOWERS_SQL} ORDER BY s.id DESC LIMIT 1)`;
}

// Account#moved (docs/mastodon-deviations.md, "Accounts"), RES-3. Cut in SQL by raw UTF-8 bytes first: an imported
// value may be malformed UTF-8, which SQLite's substr counts as fewer characters.
export const MOVED_DISPLAY_NAME_LIMIT = 100;
export const MOVED_URL_LIMIT = 512;
export const MOVED_EMOJIS_BYTES = 2048;
export const MOVED_CREATED_AT_LIMIT = 24;
export const MOVED_LAST_STATUS_AT_LIMIT = 10;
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
  media_rejected: presentedMediaRejectedSql("m"),
} as const satisfies ColumnMap;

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

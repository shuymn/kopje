import { STATUS_URI_LIMIT } from "../platform/identity-bounds";
import {
  blurhashPastBoundSql,
  cutSql,
  mediaDescriptionSql,
  mediaMetaSql,
  mediaUrlSql,
} from "../platform/stored-bounds";

// RES-2 read projections of status columns (test-node/bounded-columns.test.ts); stored bounds: STORED_COLUMNS in
// platform/stored-bounds.ts; maxima: docs/threat-model.md RES-3. Imports only leaves, so modules that build SQL at load
// can use it whatever the order.

export {
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MAX_REMOTE_OPTION_LENGTH,
  MAX_REMOTE_OPTIONS,
  MEDIA_URL_JSON_BYTES,
  MEDIA_URL_LIMIT,
  pollOptionsSql,
} from "../platform/stored-bounds";

// Mastodon's Status::MEDIA_ATTACHMENTS_LIMIT.
export const MAX_STATUS_MEDIA = 4;
// Each tag at most MAX_TAG_LENGTH code units as stored and code points as read (and 1 KiB).
export const MAX_STATUS_TAGS = 100;
// Presented tags, first by name. Mastodon presents every tag; the cap keeps one status within its share of an answer,
// far above what a post carries (a 500-character post names at most about 250). The content's HTML keeps every link.
export const MAX_PRESENTED_TAGS = 70;
export const MAX_TAG_LENGTH = 256;
export const TAG_NAME_BYTES = 1024;
// status_mentions rows of one remote status, and mentions one status presents.
export const MAX_STATUS_MENTION_ROWS = 200;
// Each entry at most what its projection lets through at the worst escaping (test/status-bounds.test.ts derives it from
// the caps). Past it, the snapshot reads as no media.
export const EDIT_MEDIA_BYTES = MAX_STATUS_MEDIA * 77 * 1024;

// '' past STATUS_URI_LIMIT: an identity is never cut into another status's (as actorUriSql). Only a converted row can
// hold a longer one, and the cutover refuses it (docs/cutover.md).
export function statusUriSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${STATUS_URI_LIMIT} THEN ${column} ELSE '' END`;
}

// NULL past MAX_TAG_LENGTH code points or TAG_NAME_BYTES, so the tag is not presented: a cut name would name another
// tag.
export function tagNameSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${TAG_NAME_BYTES} AND length(${column}) <= ${MAX_TAG_LENGTH}
	THEN ${column} END`;
}

// An edit's media snapshot: its first MAX_STATUS_MEDIA entries, each rebuilt with a stored attachment's column bounds
// (the id and type cut at SNAPSHOT_KEY_LIMIT); a non-object entry is left out; '[]' past EDIT_MEDIA_BYTES. Bounds are
// of bytes, so the history presenter judges each decoded URL and blurhash again (statuses.ts snapshotMedia).
// `proxy_id`: 1 when the raw id, before its cut, can name a /media_proxy path segment of a withheld attachment
// (status-presenter.ts withheldMedia): 1 to SNAPSHOT_KEY_LIMIT bytes, no NUL (so GLOB sees the whole text), only
// [0-9A-Za-z_-].
export const SNAPSHOT_KEY_LIMIT = 32;
export function editMediaSql(column: string): string {
  const text = (key: string) => `(CASE WHEN json_type(value, '$.${key}') = 'text' THEN value ->> '$.${key}' END)`;
  const raw = "(value ->> '$.id')";
  const proxyId = `CASE WHEN json_type(value, '$.id') = 'text'
			AND length(CAST(${raw} AS BLOB)) BETWEEN 1 AND ${SNAPSHOT_KEY_LIMIT}
			AND instr(CAST(${raw} AS BLOB), x'00') = 0 AND ${raw} NOT GLOB '*[^0-9A-Za-z_-]*' THEN 1 ELSE 0 END`;
  const meta = `(CASE WHEN json_type(value, '$.meta') = 'object' THEN value -> '$.meta' END)`;
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${EDIT_MEDIA_BYTES} THEN
		(SELECT json_group_array(json_object('id', ${cutSql(text("id"), SNAPSHOT_KEY_LIMIT)},
			'type', ${cutSql(text("type"), SNAPSHOT_KEY_LIMIT)}, 'url', ${mediaUrlSql(text("url"))},
			'preview_url', ${mediaUrlSql(text("preview_url"))}, 'remote_url', ${mediaUrlSql(text("remote_url"))},
			'preview_remote_url', ${mediaUrlSql(text("preview_remote_url"))}, 'text_url', NULL,
			'meta', json(${mediaMetaSql(meta)}), 'description', ${mediaDescriptionSql(text("description"))},
			'blurhash', CASE WHEN (${blurhashPastBoundSql(text("blurhash"))}) = 0 THEN ${text("blurhash")} END,
			'proxy_id', ${proxyId}) ORDER BY key)
		FROM json_each(${column}) WHERE key < ${MAX_STATUS_MEDIA} AND type = 'object') ELSE '[]' END`;
}

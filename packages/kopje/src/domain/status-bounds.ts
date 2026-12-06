import { STATUS_URI_LIMIT } from "../platform/identity-bounds";
import {
  blurhashPastBoundSql,
  cutSql,
  mediaDescriptionSql,
  mediaMetaSql,
  mediaUrlSql,
} from "../platform/stored-bounds";

// RES-2 read projections of status columns; maxima: docs/threat-model.md RES-3. Imports only leaves, so modules that
// build SQL at load can use it whatever the order.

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
export const MAX_STATUS_TAGS = 100;
// Mastodon presents every tag; the cap keeps one status within its share of an answer. The content's HTML keeps every
// link.
export const MAX_PRESENTED_TAGS = 70;
export const MAX_TAG_LENGTH = 256;
export const TAG_NAME_BYTES = 1024;
export const MAX_STATUS_MENTION_ROWS = 200;
export const EDIT_MEDIA_BYTES = MAX_STATUS_MEDIA * 77 * 1024;

// '' past STATUS_URI_LIMIT: an identity is never cut into another status's.
export function statusUriSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${STATUS_URI_LIMIT} THEN ${column} ELSE '' END`;
}

// NULL past its bounds: a cut name would name another tag.
export function tagNameSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${TAG_NAME_BYTES} AND length(${column}) <= ${MAX_TAG_LENGTH}
	THEN ${column} END`;
}

// Bounds are of bytes, so the history presenter judges each decoded URL and blurhash again. `proxy_id` is 1 only for an
// id that can name a /media_proxy path segment (no NUL, so GLOB sees the whole text).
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

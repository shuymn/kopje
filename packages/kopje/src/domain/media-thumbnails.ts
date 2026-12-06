import { BACKUP_RETRY_MS } from "../platform/backup-state";
import { PITR_WINDOW_MS } from "../platform/restore-marker";

// Custom thumbnails of video and audio uploads: an ordinary image upload linked to its parent by thumbnail_of, never
// the owner's media (MEDIA-1). A retired child keeps its original THUMBNAIL_KEEP_MS, so a point-in-time restore that
// names it as current finds it.

const DAY = 24 * 60 * 60 * 1000;

// So any restore that brings it back as current lands at least a day before it is swept.
export const THUMBNAIL_KEEP_MS = PITR_WINDOW_MS + DAY;

export const BACKUP_HOLD_RECHECK_MS = BACKUP_RETRY_MS;

export function thumbnailChildSql(c: string, p: string): string {
  return `${c}.account_id = ${p}.account_id AND ${c}.type = 'image' AND ${c}.processed = 1 AND ${c}.url <> ''
			AND ${c}.content_type IS NOT NULL AND ${thumbnailParentSql(p)}`;
}

function thumbnailParentSql(m: string): string {
  return `${m}.file_token IS NOT NULL AND ${m}.type IN ('video', 'audio')`;
}

export function thumbnailOfSql(m: string, column: "preview_url" | "meta" | "blurhash" | "content_type"): string {
  const t = `${m}_th`;
  return `CASE WHEN ${thumbnailParentSql(m)} THEN (SELECT ${t}.${column}
			FROM media_attachments ${t} INDEXED BY media_attachments_thumbnail
			WHERE ${t}.thumbnail_of = ${m}.id AND ${t}.gc_at IS NULL AND ${thumbnailChildSql(t, m)}) END`;
}

const DOOMED = "'1970-01-01T00:00:00.000Z'";
const REFUSED = "media_attachments: an invalid thumbnail link";

function linkShapeRefusedSql(row: string): string {
  const of = `${row}.thumbnail_of`;
  return `${of} IS NOT NULL AND CASE WHEN typeof(${of}) <> 'text' THEN 1
	WHEN length(CAST(${of} AS BLOB)) <> 18 THEN 1
	WHEN instr(CAST(${of} AS BLOB), x'00') > 0 THEN 1
	WHEN ${of} GLOB '*[^0-9]*' THEN 1
	WHEN ${of} = ${row}.id THEN 1
	WHEN ${row}.type IS NOT 'image' THEN 1
	WHEN ${row}.file_token IS NULL THEN 1
	WHEN ${row}.status_id IS NOT NULL OR ${row}.scheduled_status_id IS NOT NULL THEN 1
	WHEN ${row}.gc_at IS NULL AND (${row}.processed IS NOT 1 OR ${row}.url = '') THEN 1`;
}

function parentRefusedSql(row: string): string {
  return `WHEN ${row}.gc_at IS NULL AND NOT EXISTS (SELECT 1 FROM media_attachments p WHERE p.id = ${row}.thumbnail_of
		AND p.account_id = ${row}.account_id AND ${thumbnailParentSql("p")}) THEN 1`;
}

const LINK_COLUMNS =
  "id, account_id, thumbnail_of, type, file_token, processed, url, status_id, scheduled_status_id, gc_at";

// The insert guard holds the shape only, so an import may insert a child before its parent.
export const THUMBNAIL_TRIGGERS: readonly string[] = [
  `CREATE TRIGGER media_attachments_thumbnail_insert BEFORE INSERT ON media_attachments
WHEN ${linkShapeRefusedSql("NEW")}
	ELSE 0 END
BEGIN
  SELECT RAISE(ABORT, '${REFUSED}');
END;`,
  `CREATE TRIGGER media_attachments_thumbnail_update BEFORE UPDATE OF ${LINK_COLUMNS} ON media_attachments
WHEN ${linkShapeRefusedSql("NEW")}
	${parentRefusedSql("NEW")}
	ELSE 0 END
BEGIN
  SELECT RAISE(ABORT, '${REFUSED}');
END;`,
  `CREATE TRIGGER media_attachments_thumbnail_delete AFTER DELETE ON media_attachments
BEGIN
  UPDATE media_attachments SET gc_at = ${DOOMED}, url = '' WHERE thumbnail_of = OLD.id AND gc_at IS NULL;
END;`,
];

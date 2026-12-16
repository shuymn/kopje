import type { MediaPatch, MediaRow, NewMedia, RemoteMedia } from "../core/model";
import { all, insert, one, update } from "./sql";

// The media_attachments table. An upload belongs to its account until a status takes it; a status shows its
// attachments in `position` order.

export function mediaRow(sql: SqlStorage, id: string): MediaRow | null {
  return one<MediaRow>(sql, "SELECT * FROM media_attachments WHERE id = ?", id);
}

export function mediaOf(sql: SqlStorage, statusId: string): MediaRow[] {
  return all<MediaRow>(sql, "SELECT * FROM media_attachments WHERE status_id = ? ORDER BY position ASC", statusId);
}

export function createMedia(sql: SqlStorage, nextId: () => string, media: NewMedia): MediaRow {
  const row: MediaRow = {
    ...media,
    id: nextId(),
    status_id: null,
    position: 0,
    remote_url: null,
    preview_remote_url: null,
    state: "ready",
    created_at: Date.now(),
  };
  insert(sql, "media_attachments", row);
  return row;
}

// null for an attachment that is not the account's own upload.
export function updateMedia(sql: SqlStorage, id: string, accountId: string, patch: MediaPatch): MediaRow | null {
  const row = mediaRow(sql, id);
  if (row === null || row.account_id !== accountId || row.storage_key === null) {
    return null;
  }
  if (Object.keys(patch).length > 0) {
    update(sql, "media_attachments", patch, "id = ?", id);
  }
  return mediaRow(sql, id);
}

const RESERVED = "SELECT s.id FROM scheduled_statuses s, json_each(s.media_ids_json) m WHERE m.value = ?";

// Whether each id names an upload of the account that is free, or already on `statusId`, and none is named twice.
// An upload a scheduled status keeps for itself is not free.
export function canAttach(
  sql: SqlStorage,
  accountId: string,
  ids: readonly string[],
  statusId: string | null,
): boolean {
  const usable = (row: MediaRow | null) =>
    row !== null &&
    row.account_id === accountId &&
    row.storage_key !== null &&
    (row.status_id === null || row.status_id === statusId) &&
    one(sql, RESERVED, row.id) === null;
  return new Set(ids).size === ids.length && ids.every((id) => usable(mediaRow(sql, id)));
}

// Puts the uploads on the status in the order given. One it showed before and no longer does goes back to its
// account, so the versions that show it still can.
export function attachMedia(sql: SqlStorage, statusId: string, ids: readonly string[]): void {
  sql.exec("UPDATE media_attachments SET status_id = NULL, position = 0 WHERE status_id = ?", statusId);
  ids.forEach((id, position) => update(sql, "media_attachments", { status_id: statusId, position }, "id = ?", id));
}

// A remote note's attachments as its latest version lists them.
export function replaceRemoteMedia(
  sql: SqlStorage,
  nextId: () => string,
  status: { id: string; account_id: string },
  media: readonly RemoteMedia[],
): void {
  sql.exec("DELETE FROM media_attachments WHERE status_id = ?", status.id);
  media.forEach((item, position) =>
    insert(sql, "media_attachments", {
      ...item,
      id: nextId(),
      account_id: status.account_id,
      status_id: status.id,
      position,
      created_at: Date.now(),
    }),
  );
}

// An edits_json entry (core/stored.ts statusVersion) with the attachments the status has now.
export function versionWithMedia(sql: SqlStorage, version: string, statusId: string): string {
  return JSON.stringify({ ...(JSON.parse(version) as object), media_attachments: mediaOf(sql, statusId) });
}

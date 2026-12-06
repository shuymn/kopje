import type { Db } from "../db/sql";
import { railsBlank } from "../platform/rails-blank";
import { sqliteLength } from "../platform/stored-bounds";
import { userReadOperation, userWriteOperation } from "./auth";

// Timeline markers (Mastodon's Marker, Api::V1::MarkersController). last_read_id is kept as sent and never checked to
// name anything, as in Mastodon; no status is shown, so no visibility rule applies.
//
// Mastodon locks optimistically (lock_version) and answers 409 on a conflict. The Store runs one write at a time, so a
// write always sees the latest version and never conflicts: of two concurrent updates, the later wins, each counted in
// the version.

// In the order an update answers them.
export const MARKER_TIMELINES = ["home", "notifications"] as const;

export type MarkerTimeline = (typeof MARKER_TIMELINES)[number];

// Mastodon's bigint bounds last_read_id; Kopje keeps the string as sent, up to this many characters (RES-1).
export const MAX_LAST_READ_ID = 255;

// REST::MarkerSerializer.
type Marker = { last_read_id: string; version: number; updated_at: string };

export type Markers = Partial<Record<MarkerTimeline, Marker>>;

type MarkerRow = Marker & { timeline: MarkerTimeline };

function markersOf(db: Db, accountId: string, timelines: readonly MarkerTimeline[]): Markers {
  const rows = db.all<MarkerRow>(
    "SELECT timeline, last_read_id, version, updated_at FROM markers WHERE account_id = ?",
    accountId,
  );
  const markers: Markers = {};
  for (const timeline of timelines) {
    const row = rows.find((r) => r.timeline === timeline);
    if (row !== undefined) {
      markers[timeline] = { last_read_id: row.last_read_id, version: row.version, updated_at: row.updated_at };
    }
  }
  return markers;
}

// A timeline without a marker is left out.
export const getMarkers = userReadOperation<{ timelines: MarkerTimeline[] }, Markers>((db, input, { accountId }) =>
  markersOf(db, accountId, input.timelines),
);

export type MarkerUpdate = { timeline: MarkerTimeline; lastReadId: string | undefined };

export type SaveMarkersResult = { status: "ok"; markers: Markers } | { status: "invalid"; errors: string[] };

// Rails' presence message, plus Kopje's bounds: the length, and no U+0000 at the start, which the column's length CHECK
// reads as empty (Mastodon reads it as bigint 0).
function lastReadIdErrors(lastReadId: string): string[] {
  if (railsBlank(lastReadId)) {
    return ["Last read can't be blank"];
  }
  if ([...lastReadId].length > MAX_LAST_READ_ID) {
    return [`Last read is too long (maximum is ${MAX_LAST_READ_ID} characters)`];
  }
  if (sqliteLength(lastReadId) === 0) {
    return ["Last read can't start with a NUL character"];
  }
  return [];
}

// POST /api/v1/markers, in Marker::TIMELINES order: find_or_create_by (a new marker reads "0" at version 0), then the
// value sent, if any. A changed value counts a version and sets updated_at; the same value changes nothing (update!
// saves no unchanged record). The first invalid value refuses the whole request and nothing changes
// (Marker.transaction).
export const saveMarkers = userWriteOperation<{ updates: MarkerUpdate[] }, SaveMarkersResult>(
  (db, { updates }, { accountId, now }) => {
    for (const { lastReadId } of updates) {
      const errors = lastReadId === undefined ? [] : lastReadIdErrors(lastReadId);
      if (errors.length > 0) {
        return { status: "invalid", errors };
      }
    }
    const at = new Date(now).toISOString();
    for (const { timeline, lastReadId } of updates) {
      db.run(
        `INSERT INTO markers (account_id, timeline, last_read_id, version, updated_at) VALUES (?, ?, '0', 0, ?)
				ON CONFLICT (account_id, timeline) DO NOTHING`,
        accountId,
        timeline,
        at,
      );
      if (lastReadId !== undefined) {
        db.run(
          `UPDATE markers SET last_read_id = ?3, version = version + 1, updated_at = ?4
					WHERE account_id = ?1 AND timeline = ?2 AND last_read_id <> ?3`,
          accountId,
          timeline,
          lastReadId,
          at,
        );
      }
    }
    return {
      status: "ok",
      markers: markersOf(
        db,
        accountId,
        updates.map((u) => u.timeline),
      ),
    };
  },
);

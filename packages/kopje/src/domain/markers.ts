import type { Db } from "../db/sql";
import { railsBlank } from "../platform/rails-blank";
import { sqliteLength } from "../platform/stored-bounds";
import { userReadOperation, userWriteOperation } from "./auth";

// Timeline markers (Mastodon's Marker). last_read_id is never checked to name anything, as in Mastodon. Mastodon locks
// optimistically and answers 409; the Store runs one write at a time, so the later of two updates wins.

export const MARKER_TIMELINES = ["home", "notifications"] as const;

export type MarkerTimeline = (typeof MARKER_TIMELINES)[number];

// Mastodon's bigint bounds last_read_id; Kopje keeps the string as sent (RES-1).
export const MAX_LAST_READ_ID = 255;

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

export const getMarkers = userReadOperation<{ timelines: MarkerTimeline[] }, Markers>((db, input, { accountId }) =>
  markersOf(db, accountId, input.timelines),
);

export type MarkerUpdate = { timeline: MarkerTimeline; lastReadId: string | undefined };

export type SaveMarkersResult = { status: "ok"; markers: Markers } | { status: "invalid"; errors: string[] };

// A U+0000 at the start is refused: the column's length CHECK reads it as empty, where Mastodon reads bigint 0.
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

// Marker.transaction: the first invalid value refuses the whole request; update! saves no unchanged record.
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

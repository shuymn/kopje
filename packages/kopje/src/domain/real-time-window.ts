import { STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";

// Mastodon's Status#within_realtime_window? (status.rb:188, :218-220, v4.7.5). A delivered Create always fans out
// (processing_worker.rb:16 override_timestamps); a fetched one only within the window (create.rb:92).
const REAL_TIME_WINDOW = "-6 hours";

export function withinRealTimeWindow(db: Db, statusId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses INDEXED BY ${STATUSES_ID_INDEX}
			WHERE id = ? AND published_at >= strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '${REAL_TIME_WINDOW}')`,
      statusId,
    ) !== undefined
  );
}

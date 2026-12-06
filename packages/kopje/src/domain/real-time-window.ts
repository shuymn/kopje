import { STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";

// Mastodon's real-time window (Status#within_realtime_window?, status.rb:188, :218-220 in v4.7.5): a status published
// at most six hours before it arrived is live. A delivered Create always fans out (processing_worker.rb:16
// override_timestamps); a fetched one only within the window (create.rb:92).
//
// published_at is the parsed `published`, or the arrival when missing, unreadable or in the future (remoteTime, as
// status_parser.rb:80-85); created_at is the arrival.
const REAL_TIME_WINDOW = "-6 hours";

// False for a status that is not stored.
export function withinRealTimeWindow(db: Db, statusId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses INDEXED BY ${STATUSES_ID_INDEX}
			WHERE id = ? AND published_at >= strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '${REAL_TIME_WINDOW}')`,
      statusId,
    ) !== undefined
  );
}

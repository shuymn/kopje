import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";

// Kept apart so that streaming.ts and the modules it presents do not import each other.

// Past it the fan-out stalled, and REST is authoritative.
export const JOURNAL_SPAN = 4096;

// Who is sent it is judged at send time (R33).
export const EDIT_LISTENED_SQL = `(
    EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key IN ('user', 'user:notification'))
    OR EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key > 'list:' AND stream_key < 'list;')
    OR (s.visibility = 'public' AND s.reblog_of_id IS NULL
      AND (EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key >= 'public' AND stream_key < 'public;')
        OR EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key > 'hashtag:' AND stream_key < 'hashtag;'))))`;

// Sent to home, lists and feeds, not to an account only a held mention shows the status to, as Mastodon's
// `skip_notifications` (fan_out_on_write_service.rb:31-35, :76-83, v4.7.5).
export const QUIET_EDIT_SUBJECT = "quiet:";

// For a write that changes what listeners see but no column a trigger watches (VIS-26).
export function journalStatusUpdate(db: Db, statusId: string, now: number, { mentions }: { mentions: boolean }): void {
  if (journalFull(db, "edit")) {
    return;
  }
  db.run(
    `INSERT INTO stream_events (kind, subject, created_at)
		SELECT 'edit', ?3 || s.id, ?2 FROM statuses s WHERE s.id = ?1 AND ${EDIT_LISTENED_SQL}`,
    statusId,
    iso(now),
    mentions ? "" : QUIET_EDIT_SUBJECT,
  );
}

// DATA-6.
export function journalHead(db: Db): string {
  return db.first<{ head: string }>("SELECT CAST(coalesce((SELECT max(id) FROM stream_events), 0) AS TEXT) AS head")!
    .head;
}

// The newest row is never pruned and ids are never given twice, so a row past `head` is this transaction's.
export function quietJournaledEdit(db: Db, head: string, statusId: string): void {
  db.run(
    `UPDATE stream_events SET subject = ?3 || subject
		WHERE id = (SELECT max(id) FROM stream_events) AND id > CAST(?1 AS INTEGER) AND kind = 'edit' AND subject = ?2`,
    head,
    statusId,
    QUIET_EDIT_SUBJECT,
  );
}

// Nothing is coalesced: the hub sends an event only to sockets opened before it, so each write needs its own.
export function streamAnnouncement(
  db: Db,
  kind: "announcement" | "announcement_reaction",
  subject: string,
  now: string,
): void {
  if (db.first("SELECT 1 AS x FROM stream_subscriptions WHERE stream_key = 'user'") === undefined) {
    return;
  }
  if (journalFull(db, kind)) {
    return;
  }
  db.run("INSERT INTO stream_events (kind, subject, created_at) VALUES (?, ?, ?)", kind, subject, now);
}

export function journalFull(db: Db, kind: string): boolean {
  const span = db.first<{ span: number }>(
    "SELECT coalesce((SELECT max(id) FROM stream_events) - (SELECT min(id) FROM stream_events), 0) AS span",
  );
  if ((span?.span ?? 0) < JOURNAL_SPAN) {
    return false;
  }
  console.warn({ event: "kopje.stream.journal-full", kind });
  return true;
}

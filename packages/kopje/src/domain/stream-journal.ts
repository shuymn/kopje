import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";

// Kept apart so that streaming.ts and the modules it presents (announcements.ts, statuses.ts) do not import each other.

// The journal stops recording once it spans this many ids: the fan-out stalled, and REST is authoritative.
export const JOURNAL_SPAN = 4096;

// Whether some listener could be sent `status.update` of `s`: `user` or `user:notification`, a list, or, for a public
// non-boost, a `public*` or `hashtag*` stream. Who is sent it is judged at send time (R33). Must equal
// stream_status_edited's listener condition (test/streaming/status-update-journal.test.ts) and stream_quote_state's
// text (test/migrations.test.ts).
export const EDIT_LISTENED_SQL = `(
    EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key IN ('user', 'user:notification'))
    OR EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key > 'list:' AND stream_key < 'list;')
    OR (s.visibility = 'public' AND s.reblog_of_id IS NULL
      AND (EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key >= 'public' AND stream_key < 'public;')
        OR EXISTS (SELECT 1 FROM stream_subscriptions WHERE stream_key > 'hashtag:' AND stream_key < 'hashtag;'))))`;

// An `edit` row sent without its mention reference: this prefix, then the 18-digit status id, so no other subject
// starts with it. streaming.ts sends it as `status.update` to home, lists and feeds, not to an account only a held
// mention shows the status to, as Mastodon's `skip_notifications` (fan_out_on_write_service.rb:31-35, :76-83 in
// v4.7.5).
export const QUIET_EDIT_SUBJECT = "quiet:";

// For a write that changes what listeners see but no column a trigger watches (a local status's quote policy, VIS-26).
// Without `mentions`, a quiet edit. Bounded as the triggers: at most one row a call.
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

// As text (DATA-6), "0" when empty: read before a write whose trigger may journal an `edit` row that quietJournaledEdit
// then makes quiet.
export function journalHead(db: Db): string {
  return db.first<{ head: string }>("SELECT CAST(coalesce((SELECT max(id) FROM stream_events), 0) AS TEXT) AS head")!
    .head;
}

// For a state move Mastodon broadcasts with skip_notifications: the newest row, if past `head` (read in this
// transaction before the write), that status's and an `edit`. Ids are never given twice (the newest row is never
// pruned), so a row past `head` is this transaction's; when the trigger journaled nothing, nothing changes.
export function quietJournaledEdit(db: Db, head: string, statusId: string): void {
  db.run(
    `UPDATE stream_events SET subject = ?3 || subject
		WHERE id = (SELECT max(id) FROM stream_events) AND id > CAST(?1 AS INTEGER) AND kind = 'edit' AND subject = ?2`,
    head,
    statusId,
    QUIET_EDIT_SUBJECT,
  );
}

// One `announcement` (subject: id) or `announcement_reaction` (subject: ["<id>","<name>"]) event per write, while some
// account listens on `user` (scope checked at send) and the journal is not full. Nothing is coalesced: the hub sends an
// event only to sockets opened before it, so each write needs its own. Writes are admin- and user-rate.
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

// Logs the refused event's `kind`.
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

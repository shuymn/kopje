import type { Db } from "../db/sql";
import { storedWarningStatusIds, warningStatusIdsOf } from "../platform/stored-bounds";
import type { Account } from "./accounts";
import type { Admin } from "./auth";
import { logAction } from "./moderation-log";

// Mastodon's AccountWarning (the strike Admin::AccountAction#process_strike! writes). This module alone reads or writes
// account_warnings; shownSql (audience.ts) checks that a moderation_warning names a warning of its recipient.
//
// R42 (VIS-31): a warning is read only through its target's own moderation_warning notification, and presented only
// when the warning's target and the notification's sender are that recipient, so a restored notification linked to
// another account's warning shows nothing. status_ids are copied from the named report (which may name statuses the
// target cannot see, as in Mastodon); the text is plain text, never rendered as HTML.
//
// A warning is kept only where Mastodon notifies it (account_action.rb process_notification!, warnable?): type none, a
// local target, send_email_notification set, judged in the action's transaction (docs/mastodon-deviations.md, "Admin
// account actions").

// appeal is always null: Kopje has no disputes.
export type AccountWarning = {
  id: string;
  action: string;
  text: string;
  status_ids: string[] | null;
  created_at: string;
  target_account: Account;
  appeal: null;
};

// Logged as `create AccountWarning` (Kopje logs every admin write). `reportStatusIds` is copied when
// storedWarningStatusIds accepts it, else null (a restored report's elements are not bound). `text` is already within
// WARNING_TEXT_BYTES.
export function writeAccountWarning(
  db: Db,
  admin: Admin,
  targetId: string,
  text: string,
  reportStatusIds: string | null,
): string {
  const { id } = db.first<{ id: string }>(
    `INSERT INTO account_warnings (target_account_id, action, text, status_ids, created_at)
		VALUES (?, 'none', ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
    targetId,
    text,
    storedWarningStatusIds(reportStatusIds),
    new Date(admin.now).toISOString(),
  )!;
  logAction(db, admin, "create", { type: "AccountWarning", id }, { account_id: targetId }, admin.now);
  return id;
}

type WarningRow = { id: string; action: string; text: string; status_ids: string | null; created_at: string };

// Undefined when missing or another account's. status_ids the bound would refuse are shown as null rather than thrown
// on.
export function presentAccountWarning(db: Db, id: string, recipient: Account): AccountWarning | undefined {
  const row = db.first<WarningRow>(
    `SELECT CAST(id AS TEXT) AS id, action, text, status_ids, created_at FROM account_warnings
		WHERE id = CAST(?1 AS INTEGER) AND target_account_id = ?2`,
    id,
    recipient.id,
  );
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    action: row.action,
    text: row.text,
    status_ids: warningStatusIdsOf(row.status_ids),
    created_at: row.created_at,
    target_account: recipient,
    appeal: null,
  };
}

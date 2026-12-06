import type { Db } from "../db/sql";
import { storedWarningStatusIds, warningStatusIdsOf } from "../platform/stored-bounds";
import type { Account } from "./accounts";
import type { Admin } from "./auth";
import { logAction } from "./moderation-log";

// Mastodon's AccountWarning, read and written only here. R42 (VIS-31). A warning is kept only where Mastodon notifies
// it (account_action.rb process_notification!, warnable?; docs/mastodon-deviations.md, "Admin account actions").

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

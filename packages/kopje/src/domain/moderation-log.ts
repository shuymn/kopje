import type { Db } from "../db/sql";
import type { ImportAuthority } from "../platform/store-admin";
import type { Admin } from "./auth";
import { readOperation } from "./operation";

// The moderation log (VIS-29): one row per admin write, in the write's transaction. OAuth admin writes name its account
// and client (as Admin::ActionLog); Access admin operations name the Access identity. Targets are type and id without
// foreign keys, so a row outlives what it names.
//
// Each insert deletes at most MODERATION_LOG_PRUNE rows below the newest MODERATION_LOG_KEEP, oldest first: bounded
// work per insert, and the log never grows past the window (one row in, up to ten out). Read only through the
// Access-gated GET /admin/moderation-log.

export const MODERATION_LOG_KEEP = 10_000;
export const MODERATION_LOG_PRUNE = 10;

// Checked by the operation (accessAdminRefusal).
export type ModerationActor = Admin | Extract<ImportAuthority, { kind: "access" }>;

export type ModerationTarget = {
  type:
    | "Report"
    | "Account"
    | "AccountInvitation"
    | "AccountWarning"
    | "DomainBlock"
    | "Setting"
    | "CustomEmoji"
    | "Announcement"
    | "Tag"
    | "Status"
    | "PreviewCard"
    | "PreviewCardProvider";
  id: string;
};

// The id is decimal TEXT (DATA-6), never given twice, so it orders the writes (the report fence, reports.ts
// resolveSuspensionReports).
export function logAction(
  db: Db,
  actor: ModerationActor,
  action: string,
  target: ModerationTarget,
  detail: Record<string, unknown>,
  now: number,
): string {
  const oauth = "accountId" in actor;
  const id = db.first<{ id: string }>(
    `INSERT INTO admin_actions (actor, account_id, client_id, action, target_type, target_id, detail, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
    oauth ? "oauth" : "access",
    oauth ? actor.accountId : null,
    oauth ? actor.clientId : null,
    action,
    target.type,
    target.id,
    JSON.stringify(oauth ? detail : { ...detail, identity: actor.email ?? actor.commonName }),
    new Date(now).toISOString(),
  )!.id;
  db.run(
    `DELETE FROM admin_actions WHERE id IN
			(SELECT id FROM admin_actions WHERE id <= CAST(?1 AS INTEGER) - ?2 ORDER BY id LIMIT ${MODERATION_LOG_PRUNE})`,
    id,
    MODERATION_LOG_KEEP,
  );
  return id;
}

export type ModerationLogEntry = {
  id: string;
  actor: "oauth" | "access";
  account_id: string | null;
  client_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  detail: object;
  created_at: string;
};

const MODERATION_LOG_PAGE = 50;
const MAX_MODERATION_LOG_PAGE = 200;

export const moderationLog = readOperation<
  { before?: string; limit?: number },
  { entries: ModerationLogEntry[]; next: string | null }
>((db, { before, limit }) => {
  const size = Math.min(Math.max(limit ?? MODERATION_LOG_PAGE, 1), MAX_MODERATION_LOG_PAGE);
  const rows = db.all<Omit<ModerationLogEntry, "detail"> & { detail: string }>(
    `SELECT CAST(id AS TEXT) AS id, actor, account_id, client_id, action, target_type, target_id, detail, created_at
		FROM admin_actions WHERE id < coalesce(CAST(?1 AS INTEGER), 1e19) ORDER BY admin_actions.id DESC LIMIT ?2`,
    before ?? null,
    size,
  );
  return {
    entries: rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) as object })),
    next: rows.length === size ? (rows.at(-1)?.id ?? null) : null,
  };
});

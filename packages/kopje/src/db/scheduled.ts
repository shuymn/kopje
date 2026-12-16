import type { StatusRecord } from "../core/model";
import {
  MAX_SCHEDULED_STATUSES,
  type ScheduledAction,
  type ScheduledOutcome,
  type ScheduledParams,
  type ScheduledRecord,
  type ScheduledRefusal,
} from "../core/scheduled";
import { versionAt } from "../core/stored";
import { canAttach, mediaRow } from "./media";
import { tellOfEndedPolls } from "./polls";
import { all, insert, one, update } from "./sql";
import { createStatus, quoteTarget, visibleRow } from "./statuses";

// The scheduled_statuses table: statuses their authors wrote to be published later, each keeping its uploads for
// itself until then. The Cron's publication also tells of the polls that ended.

type Row = { id: string; scheduled_at: number; params_json: string };

type Create = ScheduledAction & { kind: "create" };

const paramsOf = (row: Row) => JSON.parse(row.params_json) as ScheduledParams;

function recordOf(sql: SqlStorage, row: Row): ScheduledRecord {
  const params = paramsOf(row);
  const media = params.status.mediaIds.flatMap((id) => mediaRow(sql, id) ?? []);
  return { ...params, id: row.id, scheduled_at: row.scheduled_at, media };
}

// The account's scheduled statuses, or the one of `id`, newest first.
function ownRows(sql: SqlStorage, accountId: string, id: string | null): Row[] {
  const named = id === null ? "" : "AND id = ?";
  const args = id === null ? [accountId] : [accountId, id];
  return all<Row>(sql, `SELECT * FROM scheduled_statuses WHERE account_id = ? ${named} ORDER BY id DESC`, ...args);
}

// A repeated Idempotency-Key answers with the scheduled status its first use made. "missing" when the status it
// would reply to is missing or not the author's to read.
function schedule(sql: SqlStorage, nextId: () => string, action: Create): ScheduledRecord | ScheduledRefusal {
  const { accountId, status, idempotency } = action;
  const repeated =
    idempotency === null
      ? null
      : one<Row>(
          sql,
          "SELECT * FROM scheduled_statuses WHERE account_id = ? AND json_extract(params_json, '$.idempotency') = ?",
          accountId,
          idempotency,
        );
  if (repeated !== null) {
    return recordOf(sql, repeated);
  }
  if (status.inReplyToId !== null && visibleRow(sql, status.inReplyToId, accountId) === null) {
    return "missing";
  }
  const quoted = quoteTarget(sql, status);
  if (typeof quoted === "string") {
    return quoted;
  }
  if (!canAttach(sql, accountId, status.mediaIds, null)) {
    return "media";
  }
  if (ownRows(sql, accountId, null).length >= MAX_SCHEDULED_STATUSES) {
    return "limit";
  }
  const row = { id: nextId(), scheduled_at: action.scheduledAt, params_json: JSON.stringify({ status, idempotency }) };
  insert(sql, "scheduled_statuses", {
    ...row,
    account_id: accountId,
    media_ids_json: JSON.stringify(status.mediaIds),
    created_at: Date.now(),
  });
  return recordOf(sql, row);
}

// Creates each status due at `now`, the earliest first, and answers those it made. A status whose parent or media
// went missing meanwhile is dropped.
function publishDue(sql: SqlStorage, nextId: () => string, now: number): StatusRecord[] {
  const due = all<Row>(sql, "DELETE FROM scheduled_statuses WHERE scheduled_at <= ? RETURNING *", now);
  return due
    .toSorted((a, b) => a.scheduled_at - b.scheduled_at)
    .flatMap((row) => {
      const { status } = paramsOf(row);
      const created = createStatus(sql, nextId, { ...status, at: now, version: versionAt(status.version, now) });
      return created === null || typeof created === "string" ? [] : [created];
    });
}

export function scheduledStatuses(
  sql: SqlStorage,
  nextId: () => string,
  action: ScheduledAction,
): ScheduledOutcome | ScheduledRefusal {
  if (action.kind === "publish") {
    tellOfEndedPolls(sql, nextId, action.now);
    return { scheduled: [], published: publishDue(sql, nextId, action.now) };
  }
  if (action.kind === "create") {
    const made = schedule(sql, nextId, action);
    return typeof made === "string" ? made : { scheduled: [made], published: [] };
  }
  const rows = ownRows(sql, action.accountId, action.id);
  if (action.kind === "read") {
    return { scheduled: rows.map((row) => recordOf(sql, row)), published: [] };
  }
  const [row] = rows;
  if (row === undefined) {
    return "missing";
  }
  if (action.kind === "delete") {
    sql.exec("DELETE FROM scheduled_statuses WHERE id = ?", row.id);
    return { scheduled: [], published: [] };
  }
  update(sql, "scheduled_statuses", { scheduled_at: action.scheduledAt }, "id = ?", row.id);
  return { scheduled: [recordOf(sql, { ...row, scheduled_at: action.scheduledAt })], published: [] };
}

import { ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { isoTimeSql } from "../platform/stored-bounds";
import { availableSql, DISTRIBUTABLE_SQL } from "./audience";

// Reads of the context refresh, apart from reply-walks.ts so that statusContext imports none of the walk's writers.
// Mastodon 4.7.5's FetchRepliesConcern and AsyncRefresh. Times are the Store's ms; a walk's queued_at, set at each
// start, is the pacing record (Mastodon's fetched_replies_at).

// FETCH_REPLIES_INITIAL_WAIT_MINUTES and FETCH_REPLIES_COOLDOWN_MINUTES.
export const REPLIES_INITIAL_WAIT_MS = 5 * 60 * 1000;
export const REPLIES_COOLDOWN_MS = 15 * 60 * 1000;
// AsyncRefresh::NEW_REFRESH_EXPIRATION and FINISHED_REFRESH_EXPIRATION; then the row goes (claimReplyWalk).
export const REFRESH_RUNNING_MS = 24 * 60 * 60 * 1000;
export const REFRESH_FINISHED_MS = 60 * 60 * 1000;
// Mastodon has no such cap (docs/mastodon-deviations.md, "Replies collections"): past it, a due read starts none.
export const MAX_RUNNING_REFRESHES = 16;

// Mastodon's AsyncRefresh#to_json; resultCount is the statuses the latest start created.
export type Refresh = { id: string; status: "running" | "finished"; resultCount: number };

type RefreshRow = { refresh_id: string; queued_at: number; finished_at: number | null; result_count: number };

const REFRESH_COLUMNS = "refresh_id, queued_at, finished_at, result_count";

// A walk past REFRESH_RUNNING_MS is deleted at its claim.
function running(row: RefreshRow, now: number): boolean {
  return row.finished_at === null && row.queued_at > now - REFRESH_RUNNING_MS;
}

function refreshRow(db: Db, statusId: string): RefreshRow | undefined {
  return db.first<RefreshRow>(
    `SELECT ${REFRESH_COLUMNS} FROM reply_walks WHERE status_id = ? AND kind = 0 AND refresh_id IS NOT NULL`,
    statusId,
  );
}

function shown(row: RefreshRow, now: number): Refresh {
  return { id: row.refresh_id, status: running(row, now) ? "running" : "finished", resultCount: row.result_count };
}

// Every context answer names it while running (add_async_refresh_header).
export function runningRefresh(db: Db, statusId: string, now: number): Refresh | null {
  const row = refreshRow(db, statusId);
  return row !== undefined && running(row, now) ? shown(row, now) : null;
}

// GET /api/v1_alpha/async_refreshes/:id: running, or finished less than REFRESH_FINISHED_MS ago; one key of
// reply_walks_refresh.
export function refreshById(db: Db, id: string, now: number): Refresh | null {
  const row = db.first<RefreshRow>(
    `SELECT ${REFRESH_COLUMNS} FROM reply_walks INDEXED BY reply_walks_refresh WHERE refresh_id = ? AND kind = 0`,
    id,
  );
  if (row === undefined) {
    return null;
  }
  const kept = running(row, now) || (row.finished_at !== null && row.finished_at > now - REFRESH_FINISHED_MS);
  return kept ? shown(row, now) : null;
}

// FetchRepliesConcern#should_fetch_replies?, less its times: the remote, public or unlisted original of an available
// author, not being withdrawn. `waited`: published at least REPLIES_INITIAL_WAIT_MS ago (a stored published_at is never
// in the future; a non-time reads as not). Two key reads.
export function walkRoot(db: Db, statusId: string, now: number): { uri: string; waited: boolean } | undefined {
  const row = db.first<{ uri: string; waited: number }>(
    `SELECT s.uri, COALESCE(${isoTimeSql("s.published_at")} <= ?2, 0) AS waited
		FROM statuses s INDEXED BY ${STATUSES_ID_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE s.id = ?1 AND s.reblog_of_id IS NULL AND s.withdrawn = 0 AND s.visibility IN ${DISTRIBUTABLE_SQL}
			AND a.domain IS NOT NULL AND ${availableSql("a.id")}`,
    statusId,
    iso(now - REPLIES_INITIAL_WAIT_MS),
  );
  return row === undefined ? undefined : { uri: row.uri, waited: row.waited === 1 };
}

// FetchRepliesConcern's cooldown on fetched_replies_at.
export function recentlyRefreshed(db: Db, statusId: string, now: number): boolean {
  const row = refreshRow(db, statusId);
  return row !== undefined && (running(row, now) || row.queued_at > now - REPLIES_COOLDOWN_MS);
}

// Read by reply_walks_due, at most that many. A walk past REFRESH_RUNNING_MS still counts until its claim deletes it.
export function refreshesFull(db: Db): boolean {
  const row = db.first<{ n: number }>(
    `SELECT count(*) AS n FROM (SELECT 1 FROM reply_walks INDEXED BY reply_walks_due
			WHERE kind = 0 AND due_at IS NOT NULL LIMIT ?)`,
    MAX_RUNNING_REFRESHES,
  );
  return (row?.n ?? 0) >= MAX_RUNNING_REFRESHES;
}

// Advisory: the start decides again in its own transaction.
export function refreshDue(db: Db, statusId: string, now: number): boolean {
  return walkRoot(db, statusId, now)?.waited === true && !recentlyRefreshed(db, statusId, now) && !refreshesFull(db);
}

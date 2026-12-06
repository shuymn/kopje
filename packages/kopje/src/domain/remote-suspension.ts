import { ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { followUri } from "./activities";
import {
  domainCoveredSql,
  domainMarkedSql,
  individuallySuspendedSql,
  SUSPEND_BLOCKS_SQL,
  suspendedSql,
} from "./audience";
import type { Admin } from "./auth";
import { severFollow } from "./blocks";
import { supersedeEarlier } from "./deliveries";
import { EXPANSION_STEP } from "./delivery-bounds";
import { FRESH_ATTEMPTS_SQL, JOB_BOOKKEEPING_ROWS, nextJob, REMOTE_MODERATION_JOBS, runJobItem } from "./job-attempts";
import { MODERATION_ROUND_ROWS, REPORT_ROUND } from "./moderation-bounds";
import { logAction } from "./moderation-log";
import { actionBound, reportBound, resolveSuspensionReports } from "./reports";
import { RowBudget } from "./row-budget";

// The instance suspension of remote accounts (R38, VIS-30): of one account (Mastodon's Admin::AccountAction suspend,
// SuspendAccountService#reject_remote_follows!, UnsuspendAccountService) and of the accounts a domain block covers
// (BlockDomainService with DeleteAccountService's severing). Jobs, rounds and bounds: docs/visibility.md, "Instance
// domain blocks". Each decision resets its job's row and each round reads the job's condition live, so a later
// decision ends or redirects the job. A severed follow's Reject goes to the follower's personal inbox alone, as
// Mastodon's reject_remote_follows! and DeleteAccountService send it to inbox_url.

export const SEVER_ROUND = 100;
export const SEVER_ROWS = 40 + 1 + 1 + 3 * EXPANSION_STEP;
export const CLEAR_ROUND = 500;
// MARK_WINDOW is set by measurement on the benchmark store (docs/visibility.md, "Instance domain blocks").
export const MARK_WINDOW = 2_000;
export const MARK_ACCOUNTS = 100;

type RemoteJob = {
  // DATA-6.
  id: string;
  kind: "account" | "domain";
  subject: string;
  mode: "account" | "domain";
  actor_account_id: string | null;
  // DATA-6.
  follow_bound: string;
  report_bound: string | null;
  // The report fence (VIS-29), read as TEXT (DATA-6).
  action_bound: string | null;
  phase: string;
  cursor: string;
};

const NEWEST_FOLLOW = "(SELECT coalesce(max(id), 0) FROM follows)";

// The job's generation: a job that failed or parked under the earlier decision runs the new one (RES-5).
function resetAccountJob(
  db: Db,
  accountId: string,
  job: {
    mode: "account" | "domain";
    phase: string;
    actor: string | null;
    reportBound: string | null;
    actionBound: string | null;
  },
): void {
  db.run(
    `INSERT INTO remote_moderation_jobs (kind, subject, mode, actor_account_id, follow_bound, report_bound,
			action_bound, phase, cursor)
		VALUES ('account', ?1, ?2, ?3, ${NEWEST_FOLLOW}, ?4, CAST(?5 AS INTEGER), ?6, '')
		ON CONFLICT (kind, subject) DO UPDATE SET mode = excluded.mode, actor_account_id = excluded.actor_account_id,
			follow_bound = excluded.follow_bound, report_bound = excluded.report_bound,
			action_bound = excluded.action_bound, phase = excluded.phase, cursor = excluded.cursor, ${FRESH_ATTEMPTS_SQL}`,
    accountId,
    job.mode,
    job.actor,
    job.reportBound,
    job.actionBound,
    job.phase,
  );
}

// Also when suspended already, as Mastodon's suspend! runs again. `by`'s suspend log row is the job's action bound
// (VIS-29).
export function suspendRemote(db: Db, accountId: string, by: Admin | null, now: number): string | null {
  const at = iso(now);
  const found = db.first(
    "UPDATE accounts SET suspended_at = ?, suspension_source = 'account' WHERE id = ? AND domain IS NOT NULL RETURNING id",
    at,
    accountId,
  );
  if (found === undefined) {
    return null;
  }
  const fence =
    by === null
      ? actionBound(db)
      : logAction(db, by, "suspend", { type: "Account", id: accountId }, { suspended_at: at }, by.now);
  resetAccountJob(db, accountId, {
    mode: "account",
    phase: "reports",
    actor: by?.accountId ?? null,
    reportBound: reportBound(db),
    actionBound: fence,
  });
  return at;
}

// What was severed stays severed; while a suspend block still covers it, the account stays suspended as a domain mark.
export function unsuspendRemote(db: Db, accountId: string): "lifted" | "converted" | null {
  const found = db.first<{ covered: number }>(
    `SELECT ${domainCoveredSql("a")} AS covered FROM accounts a
		WHERE a.id = ? AND a.domain IS NOT NULL AND ${individuallySuspendedSql("a")}`,
    accountId,
  );
  if (found === undefined) {
    return null;
  }
  if (found.covered === 0) {
    db.run("UPDATE accounts SET suspended_at = NULL, suspension_source = NULL WHERE id = ?", accountId);
    return "lifted";
  }
  db.run("UPDATE accounts SET suspension_source = 'domain' WHERE id = ?", accountId);
  resetAccountJob(db, accountId, { mode: "domain", phase: "out", actor: null, reportBound: null, actionBound: null });
  return "converted";
}

// The domain marks may lag the blocks (R38), so the admin's lists that read them answer 503 meanwhile.
export function domainJobRunning(db: Db): boolean {
  return db.first("SELECT 1 AS x FROM remote_moderation_jobs WHERE kind = 'domain' AND subject = ''") !== undefined;
}

function severableSql(a: string): string {
  return `(${a}.domain IS NOT NULL AND NOT ${individuallySuspendedSql(a)} AND ${domainCoveredSql(a)})`;
}

function holds(db: Db, job: RemoteJob): boolean {
  if (job.kind === "domain") {
    return true;
  }
  const condition =
    job.mode === "account" ? individuallySuspendedSql("a") : `${domainMarkedSql("a")} AND ${domainCoveredSql("a")}`;
  return db.first(`SELECT 1 AS x FROM accounts a WHERE a.id = ? AND ${condition}`, job.subject) !== undefined;
}

function save(db: Db, job: RemoteJob, phase: string, cursor: string): void {
  db.run(
    "UPDATE remote_moderation_jobs SET phase = ?, cursor = ? WHERE id = CAST(? AS INTEGER)",
    phase,
    cursor,
    job.id,
  );
}

function finish(db: Db, job: RemoteJob): void {
  db.run("DELETE FROM remote_moderation_jobs WHERE id = CAST(? AS INTEGER)", job.id);
}

type Budget = { room: () => number; reads: number };

function budget(db: Db): Budget {
  const rows = new RowBudget(db, MODERATION_ROUND_ROWS);
  return { room: () => MODERATION_ROUND_ROWS - SEVER_ROWS - JOB_BOOKKEEPING_ROWS - rows.spent(), reads: SEVER_ROUND };
}

type Severed = { follower: string; target: string; id: string; bounded: number; state: string; uri: string | null };

// A converted instance keeps legacy lists of any number, so list memberships are not bounded by lists.ts MAX_LISTS.
function prepared(db: Db, follow: Severed, room: () => number): boolean {
  let left = room();
  if (left <= 0) {
    return false;
  }
  db.run(
    `DELETE FROM push_deliveries WHERE id IN (SELECT d.id FROM notifications n
			JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = n.id
			WHERE n.account_id = ?1 AND n.type IN ('follow', 'follow_request') AND n.from_account_id = ?2
			LIMIT ?3)`,
    follow.target,
    follow.follower,
    left,
  );
  const waiting = db.first(
    `SELECT 1 AS x FROM notifications n JOIN push_deliveries d ON d.notification_id = n.id
		WHERE n.account_id = ?1 AND n.type IN ('follow', 'follow_request') AND n.from_account_id = ?2 LIMIT 1`,
    follow.target,
    follow.follower,
  );
  if (waiting !== undefined) {
    return false;
  }
  left = room();
  if (left <= 0) {
    return false;
  }
  const members = `SELECT l.id FROM lists l INDEXED BY lists_account
		WHERE l.account_id = ?1 AND EXISTS (SELECT 1 FROM list_accounts m WHERE m.list_id = l.id AND m.account_id = ?2)`;
  db.run(
    `DELETE FROM list_accounts WHERE account_id = ?2 AND list_id IN (${members} LIMIT ?3)`,
    follow.follower,
    follow.target,
    left,
  );
  if (db.first(`${members} LIMIT 1`, follow.follower, follow.target) !== undefined) {
    return false;
  }
  const local = db.first<{ uri: string }>("SELECT uri FROM accounts WHERE id = ? AND domain IS NULL", follow.follower);
  const [signer, object] =
    local !== undefined
      ? [follow.follower, follow.uri ?? followUri(local.uri, follow.id)]
      : [follow.target, follow.state === "accepted" ? follow.uri : null];
  if (object === null) {
    return true;
  }
  left = Math.floor(room() / 3);
  return left > 0 && !supersedeEarlier(db, signer, object, left);
}

type Side = { dir: "out" | "in"; cursor: string };

const SEVERED_OUT = `f.account_id AS follower, f.target_account_id AS target, CAST(f.id AS TEXT) AS id,
	f.id <= CAST(?4 AS INTEGER) AS bounded, f.state, f.uri`;
const SEVERED_IN = `f.account_id AS follower, f.target_account_id AS target, CAST(f.id AS TEXT) AS id,
	f.id <= CAST(?5 AS INTEGER) AS bounded, f.state, f.uri`;

function readSide(
  db: Db,
  account: string,
  side: Side,
  bound: string,
  limit: number,
): { rows: Severed[]; next: (f: Severed) => string } {
  if (side.dir === "out") {
    return {
      rows: db.all<Severed>(
        `SELECT ${SEVERED_OUT} FROM follows f INDEXED BY follows_pair
				WHERE f.account_id = ?1 AND f.target_account_id > ?2 ORDER BY f.target_account_id LIMIT ?3`,
        account,
        side.cursor,
        limit,
        bound,
      ),
      next: (f) => f.target,
    };
  }
  const [state = "", id = "0"] = side.cursor.split(" ");
  return {
    rows: db.all<Severed>(
      `SELECT ${SEVERED_IN} FROM follows f INDEXED BY follows_target
			WHERE f.target_account_id = ?1 AND (f.state, f.id) > (?2, CAST(?3 AS INTEGER)) ORDER BY f.state, f.id LIMIT ?4`,
      account,
      state,
      id,
      limit,
      bound,
    ),
    next: (f) => `${f.state} ${f.id}`,
  };
}

function sever(
  db: Db,
  account: string,
  bound: string,
  side: Side,
  domain: boolean,
  spent: Budget,
  now: number,
): { side: Side | null; recorded: boolean } {
  let recorded = false;
  let at = side;
  for (;;) {
    if (spent.reads <= 0) {
      return { side: at, recorded };
    }
    const { rows, next } = readSide(db, account, at, bound, spent.reads);
    spent.reads -= rows.length;
    for (const follow of rows) {
      if (follow.bounded === 1 && (domain || follow.state === "accepted")) {
        if (!prepared(db, follow, spent.room) || spent.room() < 0) {
          return { side: at, recorded };
        }
        recorded = severFollow(db, follow.follower, follow.target, now) || recorded;
      }
      at = { dir: at.dir, cursor: next(follow) };
    }
    if (spent.reads <= 0 && rows.length > 0) {
      return { side: at, recorded };
    }
    if (at.dir === "in" || !domain) {
      return { side: null, recorded };
    }
    at = { dir: "in", cursor: "" };
  }
}

function accountSeverRound(db: Db, job: RemoteJob, now: number): boolean {
  const dir = job.phase === "in" ? "in" : "out";
  const done = sever(
    db,
    job.subject,
    job.follow_bound,
    { dir, cursor: job.cursor },
    job.mode === "domain",
    budget(db),
    now,
  );
  if (done.side === null) {
    finish(db, job);
  } else {
    save(db, job, done.side.dir === "in" ? "in" : job.mode === "domain" ? "out" : "follows", done.side.cursor);
  }
  return done.recorded;
}

function clearRound(db: Db, job: RemoteJob): void {
  const rows = db.all<{ id: string; stale: number }>(
    `SELECT a.id, (a.suspension_source = 'domain' AND NOT ${domainCoveredSql("a")}) AS stale
		FROM accounts a INDEXED BY accounts_suspended
		WHERE ${suspendedSql("a")} AND a.id > ?1 ORDER BY a.id LIMIT ?2`,
    job.cursor,
    CLEAR_ROUND,
  );
  const stale = rows.filter((row) => row.stale === 1).map((row) => row.id);
  if (stale.length > 0) {
    // Each account sought by id (RES-7).
    db.run(
      `UPDATE accounts INDEXED BY ${ACCOUNTS_ID_INDEX} SET suspended_at = NULL, suspension_source = NULL
			WHERE id IN (SELECT value FROM json_each(?)) AND suspension_source = 'domain'`,
      JSON.stringify(stale),
    );
  }
  if (rows.length === CLEAR_ROUND) {
    save(db, job, "clear", rows.at(-1)!.id);
  } else if (db.first(`SELECT ${SUSPEND_BLOCKS_SQL} AS x`)?.x === 1) {
    save(db, job, "mark", JSON.stringify({ after: "" }));
  } else {
    finish(db, job);
  }
}

type MarkCursor = { after: string; severing?: string; side?: Side };

function markRound(db: Db, job: RemoteJob, now: number): boolean {
  const at = JSON.parse(job.cursor) as MarkCursor;
  const spent = budget(db);
  let recorded = false;
  const stop = (cursor: MarkCursor) => {
    save(db, job, "mark", JSON.stringify(cursor));
    return recorded;
  };
  let accounts = MARK_ACCOUNTS;
  if (at.severing !== undefined) {
    accounts--;
    const still = db.first(`SELECT 1 AS x FROM accounts a WHERE a.id = ? AND ${severableSql("a")}`, at.severing);
    if (still !== undefined) {
      const done = sever(db, at.severing, job.follow_bound, at.side!, true, spent, now);
      recorded = done.recorded;
      if (done.side !== null) {
        return stop({ ...at, side: done.side });
      }
    }
    at.after = at.severing;
  }
  const end = db.first<{ id: string }>(
    "SELECT id FROM accounts WHERE id > ? ORDER BY id LIMIT 1 OFFSET ?",
    at.after,
    MARK_WINDOW - 1,
  )?.id;
  const covered = db.all<{ id: string; marked: number }>(
    `SELECT a.id, ${suspendedSql("a")} AS marked FROM accounts a
		WHERE a.id > ?1 AND a.id <= coalesce(?2, char(58)) AND ${severableSql("a")} ORDER BY a.id LIMIT ?3`,
    at.after,
    end ?? null,
    accounts,
  );
  let after = at.after;
  for (const account of covered) {
    if (spent.room() < 1) {
      return stop({ after });
    }
    if (account.marked === 0) {
      db.run(
        `UPDATE accounts SET suspended_at = ?, suspension_source = 'domain' WHERE id = ? AND NOT ${suspendedSql("accounts")}`,
        iso(now),
        account.id,
      );
    }
    const done = sever(db, account.id, job.follow_bound, { dir: "out", cursor: "" }, true, spent, now);
    recorded = done.recorded || recorded;
    if (done.side !== null) {
      return stop({ after, severing: account.id, side: done.side });
    }
    after = account.id;
  }
  if (covered.length === accounts) {
    return stop({ after });
  }
  if (end === undefined) {
    finish(db, job);
    return recorded;
  }
  return stop({ after: end });
}

const JOB_COLUMNS = `CAST(id AS TEXT) AS id, kind, subject, mode, actor_account_id,
	CAST(follow_bound AS TEXT) AS follow_bound, CAST(report_bound AS TEXT) AS report_bound,
	CAST(action_bound AS TEXT) AS action_bound, phase, cursor`;

// RES-5.
export function remoteModerationRound(
  db: Db,
  now: number,
  after = "0",
): { id: string; fresh: boolean; delivers: boolean } | null {
  const job = nextJob<RemoteJob>(db, REMOTE_MODERATION_JOBS, now, { columns: JOB_COLUMNS, after });
  if (job === undefined) {
    return null;
  }
  const ran = runJobItem(db, REMOTE_MODERATION_JOBS, [job.id], job.attempts, now, () => remoteRound(db, job, now));
  return { id: job.id, fresh: job.attempts === 0, delivers: ran.ok && ran.value };
}

function remoteRound(db: Db, job: RemoteJob, now: number): boolean {
  if (!holds(db, job)) {
    finish(db, job);
    return false;
  }
  if (job.kind === "domain") {
    if (job.phase === "clear") {
      clearRound(db, job);
      return false;
    }
    return markRound(db, job, now);
  }
  if (job.phase === "reports") {
    const round = resolveSuspensionReports(
      db,
      job.subject,
      job.report_bound ?? "0",
      job.action_bound,
      job.actor_account_id,
      job.cursor === "" ? "0" : job.cursor,
      REPORT_ROUND,
      iso(now),
    );
    if (round.read < REPORT_ROUND) {
      save(db, job, "follows", "");
    } else {
      save(db, job, "reports", round.last ?? "0");
    }
    return false;
  }
  return accountSeverRound(db, job, now);
}

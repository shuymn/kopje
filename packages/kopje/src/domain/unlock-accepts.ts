import { errorFields } from "../platform/error-message";
import { answerPendingFollow } from "./account-actions";
import { availableJoinedSql, availableSql, blocksSql, domainBlocksSql } from "./audience";
import { isolated } from "./job-attempts";
import { writeOperation } from "./operation";

// Unlocking an account accepts its pending follow requests (Mastodon's
// UpdateAccountService#authorize_all_follow_requests, app/services/update_account_service.rb). A cursor job:
// local_accounts.accept_requests_after holds the last follows.id passed, NULL for no job.
//
// - The 1 -> 0 transition of `locked` starts the job at 0 when a request is pending (account-actions.ts unlockChanged);
//   relocking clears it (docs/mastodon-deviations.md), and so does a suspension, so an unsuspension does not resume it.
// - Each step is its own write transaction: it advances the cursor past the next pending request and authorizes it
//   through answerPendingFollow in its own savepoint (isolated). An authorization that throws is rolled back alone and
//   logged, its request stays pending, and the cursor's advance commits. Every step that reads advances or clears the
//   cursor.
// - An unavailable requester (R1), or one the account or its domain block (R21), is passed over and stays pending.
// - The cursor is compared and advanced in SQL (ids read as text, bound back with CAST), never through a JS number.
// - A locked or suspended account, or no pending request past the cursor, ends the job.

export const UNLOCK_ACCEPTS_PER_ROUND = 20;

const NEXT_JOB = `SELECT l.account_id, a.locked, ${availableJoinedSql("a", "l")} AS available
	FROM local_accounts l JOIN accounts a ON a.id = l.account_id
	WHERE l.accept_requests_after IS NOT NULL ORDER BY l.account_id LIMIT 1`;

// One seek of follows_target (target_account_id, state, rowid), then key probes of availability and blocks
// (test/unlock-accepts.test.ts shows the plan).
export const NEXT_REQUEST = `SELECT CAST(f.id AS TEXT) AS id, f.account_id AS requester,
		(${availableSql("f.account_id")} AND NOT ${blocksSql("?1", "f.account_id")}
			AND NOT ${domainBlocksSql("?1", "f.account_id")}) AS acceptable
	FROM follows f INDEXED BY follows_target
	WHERE f.target_account_id = ?1 AND f.state = 'pending'
		AND f.id > (SELECT accept_requests_after FROM local_accounts WHERE account_id = ?1)
	ORDER BY f.id LIMIT 1`;

export type UnlockStep = { done: boolean; delivers: boolean };

export const unlockAcceptStep = writeOperation<{ now: number }, UnlockStep>((db, { now }) => {
  const job = db.first<{ account_id: string; locked: number; available: number }>(NEXT_JOB);
  if (job === undefined) {
    return { done: true, delivers: false };
  }
  const end = () => {
    db.run("UPDATE local_accounts SET accept_requests_after = NULL WHERE account_id = ?", job.account_id);
    return { done: db.first(NEXT_JOB) === undefined, delivers: false };
  };
  if (job.locked === 1 || job.available === 0) {
    return end();
  }
  const request = db.first<{ id: string; requester: string; acceptable: number }>(NEXT_REQUEST, job.account_id);
  if (request === undefined) {
    return end();
  }
  db.run(
    "UPDATE local_accounts SET accept_requests_after = CAST(?2 AS INTEGER) WHERE account_id = ?1",
    job.account_id,
    request.id,
  );
  if (request.acceptable === 0) {
    return { done: false, delivers: false };
  }
  const remote = db.first("SELECT 1 AS remote FROM accounts WHERE id = ? AND domain IS NOT NULL", request.requester);
  // RES-5: the cursor's advance commits whatever the authorization does. No follow notification: Mastodon's
  // AuthorizeFollowWorker writes none (app/workers/authorize_follow_worker.rb).
  const answered = isolated(db, () => answerPendingFollow(db, job.account_id, request.requester, "authorize", now));
  if (!answered.ok) {
    console.error({ event: "kopje.jobs.step.failed", family: "unlock_accepts", ...errorFields(answered.error) });
    return { done: false, delivers: false };
  }
  return { done: false, delivers: answered.value === "ok" && remote !== undefined };
});

import { errorFields } from "../platform/error-message";
import { answerPendingFollow } from "./account-actions";
import { availableJoinedSql, availableSql, blocksSql, domainBlocksSql } from "./audience";
import { isolated } from "./job-attempts";
import { writeOperation } from "./operation";

// Unlocking an account accepts its pending follow requests (Mastodon's
// UpdateAccountService#authorize_all_follow_requests) in a cursor job; relocking clears it
// (docs/mastodon-deviations.md). R1, R21, RES-5, DATA-6.

export const UNLOCK_ACCEPTS_PER_ROUND = 20;

const NEXT_JOB = `SELECT l.account_id, a.locked, ${availableJoinedSql("a", "l")} AS available
	FROM local_accounts l JOIN accounts a ON a.id = l.account_id
	WHERE l.accept_requests_after IS NOT NULL ORDER BY l.account_id LIMIT 1`;

// test/unlock-accepts.test.ts shows the plan.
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
  // RES-5. Mastodon's AuthorizeFollowWorker writes no follow notification (app/workers/authorize_follow_worker.rb).
  const answered = isolated(db, () => answerPendingFollow(db, job.account_id, request.requester, "authorize", now));
  if (!answered.ok) {
    console.error({ event: "kopje.jobs.step.failed", family: "unlock_accepts", ...errorFields(answered.error) });
    return { done: false, delivers: false };
  }
  return { done: false, delivers: answered.value === "ok" && remote !== undefined };
});

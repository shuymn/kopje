import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { moderationUpdate } from "./actor-update";
import { forgetAdminAccountId } from "./admin-authority";
import {
  REACH_INBOX_BYTES,
  reachFollowerInboxes,
  reachFollowing,
  reachInboxWithinSql,
  reachMentioned,
} from "./audience";
import type { Admin } from "./auth";
import { beginStagedUpdate, endStaging, isDeliverableInbox, stageTargets } from "./deliveries";
import { requireExactIncrement } from "./ids";
import { JOB_BOOKKEEPING_ROWS, MODERATION_JOBS, nextJob, REMOTE_MODERATION_JOBS, runJobItem } from "./job-attempts";
import { REPORT_ROUND } from "./moderation-bounds";
import { logAction } from "./moderation-log";
import { writeOperation } from "./operation";
import { remoteModerationRound } from "./remote-suspension";
import { actionBound, reachReporters, reportBound, resolveSuspensionReports } from "./reports";
import { RowBudget } from "./row-budget";
import { forgetActorSnapshots } from "./snapshot";

// Local suspension (Mastodon's Admin::AccountAction with type suspend, SuspendAccountService, Admin::SuspensionWorker
// and UnsuspendAccountService). The suspension commits in one bounded transaction (RES-6) with a new credential epoch,
// which refuses earlier credentials at once; what grows with the account runs afterwards in job rounds. The Update's
// audience is AccountReachFinder's (app/lib/account_reach_finder.rb), with Mastodon's two-day cutoff for a locally
// suspended account and each source capped by its distinct inboxes; Kopje has no relays. Inboxes are read by
// reachInboxSql's rule (RES-2).

export const TOKEN_ROUND_ROWS = 200;
export const REACH_ROUND = 500;
export const REPORTER_ROUND = REACH_ROUND / 2;
// AccountReachFinder's limits.
const STATUS_LIMIT = 200;
const RECENT_LIMIT = 2_000;
export const RECENT_MS = 2 * 24 * 60 * 60 * 1000;
export const MODERATION_ROUNDS = 4;

// The cascade guard (test/cascade-guard.test.ts) requires every table that cascades from oauth_tokens to be here.
export const TOKEN_CHILDREN = ["push_deliveries", "push_subscriptions"] as const;

type JobKind = "tokens" | "suspension" | "reach";
type Phase = "tokens" | "reports" | "followers" | "reporters" | "mentions" | "following" | "write" | "end";

type Job = {
  // DATA-6
  id: string;
  kind: JobKind;
  account_id: string;
  // DATA-6
  generation: string;
  actor_account_id: string | null;
  intent_id: string | null;
  report_bound: string | null;
  // VIS-29, DATA-6. Null: unknown, which resolves none.
  action_bound: string | null;
  // DATA-6
  follow_bound: string | null;
  cutoff: string | null;
  phase: Phase;
  state: string;
};

type JobState = {
  cursor?: string | number | undefined;
  mention?: string | null;
  low?: string | null;
  statuses?: number;
  taken?: number;
  accepted?: number;
  pending?: number;
};

// DATA-6
function followBound(db: Db): string {
  return db.first<{ id: string }>("SELECT CAST(coalesce(max(id), 0) AS TEXT) AS id FROM follows")!.id;
}

function insertJob(db: Db, job: Omit<Job, "id" | "state">): void {
  db.run(
    `INSERT INTO moderation_jobs (kind, account_id, generation, actor_account_id, intent_id, report_bound,
			action_bound, follow_bound, cutoff, phase)
		VALUES (?, ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?)`,
    job.kind,
    job.account_id,
    job.generation,
    job.actor_account_id,
    job.intent_id,
    job.report_bound,
    job.action_bound,
    job.follow_bound,
    job.cutoff,
    job.phase,
  );
}

function suspendedAt(db: Db, accountId: string): { suspended_at: string | null } | undefined {
  return db.first<{ suspended_at: string | null }>(
    "SELECT suspended_at FROM local_accounts WHERE account_id = ?",
    accountId,
  );
}

// Mastodon's suspend! sets suspended_at again and runs the suspension anew; VIS-29.
export function suspendLocal(db: Db, accountId: string, by: Admin | null, now: number): string | null {
  const at = iso(now);
  // DATA-6. An epoch at the largest INTEGER has no next one, so the suspension throws and rolls back.
  const updated = db.first<{ epoch: string; exact: number }>(
    `UPDATE local_accounts SET suspended_at = ?, credential_epoch = credential_epoch + 1, accept_requests_after = NULL,
			links_due_at = NULL, links_attempts = 0
		WHERE account_id = ?
		RETURNING CAST(credential_epoch AS TEXT) AS epoch, typeof(credential_epoch) = 'integer' AS exact`,
    at,
    accountId,
  );
  if (updated === undefined) {
    return null;
  }
  requireExactIncrement(updated.exact, "the account's credential epoch");
  const epoch = updated.epoch;
  forgetAdminAccountId(db);
  const job = {
    account_id: accountId,
    generation: epoch,
    actor_account_id: null,
    intent_id: null,
    report_bound: null,
    action_bound: null,
    follow_bound: null,
    cutoff: null,
  };
  insertJob(db, { ...job, kind: "tokens", phase: "tokens" });
  const update = moderationUpdate(db, accountId, now)!;
  insertJob(db, {
    ...job,
    kind: "suspension",
    actor_account_id: by?.accountId ?? null,
    intent_id: beginStagedUpdate(db, accountId, update, now),
    report_bound: reportBound(db),
    action_bound:
      by === null
        ? actionBound(db)
        : logAction(db, by, "suspend", { type: "Account", id: accountId }, { suspended_at: at }, by.now),
    follow_bound: followBound(db),
    cutoff: iso(now - RECENT_MS),
    phase: "reports",
  });
  forgetActorSnapshots(db, accountId);
  return at;
}

// The epoch stays, so the credentials from before the suspension stay refused and new ones are valid at once.
export function unsuspendLocal(db: Db, accountId: string, now: number): boolean {
  const state = suspendedAt(db, accountId);
  if (state?.suspended_at == null) {
    return false;
  }
  // A suspension from before the epoch existed never moved it: it moves once now.
  const epoch = db.first<{ epoch: string }>(
    `UPDATE local_accounts SET suspended_at = NULL,
			credential_epoch = credential_epoch + (credential_epoch = 0) WHERE account_id = ?
		RETURNING CAST(credential_epoch AS TEXT) AS epoch`,
    accountId,
  )!.epoch;
  forgetAdminAccountId(db);
  const update = moderationUpdate(db, accountId, now)!;
  insertJob(db, {
    kind: "reach",
    account_id: accountId,
    generation: epoch,
    actor_account_id: null,
    intent_id: beginStagedUpdate(db, accountId, update, now),
    report_bound: null,
    action_bound: null,
    follow_bound: followBound(db),
    cutoff: iso(Date.parse(state.suspended_at) - RECENT_MS),
    phase: "followers",
  });
  forgetActorSnapshots(db, accountId);
  return true;
}

// A test-only suspension: unlogged, with no admin attribution. A production path passes its admin, so the suspension
// is logged (admin-accounts.ts actOnAccount).
export const suspendAccount = writeOperation<{ accountId: string; now: number }, { suspended: boolean }>(
  (db, { accountId, now }) => ({ suspended: suspendLocal(db, accountId, null, now) !== null }),
);

// ---- Rounds

function save(db: Db, job: Job, phase: Phase, state: JobState): void {
  db.run(
    "UPDATE moderation_jobs SET phase = ?, state = ? WHERE id = CAST(? AS INTEGER)",
    phase,
    JSON.stringify(state),
    job.id,
  );
}

function finish(db: Db, job: Job): void {
  db.run("DELETE FROM moderation_jobs WHERE id = CAST(? AS INTEGER)", job.id);
}

// DATA-6. Deleted child-first, so no delete cascades.
function tokensRound(db: Db, job: Job, state: JobState): void {
  const budget = new RowBudget(db, TOKEN_ROUND_ROWS);
  const room = () => TOKEN_ROUND_ROWS - 1 - JOB_BOOKKEEPING_ROWS - budget.spent();
  const tokens = db.all<{ token_hash: string; stale: number; subscription: string | null }>(
    `SELECT t.token_hash, t.epoch < CAST(?4 AS INTEGER) AS stale, CAST(p.id AS TEXT) AS subscription
		FROM oauth_tokens t INDEXED BY oauth_tokens_account
		LEFT JOIN push_subscriptions p ON p.token_hash = t.token_hash AND t.epoch < CAST(?4 AS INTEGER)
		WHERE t.account_id = ?1 AND t.token_hash > ?2 ORDER BY t.token_hash LIMIT ?3`,
    job.account_id,
    String(state.cursor ?? ""),
    TOKEN_ROUND_ROWS,
    job.generation,
  );
  let cursor = String(state.cursor ?? "");
  let stopped = false;
  for (const token of tokens) {
    if (token.stale === 1) {
      const subscription = token.subscription === null ? undefined : { id: token.subscription };
      if (subscription !== undefined) {
        const deliveries = room() - 2;
        if (deliveries > 0) {
          db.run(
            `DELETE FROM push_deliveries WHERE id IN
							(SELECT id FROM push_deliveries WHERE subscription_id = CAST(? AS INTEGER) LIMIT ?)`,
            subscription.id,
            deliveries,
          );
        }
        if (
          room() < 2 ||
          db.first(
            "SELECT 1 AS x FROM push_deliveries WHERE subscription_id = CAST(? AS INTEGER) LIMIT 1",
            subscription.id,
          ) !== undefined
        ) {
          stopped = true;
          break;
        }
        db.run("DELETE FROM push_subscriptions WHERE id = CAST(? AS INTEGER)", subscription.id);
      } else if (room() < 1) {
        stopped = true;
        break;
      }
      db.run("DELETE FROM oauth_tokens WHERE token_hash = ?", token.token_hash);
    }
    cursor = token.token_hash;
  }
  if (!stopped && tokens.length < TOKEN_ROUND_ROWS) {
    finish(db, job);
  } else {
    save(db, job, "tokens", { cursor });
  }
}

// DATA-6
function current(db: Db, job: Job): boolean {
  const state = db.first<{ suspended_at: string | null; current: number }>(
    "SELECT suspended_at, credential_epoch = CAST(?2 AS INTEGER) AS current FROM local_accounts WHERE account_id = ?1",
    job.account_id,
    job.generation,
  );
  return state !== undefined && state.current === 1 && (state.suspended_at !== null) === (job.kind === "suspension");
}

// Mastodon's reach finder caps each source's distinct inboxes, so an inbox outside the rule takes no place.
function stage(db: Db, job: Job, inboxes: readonly (string | null)[]): number {
  let staged = 0;
  for (const inbox of new Set(inboxes)) {
    if (isDeliverableInbox(inbox)) {
      staged +=
        db.run("INSERT OR IGNORE INTO moderation_reach (job_id, inbox) VALUES (CAST(? AS INTEGER), ?)", job.id, inbox) >
        0
          ? 1
          : 0;
    }
  }
  return staged;
}

const NEXT: Record<"followers" | "reporters" | "mentions" | "following", Phase> = {
  followers: "reporters",
  reporters: "mentions",
  mentions: "following",
  following: "write",
};

function reachRound(db: Db, job: Job, state: JobState, now: number): boolean {
  const phase = job.phase !== "end" && !current(db, job) ? "end" : job.phase;
  switch (phase) {
    case "reports": {
      const round = resolveSuspensionReports(
        db,
        job.account_id,
        job.report_bound ?? "0",
        job.action_bound,
        job.actor_account_id,
        String(state.cursor ?? "0"),
        REPORT_ROUND,
        iso(now),
      );
      if (round.read < REPORT_ROUND) {
        save(db, job, "followers", {});
      } else {
        save(db, job, "reports", { cursor: round.last ?? "0" });
      }
      return false;
    }
    case "followers": {
      const rows = reachFollowerInboxes(
        db,
        job.account_id,
        String(state.cursor ?? 0),
        job.follow_bound ?? "0",
        REACH_ROUND,
        REACH_INBOX_BYTES,
      );
      stage(
        db,
        job,
        rows.map((row) => row.inbox),
      );
      next(db, job, "followers", rows.length < REACH_ROUND, { cursor: rows.at(-1)?.id ?? state.cursor ?? "0" });
      return false;
    }
    case "reporters": {
      const rows = reachReporters(db, job.account_id, String(state.cursor ?? ""), REPORTER_ROUND);
      stage(
        db,
        job,
        rows.map((row) => row.inbox),
      );
      next(db, job, "reporters", rows.length < REPORTER_ROUND, {
        cursor: rows.at(-1)?.account_id ?? state.cursor ?? "",
      });
      return false;
    }
    case "mentions":
      mentionsRound(db, job, state);
      return false;
    case "following": {
      const rows = reachFollowing(db, job.account_id, String(state.cursor ?? ""), job.follow_bound ?? "0", REACH_ROUND);
      let accepted = state.accepted ?? 0;
      let pending = state.pending ?? 0;
      for (const row of rows) {
        if (row.bounded !== 1 || row.created_at < (job.cutoff ?? "")) {
          continue;
        }
        if (row.state === "accepted" && accepted < RECENT_LIMIT) {
          accepted += stage(db, job, [row.inbox]);
        } else if (row.state !== "accepted" && pending < RECENT_LIMIT) {
          pending += stage(db, job, [row.inbox]);
        }
      }
      const full = accepted >= RECENT_LIMIT && pending >= RECENT_LIMIT;
      next(db, job, "following", rows.length < REACH_ROUND || full, {
        cursor: rows.at(-1)?.target ?? state.cursor ?? "",
        accepted,
        pending,
      });
      return false;
    }
    case "write": {
      const { inboxes, consumed } = consumeStaged(db, job);
      const wrote = job.intent_id === null ? 0 : stageTargets(db, job.intent_id, inboxes);
      if (consumed < REACH_ROUND) {
        endJob(db, job);
      }
      return wrote > 0;
    }
    case "end": {
      // The newer generation's Update superseded this one and may since have the same id (outbound_activities ids
      // are reused once the newest row is deleted), so releasing it here could drop the newer Update.
      if (consumeStaged(db, job).consumed < REACH_ROUND) {
        finish(db, job);
      } else if (job.phase !== "end") {
        save(db, job, "end", {});
      }
      return false;
    }
    default:
      finish(db, job);
      return false;
  }
}

function next(db: Db, job: Job, phase: keyof typeof NEXT, done: boolean, state: JobState): void {
  if (done) {
    save(db, job, NEXT[phase], {});
  } else {
    save(db, job, phase, state);
  }
}

// `moderation_reach.inbox`, not a bare `inbox`, which would name the projection and sort other rows than the delete
// takes. The boundary is compared in SQL (DATA-6), so a round deletes exactly the rows it read.
function consumeStaged(db: Db, job: Job): { inboxes: string[]; consumed: number } {
  const rows = db.all<{ inbox: string | null }>(
    `SELECT CASE WHEN ${reachInboxWithinSql("inbox", String(REACH_INBOX_BYTES))} THEN inbox END AS inbox
		FROM moderation_reach WHERE job_id = CAST(?1 AS INTEGER) ORDER BY moderation_reach.inbox LIMIT ?2`,
    job.id,
    REACH_ROUND,
  );
  if (rows.length > 0) {
    db.run(
      `DELETE FROM moderation_reach WHERE job_id = CAST(?1 AS INTEGER) AND inbox <= coalesce(
				(SELECT inbox FROM moderation_reach WHERE job_id = CAST(?1 AS INTEGER) ORDER BY inbox LIMIT 1 OFFSET ?2),
				(SELECT max(inbox) FROM moderation_reach WHERE job_id = CAST(?1 AS INTEGER)))`,
      job.id,
      REACH_ROUND - 1,
    );
  }
  return { inboxes: rows.flatMap((row) => (row.inbox === null ? [] : [row.inbox])), consumed: rows.length };
}

function endJob(db: Db, job: Job): void {
  if (job.intent_id !== null) {
    endStaging(db, job.intent_id);
  }
  finish(db, job);
}

function mentionsRound(db: Db, job: Job, state: JobState): void {
  let low = state.low;
  if (low === undefined) {
    const since = (BigInt(Date.parse(job.cutoff ?? "")) << 16n).toString();
    low =
      db.first<{ low: string | null }>(
        `SELECT min(id) AS low FROM (SELECT id FROM statuses INDEXED BY statuses_account
				WHERE account_id = ? AND id >= ? ORDER BY id DESC LIMIT ?)`,
        job.account_id,
        since,
        STATUS_LIMIT,
      )?.low ?? null;
  }
  if (low === null) {
    save(db, job, "following", {});
    return;
  }
  let status = state.cursor === undefined ? null : String(state.cursor);
  let mention = state.mention ?? null;
  let statuses = state.statuses ?? 0;
  let taken = state.taken ?? 0;
  let budget = REACH_ROUND;
  let done = false;
  while (budget > 0 && taken < RECENT_LIMIT) {
    if (status === null || mention === null) {
      if (statuses >= STATUS_LIMIT) {
        done = true;
        break;
      }
      const found = db.first<{ id: string }>(
        `SELECT id FROM statuses INDEXED BY statuses_account WHERE account_id = ?1 AND id >= ?2 AND id > ?3
				ORDER BY id LIMIT 1`,
        job.account_id,
        low,
        status ?? "",
      );
      budget--;
      if (found === undefined) {
        done = true;
        break;
      }
      status = found.id;
      mention = "";
      statuses++;
      if (budget === 0) {
        break;
      }
    }
    const rows = reachMentioned(db, status, mention ?? "", budget);
    budget -= rows.length;
    for (const row of rows) {
      if (taken < RECENT_LIMIT) {
        taken += stage(db, job, [row.inbox]);
      }
    }
    mention = rows.length === 0 || budget > 0 ? null : rows.at(-1)!.account_id;
  }
  if (done || taken >= RECENT_LIMIT) {
    save(db, job, "following", {});
  } else {
    save(db, job, "mentions", { cursor: status ?? undefined, mention, low, statuses, taken });
  }
}

const JOB_COLUMNS = `CAST(id AS TEXT) AS id, kind, account_id, CAST(generation AS TEXT) AS generation, actor_account_id,
	CAST(intent_id AS TEXT) AS intent_id, CAST(report_bound AS TEXT) AS report_bound,
	CAST(action_bound AS TEXT) AS action_bound, CAST(follow_bound AS TEXT) AS follow_bound, cutoff, phase, state`;

// RES-5
export function moderationRound(
  db: Db,
  now: number,
  after = "0",
): { id: string; fresh: boolean; delivers: boolean } | null {
  const job = nextJob<Job>(db, MODERATION_JOBS, now, { columns: JOB_COLUMNS, after });
  if (job === undefined) {
    return null;
  }
  const ran = runJobItem(db, MODERATION_JOBS, [job.id], job.attempts, now, () => {
    const state = JSON.parse(job.state) as JobState;
    if (job.kind === "tokens") {
      tokensRound(db, job, state);
      return false;
    }
    return reachRound(db, job, state, now);
  });
  return { id: job.id, fresh: job.attempts === 0, delivers: ran.ok && ran.value };
}

export const runModerationJobs = writeOperation<{ now: number }, { pending: boolean; delivers: boolean }>(
  (db, { now }) => {
    let delivers = false;
    const after = { local: "0", remote: "0" };
    const rounds = {
      local: () => moderationRound(db, now, after.local),
      remote: () => remoteModerationRound(db, now, after.remote),
    };
    let turn: "local" | "remote" = "local";
    for (let round = 0; round < MODERATION_ROUNDS; round++) {
      const other: "local" | "remote" = turn === "local" ? "remote" : "local";
      let table: "local" | "remote" = turn;
      let ran = rounds[turn]();
      if (ran === null) {
        table = other;
        ran = rounds[other]();
      }
      if (ran === null) {
        break;
      }
      if (ran.fresh) {
        after[table] = ran.id;
      }
      delivers = ran.delivers || delivers;
      turn = table === "local" ? "remote" : "local";
    }
    return {
      pending:
        nextJob(db, MODERATION_JOBS, now) !== undefined || nextJob(db, REMOTE_MODERATION_JOBS, now) !== undefined,
      delivers,
    };
  },
);

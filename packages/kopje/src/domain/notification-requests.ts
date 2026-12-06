import { STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { type Account, accountsOf, type Page, type PageQuery, presentFor, type PresentInput } from "./accounts";
import { admit, admittedPage, firstUses, STATUS_ARRAY_ANSWER_BYTES } from "./answer-budget";
import {
  availableSql,
  keptSql,
  notifiedSql,
  POLICY_DEFAULTS,
  type PolicyChoice,
  type PolicyColumn,
  shownSql,
  statusReads,
} from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";
import { addToConversation } from "./conversations";
import { isIntegerKey } from "./ids";
import { jobDueSql, nextJob, NOTIFICATION_REQUEST_JOBS, runJobItem } from "./job-attempts";
import { MAX_MEANINGFUL_COUNT, NOTIFICATION_CHUNK, REMOVAL_BATCHES, runRemovals } from "./notifications";
import { writeOperation } from "./operation";
import { presentation, type PresentOptions, type Status, statusStream } from "./status-presenter";
import { streamMerged } from "./streaming";
import { edgeRangeSql, readWindow, singleWindow, windowJson, windowPage } from "./windows";

// Notification policies and requests (Mastodon's NotificationPolicy, NotificationRequest, NotificationPermission).
// notify applies the policy as it writes (notificationPolicySql, R15): it drops what a condition drops, and writes what
// one filters with `filtered` set, opening the sender's request for a mention. Lists, counts and pushes leave filtered
// notifications out unless asked.
//
// Accepting (AcceptNotificationRequestService) records a permission for the sender and unfilters their filtered
// notifications, adding the direct mentions to the recipient's conversations (UnfilterNotificationsWorker). Dismissing
// (DismissNotificationRequestService) deletes them (FilteredNotificationCleanupWorker). Mastodon does both in a worker;
// Kopje too, bounded (RES-6, RES-7): a job walks the sender's notifications by id, newest first, REQUEST_JOB_WINDOW at
// a time, from the newest when the request was answered. The first batches run in the request, the rest with the
// inbound jobs (runNotificationRequestJobs). `merged` answers whether an accepted request's notifications are all
// unfiltered, as Mastodon's counter of pending UnfilterNotificationsWorker jobs.

// The sender's notifications one job batch walks, and the batches one request or one round runs at most.
export const REQUEST_JOB_WINDOW = 500;
export const REQUEST_JOB_BATCHES = 4;

// Mastodon's accept_bulk and dismiss_bulk take any number; this bounds the request's writes.
export const MAX_BULK_REQUESTS = 100;

export type Policy = Record<PolicyColumn, PolicyChoice>;

// NotificationPolicy#summarize!: from available senders.
export type PolicySummary = { pending_requests_count: number; pending_notifications_count: number };

export type PolicyView = { policy: Policy; summary: PolicySummary };

function policyOf(db: Db, accountId: string): Policy {
  const row = db.first<Policy>(
    `SELECT for_not_following, for_not_followers, for_new_accounts, for_private_mentions, for_limited_accounts,
			for_bots
		FROM notification_policies WHERE account_id = ?`,
    accountId,
  );
  return row ?? { ...POLICY_DEFAULTS };
}

// NotificationPolicy#pending_notification_requests, among the newest MAX_MEANINGFUL_COUNT requests. Mastodon names that
// limit, but `limit(100).pick(...)` replaces it with pick's LIMIT 1, so it counts every request; Kopje reads at most
// 100 (RES-7), availability applied after the window (windows.ts), so unavailable senders cost nothing beyond it.
function summaryOf(db: Db, accountId: string): PolicySummary {
  const row = db.first<{ requests: number; notifications: number }>(
    `SELECT count(*) AS requests, coalesce(sum(w.c), 0) AS notifications FROM (
			SELECT r.from_account_id AS f, r.notifications_count AS c FROM notification_requests r
			WHERE r.account_id = ?1 ORDER BY r.id DESC LIMIT ?2) w
		WHERE ${availableSql("w.f")}`,
    accountId,
    MAX_MEANINGFUL_COUNT,
  );
  return { pending_requests_count: row?.requests ?? 0, pending_notifications_count: row?.notifications ?? 0 };
}

// NotificationPolicy.find_or_initialize_by: the defaults without a row.
export const getNotificationPolicy = userReadOperation<object, PolicyView>((db, _input, { accountId }) => ({
  policy: policyOf(db, accountId),
  summary: summaryOf(db, accountId),
}));

// NotificationPolicy#update!: the choices sent, the others kept.
export const updateNotificationPolicy = userWriteOperation<{ changes: Partial<Policy>; now: number }, PolicyView>(
  (db, { changes, now }, { accountId }) => {
    const policy = { ...policyOf(db, accountId), ...changes };
    const at = new Date(now).toISOString();
    db.run(
      `INSERT INTO notification_policies (account_id, for_not_following, for_not_followers, for_new_accounts,
				for_private_mentions, for_limited_accounts, for_bots, created_at, updated_at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?8, ?7, ?7)
			ON CONFLICT (account_id) DO UPDATE SET for_not_following = excluded.for_not_following,
				for_not_followers = excluded.for_not_followers, for_new_accounts = excluded.for_new_accounts,
				for_private_mentions = excluded.for_private_mentions, for_limited_accounts = excluded.for_limited_accounts,
				for_bots = excluded.for_bots, updated_at = excluded.updated_at`,
      accountId,
      policy.for_not_following,
      policy.for_not_followers,
      policy.for_new_accounts,
      policy.for_private_mentions,
      policy.for_limited_accounts,
      at,
      policy.for_bots,
    );
    return { policy, summary: summaryOf(db, accountId) };
  },
);

// REST::NotificationRequestSerializer. last_status is null when gone or when the notification rule no longer shows its
// mention to the viewer. A block deletes the pair's request (AfterBlockService#clear_notification_requests!).
export type NotificationRequest = {
  id: string;
  created_at: string;
  updated_at: string;
  notifications_count: string;
  account: Account;
  last_status: Status | null;
};

type RequestRow = {
  id: string;
  from_account_id: string;
  last_status_id: string | null;
  notifications_count: number;
  created_at: string;
  updated_at: string;
};

const REQUEST_COLUMNS = `CAST(r.id AS TEXT) AS id, r.from_account_id, r.last_status_id, r.notifications_count,
	r.created_at, r.updated_at`;

// Each one atomic, presented when the admission reaches it (NOTIFICATION_CHUNK at a time); undefined when the presenter
// cannot show its sender.
function* requestStream(
  db: Db,
  viewer: { accountId: string; now: string },
  rows: readonly RequestRow[],
  present: PresentInput & Pick<PresentOptions, "proper">,
): Generator<NotificationRequest | undefined, undefined> {
  // R15 at read time (which includes R2): not after the viewer blocks or mutes its sender, or one it mentions.
  const visible = statusReads(viewer, { viewer: "?1", now: "?3" }).select(
    db,
    "visible",
    {
      from: "main.notification_requests r INDEXED BY notification_requests_account CROSS JOIN",
      join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = r.last_status_id`,
      where: "r.account_id = ?1 AND r.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?2))",
      // The request's own column, not `s.id`: shownSql names its own `statuses s`, inside which `s.id` is that status.
      and: shownSql("?1", "'mention'", "r.from_account_id", "r.last_status_id", "?3", "NULL", "NULL", "NULL", "NULL"),
    },
    viewer.accountId,
    JSON.stringify(rows.map((row) => row.id)),
    viewer.now,
  );
  const shown = new Map(visible.map((row) => [row.id as string, row.id]));
  const statusIds = [
    ...new Set(rows.flatMap((row) => (row.last_status_id === null ? [] : (shown.get(row.last_status_id) ?? [])))),
  ];
  const statusOf = firstUses(
    statusIds,
    statusStream(db, presentation(db, statusIds, { ...present, viewer }), statusIds),
  );
  const accountIds = [...new Set(rows.map((row) => row.from_account_id))];
  const accountOf = firstUses(
    accountIds,
    accountsOf(db, accountIds, presentFor(present, viewer.accountId), NOTIFICATION_CHUNK),
  );
  for (const row of rows) {
    const account = accountOf(row.from_account_id);
    yield account === undefined
      ? undefined
      : {
          id: row.id,
          created_at: row.created_at,
          updated_at: row.updated_at,
          notifications_count: String(row.notifications_count),
          account,
          last_status:
            row.last_status_id === null || !shown.has(row.last_status_id)
              ? null
              : (statusOf(row.last_status_id) ?? null),
        };
  }
}

// without_suspended, newest first, paged by id (to_a_paginated_by_id). A page reads one window of readWindow(limit)
// from the cursor (notification_requests_account), then keeps available senders.
export const listNotificationRequests = userReadOperation<
  { page: PageQuery; present: PresentInput },
  Page<NotificationRequest>
>((db, { page, present }, _viewer, viewer) => {
  const ascending = page.minId !== undefined;
  const size = readWindow(page.limit);
  const window = singleWindow(
    db,
    `SELECT CAST(r.id AS TEXT) AS id FROM notification_requests r
		WHERE r.account_id = ?1 AND ${edgeRangeSql("r.id", "?2", "?3")}
		ORDER BY r.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
    size,
    viewer.accountId,
    page.maxId ?? null,
    page.minId ?? page.sinceId ?? null,
    size,
  );
  const rows =
    window.candidates.length === 0
      ? []
      : db.all<RequestRow>(
          `SELECT ${REQUEST_COLUMNS}
					FROM json_each(?2) c CROSS JOIN notification_requests r INDEXED BY notification_requests_account
						ON r.id = CAST(json_extract(c.value, '$.id') AS INTEGER)
					WHERE r.account_id = ?1 AND ${availableSql("r.from_account_id")}`,
          viewer.accountId,
          windowJson(window),
        );
  const shown = windowPage(window, rows, (row) => row.id, page.limit, ascending);
  return admittedPage(
    shown,
    ascending,
    (row) => row.id,
    (traversal) => admit(requestStream(db, viewer, traversal, present), STATUS_ARRAY_ANSWER_BYTES, true),
  );
});

// Whoever its sender (Mastodon's find has no without_suspended); anyone else's is not found. Rendered without
// relationships, so a boost as last status shows its original's flags (PresentOptions.proper).
export const getNotificationRequest = userReadOperation<
  { id: string; present: PresentInput },
  NotificationRequest | null
>((db, { id, present }, _viewer, viewer) => {
  if (!isIntegerKey(id)) {
    return null;
  }
  const row = db.first<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM notification_requests r WHERE r.account_id = ?1 AND r.id = CAST(?2 AS INTEGER)`,
    viewer.accountId,
    id,
  );
  return row === undefined
    ? null
    : (requestStream(db, viewer, [row], { ...present, proper: true }).next().value ?? null);
});

// Read as TEXT and bound back with CAST (DATA-6: an imported id may pass 2^53).
type Job = { id: string; account_id: string; from_account_id: string; kind: "accept" | "dismiss"; cursor: string };

// One batch: the next REQUEST_JOB_WINDOW of the sender's notifications by id, newest first, whoever they notify (so
// rows read are bounded however few are the recipient's); the recipient's filtered ones are unfiltered (accept: direct
// mentions join the recipient's conversations first, as push_to_conversations!) or deleted (dismiss). An accept
// unfilters only what notify would write now (notifiedSql, R15 at `now`) and the recipient has not cleared (keptSql),
// so a later batch never brings back what a block cleared, and a cleared mention joins no conversation. Done when the
// walk reaches the sender's first notification. The cursor is inclusive, the highest id still to read: a job starts at
// the newest notification and goes on below its window's lowest id, so no cursor passes an INTEGER's range; a window
// that reaches INT64_MIN ends it.
function jobBatch(db: Db, job: Job, now: string): void {
  const window = db.first<{ low: string | null; walked: number; bottom: number | null }>(
    `SELECT CAST(min(id) AS TEXT) AS low, count(*) AS walked, min(id) = -9223372036854775808 AS bottom FROM (
			SELECT id FROM notifications INDEXED BY notifications_from WHERE from_account_id = ?1 AND id <= CAST(?2 AS INTEGER)
			ORDER BY id DESC LIMIT ?3)`,
    job.from_account_id,
    job.cursor,
    REQUEST_JOB_WINDOW,
  );
  const low = window?.low ?? null;
  if (low !== null) {
    const range =
      "from_account_id = ?1 AND id >= CAST(?2 AS INTEGER) AND id <= CAST(?3 AS INTEGER) AND account_id = ?4 AND filtered = 1";
    const params = [job.from_account_id, low, job.cursor, job.account_id] as const;
    if (job.kind === "accept") {
      const shown = db.all<{ id: string; type: string; status_id: string | null }>(
        `SELECT CAST(n.id AS TEXT) AS id, n.type, n.status_id FROM notifications n INDEXED BY notifications_from
				WHERE n.from_account_id = ?1 AND n.id >= CAST(?2 AS INTEGER) AND n.id <= CAST(?3 AS INTEGER)
					AND n.account_id = ?4 AND n.filtered = 1
					AND ${keptSql("n")} AND ${notifiedSql("?4", "n.type", "n.from_account_id", "n.status_id", "?5", "NULL", "n.account_warning_id", "n.collection_item_id", "n.collection_id")}
				ORDER BY n.id DESC`,
        ...params,
        now,
      );
      for (const { type, status_id } of shown) {
        if (type === "mention" && status_id !== null) {
          addToConversation(db, job.account_id, status_id);
        }
      }
      db.run(
        `UPDATE notifications INDEXED BY notifications_account SET filtered = 0
				WHERE account_id = ?1 AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?2))`,
        job.account_id,
        JSON.stringify(shown.map((row) => row.id)),
      );
    } else {
      db.run(`DELETE FROM notifications INDEXED BY notifications_from WHERE ${range}`, ...params);
    }
  }
  if (low === null || (window?.walked ?? 0) < REQUEST_JOB_WINDOW || window?.bottom === 1) {
    db.run("DELETE FROM notification_request_jobs WHERE id = CAST(? AS INTEGER)", job.id);
    if (job.kind === "accept") {
      mergedIfDone(db, job.account_id, now);
    }
  } else {
    db.run(
      "UPDATE notification_request_jobs SET cursor = CAST(? AS INTEGER) - 1 WHERE id = CAST(? AS INTEGER)",
      low,
      job.id,
    );
  }
}

const JOB_COLUMNS = "CAST(id AS TEXT) AS id, account_id, from_account_id, kind, CAST(cursor AS TEXT) AS cursor";

// Each in its own savepoint (runJobItem, RES-5). `ids` null: any job, through nextJob.
function runJobs(db: Db, ids: readonly string[] | null, batches: number, now: number): void {
  for (let batch = 0; batch < batches; batch++) {
    const job =
      ids === null
        ? nextJob<Job>(db, NOTIFICATION_REQUEST_JOBS, now, { columns: JOB_COLUMNS })
        : // Each id read by key (CROSS JOIN: at most MAX_BULK_REQUESTS of them, whatever the statistics say).
          db.first<Job & { attempts: number }>(
            `SELECT CAST(j.id AS TEXT) AS id, j.account_id, j.from_account_id, j.kind,
							CAST(j.cursor AS TEXT) AS cursor, j.attempts
						FROM json_each(?2) v CROSS JOIN notification_request_jobs j ON j.id = CAST(v.value AS INTEGER)
						WHERE ${jobDueSql("j")} ORDER BY j.id LIMIT 1`,
            now,
            JSON.stringify(ids),
          );
    if (job === undefined) {
      return;
    }
    runJobItem(db, NOTIFICATION_REQUEST_JOBS, [job.id], job.attempts, now, () => jobBatch(db, job, iso(now)));
  }
}

// From the newest notification stored on down (the table in rowid order from its end, one row: NOT INDEXED keeps the
// plan off an index). null when no notification is stored. A pair has one job at most: the latest answer replaces an
// earlier job and applies to all the pair's remaining filtered notifications, so the outcome does not depend on round
// order. A dismiss that replaces the recipient's last accept job ends their pending merge (mergedIfDone); an accept
// replacing one does not.
function startJob(db: Db, kind: Job["kind"], accountId: string, fromId: string, now: string): string | null {
  const replaced = db.first<{ kind: Job["kind"] }>(
    "DELETE FROM notification_request_jobs WHERE account_id = ? AND from_account_id = ? RETURNING kind",
    accountId,
    fromId,
  );
  const id =
    db.first<{ id: string }>(
      `INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor, created_at)
			SELECT ?1, ?2, ?3, n.id, ?4
			FROM (SELECT id FROM notifications NOT INDEXED ORDER BY id DESC LIMIT 1) n
			RETURNING CAST(id AS TEXT) AS id`,
      accountId,
      fromId,
      kind,
      now,
    )?.id ?? null;
  if (replaced?.kind === "accept" && kind === "dismiss") {
    mergedIfDone(db, accountId, now);
  }
  return id;
}

// `notifications_merged` (UnfilterNotificationsWorker#notify_streaming!): on the recipient's transition to no pending
// accept job. Cancellation by the sender's purge (inbox.ts) emits nothing.
function mergedIfDone(db: Db, accountId: string, now: string): void {
  if (!pendingAccept(db, accountId)) {
    streamMerged(db, accountId, now);
  }
}

function pendingAccept(db: Db, accountId: string): boolean {
  return (
    db.first(
      "SELECT 1 AS x FROM notification_request_jobs WHERE account_id = ? AND kind = 'accept' LIMIT 1",
      accountId,
    ) !== undefined
  );
}

type Answered = { from_account_id: string };

function takeRequests(db: Db, accountId: string, ids: readonly string[]): Answered[] {
  return db.all<Answered>(
    `DELETE FROM notification_requests INDEXED BY notification_requests_account WHERE account_id = ?1
			AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?2)) RETURNING from_account_id`,
    accountId,
    JSON.stringify(ids.filter((id) => isIntegerKey(id))),
  );
}

// AcceptNotificationRequestService#call per request, then the first batches (a failed batch leaves the request's own
// writes committed).
function accept(db: Db, accountId: string, requests: readonly Answered[], now: number): void {
  const jobs: string[] = [];
  for (const { from_account_id } of requests) {
    db.run(
      `INSERT INTO notification_permissions (account_id, from_account_id, created_at) VALUES (?, ?, ?)
			ON CONFLICT DO NOTHING`,
      accountId,
      from_account_id,
      iso(now),
    );
    const job = startJob(db, "accept", accountId, from_account_id, iso(now));
    if (job !== null) {
      jobs.push(job);
    }
  }
  runJobs(db, jobs, REQUEST_JOB_BATCHES, now);
}

// DismissNotificationRequestService#call per request (the request already gone), then the first batches, as accept.
function dismiss(db: Db, accountId: string, requests: readonly Answered[], now: number): void {
  const jobs = requests.flatMap(({ from_account_id }) => {
    const job = startJob(db, "dismiss", accountId, from_account_id, iso(now));
    return job === null ? [] : [job];
  });
  runJobs(db, jobs, REQUEST_JOB_BATCHES, now);
}

export const acceptNotificationRequest = userWriteOperation<{ id: string; now: number }, boolean>(
  (db, { id, now }, { accountId }) => {
    const requests = takeRequests(db, accountId, [id]);
    accept(db, accountId, requests, now);
    return requests.length > 0;
  },
);

export const dismissNotificationRequest = userWriteOperation<{ id: string; now: number }, boolean>(
  (db, { id, now }, { accountId }) => {
    const requests = takeRequests(db, accountId, [id]);
    dismiss(db, accountId, requests, now);
    return requests.length > 0;
  },
);

// accept_bulk: ids that name none are ignored.
export const acceptNotificationRequests = userWriteOperation<{ ids: string[]; now: number }, null>(
  (db, { ids, now }, { accountId }) => {
    accept(db, accountId, takeRequests(db, accountId, ids), now);
    return null;
  },
);

// dismiss_bulk: ids that name none are ignored. Mastodon 4.5.21 destroys the requests and has
// FilteredNotificationCleanupWorker delete the filtered notifications (requests_controller.rb:47-50), as a single
// dismiss does.
export const dismissNotificationRequests = userWriteOperation<{ ids: string[]; now: number }, null>(
  (db, { ids, now }, { accountId }) => {
    dismiss(db, accountId, takeRequests(db, accountId, ids), now);
    return null;
  },
);

// No accept job left.
export const notificationRequestsMerged = userReadOperation<object, { merged: boolean }>(
  (db, _input, { accountId }) => ({ merged: !pendingAccept(db, accountId) }),
);

// At most REQUEST_JOB_BATCHES job batches and REMOVAL_BATCHES removal batches (notifications.ts runRemovals), each in
// its own savepoint, so a failed removal rolls back no job's batch (a family of its own in src/jobs/queue.ts). pending:
// a job or removal may run a batch now.
export const runNotificationRequestJobs = writeOperation<{ now: number }, { pending: boolean; delivers: boolean }>(
  (db, { now }) => {
    runJobs(db, null, REQUEST_JOB_BATCHES, now);
    const removals = runRemovals(db, REMOVAL_BATCHES, now);
    return {
      pending: removals || nextJob(db, NOTIFICATION_REQUEST_JOBS, now) !== undefined,
      delivers: false,
    };
  },
);

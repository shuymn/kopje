import type { Db } from "../db/sql";
import { notificationCollectionKeysPastBoundSql } from "../platform/stored-bounds";
import { type AccountWarning, presentAccountWarning } from "./account-warnings";
import { type Account, accountsOf, type Page, type PageQuery, presentFor, type PresentInput } from "./accounts";
import { adminAccountIdOnce } from "./admin-authority";
import { admit, admittedPage, firstUses, STATUS_ARRAY_ANSWER_BYTES } from "./answer-budget";
import {
  FILTERABLE_TYPES,
  keptFloorSql,
  keptSql,
  notificationPolicySql,
  notifiedSql,
  type PolicyChoice,
  statusReads,
  type WithVisibleStatus,
} from "./audience";
import { currentCredentialSql, type UserContext, userReadOperation, userWriteOperation } from "./auth";
import { type Collection, type DomainOf, domainReader, notifiedCollection } from "./collection-presenter";
import { addToConversation } from "./conversations";
import { isIntegerKey } from "./ids";
import { jobDueSql, nextJob, NOTIFICATION_CLEARS, NOTIFICATION_DISMISSALS, runJobItem } from "./job-attempts";
import { fallbackSet, type NotificationFallback, notificationFallback } from "./notification-fallback";
import { presentReport, type Report } from "./report-presenter";
import { presentation, type PresentOptions, type Status, statusStream } from "./status-presenter";
import { readWindow, windowJson, windowOf, windowPage } from "./windows";

// As Mastodon destroys them with the follow: by the natural key, whatever an imported row holds past it.
export const END_FOLLOW_NOTIFICATIONS_SQL =
  "DELETE FROM notifications INDEXED BY notifications_natural WHERE account_id = ?1 AND type IN ('follow', 'follow_request') AND from_account_id = ?2";

// Notifications of local users (Mastodon's v1 notifications), written by the operation that causes them in its
// transaction. Whether one is written, shown and pushed: R15 (shownSql in audience.ts), R31, R37, R42, R45, PUSH-3.
// A filtered notification is kept apart from the lists, counts and pushes until its request is accepted.

export type NotificationType =
  | "mention"
  | "status"
  | "reblog"
  | "favourite"
  | "follow"
  | "follow_request"
  | "update"
  | "poll"
  | "quote"
  | "quoted_update"
  | "admin.report"
  | "moderation_warning"
  | "added_to_collection"
  | "collection_update";

export type Notification = {
  id: string;
  type: string;
  created_at: string;
  // Mastodon 4.5's REST::NotificationSerializer#group_key: the notification's group, or `ungrouped-<id>`.
  group_key: string;
  // REST::NotificationSerializer#filtered?: true on a notification the recipient's policy filtered, else absent.
  filtered?: true;
  fallback?: NotificationFallback;
  account: Account;
  status?: Status;
  report?: Report;
  moderation_warning?: AccountWarning;
  // REST::NotificationSerializer#collection_type?, as R45 shows it to the recipient.
  collection?: Collection;
};

export const COLLECTION_TYPES: ReadonlySet<string> = new Set(["added_to_collection", "collection_update"]);

export type NotifyInput = {
  recipientId: string;
  type: NotificationType;
  fromId: string;
  statusId: string | null;
  reportId?: string;
  accountWarningId?: string;
  collectionItemId?: string;
  collectionId?: string;
  // Mastodon's `silenced` option (LocalNotificationWorker to NotifyService): the policy's limited accounts condition
  // applies.
  limited?: boolean;
  now: number;
};

// R15, R31; the policy drops and filters as NotifyService#drop? and #filter?. The natural key makes a repeat a no-op,
// except an edit (`update`, `quoted_update`, `collection_update`), which replaces the previous one with a newer id, as
// LocalNotificationWorker does; an edit the rule refuses leaves the previous one as it is.
export function notify(db: Db, input: NotifyInput): void {
  const now = new Date(input.now).toISOString();
  // The OAuth admin, for R37 in the rule.
  const admin = input.type === "admin.report" ? adminAccountIdOnce(db) : null;
  const reportId = input.reportId ?? null;
  const accountWarningId = input.accountWarningId ?? null;
  const collectionItemId = input.collectionItemId ?? null;
  const collectionId = input.collectionId ?? null;
  if (input.type === "update" || input.type === "quoted_update") {
    const eligible = db.first(
      `SELECT 1 AS ok WHERE ${notifiedSql("?1", "?5", "?2", "?3", "?4", "NULL", "NULL", "NULL", "NULL")}`,
      input.recipientId,
      input.fromId,
      input.statusId,
      now,
      input.type,
    );
    if (eligible === undefined) {
      return;
    }
    db.run(
      `DELETE FROM notifications INDEXED BY notifications_natural
			WHERE account_id = ?1 AND type = ?2 AND from_account_id = ?3 AND IFNULL(status_id, '') = ?4 AND status_id = ?4`,
      input.recipientId,
      input.type,
      input.fromId,
      input.statusId,
    );
  }
  if (input.type === "collection_update") {
    const eligible = db.first(
      `SELECT 1 AS ok WHERE ${notifiedSql("?1", "'collection_update'", "?2", "NULL", "?3", "NULL", "NULL", "NULL", "?4")}`,
      input.recipientId,
      input.fromId,
      now,
      collectionId,
    );
    if (eligible === undefined) {
      return;
    }
    db.run(
      `DELETE FROM notifications INDEXED BY notifications_collection WHERE collection_id = ?2 AND account_id = ?1`,
      input.recipientId,
      collectionId,
    );
  }
  const policy = !FILTERABLE_TYPES.includes(input.type)
    ? "accept"
    : (db.first<{ policy: PolicyChoice }>(
        `SELECT ${notificationPolicySql("?1", "?2", "?3", "?4", "?5", "?6")} AS policy`,
        input.recipientId,
        input.type,
        input.fromId,
        input.statusId,
        now,
        input.limited === true ? 1 : 0,
      )?.policy ?? "accept");
  if (policy === "drop") {
    return;
  }
  const filtered = policy === "filter";
  // A hidden row of the natural key is deleted, so the notification is written again with a new id rather than lost to
  // the conflict.
  db.run(
    `DELETE FROM notifications INDEXED BY notifications_natural
			WHERE account_id = ?1 AND type = ?2 AND from_account_id = ?3 AND IFNULL(status_id, '') = IFNULL(?4, '') AND IFNULL(report_id, 0) = IFNULL(CAST(?5 AS INTEGER), 0)
			AND IFNULL(account_warning_id, 0) = IFNULL(CAST(?6 AS INTEGER), 0)
			AND IFNULL(collection_item_id, '') = IFNULL(?7, '') AND IFNULL(collection_id, '') = IFNULL(?8, '')
			AND NOT ${keptSql("notifications")}`,
    input.recipientId,
    input.type,
    input.fromId,
    input.statusId,
    reportId,
    accountWarningId,
    collectionItemId,
    collectionId,
  );
  // DATA-6.
  const inserted = db.all<{ id: string }>(
    `INSERT INTO notifications (account_id, type, from_account_id, status_id, report_id, account_warning_id,
			collection_item_id, collection_id, created_at, group_key, filtered)
		SELECT ?1, ?2, ?3, ?4, CAST(?9 AS INTEGER), CAST(?10 AS INTEGER), ?11, ?12, ?5, ?6, ?7
		WHERE EXISTS (SELECT 1 FROM local_accounts WHERE account_id = ?1)
			AND NOT (${notificationCollectionKeysPastBoundSql("?2", "?11", "?12")})
			AND ${notifiedSql("?1", "?2", "?3", "?4", "?5", "?8", "CAST(?10 AS INTEGER)", "?11", "?12")}
		ON CONFLICT DO NOTHING RETURNING CAST(id AS TEXT) AS id`,
    input.recipientId,
    input.type,
    input.fromId,
    input.statusId,
    now,
    filtered ? null : groupKeyOf(db, input),
    filtered ? 1 : 0,
    admin,
    reportId,
    accountWarningId,
    collectionItemId,
    collectionId,
  );
  for (const { id } of inserted) {
    if (filtered) {
      if ((input.type === "mention" || input.type === "quote") && input.statusId !== null) {
        openRequest(db, input.recipientId, input.fromId, input.statusId, now);
      }
      continue;
    }
    // VIS-10: a push only for a row inserted now, never for a repeat.
    queuePushes(db, id, input.now);
    // NotifyService#push_to_conversation!: a direct status the recipient is notified of joins their conversation.
    if (input.type === "mention" && input.statusId !== null) {
      addToConversation(db, input.recipientId, input.statusId);
    }
  }
}

// NotificationRequest::MAX_MEANINGFUL_COUNT.
export const MAX_MEANINGFUL_COUNT = 100;

// NotifyService#update_notification_request!; Kopje counts each filtered mention as it is written, up to the same
// 100, rather than recounting on each save.
function openRequest(db: Db, recipientId: string, fromId: string, statusId: string, now: string): void {
  db.run(
    `INSERT INTO notification_requests (account_id, from_account_id, last_status_id, notifications_count, created_at,
			updated_at)
		VALUES (?1, ?2, ?3, 1, ?4, ?4)
		ON CONFLICT (account_id, from_account_id) DO UPDATE SET last_status_id = excluded.last_status_id,
			notifications_count = min(notifications_count + 1, ?5), updated_at = excluded.updated_at`,
    recipientId,
    fromId,
    statusId,
    now,
    MAX_MEANINGFUL_COUNT,
  );
}

// Notification::GROUPABLE_NOTIFICATION_TYPES, less admin.sign_up, which Kopje never notifies.
export const GROUPABLE_TYPES: readonly NotificationType[] = ["favourite", "reblog", "follow"];

// How many hours a group may span (Notification::Groups::MAXIMUM_GROUP_SPAN_HOURS).
const GROUP_SPAN_HOURS = 12;

// Notification#set_group_key!. Mastodon keeps the last hour of each kind in Redis; here it is the newest hour with a
// notification the recipient has neither cleared nor dismissed, so a dismissed or cleared group is not joined.
function groupKeyOf(db: Db, input: NotifyInput): string | null {
  if (!GROUPABLE_TYPES.includes(input.type)) {
    return null;
  }
  const kind = input.type === "follow" ? input.type : `${input.type}-${input.statusId ?? ""}`;
  const hour = Math.floor(input.now / 3_600_000);
  const previous = db.first<{ hour: number }>(
    `WITH RECURSIVE h(hour) AS (SELECT CAST(?3 AS INTEGER) UNION ALL SELECT hour - 1 FROM h WHERE hour > ?3 - ?4 + 1)
		SELECT hour FROM h WHERE EXISTS (SELECT 1 FROM notifications
			WHERE account_id = ?1 AND group_key = ?2 || '-' || h.hour AND group_key IS NOT NULL
				AND id > ${keptFloorSql("?1", "?2 || '-' || h.hour")})
		ORDER BY hour DESC LIMIT 1`,
    input.recipientId,
    kind,
    hour,
    GROUP_SPAN_HOURS,
  );
  return `${kind}-${previous?.hour ?? hour}`;
}

// At most this many pushes wait at once (RES-4); a notification beyond it gets no push, but is still written.
export const MAX_PUSH_BACKLOG = 1000;

// Web::PushSubscription#pushable?; a token of an earlier credential epoch gets no push.
export function pushWantedSql(p: string, t: string, n: string, now: string): string {
  return `(${t}.kind = 'access' AND ${t}.account_id = ${n}.account_id
		AND (${t}.expires_at IS NULL OR ${t}.expires_at > ${now}) AND ${currentCredentialSql(t)}
		AND json_extract(${p}.alerts, '$."' || ${n}.type || '"') IS 1
		AND (${p}.policy = 'all'
			OR (${p}.policy = 'followed' AND EXISTS (SELECT 1 FROM follows pf
				WHERE pf.account_id = ${n}.account_id AND pf.target_account_id = ${n}.from_account_id AND pf.state = 'accepted'))
			OR (${p}.policy = 'follower' AND EXISTS (SELECT 1 FROM follows pf
				WHERE pf.account_id = ${n}.from_account_id AND pf.target_account_id = ${n}.account_id AND pf.state = 'accepted'))))`;
}

// No index reaches an account's subscriptions, so the join is left to the statistics.
function queuePushes(db: Db, id: string, now: number): void {
  const waiting =
    db.first<{ n: number }>("SELECT count(*) AS n FROM (SELECT 1 FROM push_deliveries LIMIT ?)", MAX_PUSH_BACKLOG)?.n ??
    0;
  if (waiting >= MAX_PUSH_BACKLOG) {
    return;
  }
  db.run(
    `INSERT INTO push_deliveries (subscription_id, notification_id, next_attempt_at, updated_at)
		SELECT p.id, n.id, ?2, ?2 FROM notifications n
			JOIN oauth_tokens t ON t.account_id = n.account_id
			JOIN push_subscriptions p ON p.token_hash = t.token_hash
		WHERE n.id = CAST(?1 AS INTEGER) AND ${pushWantedSql("p", "t", "n", "?3")}
		ORDER BY p.id LIMIT ?4
		ON CONFLICT DO NOTHING`,
    id,
    now,
    new Date(now).toISOString(),
    MAX_PUSH_BACKLOG - waiting,
  );
}

type NotificationRow = {
  id: string;
  type: string;
  from_account_id: string;
  status_id: string | null;
  report_id: string | null;
  account_warning_id: string | null;
  created_at: string;
  group_key: string | null;
  filtered: 0 | 1;
};

// `filtered` has INTEGER affinity but no CHECK, so only integer 1 reads as filtered.
export const NOTIFICATION_COLUMNS = {
  id: "CAST(n.id AS TEXT)",
  type: "n.type",
  from_account_id: "n.from_account_id",
  created_at: "n.created_at",
  group_key: "n.group_key",
  filtered: "CASE WHEN typeof(n.filtered) = 'integer' AND n.filtered = 1 THEN 1 ELSE 0 END",
  report_id: "CAST(n.report_id AS TEXT)",
  account_warning_id: "CAST(n.account_warning_id AS TEXT)",
};

export const NOTIFICATION_CHUNK = 2;

// Undefined for one the presenter cannot show, as Mastodon leaves out a notification it cannot render.
function* notificationStream(
  db: Db,
  rows: readonly WithVisibleStatus<NotificationRow, "status_id">[],
  viewer: UserContext,
  present: PresentInput & Pick<PresentOptions, "proper">,
  fallback: ReadonlySet<string>,
  domainOf: DomainOf,
): Generator<Notification | undefined, undefined> {
  const statusIds = [...new Set(rows.flatMap((row) => (row.status_id === null ? [] : [row.status_id])))];
  const shared = presentation(db, statusIds, { ...present, viewer });
  const statusOf = firstUses(statusIds, statusStream(db, shared, statusIds));
  const accountIds = [...new Set(rows.map((row) => row.from_account_id))];
  const accountOf = firstUses(
    accountIds,
    accountsOf(db, accountIds, presentFor(present, viewer.accountId), NOTIFICATION_CHUNK),
  );
  for (const row of rows) {
    const account = accountOf(row.from_account_id);
    const status = row.status_id === null ? undefined : statusOf(row.status_id);
    const report =
      row.report_id === null ? undefined : presentReport(db, row.report_id, presentFor(present, viewer.accountId));
    const warning = warningOf(db, row, viewer.accountId, account);
    const collection = COLLECTION_TYPES.has(row.type)
      ? notifiedCollection(db, row.id, viewer.accountId, present.origin, domainOf)
      : null;
    if (
      account === undefined ||
      (row.status_id !== null && status === undefined) ||
      (row.report_id !== null && report === undefined) ||
      warning === null ||
      collection === undefined
    ) {
      yield undefined;
      continue;
    }
    const presented = fallback.has(row.type)
      ? notificationFallback(db, row.type, {
          accountId: row.from_account_id,
          targetId: report?.target_account.id ?? null,
          origin: present.origin,
        })
      : undefined;
    yield {
      id: row.id,
      type: row.type,
      created_at: row.created_at,
      group_key: row.group_key ?? `ungrouped-${row.id}`,
      ...(row.filtered === 1 ? { filtered: true as const } : {}),
      ...(presented === undefined ? {} : { fallback: presented }),
      account,
      ...(status === undefined ? {} : { status }),
      ...(report === undefined ? {} : { report }),
      ...(warning === undefined ? {} : { moderation_warning: warning }),
      ...(collection === null ? {} : { collection }),
    };
  }
}

// R42: the sender stands for the warning's target.
export function warningOf(
  db: Db,
  row: { type: string; from_account_id: string; account_warning_id: string | null },
  recipientId: string,
  account: Account | undefined,
): AccountWarning | null | undefined {
  if (row.type !== "moderation_warning") {
    return undefined;
  }
  if (row.account_warning_id === null || account === undefined || row.from_account_id !== recipientId) {
    return null;
  }
  return presentAccountWarning(db, row.account_warning_id, account) ?? null;
}

export type ListNotificationsInput = {
  page: PageQuery;
  types: string[];
  excludeTypes: string[];
  accountId: string | null;
  // include_filtered; a sender (account_id) shows filtered ones too (Notification.browserable).
  includeFiltered: boolean;
  fallbackTypes?: string[];
  present: PresentInput;
};

export type ShownColumns = Omit<NotificationRow, "status_id">;

export type Scope = { includeFiltered: boolean; range?: { max: string; min: string }; group?: string };

// Candidates first (windows.ts), then the rule (R15) over those alone.
export function shownWindow(
  db: Db,
  viewer: UserContext,
  scope: Scope,
  where: string,
  tail: string,
  ...params: (string | number | null)[]
) {
  const read = statusReads(viewer, { viewer: "?1", now: "?2" });
  const candidates = read
    .notificationWindow(db, { ...scope, where, tail }, viewer.accountId, viewer.now, ...params)
    .map((row) => row.id);
  const shown =
    candidates.length === 0
      ? []
      : read.notifications<ShownColumns>(
          db,
          {
            where: "",
            within: "?3",
            includeFiltered: scope.includeFiltered,
            columns: NOTIFICATION_COLUMNS,
            admin: adminAccountIdOnce(db),
          },
          viewer.accountId,
          viewer.now,
          windowJson(windowOf(candidates, candidates.length)),
        );
  const byId = new Map(shown.map((row) => [row.id, row]));
  return { rows: candidates.flatMap((id) => byId.get(id) ?? []), candidates };
}

export const listNotifications = userReadOperation<ListNotificationsInput, Page<Notification>>(
  (db, input, _viewer, viewer) => {
    const { page } = input;
    // A limit of 0 reads none, as Mastodon's to_a_paginated_by_id (LIMIT 0).
    if (page.limit === 0) {
      return { items: [], newest: null, oldest: null };
    }
    const ascending = page.minId !== undefined;
    const size = readWindow(page.limit);
    const { rows, candidates } = shownWindow(
      db,
      viewer,
      { includeFiltered: input.includeFiltered || input.accountId !== null, range: { max: "?3", min: "?4" } },
      `(?5 IS NULL OR n.type IN (SELECT value FROM json_each(?5)))
			AND n.type NOT IN (SELECT value FROM json_each(?6))
			AND (?7 IS NULL OR n.from_account_id = ?7)`,
      `ORDER BY n.id ${ascending ? "ASC" : "DESC"} LIMIT ?8`,
      page.maxId ?? null,
      page.minId ?? page.sinceId ?? null,
      input.types.length === 0 ? null : JSON.stringify(input.types),
      JSON.stringify(input.excludeTypes),
      input.accountId,
      size,
    );
    const shown = windowPage(windowOf(candidates, size), rows, (row) => row.id, page.limit, ascending);
    const domainOf = domainReader(db);
    return admittedPage(
      shown,
      ascending,
      (row) => row.id,
      (traversal) =>
        admit(
          notificationStream(db, traversal, viewer, input.present, fallbackSet(input.fallbackTypes), domainOf),
          STATUS_ARRAY_ANSWER_BYTES,
          true,
        ),
    );
  },
);

export const getNotification = userReadOperation<
  { id: string; present: PresentInput; fallbackTypes?: string[] },
  Notification | null
>(
  // Api::V1::NotificationsController#show renders without relationships, so a boost shows its original's flags.
  (db, { id, present, fallbackTypes }, _viewer, viewer) =>
    notificationById(db, viewer, id, { ...present, proper: true }, true, fallbackSet(fallbackTypes), domainReader(db)),
);

// R33; without a fallback, as NotifyService renders the event without supported types.
export function streamedNotification(
  db: Db,
  viewer: UserContext,
  id: string,
  present: PresentInput,
  domainOf: DomainOf = domainReader(db),
): Notification | null {
  // NotifyService#push_to_streaming_api! renders without relationships (InlineRenderer).
  return notificationById(db, viewer, id, { ...present, proper: true }, false, new Set(), domainOf);
}

// R33; Mastodon's FanOutOnWriteService#notify_about_update! streams an edit to each account a mention notified.
export function mentionedStatus(db: Db, viewer: UserContext, statusId: string) {
  const read = statusReads(viewer, { viewer: "?1", now: "?3" });
  const rows = read.notifications<{ id: number }>(
    db,
    {
      where: `n.id = (SELECT nm.id FROM main.notifications nm WHERE nm.account_id = ?1 AND nm.type = 'mention'
					AND nm.from_account_id = (SELECT ms.account_id FROM main.statuses ms WHERE ms.id = ?2)
					AND IFNULL(nm.status_id, '') = ?2)
				AND n.type = 'mention' AND n.status_id = ?2`,
      columns: { id: "n.id" },
      includeFiltered: false,
      // Only a mention is read, which the admin arm of R15 does not touch.
      admin: null,
    },
    viewer.accountId,
    statusId,
    viewer.now,
  );
  return rows[0]?.status_id ?? null;
}

function notificationById(
  db: Db,
  viewer: UserContext,
  id: string,
  present: PresentInput & Pick<PresentOptions, "proper">,
  includeFiltered: boolean,
  fallback: ReadonlySet<string>,
  domainOf: DomainOf,
): Notification | null {
  if (!isIntegerKey(id)) {
    return null;
  }
  const read = statusReads(viewer, { viewer: "?1", now: "?3" });
  const rows = read.notifications<Omit<NotificationRow, "status_id">>(
    db,
    {
      where: "n.id = CAST(?2 AS INTEGER)",
      columns: NOTIFICATION_COLUMNS,
      includeFiltered,
      admin: adminAccountIdOnce(db),
    },
    viewer.accountId,
    id,
    viewer.now,
  );
  return notificationStream(db, rows, viewer, present, fallback, domainOf).next().value ?? null;
}

export const dismissNotification = userWriteOperation<{ id: string }, boolean>((db, { id }, { accountId }) => {
  if (!isIntegerKey(id)) {
    return false;
  }
  return db.run("DELETE FROM notifications WHERE account_id = ? AND id = CAST(? AS INTEGER)", accountId, id) > 0;
});

export const clearNotifications = userWriteOperation<object, null>((db, _input, { accountId, now }) => {
  removeNotifications(db, accountId, null, now);
  return null;
});

// Clearing and dismissing a group delete any number of notifications, so the request records the highest id, which
// R15 hides at once, and the rows go in bounded batches (RES-6, RES-7).
export const REMOVAL_WINDOW = 500;
export const REMOVAL_BATCHES = 4;

// max_id is read as TEXT (DATA-6); `attempts` is its retry state (RES-5).
type Removal = { account_id: string; group_key: string | null; max_id: string; attempts: number };

const removalTable = (removal: Removal) => (removal.group_key === null ? NOTIFICATION_CLEARS : NOTIFICATION_DISMISSALS);

const removalKey = (removal: Removal) =>
  removal.group_key === null ? [removal.account_id] : [removal.account_id, removal.group_key];

// A record raised to a newer notification is a new decision, with a fresh retry state (RES-5).
export function removeNotifications(db: Db, accountId: string, groupKey: string | null, now: number): void {
  const fresh = `attempts = CASE WHEN excluded.max_id > max_id THEN 0 ELSE attempts END,
		due_at = CASE WHEN excluded.max_id > max_id THEN NULL ELSE due_at END`;
  const returning = `CAST(max_id AS TEXT) AS max_id, attempts, ${jobDueSql()} AS due`;
  const removal =
    groupKey === null
      ? db.first<Removal & { due: number }>(
          `INSERT INTO notification_clears (account_id, max_id)
					SELECT ?2, id FROM (SELECT id FROM notifications WHERE account_id = ?2 ORDER BY id DESC LIMIT 1) WHERE true
					ON CONFLICT (account_id) DO UPDATE SET max_id = max(max_id, excluded.max_id), ${fresh}
					RETURNING account_id, NULL AS group_key, ${returning}`,
          now,
          accountId,
        )
      : db.first<Removal & { due: number }>(
          `INSERT INTO notification_dismissals (account_id, group_key, max_id)
					SELECT ?2, ?3, id FROM (SELECT id FROM notifications
						WHERE account_id = ?2 AND group_key = ?3 AND group_key IS NOT NULL ORDER BY id DESC LIMIT 1) WHERE true
					ON CONFLICT (account_id, group_key) DO UPDATE SET max_id = max(max_id, excluded.max_id), ${fresh}
					RETURNING account_id, group_key, ${returning}`,
          now,
          accountId,
          groupKey,
        );
  if (removal === undefined || removal.due !== 1) {
    return;
  }
  let attempts = removal.attempts;
  for (let batch = 0; batch < REMOVAL_BATCHES; batch++) {
    const ran = removalItem(db, { ...removal, attempts }, now);
    if (!ran.ok || !ran.value) {
      return;
    }
    attempts = 0;
  }
}

function removalBatch(db: Db, removal: Removal): boolean {
  const ids =
    removal.group_key === null
      ? db.all<{ id: number }>(
          `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE account_id = ? AND id <= CAST(? AS INTEGER)
						ORDER BY id DESC LIMIT ?) RETURNING id`,
          removal.account_id,
          removal.max_id,
          REMOVAL_WINDOW,
        )
      : db.all<{ id: number }>(
          `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE account_id = ? AND group_key = ?
						AND group_key IS NOT NULL AND id <= CAST(? AS INTEGER) ORDER BY id DESC LIMIT ?) RETURNING id`,
          removal.account_id,
          removal.group_key,
          removal.max_id,
          REMOVAL_WINDOW,
        );
  if (ids.length === REMOVAL_WINDOW) {
    return true;
  }
  if (removal.group_key === null) {
    db.run("DELETE FROM notification_clears WHERE account_id = ?", removal.account_id);
  } else {
    db.run(
      "DELETE FROM notification_dismissals WHERE account_id = ? AND group_key = ?",
      removal.account_id,
      removal.group_key,
    );
  }
  return false;
}

// RES-5.
function removalItem(db: Db, removal: Removal, now: number) {
  return runJobItem(db, removalTable(removal), removalKey(removal), removal.attempts, now, () =>
    removalBatch(db, removal),
  );
}

export function runRemovals(db: Db, batches: number, now: number): boolean {
  const clear = () =>
    nextJob<Removal>(db, NOTIFICATION_CLEARS, now, {
      columns: "account_id, NULL AS group_key, CAST(max_id AS TEXT) AS max_id",
    });
  const dismissal = () =>
    nextJob<Removal>(db, NOTIFICATION_DISMISSALS, now, {
      columns: "account_id, group_key, CAST(max_id AS TEXT) AS max_id",
    });
  for (let batch = 0; batch < batches; batch++) {
    const removal = batch % 2 === 0 ? (clear() ?? dismissal()) : (dismissal() ?? clear());
    if (removal === undefined) {
      return false;
    }
    removalItem(db, removal, now);
  }
  return clear() !== undefined || dismissal() !== undefined;
}

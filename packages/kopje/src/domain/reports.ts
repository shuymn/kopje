import { ACCOUNTS_ID_INDEX, ACCOUNTS_URI_INDEX, STATUSES_URI_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { blockedDomain } from "../platform/domain-name";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { railsBlank } from "../platform/rails-blank";
import type { ImportAuthority } from "../platform/store-admin";
import { REPORT_COLLECTION_IDS } from "../platform/stored-bounds";
import {
  accountUrl,
  type Page,
  type PageQuery,
  presentAccountById,
  presentFor,
  type PresentInput,
  resolveAccountId,
} from "./accounts";
import { flagActivity, instanceActorUri, recordOutbound } from "./activities";
import { type AdminAccount, adminAccountStream } from "./admin-account-presenter";
import { accessAdminRefusal, adminAccountIdOnce } from "./admin-authority";
import { admit, jsonBytes, STATUS_ARRAY_ANSWER_BYTES } from "./answer-budget";
import { availableSql, type ReachedAccount, reachAccount, remoteReportStatusIds, reportForwardees } from "./audience";
import {
  ADMIN_PERMISSION,
  type Admin,
  adminReadOperation,
  adminWriteOperation,
  userWriteOperation,
  viewerOf,
} from "./auth";
import { collectionUris, flaggedCollections, reportedCollectionIds } from "./collections";
import { type InstanceRule, parseRules } from "./instance";
import { reportsRejected } from "./instance-domain-blocks";
import { logAction } from "./moderation-log";
import { notify } from "./notifications";
import { readOperation } from "./operation";
import { actorUriSql, usernameSql } from "./profile-bounds";
import { type Report, type ReportRow, REPORT_COLUMNS, userReport } from "./report-presenter";
import { LARGE_ITEM_CHUNKS, presentation, type Status, statusStream } from "./status-presenter";
import { accountStatusIds } from "./timelines";
import { edgeRangeSql } from "./windows";

// Reports (Mastodon 4.5's Api::V1::ReportsController, ReportService and Report): R34, R37 (docs/visibility.md).
// The instance actor signs a forwarded Flag (report_service.rb:98-100), so the reporter is not named; it is delivered
// by each server's shared inbox when the account has one, where Mastodon posts to the reported account's own inbox.
// RES-7: Mastodon sets no bound on status_ids or forward_to_domains.

export const MAX_REPORT_STATUSES = 100;
export const MAX_FORWARD_DOMAINS = 100;
export const MAX_REPORT_COLLECTIONS = REPORT_COLLECTION_IDS;
// Report::COMMENT_SIZE_LIMIT (app/models/report.rb:30).
const MAX_REPORT_COMMENT = 1_000;

// Report's category enum (app/models/report.rb:62-67).
const CATEGORIES = new Set(["other", "spam", "legal", "violation"]);

export type ReportInput = {
  account: string;
  statusIds: string[];
  collectionIds: string[];
  comment: string | undefined;
  category: string | undefined;
  ruleIds: string[];
  forward: boolean;
  forwardToDomains: string[] | null;
  present: PresentInput;
  now: number;
};

export type ReportResult =
  | { status: "ok"; report: Report }
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] };

// Rails' blank?, which `presence` reads.
const blank = (value: string | undefined): boolean => value === undefined || railsBlank(value);

export const createReport = userWriteOperation<ReportInput, ReportResult>((db, input, _viewer, viewer) => {
  const target = resolveAccountId(db, input.account);
  if (target === null) {
    return { status: "not_found" };
  }
  const account = db.first<{ domain: string | null; uri: string }>(
    `SELECT domain, uri FROM accounts WHERE id = ?1 AND ${availableSql("?1")}`,
    target,
  );
  if (account === undefined) {
    return { status: "not_found" };
  }
  // A JSON empty array reads as one blank value (params.ts); Mastodon's JSON body sends none.
  const statusIds = [...new Set(input.statusIds.filter((id) => id !== ""))];
  const ruleIds = input.ruleIds.filter((id) => id !== "");
  const bounds = [
    ...(statusIds.length > MAX_REPORT_STATUSES
      ? [`Status ids is too long (maximum is ${MAX_REPORT_STATUSES} statuses)`]
      : []),
    ...((input.forwardToDomains?.length ?? 0) > MAX_FORWARD_DOMAINS
      ? [`Forward to domains is too long (maximum is ${MAX_FORWARD_DOMAINS} domains)`]
      : []),
  ];
  if (bounds.length > 0) {
    return { status: "invalid", errors: bounds };
  }
  const statuses = accountStatusIds(db, viewer, target, statusIds);
  if (statuses.length !== statusIds.length) {
    return { status: "not_found" };
  }
  const requestedCollections = [...new Set(input.collectionIds.filter((id) => id !== ""))];
  const collectionIds =
    requestedCollections.length > MAX_REPORT_COLLECTIONS
      ? null
      : reportedCollectionIds(db, target, requestedCollections);
  if (collectionIds === null) {
    return { status: "not_found" };
  }
  const category = ruleIds.length > 0 ? "violation" : blank(input.category) ? "other" : (input.category as string);
  const comment = blank(input.comment) ? "" : (input.comment as string);
  const errors = validate(db, { category, comment, ruleIds });
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }

  const forward = input.forward && account.domain !== null;
  const domains = [
    ...new Set((input.forwardToDomains ?? [account.domain ?? ""]).flatMap((domain) => blockedDomain(domain) ?? [])),
  ];
  const forwarded = forward && account.domain !== null && domains.includes(account.domain);
  const domain = instanceDomain(db, input.present);
  const uri = `${instanceActorUri(domain)}#reports/${crypto.randomUUID()}`;
  const row = db.first<ReportRow>(
    `INSERT INTO reports (account_id, target_account_id, status_ids, collection_ids, comment, category, rule_ids,
			forwarded, uri, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${REPORT_COLUMNS}`,
    viewer.accountId,
    target,
    JSON.stringify(statusIds),
    collectionIds.length === 0 ? null : JSON.stringify(collectionIds),
    comment,
    category,
    ruleIds.length === 0 ? null : JSON.stringify(ruleIds),
    forwarded ? 1 : 0,
    uri,
    new Date(input.now).toISOString(),
  )!;
  notifyStaff(db, row, input.now);
  if (forward) {
    const recipients = reportForwardees(db, target, statusIds, domains);
    if (recipients.length > 0) {
      recordOutbound(
        db,
        viewer.accountId,
        flagActivity({
          id: uri,
          actorUri: instanceActorUri(domain),
          targetUri: account.uri,
          statusUris: statuses.map((status) => status.uri),
          collectionUris: collectionUris(db, collectionIds),
          comment,
          recipients,
        }),
        input.now,
      );
    }
  }
  return {
    status: "ok",
    report: userReport(row, presentAccountById(db, target, presentFor(input.present, viewer.accountId))!),
  };
});

// ---- Remote reports: an inbound Flag (Mastodon's ActivityPub::Activity::Flag, app/lib/activitypub/activity/flag.rb).
// Misskey sends one from its system actor, an Application, with the comment as plain text
// (AbuseReportService.ts:121-143).

// RES-7. Mastodon reads them all.
export const MAX_FLAG_OBJECTS = 1 + MAX_REPORT_STATUSES + MAX_REPORT_COLLECTIONS;
// ActivityPub::Activity::Flag::COMMENT_SIZE_LIMIT (flag.rb:4), in code points.
export const MAX_REMOTE_REPORT_COMMENT = 5_000;
// RES-7. Per actor, not per server: Mastodon and Misskey send Flags from one instance or system actor.
export const MAX_UNRESOLVED_REMOTE_REPORTS = 100;

// Mastodon's `content[0...5000]` and `presence || ''`. Plain text, never rendered as HTML.
export function reportComment(content: unknown): string {
  if (typeof content !== "string") {
    return "";
  }
  const cut = [...content.toWellFormed()].slice(0, MAX_REMOTE_REPORT_COMMENT).join("");
  return blank(cut) ? "" : cut;
}

export function flagObjects(listed: readonly string[]): string[] {
  return [...new Set(listed.slice(0, MAX_FLAG_OBJECTS))].filter((uri) => withinIdentityBound(uri, ACTIVITY_ID_LIMIT));
}

export type RemoteFlag = { id: string; objects: readonly string[]; content: string };

export type FiledReports = { filed: boolean; reason: string };

// R34, ID-5, ID-6, ID-7, RES-2, RES-7. Rechecks the Worker-parsed bounds for direct RPC callers.
export function fileRemoteReports(
  db: Db,
  actor: { id: string; domain: string },
  flag: RemoteFlag,
  now: number,
): FiledReports {
  if (!withinIdentityBound(flag.id, ACTIVITY_ID_LIMIT)) {
    return { filed: false, reason: "id-past-bound" };
  }
  if (reportsRejected(db, actor.domain)) {
    return { filed: false, reason: "reports-rejected" };
  }
  const objects = JSON.stringify(flagObjects(flag.objects));
  // RES-7
  const accounts = db.all<{ id: string; local: number; available: number }>(
    `SELECT a.id, a.domain IS NULL AS local, ${availableSql("a.id")} AS available
		FROM json_each(?1) j CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_URI_INDEX} ON a.uri = j.value ORDER BY j.key`,
    objects,
  );
  const statuses = db.all<{ id: string; account_id: string; replies_to_local: number }>(
    `SELECT s.id, s.account_id,
			EXISTS (SELECT 1 FROM local_accounts l WHERE l.account_id = s.in_reply_to_account_id) AS replies_to_local
		FROM json_each(?1) j CROSS JOIN statuses s INDEXED BY ${STATUSES_URI_INDEX} ON s.uri = j.value
		WHERE s.reblog_of_id IS NULL ORDER BY j.key`,
    objects,
  );
  const collections = flaggedCollections(db, flagObjects(flag.objects));
  const repliesToLocal = (target: string) =>
    statuses.some((status) => status.account_id === target && status.replies_to_local === 1);
  const distinct = [
    ...new Set(
      accounts
        .filter((account) => account.available === 1 && (account.local === 1 || repliesToLocal(account.id)))
        .map((account) => account.id),
    ),
  ];
  if (distinct.length === 0) {
    return { filed: false, reason: "no-target" };
  }
  const filed = new Set(
    db
      .all<{ target: string }>(
        `SELECT target_account_id AS target FROM reports
				WHERE uri = ?1 AND target_account_id IN (SELECT value FROM json_each(?2))`,
        flag.id,
        JSON.stringify(distinct),
      )
      .map((row) => row.target),
  );
  const fresh = distinct.filter((target) => !filed.has(target));
  if (fresh.length === 0) {
    return { filed: false, reason: "duplicate" };
  }
  const unresolved =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM reports INDEXED BY reports_account_state
				WHERE account_id = ?1 AND (action_taken_at IS NULL) = 1 LIMIT ?2)`,
      actor.id,
      MAX_UNRESOLVED_REMOTE_REPORTS + 1,
    )?.n ?? 0;
  if (unresolved + fresh.length > MAX_UNRESOLVED_REMOTE_REPORTS) {
    return { filed: false, reason: "report-limit" };
  }
  const comment = reportComment(flag.content);
  for (const target of fresh) {
    const named = statuses.filter((status) => status.account_id === target).map((status) => status.id);
    const statusIds = remoteReportStatusIds(db, actor.domain, target, named.slice(0, MAX_REPORT_STATUSES));
    const collectionIds = collections.filter((c) => c.account_id === target).map((c) => c.id);
    const row = db.first<ReportRow>(
      `INSERT INTO reports (account_id, target_account_id, status_ids, collection_ids, comment, category, rule_ids,
				forwarded, uri, created_at)
			VALUES (?, ?, ?, ?, ?, 'other', NULL, 0, ?, ?) ON CONFLICT (uri, target_account_id) DO NOTHING
			RETURNING ${REPORT_COLUMNS}`,
      actor.id,
      target,
      JSON.stringify(statusIds.map((status) => status.id)),
      collectionIds.length === 0 ? null : JSON.stringify(collectionIds),
      comment,
      flag.id,
      new Date(now).toISOString(),
    );
    if (row !== undefined) {
      notifyStaff(db, row, now);
    }
  }
  return { filed: true, reason: "reported" };
}

// ReportService#notify_staff! (report_service.rb:44-51), Report#unresolved_siblings? (app/models/report.rb:128-130);
// R37. Mastodon notifies every user who can manage reports; Kopje's one is the OAuth admin.
function notifyStaff(db: Db, report: ReportRow, now: number): void {
  const sibling = db.first(
    `SELECT 1 AS x FROM reports INDEXED BY reports_target_state
		WHERE target_account_id = ?1 AND (action_taken_at IS NULL) = 1 AND id <> CAST(?2 AS INTEGER) LIMIT 1`,
    report.target_account_id,
    report.id,
  );
  const admin = sibling === undefined ? adminAccountIdOnce(db) : null;
  if (admin === null) {
    return;
  }
  notify(db, {
    recipientId: admin,
    type: "admin.report",
    fromId: report.account_id,
    statusId: null,
    reportId: report.id,
    now,
  });
}

// Report's validations, in Rails' order and words. Mastodon raises on a category outside the enum (answered 500);
// Kopje refuses it as a validation would.
function validate(db: Db, report: { category: string; comment: string; ruleIds: string[] }): string[] {
  const errors: string[] = [];
  if (!CATEGORIES.has(report.category)) {
    errors.push("Category is not included in the list");
  }
  if ([...report.comment].length > MAX_REPORT_COMMENT) {
    errors.push(`Comment is too long (maximum is ${MAX_REPORT_COMMENT} characters)`);
  }
  if (report.category === "violation") {
    const rules = new Set(
      parseRules(db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = 'rules'")?.value).map(
        (rule) => rule.id,
      ),
    );
    const named = new Set(report.ruleIds);
    if (
      report.ruleIds.length === 0 ||
      named.size !== report.ruleIds.length ||
      report.ruleIds.some((id) => !rules.has(id))
    ) {
      errors.push("Rule ids does not reference valid rules");
    }
  }
  return errors;
}

function configuredDomain(db: Db): string | undefined {
  return db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = 'domain'")?.value;
}

function instanceDomain(db: Db, present: PresentInput): string {
  return configuredDomain(db) ?? new URL(present.origin).host;
}

// ---- The Mastodon admin API's reports (Api::V1::Admin::ReportsController; R37, VIS-29).

// REST::Admin::ReportSerializer (app/serializers/rest/admin/report_serializer.rb:3-21), in its order.
export type AdminReport = {
  id: string;
  action_taken: boolean;
  action_taken_at: string | null;
  category: string;
  comment: string;
  forwarded: boolean;
  created_at: string;
  updated_at: string;
  account: AdminAccount;
  target_account: AdminAccount;
  assigned_account: AdminAccount | null;
  action_taken_by_account: AdminAccount | null;
  statuses: Status[];
  rules: InstanceRule[];
};

// reports_controller.rb:7, Api::BaseController#limit_param.
export const ADMIN_REPORTS_LIMIT = 100;
export const MAX_ADMIN_REPORTS_LIMIT = 200;
/** @alias */
export const ADMIN_REPORT_STATUS_BUDGET = MAX_REPORT_STATUSES;

function instanceRules(db: Db): InstanceRule[] {
  return parseRules(db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = 'rules'")?.value);
}

// RES-3 ("Maxima of presented units" in docs/threat-model.md).
export const REPORT_STATUS_BYTES = 2 * 1024 * 1024;

// R37, R11. Mastodon shows a report's statuses regardless, discarded ones included (Report#statuses,
// app/models/report.rb:78-80), and keeps discarded rules (Rule.with_discarded), which Kopje does not store.
function* adminReportStream(
  db: Db,
  rows: readonly ReportRow[],
  admin: Admin,
  present: PresentInput,
): Generator<AdminReport, undefined> {
  const rules = rows.some((row) => row.rule_ids !== null) ? instanceRules(db) : [];
  const shown = rows.map((row) => {
    const ids = JSON.parse(row.status_ids) as string[];
    return row.reporter_domain === null
      ? accountStatusIds(db, viewerOf(admin, row.account_id), row.target_account_id, ids)
      : remoteReportStatusIds(db, row.reporter_domain, row.target_account_id, ids);
  });
  const shared = presentation(
    db,
    shown.flatMap((statuses) => statuses.map((status) => status.id)),
    { ...present, viewer: admin.context, proper: true },
  );
  for (const [i, row] of rows.entries()) {
    const ids = [
      row.account_id,
      row.target_account_id,
      row.assigned_account_id ?? "",
      row.action_taken_by_account_id ?? "",
    ];
    const [account, target, assigned, actor] = [...adminAccountStream(db, ids, admin.accountId, present, ids.length)];
    const ruleIds = new Set(row.rule_ids === null ? [] : (JSON.parse(row.rule_ids) as string[]));
    const statuses = (shown[i] ?? []).map((status) => status.id);
    // "Heap at 8 MiB per answer" in docs/threat-model.md.
    const stream = statusStream(db, shared, statuses, LARGE_ITEM_CHUNKS);
    let first: Status | undefined;
    let next = 0;
    while (first === undefined && next < statuses.length) {
      first = stream.next().value;
      next++;
    }
    const used = first === undefined ? 0 : jsonBytes(first) + 1;
    const embedded =
      first === undefined
        ? []
        : [first, ...(used >= REPORT_STATUS_BYTES ? [] : admit(stream, REPORT_STATUS_BYTES - used, false).items)];
    yield {
      id: row.id,
      action_taken: row.action_taken_at !== null,
      action_taken_at: row.action_taken_at,
      category: row.category,
      comment: row.comment,
      forwarded: row.forwarded === 1,
      created_at: row.created_at,
      updated_at: row.updated_at ?? row.created_at,
      account: account!,
      target_account: target!,
      assigned_account: assigned ?? null,
      action_taken_by_account: actor ?? null,
      statuses: embedded,
      rules: rules.filter((rule) => ruleIds.has(rule.id)),
    };
  }
}

// ReportFilter (app/models/report_filter.rb), as reports_controller.rb:18-25 permits (mastodon#38323).
export type AdminReportFilter = {
  state: "unresolved" | "resolved" | "all";
  accountId: string | null;
  targetAccountId: string | null;
};

export type AdminReportPage = Page<AdminReport> & { more: boolean };

// Paginable#to_a_paginated_by_id; RES-7. A short page with `more` false is the end (Mastodon offers the next page when
// the page is full).
export const listAdminReports = adminReadOperation<
  { filter: AdminReportFilter; page: PageQuery; present: PresentInput },
  AdminReportPage
>(ADMIN_PERMISSION.manageReports, (db, { filter, page, present }, admin) => {
  const ascending = page.minId !== undefined;
  const [index, keys, ...values] =
    filter.targetAccountId !== null
      ? filter.accountId !== null
        ? ([
            "reports_pair_state",
            "target_account_id = ?4 AND account_id = ?5",
            filter.targetAccountId,
            filter.accountId,
          ] as const)
        : (["reports_target_state", "target_account_id = ?4", filter.targetAccountId] as const)
      : filter.accountId !== null
        ? (["reports_account_state", "account_id = ?4", filter.accountId] as const)
        : (["reports_state", "1"] as const);
  const direction = ascending ? "ASC" : "DESC";
  const range = (unresolved: 0 | 1) =>
    `WHERE ${keys} AND (action_taken_at IS NULL) = ${unresolved} AND ${edgeRangeSql("reports.id", "?1", "?2")}
		ORDER BY reports.id ${direction} LIMIT ?3`;
  const rows = db.all<ReportRow>(
    filter.state === "all"
      ? `SELECT * FROM (SELECT reports.id AS k, ${REPORT_COLUMNS} FROM reports INDEXED BY ${index}
		${range(0)}) UNION ALL SELECT * FROM (SELECT reports.id AS k, ${REPORT_COLUMNS} FROM reports INDEXED BY ${index}
		${range(1)}) ORDER BY k ${direction} LIMIT ?3`
      : `SELECT ${REPORT_COLUMNS} FROM reports INDEXED BY ${index}
		${range(filter.state === "resolved" ? 0 : 1)}`,
    page.maxId ?? null,
    page.minId ?? page.sinceId ?? null,
    page.limit,
    ...values,
  );
  const kept: ReportRow[] = [];
  let statuses = 0;
  for (const row of rows) {
    const count = (JSON.parse(row.status_ids) as string[]).length;
    if (kept.length > 0 && statuses + count > ADMIN_REPORT_STATUS_BUDGET) {
      break;
    }
    kept.push(row);
    statuses += count;
  }
  // RES-3
  const admitted = admit(adminReportStream(db, kept, admin, present), STATUS_ARRAY_ANSWER_BYTES, true);
  const shown = kept.slice(0, admitted.consumed);
  if (ascending) {
    shown.reverse();
    admitted.items.reverse();
  }
  return {
    items: admitted.items,
    newest: shown[0]?.id ?? null,
    oldest: shown.at(-1)?.id ?? null,
    more: rows.length === page.limit || shown.length < rows.length,
  };
});

export type AdminReportResult =
  | { status: "ok"; report: AdminReport }
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] };

// Report.find reads digits as the integer they spell.
function reportRow(db: Db, id: string): ReportRow | undefined {
  return /^\d{1,18}$/.test(id)
    ? db.first<ReportRow>(`SELECT ${REPORT_COLUMNS} FROM reports WHERE reports.id = CAST(? AS INTEGER)`, id)
    : undefined;
}

function presented(db: Db, row: ReportRow, admin: Admin, present: PresentInput): AdminReportResult {
  return { status: "ok", report: adminReportStream(db, [row], admin, present).next().value! };
}

export const getAdminReport = adminReadOperation<{ id: string; present: PresentInput }, AdminReportResult>(
  ADMIN_PERMISSION.manageReports,
  (db, { id, present }, admin) => {
    const row = reportRow(db, id);
    return row === undefined ? { status: "not_found" } : presented(db, row, admin, present);
  },
);

// reports_controller.rb:42-68, Report#resolve! and #unresolve! (app/models/report.rb:102-116). Rails saves only a
// changed record; the log is written either way, as Mastodon writes it.
export type ReportAction = "assign_to_self" | "unassign" | "resolve" | "reopen";

const ACTIONS: Record<ReportAction, { log: string; set: (admin: Admin, now: string) => Partial<ReportRow> }> = {
  assign_to_self: { log: "assigned_to_self", set: (admin) => ({ assigned_account_id: admin.accountId }) },
  unassign: { log: "unassigned", set: () => ({ assigned_account_id: null }) },
  resolve: {
    log: "resolve",
    set: (admin, now) => ({ action_taken_at: now, action_taken_by_account_id: admin.accountId }),
  },
  reopen: { log: "reopen", set: () => ({ action_taken_at: null, action_taken_by_account_id: null }) },
};

// VIS-29
function writeReport(
  db: Db,
  admin: Admin,
  row: ReportRow,
  changes: Partial<ReportRow>,
  now: string,
  action: string,
  detail: Record<string, unknown> = {},
): ReportRow {
  const logged = logAction(db, admin, action, { type: "Report", id: row.id }, detail, admin.now);
  const changed = Object.entries(changes).filter(([column, value]) => row[column as keyof ReportRow] !== value);
  const saved = changed.length > 0 ? [...changed, ["updated_at", now]] : [];
  db.run(
    `UPDATE reports SET ${[...saved.map(([column]) => `${column} = ?`), "last_action_id = CAST(? AS INTEGER)"].join(", ")}
		WHERE id = ?`,
    ...saved.map(([, value]) => value as string | null),
    logged,
    row.id,
  );
  return { ...row, ...Object.fromEntries(saved) } as ReportRow;
}

export const actOnReport = adminWriteOperation<
  { id: string; action: ReportAction; present: PresentInput },
  AdminReportResult
>(ADMIN_PERMISSION.manageReports, (db, { id, action, present }, admin) => {
  const row = reportRow(db, id);
  if (row === undefined) {
    return { status: "not_found" };
  }
  const now = new Date(admin.now).toISOString();
  const updated = writeReport(db, admin, row, ACTIONS[action].set(admin, now), now, ACTIONS[action].log);
  return presented(db, updated, admin, present);
});

// report_params (reports_controller.rb:84-86) and Report's validations (app/models/report.rb:53-56, 168-170). A
// category outside the enum, or blank, answers 422, where Mastodon raises and answers 500.
export const updateAdminReport = adminWriteOperation<
  { id: string; category: string | undefined; ruleIds: string[] | undefined; present: PresentInput },
  AdminReportResult
>(ADMIN_PERMISSION.manageReports, (db, { id, category, ruleIds, present }, admin) => {
  const row = reportRow(db, id);
  if (row === undefined) {
    return { status: "not_found" };
  }
  const stored = row.rule_ids === null ? null : (JSON.parse(row.rule_ids) as string[]);
  const nextCategory = category ?? row.category;
  const nextRules = ruleIds ?? stored;
  if (!CATEGORIES.has(nextCategory)) {
    return { status: "invalid", errors: ["Category is not included in the list"] };
  }
  const changed = nextCategory !== row.category || JSON.stringify(nextRules) !== JSON.stringify(stored);
  const errors: string[] = [];
  if (changed && nextCategory !== "violation" && (nextRules?.length ?? 0) > 0) {
    errors.push("Rule ids must be blank");
  }
  if (changed && nextCategory === "violation") {
    const rules = new Set(instanceRules(db).map((rule) => rule.id));
    if (nextRules === null || new Set(nextRules).size !== nextRules.length || nextRules.some((id) => !rules.has(id))) {
      errors.push("Rule ids does not reference valid rules");
    }
  }
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const now = new Date(admin.now).toISOString();
  const updated = writeReport(
    db,
    admin,
    row,
    { category: nextCategory, rule_ids: nextRules === null ? null : JSON.stringify(nextRules) },
    now,
    "update",
    { category: nextCategory, rule_ids: nextRules },
  );
  return presented(db, updated, admin, present);
});

// A report id may pass 2^53, so it never becomes a JS number.
export function reportBound(db: Db): string {
  return db.first<{ id: string }>("SELECT CAST(coalesce(max(id), 0) AS TEXT) AS id FROM reports")!.id;
}

// AccountReachFinder#reporters_inboxes (app/lib/account_reach_finder.rb:22-23).
export function reachReporters(
  db: Db,
  target: string,
  after: string,
  limit: number,
): (ReachedAccount & { account_id: string })[] {
  const reached: (ReachedAccount & { account_id: string })[] = [];
  let cursor = after;
  while (reached.length < limit) {
    const next = db.first<{ id: string | null }>(
      `SELECT min(account_id) AS id FROM reports INDEXED BY reports_pair_state
			WHERE target_account_id = ?1 AND account_id > ?2`,
      target,
      cursor,
    )?.id;
    if (next == null) {
      break;
    }
    const account = reachAccount(db, next);
    reached.push({ account_id: next, inbox: account?.inbox ?? null });
    cursor = next;
  }
  return reached;
}

// DATA-6
export function actionBound(db: Db): string {
  return db.first<{ id: string }>("SELECT CAST(coalesce(max(id), 0) AS TEXT) AS id FROM admin_actions")!.id;
}

// Admin::AccountAction#process_reports!; the report fence (VIS-29), compared in SQL (DATA-6).
export function resolveSuspensionReports(
  db: Db,
  target: string,
  bound: string,
  fence: string | null,
  by: string | null,
  cursor: string,
  limit: number,
  now: string,
): { last: string | null; read: number; resolved: number } {
  const rows = db.all<{ id: string; frozen: number }>(
    `SELECT CAST(id AS TEXT) AS id, (?5 IS NOT NULL AND coalesce(last_action_id, 0) <= CAST(?5 AS INTEGER)) AS frozen
		FROM reports INDEXED BY reports_target_state
		WHERE target_account_id = ?1 AND (action_taken_at IS NULL) = 1 AND id > CAST(?2 AS INTEGER)
			AND id <= CAST(?3 AS INTEGER)
		ORDER BY reports.id LIMIT ?4`,
    target,
    cursor,
    bound,
    limit,
    fence,
  );
  const frozen = rows.filter((row) => row.frozen === 1).map((row) => row.id);
  // RES-7: an IN over the ids lets statistics older than the Store's growth scan reports.
  for (const key of frozen) {
    db.run(
      `UPDATE reports SET action_taken_at = ?1, action_taken_by_account_id = ?2, updated_at = ?1,
				last_action_id = CAST(?4 AS INTEGER)
			WHERE id = CAST(?3 AS INTEGER)`,
      now,
      by,
      key,
      fence,
    );
  }
  return { last: rows.at(-1)?.id ?? null, read: rows.length, resolved: frozen.length };
}

export type ReportTargetPage =
  | { ok: true; page: string }
  | { ok: false; code: "wrong-authority" | "report-not-found"; message: string };

// The Access admin is checked in this transaction (accessAdminRefusal), before the report is read.
export const reportTargetPage = readOperation<
  { authority: ImportAuthority; id: string; origin: string },
  ReportTargetPage
>((db, { authority, id, origin }) => {
  const refused = accessAdminRefusal(db, authority, "only an Access admin opens a report");
  if (refused !== null) {
    return { ok: false, code: "wrong-authority", message: refused };
  }
  const row = /^\d{1,18}$/.test(id)
    ? db.first<{ id: string; url: string | null; uri: string; username: string; domain: string | null }>(
        `SELECT a.id, a.url, ${actorUriSql("a.uri")} AS uri, ${usernameSql("a.username")} AS username,
					a.domain
				FROM (SELECT target_account_id FROM reports WHERE id = CAST(? AS INTEGER) LIMIT 1) r
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = r.target_account_id`,
        id,
      )
    : undefined;
  return row === undefined
    ? { ok: false, code: "report-not-found", message: "report not found" }
    : { ok: true, page: accountUrl(row, origin) };
});

// Admin::AccountAction#status_ids
export function reportStatusIds(db: Db, id: string): string | undefined {
  return reportRow(db, id)?.status_ids;
}

// Admin::AccountAction with type none and a report_id (process_reports!).
export function resolveReport(db: Db, id: string, admin: Admin): boolean {
  const row = reportRow(db, id);
  if (row === undefined) {
    return false;
  }
  const now = new Date(admin.now).toISOString();
  writeReport(db, admin, row, ACTIONS.resolve.set(admin, now), now, ACTIONS.resolve.log);
  return true;
}

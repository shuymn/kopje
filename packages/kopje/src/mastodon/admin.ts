import {
  type AccountActionResult,
  ADMIN_ACCOUNTS_LIMIT,
  type AdminAccountAction,
  type AdminAccountFilter,
  type AdminAccountResult,
  type AdminAccountStatus,
  MAX_ADMIN_ACCOUNTS_LIMIT,
} from "../domain/admin-accounts";
import {
  type BlockRequest,
  DOMAIN_BLOCKS_LIMIT,
  type DomainBlockResult,
  MAX_DOMAIN_BLOCKS_LIMIT,
} from "../domain/admin-domain-blocks";
import {
  dayNumber,
  IN_RANGE_MEASURES,
  MEASURE_DAYS,
  MEASURE_DOMAINS,
  MEASURE_ROWS,
  measurableTime,
  measurePeriod,
  type MeasureRows,
  type MeasureTime,
  type MeasureValue,
  SERVED_MEASURES,
  type ServedMeasure,
} from "../domain/admin-measures";
import { OWNER_ROLE } from "../domain/auth";
import { type InstanceDomainBlock, MAX_DOMAIN_INPUT } from "../domain/instance-domain-blocks";
import {
  ADMIN_REPORTS_LIMIT,
  type AdminReportFilter,
  MAX_ADMIN_REPORTS_LIMIT,
  type ReportAction,
} from "../domain/reports";
import { blockedDomain } from "../platform/domain-name";
import { humanSize } from "../platform/human-size";
import { railsBlank } from "../platform/rails-blank";
import { railsBoolean } from "../platform/rails-boolean";
import { rubyStrip } from "../platform/strip";
import { sha256Hex } from "../security/tokens";
import {
  type ApiContext,
  type ApiDeps,
  type ApiHandler,
  authorized,
  checkAdminCredential,
  optionalCredential,
  present,
  storeCall,
  withParams,
} from "./context";
import { mastodonError, moderatingError, recordNotFound as notFound } from "./errors";
import { pageQuery } from "./pagination";
import { linkCarriesLimit, type Params, parseBoolean } from "./params";
import { reportResponse } from "./reports";
import * as trends from "./trends";

// The Mastodon admin API (/api/v1/admin/*, /api/v2/admin/*), gated as Mastodon's admin controllers are (VIS-29;
// domain/auth.ts adminGate). A route Kopje does not serve answers the OAuth admin past the gate as Mastodon answers a
// role without the permission: 404 where a before_action finds a record Kopje never stores, 403 otherwise.

const NOT_ALLOWED = "This action is not allowed";

const afterGate =
  (answer: (...args: Parameters<ApiHandler>) => Response | Promise<Response>): ApiHandler =>
  async (c, deps) => {
    await checkAdminCredential(c, deps);
    return answer(c, deps);
  };

// Mastodon's policy refusal (ApplicationPolicy, Mastodon::NotPermittedError).
export const notAllowed = afterGate(() => mastodonError(403, NOT_ALLOWED));

// A before_action finds the record before the policy runs (set_domain_allow, set_ip_block, set_email_domain_block,
// set_canonical_email_block), and Kopje stores none.
export const recordNotFound = afterGate(notFound);

// Past the gate, the public trends, answered as to a signed-in caller (cache_if_unauthenticated!).
export const trendTags = afterGate(trends.trendTags);
export const trendStatuses = afterGate(trends.trendStatuses);
export const trendLinks = afterGate(trends.trendLinks);

// ---- Reports (Api::V1::Admin::ReportsController): the permission is checked before the lookup (R37, VIS-29).

// A parameter as ActiveModel::Type::Boolean casts it, true or not: absent is nil.
function railsTrue(value: string | null | undefined): boolean {
  return railsBoolean(value) === true;
}

// reports_controller.rb PAGINATION_PARAMS, in the sorted order Rails' URL helpers write them.
const REPORT_PAGINATION_PARAMS = ["limit", "resolved", "unresolved", "account_id", "target_account_id"];

const ARRAY_PARAMS = new Set(["role_ids"]);

// Mastodon permits both `name` and `name[]` and reads Array(value).
function arrayParam(p: Params, name: string): string[] | undefined {
  const scalar = p.get(name);
  const values = [...(scalar !== undefined && !railsBlank(scalar) ? [scalar] : []), ...(p.list(name) ?? [])];
  return values.length === 0 ? undefined : values;
}

function listUrl(c: ApiContext, path: string, names: readonly string[], p: Params, cursor: Record<string, string>) {
  const url = new URL(path, c.req.url);
  const entries: [string, string][] = [
    ...names.flatMap((name): [string, string][] => {
      if (name === "limit" && !linkCarriesLimit(p)) {
        return [];
      }
      if (ARRAY_PARAMS.has(name)) {
        return (arrayParam(p, name) ?? []).map((value) => [`${name}[]`, value]);
      }
      const value = p.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
    ...Object.entries(cursor),
  ];
  for (const [name, value] of entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    url.searchParams.append(name, value);
  }
  return url.toString();
}

// reports_controller.rb next_path and prev_path.
function listLinks(
  c: ApiContext,
  url: (cursor: Record<string, string>) => string,
  result: { more: boolean; newest: string | null; oldest: string | null },
): void {
  const links: string[] = [];
  if (result.more && result.oldest !== null) {
    links.push(`<${url({ max_id: result.oldest })}>; rel="next"`);
  }
  if (result.newest !== null) {
    links.push(`<${url({ min_id: result.newest })}>; rel="prev"`);
  }
  if (links.length > 0) {
    c.header("Link", links.join(", "));
  }
}

function reportsUrl(c: ApiContext, p: Params, cursor: Record<string, string>): string {
  return listUrl(c, "/api/v1/admin/reports", REPORT_PAGINATION_PARAMS, p, cursor);
}

// ReportFilter#status_scope.
function reportState(resolved: boolean, unresolved: boolean): AdminReportFilter["state"] {
  return resolved && unresolved ? "all" : resolved ? "resolved" : "unresolved";
}

// reports_controller.rb:92-98 next_path/prev_path.
export const reports: ApiHandler = withParams(async (c, deps, p) => {
  const page = pageQuery(p, ADMIN_REPORTS_LIMIT, MAX_ADMIN_REPORTS_LIMIT);
  const input = {
    credential: optionalCredential(c, deps),
    filter: {
      state: reportState(railsTrue(p.get("resolved")), railsTrue(p.get("unresolved"))),
      accountId: p.get("account_id") ?? null,
      targetAccountId: p.get("target_account_id") ?? null,
    },
    page,
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.adminReports(b, input)));
  listLinks(c, (cursor) => reportsUrl(c, p, cursor), result);
  return c.json(result.items);
});

export const report: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.adminReport(b, input))), c);
};

export const updateReport: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    id: c.req.param("id") ?? "",
    category: p.get("category"),
    ruleIds: p.has("rule_ids") ? p.getAll("rule_ids").filter((id) => id !== "") : undefined,
    present: present(c),
    credential: optionalCredential(c, deps),
  };
  return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.updateAdminReport(b, input))), c);
});

export function actOnReport(action: ReportAction): ApiHandler {
  return async (c, deps) => {
    const input = {
      credential: optionalCredential(c, deps),
      id: c.req.param("id") ?? "",
      action,
      present: present(c),
    };
    return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.actOnReport(b, input))), c);
  };
}

// ---- Accounts (Api::V{1,2}::Admin::AccountsController): the permission is checked before the lookup.

// Each version's FILTER_PARAMS (accounts_controller.rb:18-33; v2 3-14), which with limit are its PAGINATION_PARAMS.
const V1_ACCOUNT_PARAMS = [
  "local",
  "remote",
  "by_domain",
  "active",
  "pending",
  "disabled",
  "sensitized",
  "silenced",
  "suspended",
  "username",
  "display_name",
  "email",
  "ip",
  "staff",
];
const V2_ACCOUNT_PARAMS = [
  "origin",
  "status",
  "permissions",
  "username",
  "by_domain",
  "display_name",
  "email",
  "ip",
  "invited_by",
  "role_ids",
];
// The v1 states, in the order whose last one sent wins (translated_filter_params).
const V1_STATUSES = ["active", "pending", "disabled", "silenced", "suspended"] as const;
const STATUSES: readonly string[] = [...V1_STATUSES, "sensitized"] satisfies AdminAccountStatus[];

const TOO_BROAD = "search term too broad; add a filter or a longer prefix";

type ParsedAccountFilter = { filter: AdminAccountFilter; names: readonly string[] } | { error: string };

// AccountFilter after each controller's translated_filter_params: a blank parameter is not sent, and a sent search
// attribute is kept even when it reads empty (by_domain=%00 is `where(domain: '')`). Fedilab sends v1's names to v2
// (MastodonAdminService#getAccounts), which Mastodon's v2 ignores; with no v2 filter name sent, Kopje's v2 reads them as
// v1 does without its defaults, for that client.
function accountFilter(version: 1 | 2, p: Params): ParsedAccountFilter {
  const sent = (name: string) => {
    const value = p.get(name);
    return value === undefined || railsBlank(value) ? undefined : value;
  };
  // AccountFilter#scope_for: by_domain, username, display_name and email stripped as Ruby strips (rubyStrip), ip and
  // invited_by as sent.
  const text = (name: string, read: (value: string) => string = (value) => value) => {
    const value = sent(name);
    return value === undefined ? null : read(value);
  };
  const searches = {
    username: text("username", (value) => rubyStrip(value).replace(/^@/, "")),
    byDomain: text("by_domain", (value) => rubyStrip(value).toLowerCase()),
    displayName: text("display_name", rubyStrip),
    email: text("email", rubyStrip),
    ip: text("ip"),
  };
  let origin: string | null;
  let status: string | null;
  let roleIds: readonly string[] | null;
  let names: readonly string[];
  if (version === 1) {
    origin = sent("remote") !== undefined ? "remote" : "local";
    status = V1_STATUSES.findLast((name) => sent(name) !== undefined) ?? "active";
    roleIds = sent("staff") !== undefined ? [OWNER_ROLE.id] : null;
    names = V1_ACCOUNT_PARAMS;
  } else {
    const roles = arrayParam(p, "role_ids");
    const v2 = [sent("origin"), sent("status"), sent("permissions"), roles].some((value) => value !== undefined);
    if (v2) {
      origin = sent("origin") ?? null;
      status = sent("status") ?? null;
      roleIds = sent("permissions") === "staff" ? [OWNER_ROLE.id] : (roles ?? null);
      names = V2_ACCOUNT_PARAMS;
    } else {
      const one = (candidates: readonly string[]) => {
        const present = candidates.filter((name) => sent(name) !== undefined);
        return present.length === 1 ? present[0]! : null;
      };
      origin = one(["local", "remote"]);
      status = one(V1_STATUSES);
      roleIds = sent("staff") !== undefined ? [OWNER_ROLE.id] : null;
      names = [...new Set([...V2_ACCOUNT_PARAMS, ...V1_ACCOUNT_PARAMS])];
    }
  }
  // AccountFilter checks origin before status; Mastodon::InvalidParameterError is 400. by_domain replaces origin's domain
  // condition (scope.merge!).
  if (origin !== null && origin !== "local" && origin !== "remote") {
    return { error: `Unknown origin: ${origin}` };
  }
  if (searches.byDomain !== null) {
    origin = null;
  }
  if (status !== null && !STATUSES.includes(status)) {
    return { error: `Unknown status: ${status}` };
  }
  return {
    filter: {
      origin,
      status: status as AdminAccountStatus | null,
      roleIds,
      ...searches,
      invitedBy: version === 2 ? text("invited_by") : null,
    },
    names,
  };
}

// Answered 400 after the gate and before the policy (set_accounts runs before index's authorize).
export function adminAccounts(version: 1 | 2): ApiHandler {
  return withParams(async (c, deps, p) => {
    const parsed = accountFilter(version, p);
    if ("error" in parsed) {
      await checkAdminCredential(c, deps);
      return mastodonError(400, parsed.error);
    }
    const input = {
      credential: optionalCredential(c, deps),
      filter: parsed.filter,
      page: pageQuery(p, ADMIN_ACCOUNTS_LIMIT, MAX_ADMIN_ACCOUNTS_LIMIT),
      present: present(c),
    };
    const result = authorized(await storeCall(c, deps, (s, b) => s.adminAccounts(b, input)));
    if (result.status === "too_broad") {
      return mastodonError(422, TOO_BROAD);
    }
    if (result.status === "moderating") {
      return moderatingError();
    }
    const path = `/api/v${version}/admin/accounts`;
    listLinks(c, (cursor) => listUrl(c, path, ["limit", ...parsed.names], p, cursor), result);
    return c.json(result.items);
  });
}

type AccountAnswer = { status: "ok"; account: object } | Exclude<AdminAccountResult, { status: "ok" }>;

function accountResponse(result: AccountAnswer, c: ApiContext): Response {
  switch (result.status) {
    case "ok":
      return c.json(result.account);
    case "not_found":
      return notFound();
    case "not_allowed":
      return mastodonError(403, NOT_ALLOWED);
  }
}

export const adminAccount: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return accountResponse(authorized(await storeCall(c, deps, (s, b) => s.adminAccount(b, input))), c);
};

export function actOnAccount(action: AdminAccountAction): ApiHandler {
  return async (c, deps) => {
    const input = {
      credential: optionalCredential(c, deps),
      id: c.req.param("id") ?? "",
      action,
      present: present(c),
    };
    return accountResponse(authorized(await storeCall(c, deps, (s, b) => s.actOnAdminAccount(b, input))), c);
  };
}

// Api::V1::Admin::AccountActionsController#create; send_email_notification decides whether a local target is warned.
export const accountAction: ApiHandler = withParams(async (c, deps, p) => {
  const sent = (name: string) => {
    const value = p.get(name);
    return value === undefined || railsBlank(value) ? null : value;
  };
  const input = {
    credential: optionalCredential(c, deps),
    id: c.req.param("account_id") ?? "",
    type: sent("type"),
    reportId: sent("report_id"),
    warningPresetId: sent("warning_preset_id"),
    text: p.get("text") ?? "",
    // Admin::AccountAction's boolean attribute, default true.
    notify: railsTrue(p.get("send_email_notification") ?? "true"),
  };
  const result: AccountActionResult = authorized(await storeCall(c, deps, (s, b) => s.adminAccountAction(b, input)));
  switch (result.status) {
    case "ok":
      return c.json({});
    case "invalid":
      return mastodonError(422, result.error);
    default:
      return accountResponse(result, c);
  }
});

export const unsuspendAccount: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return accountResponse(authorized(await storeCall(c, deps, (s, b) => s.unsuspendAdminAccount(b, input))), c);
};

// ---- Domain blocks (Api::V1::Admin::DomainBlocksController): the permission is checked before the lookup.

// REST::Admin::DomainBlockSerializer (app/serializers/rest/admin/domain_block_serializer.rb), in its attribute order;
// digest is the SHA-256 of the domain (DomainBlock#domain_digest, domain_block.rb:104-106).
async function domainBlockEntity(block: InstanceDomainBlock): Promise<object> {
  return {
    id: block.id,
    domain: block.domain,
    digest: await sha256Hex(block.domain),
    created_at: block.created_at,
    severity: block.severity,
    reject_media: block.reject_media,
    reject_reports: block.reject_reports,
    private_comment: block.private_comment,
    public_comment: block.public_comment,
    obfuscate: block.obfuscate,
  };
}

async function domainBlockResponse(result: DomainBlockResult, c: ApiContext, body?: object): Promise<Response> {
  switch (result.status) {
    case "ok":
      return c.json(body ?? (await domainBlockEntity(result.block)));
    case "not_found":
      return notFound();
    case "invalid":
      return mastodonError(422, result.error);
    case "exists":
      // REST::Admin::ExistingDomainBlockErrorSerializer with the en locale's admin.domain_blocks.existing_domain_block.
      return c.json(
        {
          error: `You have already imposed stricter limits on ${result.existing.domain}.`,
          existing_domain_block: await domainBlockEntity(result.existing),
        },
        422,
      );
  }
}

// The fields a create or update sends (resource_params, domain_block_params), booleans cast as Rails casts them.
function blockRequest(p: Params): BlockRequest {
  return {
    severity: p.get("severity"),
    rejectMedia: parseBoolean(p.get("reject_media")),
    rejectReports: parseBoolean(p.get("reject_reports")),
    obfuscate: parseBoolean(p.get("obfuscate")),
    privateComment: p.get("private_comment"),
    publicComment: p.get("public_comment"),
  };
}

// Newest first, limit 100 by default and at most 500 (LIMIT, MAX_LIMIT); Link next while a page is full
// (records_continue?) and prev whenever it has items, carrying only limit (PAGINATION_PARAMS).
export const domainBlocks: ApiHandler = withParams(async (c, deps, p) => {
  const page = pageQuery(p, DOMAIN_BLOCKS_LIMIT, MAX_DOMAIN_BLOCKS_LIMIT);
  const input = { credential: optionalCredential(c, deps), page };
  const blocks = authorized(await storeCall(c, deps, (s, b) => s.adminDomainBlocks(b, input)));
  listLinks(c, (cursor) => listUrl(c, "/api/v1/admin/domain_blocks", ["limit"], p, cursor), {
    more: blocks.length === page.limit,
    newest: blocks[0]?.id ?? null,
    oldest: blocks.at(-1)?.id ?? null,
  });
  return c.json(await Promise.all(blocks.map(domainBlockEntity)));
});

export const domainBlock: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "" };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.adminDomainBlock(b, input))), c);
};

// As a form (Fedilab) or JSON (Fediblockhole's add_block, __init__.py:627-649).
export const createDomainBlock: ApiHandler = withParams(async (c, deps, p) => {
  const domain = p.get("domain");
  const input = {
    credential: optionalCredential(c, deps),
    ...(domain === undefined ? {} : { domain }),
    ...blockRequest(p),
  };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.createAdminDomainBlock(b, input))), c);
});

// Fediblockhole's update_known_block sends the whole block, its domain included (__init__.py:606-624), which, as in
// Mastodon, does not change.
export const updateDomainBlock: ApiHandler = withParams(async (c, deps, p) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", ...blockRequest(p) };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.updateAdminDomainBlock(b, input))), c);
});

// render_empty.
export const deleteDomainBlock: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "" };
  const result = authorized(await storeCall(c, deps, (s, b) => s.deleteAdminDomainBlock(b, input)));
  return domainBlockResponse(result, c, {});
};

// No allow exists without limited federation mode, so the OAuth admin's list is empty.
export const domainAllows: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps) };
  authorized(await storeCall(c, deps, (s, b) => s.adminFederationGranted(b, input)));
  return c.json([]);
};

// ---- Metrics (Api::V1::Admin::{Measures,Dimensions,Retention}Controller; domain/admin-measures.ts), view_dashboard.

// Mastodon 4.7.5's metrics refuse at the admin gate, then the optional token, each before the body is read.
async function dashboardGranted(c: ApiContext, deps: ApiDeps): Promise<void> {
  const input = { credential: optionalCredential(c, deps) };
  authorized(await storeCall(c, deps, (s, b) => s.adminDashboardGranted(b, input)));
}

function dashboardParams(
  handler: (c: ApiContext, deps: ApiDeps, p: Params) => Response | Promise<Response>,
): ApiHandler {
  const read = withParams((c, deps, p) => Promise.resolve(handler(c, deps, p)));
  return async (c, deps) => {
    await dashboardGranted(c, deps);
    return read(c, deps);
  };
}

// params.require(name) of a scalar (ActionController::ParameterMissing, 400).
const paramMissing = (name: string) => mastodonError(400, `param is missing or the value is empty or invalid: ${name}`);

// POST /api/v1/admin/dimensions: no dimension key is served (MD-2), so the OAuth admin gets `[]`, as
// Dimension.retrieve answers keys it does not know (dimension.rb:15-21).
export const emptyMetric: ApiHandler = async (c, deps) => {
  await dashboardGranted(c, deps);
  return c.json([]);
};

// retention_controller.rb (Mastodon 4.5.21): a missing start_at, then end_at, answers 400, a date that is none 422. No
// sign-in is recorded (MD-2), so the cohorts are `[]`; dates are read as ISO 8601 only (docs/mastodon-deviations.md).
export const retention: ApiHandler = dashboardParams((c, _deps, p) => {
  const dates = (["start_at", "end_at"] as const).map((name) => ({ name, value: p.get(name) }));
  const missing = dates.find(({ value }) => value === undefined || railsBlank(value));
  if (missing !== undefined) {
    return paramMissing(missing.name);
  }
  // A value Rails does not find blank and measureTime does (U+FEFF) is not a date either.
  const times = dates.map(({ value }) => measureTime(value));
  if (times.some((time) => time === "invalid" || time.at === null)) {
    return mastodonError(422, "Invalid date supplied");
  }
  return c.json([]);
});

// An ISO 8601 date, or date and time with an optional fraction and zone (none is UTC, as Ruby's DateTime.parse reads
// it), as a whole value.
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/i;

// BaseMeasure's `to_datetime` (base_measure.rb:14-16): blank is none. ISO 8601 only, within the days measurableTime
// accepts.
function measureTime(value: string | undefined): { at: MeasureTime | null } | "invalid" {
  if (value === undefined || value.trim() === "") {
    return { at: null };
  }
  const match = ISO_TIME.exec(value.trim());
  if (match === null) {
    return "invalid";
  }
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", , sign, zh = "0", zm = "0"] = match;
  const fields = [Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)] as const;
  const check = new Date(Date.UTC(...fields));
  if (
    check.getUTCFullYear() !== fields[0] ||
    check.getUTCMonth() !== fields[1] ||
    check.getUTCDate() !== fields[2] ||
    check.getUTCHours() !== fields[3] ||
    check.getUTCMinutes() !== fields[4] ||
    check.getUTCSeconds() !== fields[5] ||
    Number(zh) > 23 ||
    Number(zm) > 59
  ) {
    return "invalid";
  }
  const offset = (sign === "-" ? -1 : 1) * (Number(zh) * 60 + Number(zm)) * 60_000;
  const ns = BigInt(check.getTime() - offset) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
  const at = { date: dayNumber(`${year!}-${month!}-${day!}`), ns };
  return measurableTime(at) ? { at } : "invalid";
}

// Mastodon's measure keys (Admin::Metrics::Measure::MEASURES, measure.rb:4-19), each true when its class reads its
// own object (with_params?, so params.require(key) answers 400 without it).
const MEASURE_KEYS = new Map<string, boolean>([
  ["active_users", false],
  ["new_users", false],
  ["interactions", false],
  ["opened_reports", false],
  ["resolved_reports", false],
  ["tag_accounts", true],
  ["tag_uses", true],
  ["tag_servers", true],
  ["instance_accounts", true],
  ["instance_media_attachments", true],
  ["instance_reports", true],
  ["instance_statuses", true],
  ["instance_follows", true],
  ["instance_followers", true],
]);

const SERVED: ReadonlySet<string> = new Set(SERVED_MEASURES);

// Each measure repeats the whole series, so this bounds the answer. Mastodon has 14 measure keys.
export const MAX_MEASURE_KEYS = 16;

const TOO_MANY: Record<MeasureRows, string> = {
  accounts: `too many accounts to count (more than ${MEASURE_ROWS}); the total is not known`,
  reports: `too many reports to count (more than ${MEASURE_ROWS}); the total is not known`,
  follows: `too many follows to count (more than ${MEASURE_ROWS}); the total is not known`,
  media: `too many accounts and cached files to count (more than ${MEASURE_ROWS}); the total is not known`,
  logins: `too many logins to count (more than ${MEASURE_ROWS}); the total is not known`,
  domains: `too many domains to search (more than ${MEASURE_DOMAINS}); the total is not known`,
};

// REST::Admin::MeasureSerializer (measure_serializer.rb:4-20), numbers as strings; a date as Rails writes the axis' SQL
// date, or active_users' as YYYY-MM-DDT00:00:00Z (active_users_measure.rb:17-24).
function presentMeasure(key: ServedMeasure, measure: MeasureValue) {
  const media = key === "instance_media_attachments";
  return {
    key,
    unit: media ? "bytes" : null,
    total: String(measure.total),
    ...(media ? { human_value: humanSize(measure.total) } : {}),
    ...(measure.previousTotal === null ? {} : { previous_total: String(measure.previousTotal) }),
    data: measure.data.map((point) => ({ date: point.date, value: String(point.value) })),
  };
}

// measures_controller.rb and Measure.retrieve: one measure per known key in order, repeats included, unknown keys left
// out, refused in retrieve's order. A key Kopje does not serve (MD-2), more than MAX_MEASURE_KEYS keys, an in-range key
// without both dates or an axis past MEASURE_DAYS answers 422. Fediblockhole sends instance_follows with no dates.
export const measures: ApiHandler = dashboardParams(async (c, deps, p) => {
  const credential = optionalCredential(c, deps);
  const scalar = p.get("keys");
  if ((p.list("keys")?.length ?? 0) === 0 && (scalar === undefined || railsBlank(scalar)) && !p.hasObject("keys")) {
    return paramMissing("keys");
  }
  const keys = p.getAll("keys").filter((key) => MEASURE_KEYS.has(key));
  if (keys.length === 0) {
    return c.json([]);
  }
  const start = measureTime(p.get("start_at"));
  const end = measureTime(p.get("end_at"));
  // retrieve's order: the first key's object, then the dates, then each later key's object.
  const missing = keys.findIndex((key) => MEASURE_KEYS.get(key) === true && !p.hasObject(key));
  if (missing === 0 || (missing > 0 && start !== "invalid" && end !== "invalid")) {
    return paramMissing(keys[missing]!);
  }
  if (start === "invalid" || end === "invalid") {
    return mastodonError(422, "Invalid date supplied");
  }
  const refused = keys.find((key) => !SERVED.has(key));
  if (refused !== undefined) {
    return mastodonError(422, `measure ${refused} is not served`);
  }
  if (keys.length > MAX_MEASURE_KEYS) {
    return mastodonError(422, `too many measure keys (at most ${MAX_MEASURE_KEYS})`);
  }
  const served = keys as ServedMeasure[];
  const undated = served.find((key) => IN_RANGE_MEASURES.has(key) && (start.at === null || end.at === null));
  if (undated !== undefined) {
    return mastodonError(422, `measure ${undated} needs start_at and end_at`);
  }
  const axis = served.some((key) => key !== "active_users");
  const period = start.at === null || end.at === null ? null : measurePeriod(start.at, end.at, { axis });
  const written = period === null || period === "too_long" ? 0 : period.current.last - period.current.first + 1;
  if (period === "too_long" || (served.includes("active_users") && written > MEASURE_DAYS)) {
    return mastodonError(422, `date range too long (at most ${MEASURE_DAYS} days)`);
  }
  const values = new Map<ServedMeasure, MeasureValue>();
  for (const key of new Set(served)) {
    // A domain longer than any domain an account has (MAX_DOMAIN_INPUT) is not normalized: no account matches it.
    const domain = (p.get(`${key}[domain]`) ?? "").trim();
    const input = {
      credential,
      key,
      domain: domain === "" || domain.length > MAX_DOMAIN_INPUT ? null : blockedDomain(domain),
      includeSubdomains: parseBoolean(p.get(`${key}[include_subdomains]`)) ?? false,
      period,
    };
    const result = authorized(await storeCall(c, deps, (s, b) => s.adminMeasure(b, input)));
    switch (result.status) {
      case "too_many":
        return mastodonError(422, TOO_MANY[result.rows]);
      case "unreadable": {
        const stored = key === "instance_media_attachments" ? "values" : "times";
        return mastodonError(422, `measure ${key}: stored ${stored} not readable; the total is not known`);
      }
    }
    values.set(key, result.measure);
  }
  return c.json(served.map((key) => presentMeasure(key, values.get(key)!)));
});

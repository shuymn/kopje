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

// The Mastodon admin API (/api/v1/admin/*, /api/v2/admin/*). Every route is gated as Mastodon's admin controllers
// are (VIS-29): require_not_suspended!, then Admin::PermissionsConcern refuses anyone but the OAuth admin with 403
// "Forbidden", no token, an app token and a token that is not valid included (domain/auth.ts adminGate; the access
// middleware answers a request without a token). Only then authorize_if_got_token! judges the OAuth admin's token
// (401, the route's admin scope), then the route's lookups (404) and parameters (400, 422), and Mastodon's Pundit
// policy refuses a role without the route's permission bit (403 "This action is not allowed"). Every answer a handler
// gives before or without its admin operation passes the gate first (checkAdminCredential, refuseAfterAuth).
//
// Reports, accounts, domain blocks and allows, and the metrics (below) are served as admin operations
// (adminReadOperation, domain/auth.ts), granting only ADMIN_PERMISSIONS to the OAuth admin. The other handlers are
// routes Kopje does not serve: past the gate, they answer the OAuth admin as Mastodon does a role without the route's
// permission, with no further Store read. A route that finds its record before authorizing (a before_action with find)
// answers 404 for a kind Kopje stores none of; one that authorizes first, or whose records Kopje stores (accounts,
// reports, domain blocks, tags), answers 403.

const NOT_ALLOWED = "This action is not allowed";

const afterGate =
  (answer: (...args: Parameters<ApiHandler>) => Response | Promise<Response>): ApiHandler =>
  async (c, deps) => {
    await checkAdminCredential(c, deps);
    return answer(c, deps);
  };

// Mastodon's policy refusal for a role without the route's permission (ApplicationPolicy, Api::ErrorHandling's
// Mastodon::NotPermittedError rescue).
export const notAllowed = afterGate(() => mastodonError(403, NOT_ALLOWED));

// A route whose before_action finds the record by id before the policy runs (set_domain_allow,
// set_ip_block, set_email_domain_block, set_canonical_email_block): RecordNotFound, since Kopje stores no domain
// allows, IP blocks, email domain blocks or canonical email blocks.
export const recordNotFound = afterGate(notFound);

// GET /api/v1/admin/trends/{tags,statuses,links} (Api::V1::Admin::Trends::*Controller#index): past the gate, the public
// trends (`super`, as the OAuth admin has no manage_taxonomies), answered as to a signed-in caller, so not cached
// publicly (cache_if_unauthenticated!).
export const trendTags = afterGate(trends.trendTags);
export const trendStatuses = afterGate(trends.trendStatuses);
export const trendLinks = afterGate(trends.trendLinks);

// ---- Reports (Api::V1::Admin::ReportsController, app/controllers/api/v1/admin/reports_controller.rb;
// domain/reports.ts). Mastodon's set_report precedes manage_reports policy, after the gate; Kopje's operation checks
// the permission first (R37, VIS-29), and an authorized lookup of a missing report returns 404.

// A parameter as ActiveModel::Type::Boolean casts it, true or not: absent is nil.
function railsTrue(value: string | null | undefined): boolean {
  return railsBoolean(value) === true;
}

// The parameters the index's Link URLs carry (PAGINATION_PARAMS, reports_controller.rb:18-25, 108-110), with the
// cursor, in the sorted order Rails' URL helpers write them.
const REPORT_PAGINATION_PARAMS = ["limit", "resolved", "unresolved", "account_id", "target_account_id"];

// The array parameters a Link URL carries (v2's role_ids[]).
const ARRAY_PARAMS = new Set(["role_ids"]);

// An array parameter as Mastodon permits it in both forms (`name` and `name[]`) and reads it (Array(value)): every
// value of `name[]` (an explicitly empty list is one blank value, still sent) and a `name` sent not blank; undefined
// when neither was sent.
function arrayParam(p: Params, name: string): string[] | undefined {
  const scalar = p.get(name);
  const values = [...(scalar !== undefined && !railsBlank(scalar) ? [scalar] : []), ...(p.list(name) ?? [])];
  return values.length === 0 ? undefined : values;
}

// A list's Link URL: `names` as the request sent them (an array parameter's values each as `name[]`; `limit` only as
// linkCarriesLimit keeps it) and the cursor.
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

// The Link header of a list page: next (max_id) when there is more, prev (min_id) whenever the page has items
// (next_path and prev_path).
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

// GET /api/v1/admin/reports (reports_controller.rb:92-98 next_path/prev_path); paging: listLinks and listAdminReports.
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

// GET /api/v1/admin/reports/:id.
export const report: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.adminReport(b, input))), c);
};

// PUT and PATCH /api/v1/admin/reports/:id: category and rule_ids[].
export const updateReport: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    id: c.req.param("id") ?? "",
    category: p.get("category"),
    // A JSON empty array reads as one blank value (params.ts): no rules.
    ruleIds: p.has("rule_ids") ? p.getAll("rule_ids").filter((id) => id !== "") : undefined,
    present: present(c),
    credential: optionalCredential(c, deps),
  };
  return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.updateAdminReport(b, input))), c);
});

// POST /api/v1/admin/reports/:id/assign_to_self, unassign, resolve and reopen.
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

// ---- Accounts (Api::V{1,2}::Admin::AccountsController; domain/admin-accounts.ts): set_account precedes the policy.
// Kopje requires the OAuth admin's manage_users before lookup; see the Reports note above for the disclosure rule.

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

// The request's filter as AccountFilter reads it after each controller's translated_filter_params, with the names the
// Link URLs carry. A parameter sent blank (railsBlank) is not sent (`value.present?`); a search attribute that is sent
// is then read as AccountFilter reads it (`text`), and kept even when that leaves it empty: by_domain=%00 is
// `where(domain: '')`, never no condition. v1 lists local accounts that are active
// unless told otherwise: remote selects remote accounts (whatever local says), the last of the states sent wins, and
// staff selects the staff. v2 has no defaults, and reads origin, status, permissions=staff and role_ids[].
//
// Fedilab sends v1's names to v2 (MastodonAdminService#getAccounts; its "all" sends local, remote and all five
// states), which Mastodon's v2 ignores, listing every account. When no v2 filter name (origin, status, permissions,
// role_ids) is sent, v2 reads them as v1 would, except that it keeps no default: exactly one of local and remote gives
// the origin, exactly one of the five states gives the status (several give none, as Fedilab's "all" means), and staff
// gives the staff. A deliberate difference from Mastodon, for the one client that sends these names to v2.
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
  // AccountFilter checks origin before status (KEYS order); Mastodon::InvalidParameterError is 400. by_domain is
  // applied after origin and replaces its condition on the domain (scope.merge!), so with by_domain a valid origin
  // selects nothing more: v1's default local origin included.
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

// GET /api/v1/admin/accounts and /api/v2/admin/accounts. An unknown origin or status is answered 400 after the gate
// and before the policy (set_accounts runs before index's authorize), so to the OAuth admin only.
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

// GET /api/v1/admin/accounts/:id.
export const adminAccount: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return accountResponse(authorized(await storeCall(c, deps, (s, b) => s.adminAccount(b, input))), c);
};

// POST /api/v1/admin/accounts/:id/{enable,unsilence,unsensitive,approve,reject}.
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

// POST /api/v1/admin/accounts/:account_id/action (Api::V1::Admin::AccountActionsController#create): type, report_id,
// warning_preset_id, text and send_email_notification, as form fields (Fedilab) or JSON. A type, report_id or
// warning_preset_id sent blank (railsBlank) is not sent (`present?`); text is as sent, empty when absent
// (text_for_warning's compact.join). No email is sent: send_email_notification decides whether a local target is warned
// (domain/admin-accounts.ts). Answers an empty object (render_empty) once the action is done.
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

// POST /api/v1/admin/accounts/:id/unsuspend.
export const unsuspendAccount: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", present: present(c) };
  return accountResponse(authorized(await storeCall(c, deps, (s, b) => s.unsuspendAdminAccount(b, input))), c);
};

// ---- Domain blocks (Api::V1::Admin::DomainBlocksController, domain_blocks_controller.rb;
// domain/admin-domain-blocks.ts).
// set_domain_block precedes the policy in Mastodon; Kopje authorizes the OAuth admin first, as for reports.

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

// GET /api/v1/admin/domain_blocks: newest first, limit 100 by default and at most 500 (LIMIT, MAX_LIMIT); Link next
// while a page is full (records_continue?) and prev whenever it has items, carrying only limit (PAGINATION_PARAMS).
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

// GET /api/v1/admin/domain_blocks/:id.
export const domainBlock: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "" };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.adminDomainBlock(b, input))), c);
};

// POST /api/v1/admin/domain_blocks: as a form (Fedilab) or JSON (Fediblockhole's add_block, __init__.py:627-649).
export const createDomainBlock: ApiHandler = withParams(async (c, deps, p) => {
  const domain = p.get("domain");
  const input = {
    credential: optionalCredential(c, deps),
    ...(domain === undefined ? {} : { domain }),
    ...blockRequest(p),
  };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.createAdminDomainBlock(b, input))), c);
});

// PUT and PATCH /api/v1/admin/domain_blocks/:id. Fediblockhole's update_known_block sends the whole block, its domain
// included (__init__.py:606-624), which, as in Mastodon, does not change.
export const updateDomainBlock: ApiHandler = withParams(async (c, deps, p) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "", ...blockRequest(p) };
  return domainBlockResponse(authorized(await storeCall(c, deps, (s, b) => s.updateAdminDomainBlock(b, input))), c);
});

// DELETE /api/v1/admin/domain_blocks/:id: an empty object (render_empty).
export const deleteDomainBlock: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps), id: c.req.param("id") ?? "" };
  const result = authorized(await storeCall(c, deps, (s, b) => s.deleteAdminDomainBlock(b, input)));
  return domainBlockResponse(result, c, {});
};

// GET /api/v1/admin/domain_allows: no allow exists without limited federation mode, so the OAuth admin's list is
// empty. Its :id answers it 404 and its create 403 (recordNotFound, notAllowed).
export const domainAllows: ApiHandler = async (c, deps) => {
  const input = { credential: optionalCredential(c, deps) };
  authorized(await storeCall(c, deps, (s, b) => s.adminFederationGranted(b, input)));
  return c.json([]);
};

// ---- Metrics (Api::V1::Admin::{Measures,Dimensions,Retention}Controller; domain/admin-measures.ts), view_dashboard.

// The refusal order of Mastodon 4.7.5's metrics: the admin gate (require_not_suspended!, then
// require_moderator_or_admin_permissions, permissions_concern.rb), then the optional token (authorize_if_got_token!),
// each before the body is read (set_measures, set_retention). adminDashboardGranted makes both checks, and checks
// view_dashboard, which the OAuth admin holds.
async function dashboardGranted(c: ApiContext, deps: ApiDeps): Promise<void> {
  const input = { credential: optionalCredential(c, deps) };
  authorized(await storeCall(c, deps, (s, b) => s.adminDashboardGranted(b, input)));
}

// A metric handler given the OAuth admin's parameters: dashboardGranted refuses every other caller before the body is
// parsed (withParams), so no other caller's body, a malformed one included, is read.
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

// POST /api/v1/admin/retention (retention_controller.rb:21-22, Mastodon 4.5.21): to the OAuth admin, a missing or
// blank start_at, then end_at, answers 400 (params.require), and a date that is none 422 (Retention#initialize reads
// start_at.to_date, then end_at.to_date). No sign-in is recorded (MD-2), so the cohorts are `[]`, whatever the
// frequency. Kopje reads both dates as measureTime does (ISO 8601 only), where Mastodon reads any date Date.parse
// reads (docs/mastodon-deviations.md, "Admin measures and retention").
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

// A start_at or end_at as BaseMeasure reads it (`to_datetime`, base_measure.rb:14-16): blank is none; otherwise the
// calendar day written and the instant named (MeasureTime), the fraction kept to the nanosecond. Kopje reads ISO 8601
// values only, where Ruby's DateTime.parse reads more, and only within the days measurableTime accepts.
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

// Measures one answer may hold, repeats included: each repeats the whole series (at most MEASURE_DAYS points), so
// the answer is at most MAX_MEASURE_KEYS times one measure. Keys left out (unknown) do not count. Mastodon has 14
// measure keys.
export const MAX_MEASURE_KEYS = 16;

const TOO_MANY: Record<MeasureRows, string> = {
  accounts: `too many accounts to count (more than ${MEASURE_ROWS}); the total is not known`,
  reports: `too many reports to count (more than ${MEASURE_ROWS}); the total is not known`,
  follows: `too many follows to count (more than ${MEASURE_ROWS}); the total is not known`,
  media: `too many accounts and cached files to count (more than ${MEASURE_ROWS}); the total is not known`,
  logins: `too many logins to count (more than ${MEASURE_ROWS}); the total is not known`,
  domains: `too many domains to search (more than ${MEASURE_DOMAINS}); the total is not known`,
};

// A measure as REST::Admin::MeasureSerializer writes it (measure_serializer.rb:4-20): key, unit, total, human_value
// (instance_media_attachments only: number_to_human_size of its total in bytes, in English, humanSize), previous_total
// (in-range measures only) and data, numbers as strings. A data point's date is the axis' SQL date, which Rails writes
// as YYYY-MM-DD (query_helper.rb:6-8), or for active_users the day as YYYY-MM-DDT00:00:00Z
// (active_users_measure.rb:17-24, as the measure dates it).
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

// POST /api/v1/admin/measures (measures_controller.rb, Admin::Metrics::Measure.retrieve, measure.rb:21-26): one
// measure per known key in `keys`, in order, repeats included; unknown keys are left out (filter_map). In Mastodon
// 4.7.5's refusal order (dashboardParams), only the OAuth admin's body is read. Then, to the OAuth admin:
// - no `keys` answers 400 (params.require(:keys), measures_controller.rb:21): absent, blank, `[]` or `{}`;
// - in retrieve's order, a key that reads its object without one answers 400 (params.require) and, at the first known
//   key, a date that is none 422 (Date::Error, error_handling.rb:15-17);
// - a key Kopje does not serve (MD-2) answers 422, the whole request;
// - more than MAX_MEASURE_KEYS known keys answer 422;
// - an in-range key without both dates answers 422 (Mastodon's is a server error);
// - the axis past MEASURE_DAYS days answers 422, built and judged only when a key other than active_users is
//   requested; active_users' window as written (its series' days) past MEASURE_DAYS days answers 422 too, judged only
//   when it is requested;
// - each distinct key is computed once, in its own read (adminMeasure), and a walk past its cap or an unreadable
//   stored time or value answers 422.
// Fediblockhole sends instance_follows with no dates (fetch_instance_follows, __init__.py:529-567), so its data is
// empty, as generate_series of NULLs is.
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
        // instance_media_attachments' ledger values (B1 to B9) or a needed time; any other walked key's times.
        const stored = key === "instance_media_attachments" ? "values" : "times";
        return mastodonError(422, `measure ${key}: stored ${stored} not readable; the total is not known`);
      }
    }
    values.set(key, result.measure);
  }
  return c.json(served.map((key) => presentMeasure(key, values.get(key)!)));
});

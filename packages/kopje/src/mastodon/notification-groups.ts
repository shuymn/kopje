import { DEFAULT_UNREAD_LIMIT, MAX_UNREAD_LIMIT } from "../domain/notification-groups";
import { railsBlank } from "../platform/rails-blank";
import {
  type ApiHandler,
  authorized,
  present,
  refuseAfterAuth,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { mastodonError, recordNotFound } from "./errors";
import { supportedTypes } from "./notifications";
import { feedPageQuery, linkHeader, pageQuery, pageResponse } from "./pagination";
import { limitParam, type Params, parseBoolean } from "./params";

// Mastodon 4.5's grouped notifications and the unread counts; the Store does the work (domain/notification-groups.ts).

// Mastodon permits `types: []`: a scalar is dropped, and `types[]=` matches no type (Notification.select_types).
const types = (p: Params, name: string) => p.list(name) ?? [];

const includeFiltered = (p: Params) => parseBoolean(p.get("include_filtered")) === true;

const groupedTypes = (p: Params) => (p.has("grouped_types") ? p.getAll("grouped_types") : null);

// Api::BaseController#limit_param(DEFAULT_NOTIFICATIONS_COUNT_LIMIT, MAX_NOTIFICATIONS_COUNT_LIMIT).
function unreadLimit(p: Params): number {
  return limitParam(p, DEFAULT_UNREAD_LIMIT, MAX_UNREAD_LIMIT);
}

// Mastodon's v2 reads no account_id.
export const listGroupedNotifications: ApiHandler = withParams(async (c, deps, p) => {
  const expand = p.get("expand_accounts");
  if (expand !== undefined && expand !== "full" && expand !== "partial_avatars") {
    return refuseAfterAuth(
      c,
      deps,
      mastodonError(
        400,
        `Invalid value for 'expand_accounts': '${expand}', allowed values are 'full' and 'partial_avatars'`,
      ),
    );
  }
  const page = feedPageQuery(p);
  const credential = userCredential(c, deps);
  const { next, prev, ...grouped } = authorized(
    await storeCall(c, deps, (s, b) =>
      s.listGroupedNotifications(b, {
        credential,
        page,
        types: types(p, "types"),
        excludeTypes: types(p, "exclude_types"),
        groupedTypes: groupedTypes(p),
        includeFiltered: includeFiltered(p),
        expandAccounts: expand ?? "full",
        fallbackTypes: supportedTypes(p),
        present: present(c),
      }),
    ),
  );
  const link = linkHeader(c.req.url, { newest: prev, oldest: next, count: page.limit }, page.limit);
  if (link !== undefined) {
    c.header("Link", link);
  }
  return c.json(grouped);
});

export const getNotificationGroup: ApiHandler = withParams(async (c, deps, p) => {
  const groupKey = c.req.param("group_key") ?? "";
  const credential = userCredential(c, deps);
  const input = { credential, groupKey, fallbackTypes: supportedTypes(p), present: present(c) };
  const group = authorized(await storeCall(c, deps, (s, b) => s.getNotificationGroup(b, input)));
  return group === null ? recordNotFound() : c.json(group);
});

export const notificationGroupAccounts: ApiHandler = withParams(async (c, deps, p) => {
  const groupKey = c.req.param("group_key") ?? "";
  const { minId: _ignored, ...page } = pageQuery(p);
  const credential = userCredential(c, deps);
  const result = authorized(
    await storeCall(c, deps, (s, b) =>
      s.notificationGroupAccounts(b, { credential, groupKey, page, present: present(c) }),
    ),
  );
  return pageResponse(c, result, page.limit);
});

export const dismissNotificationGroup: ApiHandler = async (c, deps) => {
  const groupKey = c.req.param("group_key") ?? "";
  const credential = userCredential(c, deps);
  authorized(await storeCall(c, deps, (s, b) => s.dismissNotificationGroup(b, { credential, groupKey })));
  return c.json({});
};

export const unreadCount: ApiHandler = withParams(async (c, deps, p) => {
  const accountId = p.get("account_id");
  const credential = userCredential(c, deps);
  const input = {
    credential,
    limit: unreadLimit(p),
    types: types(p, "types"),
    excludeTypes: types(p, "exclude_types"),
    // Notification.browserable: `from_account_id.present?` (railsBlank).
    accountId: accountId === undefined || railsBlank(accountId) ? null : accountId,
    groupedTypes: null,
    includeFiltered: includeFiltered(p),
  };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.unreadNotificationCount(b, input))));
});

export const unreadGroupCount: ApiHandler = withParams(async (c, deps, p) => {
  const credential = userCredential(c, deps);
  const input = {
    credential,
    limit: unreadLimit(p),
    types: types(p, "types"),
    excludeTypes: types(p, "exclude_types"),
    accountId: null,
    groupedTypes: groupedTypes(p),
    includeFiltered: includeFiltered(p),
  };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.unreadNotificationGroupCount(b, input))));
});

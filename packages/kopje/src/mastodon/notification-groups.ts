import type { Context, Hono } from "hono";

import {
  DEFAULT_GROUPED_TYPES,
  GROUPABLE_TYPES,
  type NotificationGroupRecord,
  SAMPLE_ACCOUNTS,
} from "../core/notification-groups";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, domainOf, linkHeader, notFoundJson } from "./http";
import { queryOf, typesOf, unreadCount } from "./notifications";
import { presentAccount } from "./presenters";
import { type Screen, screenedStatus, screenFor } from "./screening";
import type { Account, GroupedNotifications, NotificationGroup, PartialAccount, Status } from "./types";

const LIMITS = { fallback: 40, max: 80 };
const MAX_GROUP_ACCOUNTS = 80;

const GROUP = "/api/v2/notifications/:group_key";

type Expansion = "full" | "partial_avatars";

function expansionOf(c: Context<Api>): Expansion | null {
  const named = c.req.query("expand_accounts") ?? "full";
  return named === "full" || named === "partial_avatars" ? named : null;
}

function groupedTypesOf(c: Context<Api>): string[] {
  const named = typesOf(c, "grouped_types");
  return named === null ? [...DEFAULT_GROUPED_TYPES] : GROUPABLE_TYPES.filter((type) => named.includes(type));
}

function presentGroup(record: NotificationGroupRecord): NotificationGroup {
  const { key, type, count, mostRecentId, page, accounts, status } = record;
  const paged =
    page === null
      ? {}
      : {
          page_min_id: page.minId,
          page_max_id: page.maxId,
          latest_page_notification_at: new Date(page.latestAt).toISOString(),
        };
  return {
    group_key: key,
    notifications_count: count,
    type,
    most_recent_notification_id: mostRecentId,
    ...paged,
    sample_account_ids: accounts.map((account) => account.id),
    ...(status === null ? {} : { status_id: status.id }),
  };
}

const partialOf = ({ id, acct, url, avatar, avatar_static, locked, bot }: Account): PartialAccount => ({
  id,
  acct,
  url,
  avatar,
  avatar_static,
  locked,
  bot,
});

// With "partial_avatars" Mastodon tells only a group's most recent account in full; the others go in
// `partial_accounts`.
function resultsOf(
  records: readonly NotificationGroupRecord[],
  domain: string,
  screen: Screen,
  expansion: Expansion,
): GroupedNotifications {
  const full = new Map<string, Account>();
  const partial = new Map<string, PartialAccount>();
  const statuses = new Map<string, Status>();
  const groups: NotificationGroup[] = [];
  for (const record of records) {
    const status = record.status === null ? null : screenedStatus(record.status, domain, screen);
    if (record.status !== null && status === null) {
      continue;
    }
    if (status !== null) {
      statuses.set(status.id, status);
      full.set(status.account.id, status.account);
    }
    record.accounts.forEach((row, index) => {
      const account = presentAccount(row, domain);
      if (expansion === "full" || index === 0) {
        full.set(account.id, account);
      } else {
        partial.set(account.id, partialOf(account));
      }
    });
    groups.push(presentGroup(record));
  }
  const partialOnly = [...partial.values()].filter((account) => !full.has(account.id));
  return {
    accounts: [...full.values()],
    ...(expansion === "full" ? {} : { partial_accounts: partialOnly }),
    statuses: [...statuses.values()],
    notification_groups: groups,
  };
}

export function registerNotificationGroupRoutes(api: Hono<Api>): void {
  api.get("/api/v2/notifications", async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const expansion = expansionOf(c);
    if (expansion === null) {
      const error = "Invalid value for 'expand_accounts', allowed values are 'full' and 'partial_avatars'";
      return c.json({ error }, 400);
    }
    const query = { ...queryOf(c, account.id, null, LIMITS), groupedTypes: groupedTypesOf(c) };
    const [page, screen] = await Promise.all([
      coreStore(c.env).notificationGroups(query),
      screenFor(c.env, account.id, "notifications"),
    ]);
    if (page.newest !== null && page.oldest !== null) {
      c.header("link", linkHeader(c, page.newest, page.oldest));
    }
    return c.json(resultsOf(page.groups, domainOf(account), screen, expansion));
  });

  api.get("/api/v2/notifications/unread_count", (c) => unreadCount(c, groupedTypesOf(c)));

  api.post("/api/v2/notifications/clear", async (c) => {
    const account = await accountFor(c, "write:notifications");
    if (account instanceof Response) {
      return account;
    }
    await coreStore(c.env).dismissNotifications(account.id, null);
    return c.json({});
  });

  api.get(GROUP, async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const [group, screen] = await Promise.all([
      coreStore(c.env).notificationGroup(account.id, c.req.param("group_key"), SAMPLE_ACCOUNTS),
      screenFor(c.env, account.id, null),
    ]);
    return group === null ? notFoundJson(c) : c.json(resultsOf([group], domainOf(account), screen, "full"));
  });

  api.get(`${GROUP}/accounts`, async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const group = await coreStore(c.env).notificationGroup(account.id, c.req.param("group_key"), MAX_GROUP_ACCOUNTS);
    const domain = domainOf(account);
    return group === null ? notFoundJson(c) : c.json(group.accounts.map((actor) => presentAccount(actor, domain)));
  });

  api.post(`${GROUP}/dismiss`, async (c) => {
    const account = await accountFor(c, "write:notifications");
    if (account instanceof Response) {
      return account;
    }
    const dismissed = await coreStore(c.env).dismissNotificationGroup(account.id, c.req.param("group_key"));
    return dismissed === 0 ? notFoundJson(c) : c.json({});
  });
}

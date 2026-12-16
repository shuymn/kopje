import type { Context, Hono } from "hono";

import type { NotificationQuery } from "../core/model";
import { cursorId } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, domainOf, limitOf, linkHeader, notFoundJson, pageBounds, stateOf } from "./http";
import { screenedNotification, screenFor } from "./screening";

// A local account's notifications: newest first, paged by max_id, since_id and min_id, with the next and previous
// pages in Link.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 80;
const DEFAULT_UNREAD_LIMIT = 100;
const MAX_UNREAD_LIMIT = 1000;
// More type names than Mastodon has types are no filter a client sends.
const MAX_TYPE_FILTERS = 20;

const NOTIFICATION = "/api/v1/notifications/:id{[0-9]+}";

// A filter as either spelling sends it: `types[]=a&types[]=b` or `types=a`. null when the request names none.
export function typesOf(c: Context<Api>, name: string): string[] | null {
  const named = [...(c.req.queries(`${name}[]`) ?? []), ...(c.req.queries(name) ?? [])];
  return named.length === 0 ? null : named.slice(0, MAX_TYPE_FILTERS);
}

export function queryOf(
  c: Context<Api>,
  accountId: string,
  id: string | null,
  limits: { fallback: number; max: number } = { fallback: DEFAULT_LIMIT, max: MAX_LIMIT },
): NotificationQuery {
  return {
    accountId,
    id,
    types: typesOf(c, "types"),
    excludeTypes: typesOf(c, "exclude_types") ?? [],
    fromAccountId: cursorId(c.req.query("account_id")),
    ...pageBounds(c, limits.fallback, limits.max),
  };
}

export async function unreadCount(c: Context<Api>, groupedTypes: string[] | null) {
  const account = await accountFor(c, "read:notifications");
  if (account instanceof Response) {
    return account;
  }
  const { markers } = await stateOf(c.env, account.id);
  const query = {
    ...queryOf(c, account.id, null),
    maxId: null,
    minId: null,
    sinceId: cursorId(markers.notifications?.last_read_id),
    limit: limitOf(c.req.query("limit"), DEFAULT_UNREAD_LIMIT, MAX_UNREAD_LIMIT),
  };
  return c.json({ count: await coreStore(c.env).countNotifications(query, groupedTypes) });
}

export function registerNotificationRoutes(api: Hono<Api>): void {
  api.get("/api/v1/notifications", async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const [{ notifications }, screen] = await Promise.all([
      coreStore(c.env).notifications(queryOf(c, account.id, null)),
      screenFor(c.env, account.id, "notifications"),
    ]);
    const newest = notifications[0];
    const oldest = notifications.at(-1);
    if (newest !== undefined && oldest !== undefined) {
      c.header("link", linkHeader(c, newest.id, oldest.id));
    }
    const domain = domainOf(account);
    return c.json(notifications.flatMap((record) => screenedNotification(record, domain, screen) ?? []));
  });

  api.get("/api/v1/notifications/unread_count", (c) => unreadCount(c, null));

  api.get(NOTIFICATION, async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const [{ notifications }, screen] = await Promise.all([
      coreStore(c.env).notifications(queryOf(c, account.id, c.req.param("id"))),
      screenFor(c.env, account.id, null),
    ]);
    const [found] = notifications;
    return found === undefined ? notFoundJson(c) : c.json(screenedNotification(found, domainOf(account), screen));
  });

  api.post("/api/v1/notifications/clear", async (c) => {
    const account = await accountFor(c, "write:notifications");
    if (account instanceof Response) {
      return account;
    }
    await coreStore(c.env).dismissNotifications(account.id, null);
    return c.json({});
  });

  api.post(`${NOTIFICATION}/dismiss`, async (c) => {
    const account = await accountFor(c, "write:notifications");
    if (account instanceof Response) {
      return account;
    }
    const dismissed = await coreStore(c.env).dismissNotifications(account.id, c.req.param("id"));
    return dismissed === 0 ? notFoundJson(c) : c.json({});
  });
}

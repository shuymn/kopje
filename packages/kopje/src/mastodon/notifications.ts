import type { Context, Hono } from "hono";

import type { NotificationQuery } from "../core/model";
import { cursorId } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, domainOf, linkHeader, notFoundJson, pageBounds } from "./http";
import { presentNotification } from "./presenters";

// A local account's notifications: newest first, paged by max_id, since_id and min_id, with the next and previous
// pages in Link.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 80;
// More type names than Mastodon has types are no filter a client sends.
const MAX_TYPE_FILTERS = 20;

const NOTIFICATION = "/api/v1/notifications/:id{[0-9]+}";

// A filter as either spelling sends it: `types[]=a&types[]=b` or `types=a`. null when the request names none.
function typesOf(c: Context<Api>, name: string): string[] | null {
  const named = [...(c.req.queries(`${name}[]`) ?? []), ...(c.req.queries(name) ?? [])];
  return named.length === 0 ? null : named.slice(0, MAX_TYPE_FILTERS);
}

function queryOf(c: Context<Api>, accountId: string, id: string | null): NotificationQuery {
  return {
    accountId,
    id,
    types: typesOf(c, "types"),
    excludeTypes: typesOf(c, "exclude_types") ?? [],
    fromAccountId: cursorId(c.req.query("account_id")),
    ...pageBounds(c, DEFAULT_LIMIT, MAX_LIMIT),
  };
}

export function registerNotificationRoutes(api: Hono<Api>): void {
  api.get("/api/v1/notifications", async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const { notifications } = await coreStore(c.env).notifications(queryOf(c, account.id, null));
    const newest = notifications[0];
    const oldest = notifications.at(-1);
    if (newest !== undefined && oldest !== undefined) {
      c.header("link", linkHeader(c, newest.id, oldest.id));
    }
    const domain = domainOf(account);
    return c.json(notifications.map((record) => presentNotification(record, domain, account.id)));
  });

  api.get(NOTIFICATION, async (c) => {
    const account = await accountFor(c, "read:notifications");
    if (account instanceof Response) {
      return account;
    }
    const { notifications } = await coreStore(c.env).notifications(queryOf(c, account.id, c.req.param("id")));
    const [found] = notifications;
    return found === undefined ? notFoundJson(c) : c.json(presentNotification(found, domainOf(account), account.id));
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

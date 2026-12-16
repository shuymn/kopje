import type { Context, Hono } from "hono";

import type { ConversationAction } from "../core/relations";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, domainOf, linkHeader, notFoundJson, pageBounds } from "./http";
import { presentConversation } from "./presenters";

// The token's account's conversations: its direct statuses grouped by the accounts they are exchanged with, latest
// first, paged by the id of each one's latest status with the next and previous pages in Link.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;

const CONVERSATION = "/api/v1/conversations/:id{[0-9]+}";

async function update(c: Context<Api>, kind: ConversationAction["kind"]) {
  const account = await accountFor(c, "write:conversations");
  if (account instanceof Response) {
    return account;
  }
  const id = c.req.param("id") ?? "";
  const conversation = await coreStore(c.env).updateConversation({ kind, accountId: account.id, id });
  if (conversation === null) {
    return notFoundJson(c);
  }
  return c.json(kind === "delete" ? {} : presentConversation(conversation, domainOf(account), account.id));
}

export function registerConversationRoutes(api: Hono<Api>): void {
  api.get("/api/v1/conversations", async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    const bounds = pageBounds(c, DEFAULT_LIMIT, MAX_LIMIT);
    const page = await coreStore(c.env).conversations({ accountId: account.id, id: null, ...bounds });
    if (page.newest !== null && page.oldest !== null) {
      c.header("link", linkHeader(c, page.newest, page.oldest));
    }
    const domain = domainOf(account);
    return c.json(page.conversations.map((record) => presentConversation(record, domain, account.id)));
  });

  api.post(`${CONVERSATION}/read`, (c) => update(c, "read"));
  api.delete(CONVERSATION, (c) => update(c, "delete"));
}

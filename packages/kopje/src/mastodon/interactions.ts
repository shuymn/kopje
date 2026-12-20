import type { Context, Hono } from "hono";

import type { InteractionAction } from "../core/model";
import { API_VISIBILITIES, type Visibility } from "../core/visibility";
import { coreStore } from "../db/core-store";
import { federateInteraction } from "../federation/fanout";
import type { Scope } from "../security/scopes";
import {
  accountFor,
  type Api,
  domainOf,
  forbiddenJson,
  formFields,
  invalidJson,
  notFoundJson,
  pageBounds,
  viewerFor,
} from "./http";
import { presentStatus } from "./presenters";
import { ACCOUNT_LIMITS, accountsJson } from "./social";

// Favourites and boosts of a status, the token's account's bookmark, pin and thread mute of it, and the accounts
// behind its two counters. A boost's id stands for its original everywhere here, as in Mastodon.

const STATUS = "/api/v1/statuses/:id{[0-9]+}";

// A vote has its endpoint under the poll (mastodon/polls.ts).
type Kind = Exclude<InteractionAction["kind"], "vote">;

const SCOPE_OF: Record<Kind, Scope> = {
  favourite: "write:favourites",
  unfavourite: "write:favourites",
  reblog: "write:statuses",
  unreblog: "write:statuses",
  bookmark: "write:bookmarks",
  unbookmark: "write:bookmarks",
  pin: "write:accounts",
  unpin: "write:accounts",
  mute: "write:mutes",
  unmute: "write:mutes",
};

export const REFUSALS = {
  unpinnable: "Only your own public or unlisted post can be pinned",
  "pin-limit": "You have already pinned the maximum number of posts",
  expired: "The poll has already ended",
  invalid: "The chosen vote option does not exist",
  voted: "You have already voted on this poll",
  own: "You cannot vote in your own polls",
};

// One step of the token's account on a status, told to the status's server (and, for a boost, to the account's
// followers) when it changed something, and answered with the status as it then stands.
async function interact(c: Context<Api>, kind: Kind) {
  const account = await accountFor(c, SCOPE_OF[kind]);
  if (account instanceof Response) {
    return account;
  }
  const asked = kind === "reblog" ? (await formFields(c)).visibility : undefined;
  const visibility = API_VISIBILITIES.includes(asked as Visibility) ? (asked as Visibility) : null;
  const outcome = await coreStore(c.env).interactStatus({
    kind,
    accountId: account.id,
    statusId: c.req.param("id") ?? "",
    visibility,
  });
  if (outcome === "missing") {
    return notFoundJson(c);
  }
  if (outcome === "forbidden") {
    return forbiddenJson(c);
  }
  if (typeof outcome === "string") {
    return invalidJson(c, REFUSALS[outcome]);
  }
  await federateInteraction(c.env, account, outcome, kind.startsWith("un"));
  return c.json(presentStatus(outcome.status, domainOf(account), account.id));
}

async function interactors(c: Context<Api>, list: "reblogs" | "favourites") {
  const viewer = await viewerFor(c, "read:accounts");
  if (viewer instanceof Response) {
    return viewer;
  }
  const page = await coreStore(c.env).statusInteractors({
    statusId: c.req.param("id") ?? "",
    list,
    viewerId: viewer?.id ?? null,
    ...pageBounds(c, ...ACCOUNT_LIMITS),
  });
  return page === null ? notFoundJson(c) : accountsJson(c, page);
}

export function registerInteractionRoutes(api: Hono<Api>): void {
  for (const kind of Object.keys(SCOPE_OF) as Kind[]) {
    api.post(`${STATUS}/${kind}`, (c) => interact(c, kind));
  }
  api.get(`${STATUS}/favourited_by`, (c) => interactors(c, "favourites"));
  api.get(`${STATUS}/reblogged_by`, (c) => interactors(c, "reblogs"));
}

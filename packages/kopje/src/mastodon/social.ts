import type { Context, Hono } from "hono";

import type { AccountPage, FollowAction, FollowListQuery, SearchHits, StoredAccount } from "../core/model";
import { cursorId } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { deliverFollow } from "../federation/delivery";
import { resolveRemote } from "../federation/remote";
import { WEB_URL_LIMIT } from "../platform/http-url";
import { accountFor, type Api, flag, hostOf, limitOf, linkHeader, notFoundJson, pageBounds, viewerFor } from "./http";
import { presentAccount, presentRelationship, presentStatus } from "./presenters";
import { normalizeTag } from "./text";
import type { Account } from "./types";

// The social graph: search and remote lookup, follows and their requests, and the lists of both directions.

const ACCOUNT = "/api/v1/accounts/:id{[0-9]+}";
const MAX_RELATIONSHIPS = 40;
const SEARCH_LIMITS = [20, 40] as const;
export const ACCOUNT_LIMITS = [40, 80] as const;

const withFirst = <T extends { id: string }>(first: T | null, rest: T[]): T[] =>
  first === null ? rest : [first, ...rest.filter((item) => item.id !== first.id)];

// What CoreStore holds for a query, after another server was asked for what the query names when `resolve` is set.
export async function searchFor(
  env: Env,
  query: { text: string; resolve: boolean; host: string; viewerId: string | null; limit: number },
): Promise<SearchHits> {
  const { text, host, viewerId, limit } = query;
  const found = query.resolve ? await resolveRemote(env, text, host, viewerId) : { account: null, status: null };
  const tag = normalizeTag(text.replace(/^#/, ""));
  const hits = await coreStore(env).search({ text, tag, viewerId, limit });
  return {
    accounts: withFirst(found.status === null ? found.account : null, hits.accounts),
    statuses: withFirst(found.status, hits.statuses),
    hashtags: hits.hashtags,
  };
}

async function search(c: Context<Api>, version: 1 | 2) {
  const viewer = await viewerFor(c, "read:search");
  if (viewer instanceof Response) {
    return viewer;
  }
  const resolve = flag(c.req.query("resolve"));
  if (resolve && viewer === null) {
    return c.json({ error: "The access token is invalid" }, 401);
  }
  const text = (c.req.query("q") ?? "").trim().slice(0, WEB_URL_LIMIT);
  const type = c.req.query("type");
  const host = hostOf(c);
  const viewerId = viewer?.id ?? null;
  const limit = limitOf(c.req.query("limit"), ...SEARCH_LIMITS);
  const hits: SearchHits =
    text === ""
      ? { accounts: [], statuses: [], hashtags: [] }
      : await searchFor(c.env, { text, resolve, host, viewerId, limit });
  const wanted = (kind: string) => type === undefined || type === kind;
  const hashtags = wanted("hashtags") ? hits.hashtags : [];
  return c.json({
    accounts: wanted("accounts") ? hits.accounts.map((account) => presentAccount(account, host)) : [],
    statuses: wanted("statuses") ? hits.statuses.map((status) => presentStatus(status, host, viewerId)) : [],
    hashtags:
      version === 1
        ? hashtags
        : hashtags.map((name) => ({ name, url: `https://${host}/tags/${encodeURIComponent(name)}`, history: [] })),
  });
}

// One step of the follow relation between the token's account and the account the path names, queued for the other
// server when that account is remote, and answered with the relationship as it then stands.
async function follow(c: Context<Api>, kind: FollowAction["kind"]) {
  const account = await accountFor(c, "write:follows");
  if (account instanceof Response) {
    return account;
  }
  const other = c.req.param("id") ?? "";
  if (other === account.id) {
    return c.json({ error: "Validation failed: You cannot follow or unfollow yourself" }, 422);
  }
  const answering = kind === "authorize" || kind === "refuse";
  const pair = answering ? { followerId: other, targetId: account.id } : { followerId: account.id, targetId: other };
  const store = coreStore(c.env);
  const outcome = await store.commitFollow({ kind, ...pair });
  if (outcome === "forbidden") {
    return c.json({ error: "This action is not allowed" }, 403);
  }
  if (outcome === null || (answering && !outcome.changed)) {
    return notFoundJson(c);
  }
  await deliverFollow(c.env, outcome);
  const [link] = await store.relationships(account.id, [other]);
  return link === undefined ? notFoundJson(c) : c.json(presentRelationship(link));
}

// A page of accounts with the next and previous pages in Link.
export function accountsJson(
  c: Context<Api>,
  { accounts }: AccountPage,
  present: (account: StoredAccount) => Account = (account) => presentAccount(account, hostOf(c)),
) {
  const newest = accounts[0];
  const oldest = accounts.at(-1);
  if (newest !== undefined && oldest !== undefined) {
    c.header("link", linkHeader(c, newest.id, oldest.id));
  }
  return c.json(accounts.map(present));
}

async function accountList(c: Context<Api>, accountId: string, list: FollowListQuery["list"]) {
  const bounds = pageBounds(c, ...ACCOUNT_LIMITS);
  return accountsJson(c, await coreStore(c.env).followList({ accountId, list, ...bounds }));
}

// An account that hides its lists shows them to itself only.
async function followsOf(c: Context<Api>, list: "followers" | "following") {
  const viewer = await viewerFor(c, "read:accounts");
  if (viewer instanceof Response) {
    return viewer;
  }
  const account = await coreStore(c.env).account("id", c.req.param("id") ?? "");
  if (account === null) {
    return notFoundJson(c);
  }
  return account.hide_collections === 1 && viewer?.id !== account.id ? c.json([]) : accountList(c, account.id, list);
}

export function registerSocialRoutes(api: Hono<Api>): void {
  api.get("/api/v2/search", (c) => search(c, 2));
  api.get("/api/v1/search", (c) => search(c, 1));

  api.get("/api/v1/accounts/relationships", async (c) => {
    const account = await accountFor(c, "read:follows");
    if (account instanceof Response) {
      return account;
    }
    const ids = [...(c.req.queries("id[]") ?? []), ...(c.req.queries("id") ?? [])]
      .filter((id) => cursorId(id) !== null)
      .slice(0, MAX_RELATIONSHIPS);
    const links = await coreStore(c.env).relationships(account.id, ids);
    return c.json(links.map(presentRelationship));
  });

  api.post(`${ACCOUNT}/follow`, (c) => follow(c, "request"));
  api.post(`${ACCOUNT}/unfollow`, (c) => follow(c, "unfollow"));
  api.get(`${ACCOUNT}/followers`, (c) => followsOf(c, "followers"));
  api.get(`${ACCOUNT}/following`, (c) => followsOf(c, "following"));

  api.get("/api/v1/follow_requests", async (c) => {
    const account = await accountFor(c, "read:follows");
    return account instanceof Response ? account : accountList(c, account.id, "requests");
  });
  api.post("/api/v1/follow_requests/:id{[0-9]+}/authorize", (c) => follow(c, "authorize"));
  api.post("/api/v1/follow_requests/:id{[0-9]+}/reject", (c) => follow(c, "refuse"));
}

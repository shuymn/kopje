import type { Context } from "hono";

import { type AccountState, EMPTY_STATE } from "../core/account-state";
import type { PageBounds, Principal, StoredAccount } from "../core/model";
import { cursorId } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { grantsAny, type RequiredScope } from "../security/scopes";
import { sha256Hex } from "../security/tokens";

export type Api = { Bindings: Env };

const FORBIDDEN_FORM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_FORM_DEPTH = 4;

// A request body as flat form fields whatever it was sent as: JSON nests where a form writes `a[b][0]`, repeated `[]`
// form fields expand in order, and repeated scalar form fields keep their last value. Files and nulls are left out.
export async function formFields(c: Context<Api>): Promise<Record<string, string>> {
  const json = c.req.header("content-type")?.includes("json") === true;
  const entries: [string, string][] = [];
  const add = (key: string, value: unknown, depth: number): void => {
    if (value instanceof Blob) {
      return;
    }
    if (!json && Array.isArray(value) && key !== "" && !key.endsWith("[]")) {
      add(key, value.at(-1), depth);
      return;
    }
    if (typeof value === "object" && value !== null) {
      if (depth >= MAX_FORM_DEPTH) {
        return;
      }
      for (const [inner, child] of Object.entries(value)) {
        if (!FORBIDDEN_FORM_KEYS.has(inner)) {
          add(key === "" ? inner : `${key}[${inner}]`, child, depth + 1);
        }
      }
    } else if (key !== "" && !FORBIDDEN_FORM_KEYS.has(key) && value !== null && value !== undefined) {
      entries.push([key, typeof value === "string" ? value : JSON.stringify(value)]);
    }
  };
  add("", await (json ? c.req.json<unknown>() : c.req.parseBody({ all: true })).catch(() => ({})), 0);
  return Object.fromEntries(entries);
}

// A list field's values in order, as a form (`name[]=a&name[]=b`), a JSON array or a single value sends it.
export function listOf(form: Record<string, string>, name: string): string[] {
  const item = new RegExp(`^${name}(?:\\[\\])?(?:\\[[0-9]+\\])?$`);
  return Object.entries(form).flatMap(([key, value]) => (item.test(key) ? [value] : []));
}

export type BearerPrincipal = Principal & { token: string; tokenHash: string };

export async function principalOf(c: Context<Api>): Promise<BearerPrincipal | null> {
  const token = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  if (token === undefined) {
    return null;
  }
  const tokenHash = await sha256Hex(token);
  const principal = await coreStore(c.env).authenticate("token", tokenHash);
  return principal === null ? null : { ...principal, token, tokenHash };
}

export type UserPrincipal = BearerPrincipal & { account: StoredAccount };

const invalidToken = (c: Context<Api>) => c.json({ error: "The access token is invalid" }, 401);
const outsideScopes = (c: Context<Api>) => c.json({ error: "This action is outside the authorized scopes" }, 403);

// The user a token acts as, or the 401 / 403 Mastodon answers.
export async function userFor(c: Context<Api>, scope: RequiredScope): Promise<UserPrincipal | Response> {
  const principal = await principalOf(c);
  if (principal === null) {
    return invalidToken(c);
  }
  const { account } = principal;
  if (account === null || !grantsAny(principal.scopes.split(" "), scope)) {
    return outsideScopes(c);
  }
  return { ...principal, account };
}

export async function accountFor(c: Context<Api>, scope: RequiredScope): Promise<StoredAccount | Response> {
  const user = await userFor(c, scope);
  return user instanceof Response ? user : user.account;
}

// The viewer of an endpoint anyone may read: null without a token or with an app's own token. A token given must be
// valid and hold the scope.
export async function viewerFor(c: Context<Api>, scope: RequiredScope): Promise<StoredAccount | null | Response> {
  if (c.req.header("authorization") === undefined) {
    return null;
  }
  const principal = await principalOf(c);
  if (principal === null) {
    return invalidToken(c);
  }
  return grantsAny(principal.scopes.split(" "), scope) ? principal.account : outsideScopes(c);
}

// What a local account keeps for itself (core/account-state.ts), with how it uses hashtags when `tagUse` is set.
export async function stateOf(env: Env, accountId: string, tagUse = false): Promise<AccountState> {
  const state = await coreStore(env).accountState({ kind: "read", accountId, tagUse });
  return typeof state === "string" ? EMPTY_STATE : state;
}

export function invalidJson(c: Context<Api>, error: string) {
  return c.json({ error: `Validation failed: ${error}` }, 422);
}

export function flag(value: string | undefined): boolean {
  return value !== undefined && ["true", "1", "on"].includes(value);
}

export function hostOf(c: Context<Api>): string {
  return new URL(c.req.url).host;
}

// The domain a local account's URLs are under.
export function domainOf(account: Pick<StoredAccount, "uri">): string {
  return new URL(account.uri).host;
}

export function notFoundJson(c: Context<Api>) {
  return c.json({ error: "Record not found" }, 404);
}

export function forbiddenJson(c: Context<Api>) {
  return c.json({ error: "This action is not allowed" }, 403);
}

const CURSORS = ["max_id", "since_id", "min_id"];

export function limitOf(value: string | undefined, fallback: number, max: number): number {
  const limit = Number.parseInt(value ?? "", 10);
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, max) : fallback;
}

// The page a request's max_id, since_id, min_id and limit ask for.
export function pageBounds(c: Context<Api>, fallback: number, max: number): PageBounds {
  return {
    maxId: cursorId(c.req.query("max_id")),
    sinceId: cursorId(c.req.query("since_id")),
    minId: cursorId(c.req.query("min_id")),
    limit: limitOf(c.req.query("limit"), fallback, max),
  };
}

// One page of items a request's max_id, since_id, min_id and limit bound, newest first by their ids.
export function pageOf<T extends { id: string }>(items: readonly T[], bounds: PageBounds): T[] {
  const above = bounds.minId ?? bounds.sinceId;
  const within = items
    .filter((item) => (bounds.maxId === null || item.id < bounds.maxId) && (above === null || item.id > above))
    .toSorted((a, b) => (a.id < b.id ? 1 : -1));
  return bounds.minId === null ? within.slice(0, bounds.limit) : within.slice(-bounds.limit);
}

// RFC 8288: the request's own URL with its cursor replaced.
export function linkHeader(c: Context<Api>, newest: string, oldest: string): string {
  const link = (name: string, id: string, rel: string) => {
    const url = new URL(c.req.url);
    for (const cursor of CURSORS) {
      url.searchParams.delete(cursor);
    }
    url.searchParams.set(name, id);
    return `<${url.href}>; rel="${rel}"`;
  };
  return `${link("max_id", oldest, "next")}, ${link("min_id", newest, "prev")}`;
}

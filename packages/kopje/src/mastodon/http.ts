import type { Context } from "hono";

import type { Principal, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { grantsAny, type RequiredScope } from "../security/scopes";
import { sha256Hex } from "../security/tokens";

export type Api = { Bindings: Env };

// A request body as flat form fields whatever it was sent as: JSON nests where a form writes `a[b][0]`. Files and
// nulls are left out.
export async function formFields(c: Context<Api>): Promise<Record<string, string>> {
  const flat: Record<string, string> = {};
  const add = (key: string, value: unknown): void => {
    if (typeof value === "object" && value !== null) {
      for (const [inner, child] of Object.entries(value)) {
        add(key === "" ? inner : `${key}[${inner}]`, child);
      }
    } else if (value !== null && value !== undefined) {
      flat[key] = typeof value === "string" ? value : JSON.stringify(value);
    }
  };
  const json = c.req.header("content-type")?.includes("json") === true;
  add("", await (json ? c.req.json<unknown>() : c.req.parseBody()).catch(() => ({})));
  return flat;
}

export async function principalOf(c: Context<Api>): Promise<Principal | null> {
  const token = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  return token === undefined ? null : coreStore(c.env).authenticate("token", await sha256Hex(token));
}

// The account a user token acts as, or the 401 / 403 Mastodon answers.
export async function accountFor(c: Context<Api>, scope: RequiredScope): Promise<StoredAccount | Response> {
  const principal = await principalOf(c);
  if (principal === null) {
    return c.json({ error: "The access token is invalid" }, 401);
  }
  if (principal.account === null || !grantsAny(principal.scopes.split(" "), scope)) {
    return c.json({ error: "This action is outside the authorized scopes" }, 403);
  }
  return principal.account;
}

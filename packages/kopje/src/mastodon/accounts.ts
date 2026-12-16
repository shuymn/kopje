import type { Hono } from "hono";

import { coreStore } from "../db/core-store";
import { federateProfile } from "../federation/fanout";
import { accountFor, type Api, domainOf, formFields, hostOf, notFoundJson } from "./http";
import { presentAccount, presentCredentialAccount } from "./presenters";
import { profileChange } from "./profile";

// The account endpoints: the token's own account and its profile, and any account by address or id. A saved profile
// is told to the servers of the account's followers.

export function registerAccountRoutes(api: Hono<Api>): void {
  api.get("/api/v1/accounts/verify_credentials", async (c) => {
    const account = await accountFor(c, ["profile", "read:accounts"]);
    return account instanceof Response ? account : c.json(presentCredentialAccount(account, domainOf(account)));
  });

  api.patch("/api/v1/accounts/update_credentials", async (c) => {
    const account = await accountFor(c, "write:accounts");
    if (account instanceof Response) {
      return account;
    }
    const change = profileChange(await formFields(c));
    if ("errors" in change) {
      return c.json({ error: `Validation failed: ${change.errors.join(", ")}` }, 422);
    }
    const saved = (await coreStore(c.env).updateProfile(account.id, change.patch)) ?? account;
    await federateProfile(c.env, saved);
    return c.json(presentCredentialAccount(saved, domainOf(saved)));
  });

  api.get("/api/v1/accounts/lookup", async (c) => {
    const host = hostOf(c);
    const [username = "", domain = host] = (c.req.query("acct") ?? "").replace(/^@/, "").split("@");
    const handle = { username, domain: domain.toLowerCase() === host ? null : domain };
    const [account] = await coreStore(c.env).accountsNamed([handle]);
    return account === undefined ? notFoundJson(c) : c.json(presentAccount(account, host));
  });

  api.get("/api/v1/accounts/:id{[0-9]+}", async (c) => {
    const account = await coreStore(c.env).account("id", c.req.param("id"));
    return account === null ? notFoundJson(c) : c.json(presentAccount(account, hostOf(c)));
  });
}

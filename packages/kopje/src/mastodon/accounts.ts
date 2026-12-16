import type { Hono } from "hono";

import type { AccountRow, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { federateProfile } from "../federation/fanout";
import { accountFor, type Api, domainOf, formFields, hostOf, notFoundJson } from "./http";
import { presentAccount, presentCredentialAccount } from "./presenters";
import { profileChange } from "./profile";
import { deleteStored, exceedsUpload, PROFILE_IMAGE_BYTES, storeImage, uploadOf } from "./uploads";

// The account endpoints: the token's own account and its profile, and any account by address or id. A saved profile
// is told to the servers of the account's followers.

export const PROFILE_IMAGES = ["avatar", "header"] as const;
export type ProfileImage = (typeof PROFILE_IMAGES)[number];
export const PROFILE_IMAGE_LABEL: Record<ProfileImage, string> = { avatar: "Avatar", header: "Header" };

// Saves a profile with the avatar and header uploaded for it, each stored in R2 first, and tells the account's
// followers. A refused image saves nothing. A replaced image's file is deleted once the profile no longer names it.
export async function saveProfile(
  env: Env,
  account: StoredAccount,
  patch: Partial<AccountRow>,
  files: Partial<Record<ProfileImage, File | null>>,
): Promise<StoredAccount | { errors: string[] }> {
  const keys: Partial<Pick<AccountRow, "avatar_key" | "header_key">> = {};
  const errors: string[] = [];
  for (const kind of PROFILE_IMAGES) {
    const file = files[kind] ?? null;
    const stored = file === null ? null : await storeImage(env, file, "full");
    if (stored !== null && "error" in stored) {
      errors.push(`${PROFILE_IMAGE_LABEL[kind]} ${stored.error}`);
    } else if (stored !== null) {
      keys[`${kind}_key`] = stored.key;
    }
  }
  if (errors.length > 0) {
    await deleteStored(env, Object.values(keys));
    return { errors };
  }
  const saved = (await coreStore(env).updateProfile(account.id, { ...patch, ...keys })) ?? account;
  const replaced = PROFILE_IMAGES.filter((kind) => keys[`${kind}_key`] !== undefined);
  await deleteStored(
    env,
    replaced.map((kind) => account[`${kind}_key`]),
  );
  await federateProfile(env, saved);
  return saved;
}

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
    if (exceedsUpload(c, 2 * PROFILE_IMAGE_BYTES)) {
      return c.json({ error: "Request entity too large" }, 413);
    }
    const change = profileChange(await formFields(c));
    const files = { avatar: await uploadOf(c, "avatar"), header: await uploadOf(c, "header") };
    const saved = "errors" in change ? change : await saveProfile(c.env, account, change.patch, files);
    if ("errors" in saved) {
      return c.json({ error: `Validation failed: ${saved.errors.join(", ")}` }, 422);
    }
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

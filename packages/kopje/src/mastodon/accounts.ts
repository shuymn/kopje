import type { Context, Hono } from "hono";

import { type AccountState, namesTag } from "../core/account-state";
import { linkCheck } from "../core/links";
import type { AccountRow, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { queueCrawls } from "../federation/crawl";
import { federateProfile } from "../federation/fanout";
import { emojisIn } from "./emojis";
import {
  accountFor,
  type Api,
  domainOf,
  formFields,
  hostOf,
  invalidJson,
  notFoundJson,
  stateOf,
  viewerFor,
} from "./http";
import { presentAccount, presentCredentialAccount, presentFeaturedTags, presentTag } from "./presenters";
import { profileChange } from "./profile";
import { isHashtagName, normalizeTag } from "./text";
import type { AccountField } from "./types";
import { deleteStored, exceedsUpload, PROFILE_IMAGE_BYTES, storeImage, uploadOf } from "./uploads";

// The account endpoints: the token's own account with its profile, preferences and featured hashtags, and any
// account by address or id. A saved profile is told to the servers of the account's followers.

const MAX_TAG_SUGGESTIONS = 10;

export const PROFILE_IMAGES = ["avatar", "header"] as const;
export type ProfileImage = (typeof PROFILE_IMAGES)[number];
export const PROFILE_IMAGE_LABEL: Record<ProfileImage, string> = { avatar: "Avatar", header: "Header" };

// Saves a profile with the avatar and header uploaded for it, each stored in R2 first, and tells the account's
// followers. A refused image saves nothing. A replaced image's file is deleted once the profile no longer names it.
// The profile shows the instance's custom emojis its name, its note and its fields name.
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
  const next = { ...account, ...patch };
  const fields = JSON.parse(next.fields_json) as AccountField[];
  const texts = [next.display_name, next.bio_raw, ...fields.flatMap((field) => [field.name, field.value])];
  const emojis_json = JSON.stringify(await emojisIn(env, domainOf(account), texts));
  const saved = (await coreStore(env).updateProfile(account.id, { ...patch, ...keys, emojis_json })) ?? account;
  const replaced = PROFILE_IMAGES.filter((kind) => keys[`${kind}_key`] !== undefined);
  await deleteStored(
    env,
    replaced.map((kind) => account[`${kind}_key`]),
  );
  await federateProfile(env, saved);
  await queueCrawls(env, linkCheck(saved));
  return saved;
}

// The token's account's state with how it uses hashtags.
async function ownTagUse(c: Context<Api>): Promise<{ state: AccountState; username: string } | Response> {
  const account = await accountFor(c, "read:accounts");
  return account instanceof Response
    ? account
    : { state: await stateOf(c.env, account.id, true), username: account.username };
}

function registerFeaturedTagRoutes(api: Hono<Api>): void {
  api.get("/api/v1/featured_tags", async (c) => {
    const own = await ownTagUse(c);
    return own instanceof Response
      ? own
      : c.json(presentFeaturedTags(own.state, own.username, hostOf(c)).map((tag) => tag.featured));
  });
  // The hashtags of the account's latest statuses it does not feature yet.
  api.get("/api/v1/featured_tags/suggestions", async (c) => {
    const own = await ownTagUse(c);
    if (own instanceof Response) {
      return own;
    }
    const { featuredTags, tagUse } = own.state;
    const unused = (tagUse?.recent ?? []).filter((name) => !namesTag(featuredTags, name));
    return c.json(unused.slice(0, MAX_TAG_SUGGESTIONS).map((name) => presentTag(name, hostOf(c))));
  });
  api.post("/api/v1/featured_tags", async (c) => {
    const account = await accountFor(c, "write:accounts");
    if (account instanceof Response) {
      return account;
    }
    const name = ((await formFields(c)).name ?? "").trim().replace(/^[#\uFF03]/, "");
    const key = normalizeTag(name);
    if (!isHashtagName(key)) {
      return invalidJson(c, "Name is not a valid hashtag");
    }
    const state = await coreStore(c.env).accountState({ kind: "feature-tag", accountId: account.id, name });
    if (typeof state === "string") {
      return invalidJson(c, "You have reached the maximum number of featured hashtags");
    }
    const tags = presentFeaturedTags(state, account.username, hostOf(c));
    return c.json(tags.find((tag) => tag.key === key)?.featured);
  });
  api.delete("/api/v1/featured_tags/:id{[0-9]+}", async (c) => {
    const account = await accountFor(c, "write:accounts");
    if (account instanceof Response) {
      return account;
    }
    const unfeatured = { kind: "unfeature-tag", accountId: account.id, id: c.req.param("id") } as const;
    return typeof (await coreStore(c.env).accountState(unfeatured)) === "string" ? notFoundJson(c) : c.json({});
  });
  api.get("/api/v1/accounts/:id{[0-9]+}/featured_tags", async (c) => {
    const viewer = await viewerFor(c, "read:accounts");
    if (viewer instanceof Response) {
      return viewer;
    }
    const account = await coreStore(c.env).account("id", c.req.param("id"));
    if (account === null) {
      return notFoundJson(c);
    }
    const state = await stateOf(c.env, account.id, true);
    return c.json(presentFeaturedTags(state, account.username, hostOf(c)).map((tag) => tag.featured));
  });
}

export function registerAccountRoutes(api: Hono<Api>): void {
  registerFeaturedTagRoutes(api);

  api.get("/api/v1/preferences", async (c) => {
    const account = await accountFor(c, ["profile", "read:accounts"]);
    if (account instanceof Response) {
      return account;
    }
    return c.json({
      "posting:default:visibility": account.default_privacy,
      "posting:default:sensitive": account.default_sensitive === 1,
      "posting:default:language": account.default_language || null,
      "reading:expand:media": "default",
      "reading:expand:spoilers": false,
      ...(await stateOf(c.env, account.id)).preferences,
    });
  });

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

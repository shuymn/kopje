import { Hono } from "hono";

import type { InstanceState } from "../core/model";
import { coreStore } from "../db/core-store";
import { DEFAULT_THUMBNAIL, DEFAULT_THUMBNAIL_DESCRIPTION, INSTANCE_ICONS } from "../platform/brand-assets";
import { SOFTWARE_REPOSITORY } from "../platform/package-version";
import { accountFor, type Api, formFields } from "./http";
import { registerOAuthRoutes } from "./oauth";
import { presentAccount, presentCredentialAccount } from "./presenters";
import { profileChange } from "./profile";
import { registerSocialRoutes } from "./social";
import { registerStatusRoutes } from "./statuses";
import { MAX_STATUS_CHARACTERS, URL_CHARACTERS } from "./text";
import { registerTimelineRoutes } from "./timelines";
import { ACCOUNT_LIMITS, type InstanceRule } from "./types";

// Baseline Mastodon API router for M0 skeleton; M1-M3 wire domain endpoints here.
// Negative-space endpoints share notServedJson / emptyListJson stubs and never grow full implementations.

export const MASTODON_COMPAT_VERSION = "4.5.0";
export const MASTODON_API_LEVEL = 8;

export function notServedJson() {
  return Response.json({ error: "Record not found" }, { status: 404 });
}

export function emptyListJson() {
  return Response.json([]);
}

const CONFIGURATION = {
  accounts: ACCOUNT_LIMITS,
  statuses: {
    max_characters: MAX_STATUS_CHARACTERS,
    max_media_attachments: 4,
    characters_reserved_per_url: URL_CHARACTERS,
  },
  media_attachments: {
    supported_mime_types: ["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "audio/mpeg"],
    image_size_limit: 16 * 1024 * 1024,
    video_size_limit: 40 * 1024 * 1024,
  },
  polls: { max_options: 4, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2_629_746 },
};

// What both instance versions say, read once; an install not set up yet answers for the request's host.
function instanceFacts({ config, admin, members, statuses }: InstanceState, requestUrl: string) {
  const host = config.domain ?? new URL(requestUrl).host;
  return {
    host,
    config,
    users: members.length,
    statuses,
    contact: admin === null ? null : presentAccount(admin, host),
    rules: JSON.parse(config.rules_json) as InstanceRule[],
    thumbnail: `https://${host}${DEFAULT_THUMBNAIL}`,
  };
}

export function createMastodonRoutes(): Hono<Api> {
  const api = new Hono<Api>();

  api.get("/api/v1/instance", async (c) => {
    const state = await coreStore(c.env).instance();
    const { host, config, users, statuses, contact, rules, thumbnail } = instanceFacts(state, c.req.url);
    return c.json({
      uri: host,
      title: config.title,
      short_description: config.short_description,
      description: config.extended_description,
      email: config.contact_email,
      version: MASTODON_COMPAT_VERSION,
      urls: { streaming_api: `wss://${host}` },
      stats: { user_count: users, status_count: statuses, domain_count: 0 },
      thumbnail,
      languages: ["en"],
      registrations: false,
      approval_required: false,
      invites_enabled: false,
      configuration: CONFIGURATION,
      contact_account: contact,
      rules,
    });
  });

  api.get("/api/v2/instance", async (c) => {
    const state = await coreStore(c.env).instance();
    const { host, config, users, contact, rules, thumbnail } = instanceFacts(state, c.req.url);
    return c.json({
      domain: host,
      title: config.title,
      version: MASTODON_COMPAT_VERSION,
      source_url: SOFTWARE_REPOSITORY,
      description: config.short_description,
      usage: { users: { active_month: users } },
      thumbnail: { url: thumbnail, blurhash: null, versions: {}, description: DEFAULT_THUMBNAIL_DESCRIPTION },
      icon: INSTANCE_ICONS.map(({ path, size }) => ({ src: `https://${host}${path}`, size })),
      languages: ["en"],
      configuration: { urls: { streaming: `wss://${host}`, about: `https://${host}/about` }, ...CONFIGURATION },
      registrations: { enabled: false, approval_required: false, message: null },
      api_versions: { mastodon: MASTODON_API_LEVEL },
      contact: { email: config.contact_email, account: contact },
      rules,
    });
  });

  registerOAuthRoutes(api);

  api.get("/api/v1/accounts/verify_credentials", async (c) => {
    const account = await accountFor(c, ["profile", "read:accounts"]);
    return account instanceof Response ? account : c.json(presentCredentialAccount(account, new URL(account.uri).host));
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
    return c.json(presentCredentialAccount(saved, new URL(saved.uri).host));
  });

  api.get("/api/v1/accounts/lookup", async (c) => {
    const host = new URL(c.req.url).host;
    const [username = "", domain = host] = (c.req.query("acct") ?? "").replace(/^@/, "").split("@");
    const handle = { username, domain: domain.toLowerCase() === host ? null : domain };
    const [account] = await coreStore(c.env).accountsNamed([handle]);
    return account === undefined ? notServedJson() : c.json(presentAccount(account, host));
  });

  api.get("/api/v1/accounts/:id{[0-9]+}", async (c) => {
    const account = await coreStore(c.env).account("id", c.req.param("id"));
    return account === null ? notServedJson() : c.json(presentAccount(account, new URL(c.req.url).host));
  });

  registerStatusRoutes(api);
  registerTimelineRoutes(api);
  registerSocialRoutes(api);

  api.get("/api/v1/streaming/health", (c) => c.text("OK"));

  // Negative-space stubs: intentionally unserved multi-tenant, analytics, and crawler surfaces.
  api.all("/api/v1/trends", emptyListJson);
  api.all("/api/v1/trends/*", emptyListJson);
  api.all("/api/v1/announcements", emptyListJson);
  api.all("/api/v1/directory", emptyListJson);
  api.all("/api/v1/suggestions", emptyListJson);
  api.all("/api/v2/suggestions", emptyListJson);
  api.all("/api/v1/admin/*", notServedJson);
  api.all("/api/v2/admin/*", notServedJson);
  api.all("/api/v1/collections/*", notServedJson);

  return api;
}

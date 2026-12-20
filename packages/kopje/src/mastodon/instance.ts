import type { Hono } from "hono";

import type { InstanceState } from "../core/model";
import { type StoredRule, storedRules } from "../core/stored";
import { coreStore } from "../db/core-store";
import { DEFAULT_THUMBNAIL, DEFAULT_THUMBNAIL_DESCRIPTION, INSTANCE_ICONS } from "../platform/brand-assets";
import { VARIANT_TYPES } from "../platform/media-files";
import { SOFTWARE_REPOSITORY } from "../platform/package-version";
import { vapidKeys } from "../security/web-push";
import { MAX_STATUS_MEDIA } from "./compose";
import type { Api } from "./http";
import { presentAccount } from "./presenters";
import { MAX_STATUS_CHARACTERS, URL_CHARACTERS } from "./text";
import { ACCOUNT_LIMITS, type InstanceRule, POLL_LIMITS } from "./types";
import { IMAGE_BYTES, PLAYABLE_BYTES } from "./uploads";

// What the instance says of itself: both versions of the instance document, with the limits clients compose within.

const MASTODON_COMPAT_VERSION = "4.5.0";
const MASTODON_API_LEVEL = 7;

const CONFIGURATION = {
  accounts: ACCOUNT_LIMITS,
  statuses: {
    max_characters: MAX_STATUS_CHARACTERS,
    max_media_attachments: MAX_STATUS_MEDIA,
    characters_reserved_per_url: URL_CHARACTERS,
  },
  media_attachments: {
    supported_mime_types: [...VARIANT_TYPES.full.keys()],
    image_size_limit: IMAGE_BYTES,
    video_size_limit: PLAYABLE_BYTES,
  },
  polls: POLL_LIMITS,
};

// Kopje stores no translation of a rule, and Mastodon's InstanceRule always carries the map.
function presentRule({ id, text, hint }: StoredRule): InstanceRule {
  return { id, text, hint, translations: {} };
}

// What both instance versions say, read once; an install not set up yet answers for the request's host.
function instanceFacts({ config, admin, members, statuses }: InstanceState, requestUrl: string) {
  const host = config.domain ?? new URL(requestUrl).host;
  return {
    host,
    config,
    users: members.length,
    statuses,
    contact: admin === null ? null : presentAccount(admin, host),
    rules: storedRules(config).map(presentRule),
    thumbnail: `https://${host}${DEFAULT_THUMBNAIL}`,
  };
}

export function registerInstanceRoutes(api: Hono<Api>): void {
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
    const vapid = vapidKeys(c.env.VAPID_JWK);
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
      configuration: {
        urls: { streaming: `wss://${host}`, about: `https://${host}/about` },
        ...(vapid === null ? {} : { vapid: { public_key: vapid.publicKey } }),
        ...CONFIGURATION,
      },
      registrations: { enabled: false, approval_required: false, message: null },
      api_versions: { mastodon: MASTODON_API_LEVEL },
      contact: { email: config.contact_email, account: contact },
      rules,
    });
  });
}

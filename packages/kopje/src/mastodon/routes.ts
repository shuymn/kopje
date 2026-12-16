import { Hono } from "hono";

import { DEFAULT_THUMBNAIL, DEFAULT_THUMBNAIL_DESCRIPTION, INSTANCE_ICONS } from "../platform/brand-assets";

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

export function createMastodonRoutes(): Hono<{ Bindings: Env }> {
  const api = new Hono<{ Bindings: Env }>();

  api.get("/api/v1/instance", (c) => {
    const host = new URL(c.req.url).host;
    return c.json({
      uri: host,
      title: "Kopje",
      short_description: "",
      description: "",
      email: "",
      version: MASTODON_COMPAT_VERSION,
      urls: { streaming_api: `wss://${host}` },
      stats: { user_count: 0, status_count: 0, domain_count: 0 },
      thumbnail: `https://${host}${DEFAULT_THUMBNAIL}`,
      languages: ["en"],
      registrations: false,
      approval_required: false,
      invites_enabled: false,
      configuration: {
        accounts: { max_featured_tags: 10 },
        statuses: { max_characters: 500, max_media_attachments: 4, characters_reserved_per_url: 23 },
        media_attachments: {
          supported_mime_types: ["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "audio/mpeg"],
          image_size_limit: 16 * 1024 * 1024,
          video_size_limit: 40 * 1024 * 1024,
        },
        polls: { max_options: 4, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2_629_746 },
      },
      contact_account: null,
      rules: [],
    });
  });

  api.get("/api/v2/instance", (c) => {
    const host = new URL(c.req.url).host;
    return c.json({
      domain: host,
      title: "Kopje",
      version: MASTODON_COMPAT_VERSION,
      source_url: "https://github.com/shuymn/kopje",
      description: "",
      usage: { users: { active_month: 0 } },
      thumbnail: {
        url: `https://${host}${DEFAULT_THUMBNAIL}`,
        blurhash: null,
        versions: {},
        description: DEFAULT_THUMBNAIL_DESCRIPTION,
      },
      icon: INSTANCE_ICONS.map(({ path, size }) => ({ src: `https://${host}${path}`, size })),
      languages: ["en"],
      configuration: {
        urls: { streaming: `wss://${host}` },
        accounts: { max_featured_tags: 10, max_pinned_statuses: 5 },
        statuses: { max_characters: 500, max_media_attachments: 4, characters_reserved_per_url: 23 },
        media_attachments: {
          supported_mime_types: ["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "audio/mpeg"],
          image_size_limit: 16 * 1024 * 1024,
          video_size_limit: 40 * 1024 * 1024,
        },
        polls: { max_options: 4, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2_629_746 },
      },
      registrations: { enabled: false, approval_required: false, message: null },
      api_versions: { mastodon: MASTODON_API_LEVEL },
      contact: { email: "", account: null },
      rules: [],
    });
  });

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

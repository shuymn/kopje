import { Hono } from "hono";

import { registerAccountRoutes } from "./accounts";
import { registerConversationRoutes } from "./conversations";
import { registerEmojiRoutes } from "./emojis";
import { registerFilterRoutes } from "./filters";
import type { Api } from "./http";
import { registerInstanceRoutes } from "./instance";
import { registerInteractionRoutes } from "./interactions";
import { registerListRoutes } from "./lists";
import { registerMediaRoutes } from "./media";
import { registerNotificationGroupRoutes } from "./notification-groups";
import { registerNotificationRoutes } from "./notifications";
import { registerOAuthRoutes } from "./oauth";
import { registerPollRoutes } from "./polls";
import { registerPushRoutes } from "./push";
import { registerQuoteRoutes } from "./quotes";
import { registerRelationRoutes } from "./relations";
import { registerScheduledRoutes } from "./scheduled";
import { registerSocialRoutes } from "./social";
import { registerStatusRoutes } from "./statuses";
import { registerStreamingRoutes } from "./streaming";
import { registerTimelineRoutes } from "./timelines";

// Baseline Mastodon API router for M0 skeleton; M1-M3 wire domain endpoints here.
// Negative-space endpoints share notServedJson / emptyListJson stubs and never grow full implementations.

export function notServedJson() {
  return Response.json({ error: "Record not found" }, { status: 404 });
}

export function emptyListJson() {
  return Response.json([]);
}

export function createMastodonRoutes(): Hono<Api> {
  const api = new Hono<Api>();

  registerInstanceRoutes(api);
  registerEmojiRoutes(api);

  registerOAuthRoutes(api);

  registerAccountRoutes(api);
  registerStatusRoutes(api);
  registerQuoteRoutes(api);
  registerMediaRoutes(api);
  registerInteractionRoutes(api);
  registerPollRoutes(api);
  registerScheduledRoutes(api);
  registerTimelineRoutes(api);
  registerSocialRoutes(api);
  registerRelationRoutes(api);
  registerNotificationRoutes(api);
  registerNotificationGroupRoutes(api);
  registerPushRoutes(api);
  registerConversationRoutes(api);
  registerListRoutes(api);
  registerFilterRoutes(api);

  registerStreamingRoutes(api);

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

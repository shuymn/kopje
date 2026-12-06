import { accepted, type Exception, open } from "./mastodon-conformance.js";

// The routes Mastodon serves and Kopje does not, keyed by 'METHOD /path': each an open issue or an accepted deviation
// (docs/mastodon-deviations.md).

export const UNROUTED: Record<string, Exception> = {
  ...open(
    1985,
    "Mastodon 5.0's server checks (Sidekiq, Elasticsearch, schema, media privacy, rules, software version) are none " +
      "Kopje runs, so it has no results to report",
    "GET /api/v2/admin/server_checks",
  ),
  // Served outside ROUTES by streamingRoutes (src/mastodon/streaming.ts), as a WebSocket only.
  ...accepted("MD-8", "GET /api/v1/streaming", "GET /api/v1/streaming/*any"),
  // Mastodon's web app API and FASP.
  ...accepted(
    "MD-7",
    "PATCH /api/web/settings",
    "PUT /api/web/settings",
    "GET /api/web/embeds/:id",
    "POST /api/web/push_subscriptions",
    "PATCH /api/web/push_subscriptions/:id",
    "PUT /api/web/push_subscriptions/:id",
    "DELETE /api/web/push_subscriptions/:id",
    "POST /api/fasp/registration",
    "POST /api/fasp/debug/v0/callback/responses",
    "POST /api/fasp/data_sharing/v0/backfill_requests",
    "POST /api/fasp/data_sharing/v0/backfill_requests/:backfill_request_id/continuation",
    "POST /api/fasp/data_sharing/v0/event_subscriptions",
    "DELETE /api/fasp/data_sharing/v0/event_subscriptions/:id",
  ),
};

import { Hono } from "hono";

import { CoreStore } from "./db/core-store";
import { acceptsActivityPub } from "./federation";
import { createMastodonRoutes } from "./mastodon/routes";
import { logError } from "./platform/log";
import { UserStream } from "./stream/user-stream";
import { errorPage } from "./web/error-pages";
import { MEDIA_PROXY_ROUTE, MEDIA_ROUTE, serveMedia, serveMediaProxy } from "./web/media";

export { CoreStore, UserStream };

function createApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/admin/health", async (c) => {
    const store = c.env.STORE.getByName("store");
    return c.json(await store.health());
  });

  app.get(MEDIA_ROUTE, serveMedia);
  app.on("HEAD", MEDIA_ROUTE, serveMedia);
  app.get(MEDIA_PROXY_ROUTE, serveMediaProxy);

  app.route("/", createMastodonRoutes());

  app.get("/", (c) => c.redirect("/about", 302));

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/") || acceptsActivityPub(c.req.header("accept"))) {
      return c.json({ error: "Not found" }, 404);
    }
    return errorPage(c, 404);
  });

  app.onError((error, c) => {
    logError("kopje.worker.error", { message: error.message, path: c.req.path });
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Internal server error" }, 500);
    }
    return errorPage(c, 500);
  });

  return app;
}

const app = createApp();

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  queue: (batch) => {
    for (const message of batch.messages) {
      logError("kopje.queue.unknown", { id: message.id });
      message.ack();
    }
    return Promise.resolve();
  },
  scheduled: () => {
    // M3b / M4 wire scheduled status publication and daily TTL cache GC here.
  },
} satisfies ExportedHandler<Env>;

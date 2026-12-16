import { Hono } from "hono";

import { registerAppRoutes } from "./app";
import { CoreStore, coreStore } from "./db/core-store";
import {
  acceptsActivityPub,
  deliver,
  isDeliveryMessage,
  registerFederationRoutes,
  retryDelaySeconds,
} from "./federation";
import { createMastodonRoutes } from "./mastodon/routes";
import { tellStreams } from "./mastodon/streaming";
import { logError } from "./platform/log";
import { UserStream } from "./stream/user-stream";
import { errorPage } from "./web/error-pages";
import { MEDIA_PROXY_ROUTE, MEDIA_ROUTE, serveMedia, serveMediaProxy } from "./web/media";

export { CoreStore, UserStream };

function createApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use(tellStreams);

  app.get(MEDIA_ROUTE, serveMedia);
  app.on("HEAD", MEDIA_ROUTE, serveMedia);
  app.get(MEDIA_PROXY_ROUTE, serveMediaProxy);

  registerFederationRoutes(app);
  app.route("/", createMastodonRoutes());
  registerAppRoutes(app);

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
  queue: async (batch, env) => {
    for (const message of batch.messages) {
      const { body } = message;
      if (isDeliveryMessage(body)) {
        if ((await deliver(env, body)) === "retry") {
          message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
          continue;
        }
      } else if ((body as { kind?: unknown } | null)?.kind === "setup-probe") {
        await coreStore(env).saveInstance({ last_queue_probe_at: Date.now() });
      } else {
        logError("kopje.queue.unknown", { id: message.id });
      }
      message.ack();
    }
  },
  scheduled: (_controller, env, ctx) => {
    // M3b / M4 wire scheduled status publication and daily TTL cache GC here.
    ctx.waitUntil(coreStore(env).saveInstance({ last_cron_at: Date.now() }));
  },
} satisfies ExportedHandler<Env>;

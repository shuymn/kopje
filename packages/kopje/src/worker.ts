import { Hono } from "hono";

import { registerAppRoutes } from "./app";
import { MEDIA_PROXY_ROUTE, MEDIA_ROUTE, serveMedia, serveMediaProxy } from "./app/media";
import { CoreStore, coreStore } from "./db/core-store";
import {
  acceptsActivityPub,
  deliver,
  isDeliveryMessage,
  registerFederationRoutes,
  retryDelaySeconds,
} from "./federation";
import { isQuoteCheck, verifyQuote } from "./federation/quote-verification";
import { fetchCard, isCardCrawl } from "./mastodon/cards";
import { isLinkCheck, verifyLinks } from "./mastodon/link-verification";
import { deliverPush, isPushMessage } from "./mastodon/push-delivery";
import { createMastodonRoutes } from "./mastodon/routes";
import { publishScheduled } from "./mastodon/scheduled";
import { dispatchLive, tellStreams } from "./mastodon/streaming";
import { deleteStored } from "./mastodon/uploads";
import { logError } from "./platform/log";
import { UserStream } from "./stream/user-stream";
import { errorPage } from "./web/error-pages";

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

async function consume(env: Env, message: Message): Promise<"ack" | "retry"> {
  const { body } = message;
  if (isDeliveryMessage(body)) {
    return deliver(env, body);
  }
  if (isPushMessage(body)) {
    return deliverPush(env, body);
  }
  if (isLinkCheck(body)) {
    await verifyLinks(env, body);
  } else if (isCardCrawl(body)) {
    await fetchCard(env, body);
  } else if (isQuoteCheck(body)) {
    await verifyQuote(env, body);
    await dispatchLive(env, body.domain);
  } else if ((body as { kind?: unknown } | null)?.kind === "setup-probe") {
    await coreStore(env).saveInstance({ last_queue_probe_at: Date.now() });
  } else {
    logError("kopje.queue.unknown", { id: message.id });
  }
  return "ack";
}

async function tick(env: Env): Promise<void> {
  await publishScheduled(env);
  await deleteStored(env, await coreStore(env).collectGarbage(Date.now()));
}

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  queue: async (batch, env) => {
    for (const message of batch.messages) {
      if ((await consume(env, message)) === "retry") {
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      } else {
        message.ack();
      }
    }
  },
  scheduled: (_controller, env) => tick(env),
} satisfies ExportedHandler<Env>;

import { Hono } from "hono";

import { callStore } from "../platform/store-client";
import { sha256Hex } from "../security/tokens";
import type { ApiDeps } from "./context";

// The streaming API's Worker side (Mastodon 4.5's streaming server; the sockets live in the Store, stream-hub.ts). The
// WebSocket is served at /api/v1/streaming and any path below it, as Mastodon's server takes an upgrade on any path. SSE
// is not served: no surveyed client uses it. The token comes from the Authorization header, else Sec-WebSocket-Protocol,
// whose offered value is echoed or browsers fail the handshake; never from the query (DATA-5).

const STORE_UPGRADE = "https://store.internal/stream/upgrade";

export function streamingRoutes(deps: Pick<ApiDeps, "build" | "now" | "store">) {
  const app = new Hono<{ Bindings: Env }>();

  app.get(
    "/api/v1/streaming/health",
    () =>
      new Response("OK", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" },
      }),
  );

  const stream = async (c: { req: { raw: Request }; env: Env }) => {
    const request = c.req.raw;
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const url = new URL(request.url);
    const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim() || undefined;
    const authorization = request.headers.get("authorization");
    const token = authorization ? authorization.replace(/^Bearer /, "") : protocol;
    if (!token) {
      return refusal(401, "Missing access token");
    }
    const forward = new URL(STORE_UPGRADE);
    for (const name of ["stream", "tag", "list"]) {
      const value = url.searchParams.get(name);
      if (value !== null) {
        forward.searchParams.set(name, value);
      }
    }
    const tokenHash = await sha256Hex(token);
    const response = await callStore(() =>
      deps.store(c.env).fetch(forward.toString(), {
        headers: {
          upgrade: "websocket",
          "x-kopje-build": deps.build(c.env),
          "x-kopje-token-hash": tokenHash,
          "x-kopje-now": String(deps.now()),
        },
      }),
    );
    if (response.status !== 101 || response.webSocket === null) {
      return refusal(response.status, response.headers.get("x-error-message") ?? "");
    }
    return new Response(null, {
      status: 101,
      webSocket: response.webSocket,
      headers: protocol === undefined ? {} : { "sec-websocket-protocol": protocol },
    });
  };
  app.get("/api/v1/streaming", stream);
  app.get("/api/v1/streaming/*", stream);
  return app;
}

// Mastodon's refused upgrade: the status, an empty body, and the message in X-Error-Message.
function refusal(status: number, message: string): Response {
  return new Response(null, { status, headers: { "content-type": "text/plain", "x-error-message": message } });
}

import type { Context, Hono, MiddlewareHandler } from "hono";

import type { LiveEvent, StatusRow } from "../core/model";
import { normalizeTag } from "../core/stored";
import { coreStore } from "../db/core-store";
import { logWarn } from "../platform/log";
import { grants } from "../security/scopes";
import { sha256Hex } from "../security/tokens";
import type { StreamFrame } from "../stream/user-stream";
import { type Api, hostOf } from "./http";
import { presentConversation, presentNotification, presentStatus } from "./presenters";
import type { Tag } from "./types";

// Mastodon's streaming API over WebSocket. The Worker authenticates a connection and forwards the upgrade to the
// account's UserStream; after a request that may have changed something it drains what CoreStore noted, presents
// each event for the account it is for, and hands it to that account's UserStream.

type Placed = Pick<StatusRow, "visibility" | "is_local" | "reblog_of_id" | "tags_json">;

// The channels (stream/user-stream.ts channelOf) a status is on for one account: its home timeline when `home`,
// its direct messages, and the public and hashtag timelines, which list no boost. `media` null stands for unknown.
export function statusChannels(status: Placed, home: boolean, media: boolean | null): string[] {
  const channels = home ? ["user"] : [];
  if (status.visibility === "direct") {
    channels.push("direct");
  }
  if (status.visibility !== "public" || status.reblog_of_id !== null) {
    return channels;
  }
  const origin = status.is_local === 1 ? "local" : "remote";
  const timelines = ["public", `public:${origin}`];
  channels.push(...timelines, ...(media === false ? [] : timelines.map((timeline) => `${timeline}:media`)));
  for (const { name } of JSON.parse(status.tags_json) as Tag[]) {
    const tag = normalizeTag(name);
    channels.push(`hashtag ${tag}`, ...(status.is_local === 1 ? [`hashtag:local ${tag}`] : []));
  }
  return channels;
}

function frameOf(event: LiveEvent, domain: string): StreamFrame {
  if (event.event === "notification") {
    const payload = JSON.stringify(presentNotification(event.notification, domain, event.accountId));
    return { channels: ["user", "user:notification"], event: event.event, payload };
  }
  if (event.event === "conversation") {
    const payload = JSON.stringify(presentConversation(event.conversation, domain, event.accountId));
    return { channels: ["direct"], event: event.event, payload };
  }
  if (event.event === "delete") {
    const channels = statusChannels(event.status, event.home, null);
    return { channels, event: event.event, payload: event.status.id };
  }
  const { status } = event;
  const shown = status.reblog ?? status;
  return {
    channels: statusChannels(status, event.home, shown.media.length > 0),
    event: event.event,
    payload: JSON.stringify(presentStatus(status, domain, event.accountId)),
  };
}

// Tells the streams what CoreStore's commits changed since the last call. Best effort: a failure is logged and
// costs live events only.
export async function dispatchLive(env: Env, domain: string): Promise<void> {
  try {
    const frames = new Map<string, StreamFrame[]>();
    for (const event of await coreStore(env).drainLive()) {
      const frame = frameOf(event, domain);
      if (frame.channels.length > 0) {
        frames.set(event.accountId, [...(frames.get(event.accountId) ?? []), frame]);
      }
    }
    await Promise.all([...frames].map(([accountId, list]) => env.USER_STREAM.getByName(accountId).broadcast(list)));
  } catch (error) {
    logWarn("kopje.stream.dispatch_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Runs after every request that may have changed something, whichever route took it.
export const tellStreams: MiddlewareHandler<Api> = async (c, next) => {
  await next();
  if (!READ_METHODS.has(c.req.method)) {
    await dispatchLive(c.env, hostOf(c));
  }
};

const SUBPROTOCOL_TOKEN = /^[\w.~+/-]{1,128}$/;

// A client sends its token in Authorization, as the WebSocket subprotocol (a browser can set no header), or in
// the query, and Mastodon reads them in that order. `protocol` is the first valid subprotocol token offered, which
// the handshake's answer echoes.
function tokenOf(c: Context<Api>): { token: string; protocol: string | null } {
  const bearer = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const rawProtocol = c.req.header("sec-websocket-protocol")?.split(",")[0]?.trim() ?? "";
  const protocol = SUBPROTOCOL_TOKEN.test(rawProtocol) ? rawProtocol : null;
  return { token: bearer ?? protocol ?? c.req.query("access_token") ?? "", protocol };
}

const SCOPE_FLAGS = [
  ["statuses", "read:statuses"],
  ["notifications", "read:notifications"],
] as const;

// The upgrade as UserStream takes it: the first subscription the client asked for, and what its scopes let it read.
function forwardedUpgrade(c: Context<Api>, scopes: string[]): Request {
  const url = new URL("https://user-stream.invalid/");
  for (const name of ["stream", "tag", "list"]) {
    const value = c.req.query(name);
    if (value !== undefined) {
      url.searchParams.set(name, value);
    }
  }
  for (const [flag, scope] of SCOPE_FLAGS) {
    if (grants(scopes, scope)) {
      url.searchParams.set(flag, "1");
    }
  }
  return new Request(url, { headers: { upgrade: "websocket" } });
}

async function connect(c: Context<Api>) {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);
  }
  const { token, protocol } = tokenOf(c);
  const principal = token === "" ? null : await coreStore(c.env).authenticate("token", await sha256Hex(token));
  const account = principal?.account ?? null;
  if (principal === null || account === null) {
    return c.json({ error: "The access token is invalid" }, 401);
  }
  const upgrade = forwardedUpgrade(c, principal.scopes.split(" "));
  const upstream = await c.env.USER_STREAM.getByName(account.id).fetch(upgrade);
  if (upstream.webSocket === null) {
    return upstream;
  }
  const headers = new Headers();
  if (protocol !== null) {
    headers.set("sec-websocket-protocol", protocol);
  }
  return new Response(null, { status: 101, webSocket: upstream.webSocket, headers });
}

export function registerStreamingRoutes(api: Hono<Api>): void {
  api.get("/api/v1/streaming/health", (c) => c.text("OK"));
  // Mastodon's web client asks for the path with a trailing slash.
  api.get("/api/v1/streaming", (c) => connect(c));
  api.get("/api/v1/streaming/", (c) => connect(c));
}

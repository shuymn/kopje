import { DurableObject } from "cloudflare:workers";

import { normalizeTag } from "../core/stored";

// UserStream: one WebSocket Hibernation Durable Object per local account, holding that account's streaming
// connections. The Worker authenticates a connection before it forwards the upgrade here, and presents every event
// before it calls `broadcast`; nothing is stored but each socket's own subscriptions, in its attachment, which a
// client changes with `subscribe` and `unsubscribe` messages and which outlives hibernation.
// Non-responsibilities: NO SQLite storage (.sql is forbidden by lint) and NO database imports.

// An event for the sockets subscribed to any of `channels` (see `channelOf`); one that tells no more than its name
// has no payload.
export type StreamFrame = { channels: string[]; event: string; payload?: string };

// What a socket may read, from its token's scopes, and the channels it subscribed to.
type Subscriptions = { streams: string[]; statuses: boolean; notifications: boolean };

const PLAIN_STREAMS = new Set([
  "user",
  "user:notification",
  "direct",
  "public",
  "public:media",
  "public:local",
  "public:local:media",
  "public:remote",
  "public:remote:media",
]);
const TAG_STREAMS = new Set(["hashtag", "hashtag:local"]);
const MAX_TAG_LENGTH = 100;
const LIST_ID = /^[0-9]{1,19}$/;
// A socket's attachment holds a few kilobytes at most.
const MAX_SUBSCRIPTIONS = 10;
const MAX_MESSAGE_LENGTH = 1024;

type StreamRequest = { stream?: unknown; tag?: unknown; list?: unknown };

// The channel a subscription names: Mastodon's `stream` array joined by a space, as in `user`, `hashtag:local cats`
// or `list 12`. null for a stream that does not exist or lacks the tag or list it needs.
export function channelOf({ stream, tag, list }: StreamRequest): string | null {
  if (typeof stream !== "string") {
    return null;
  }
  if (PLAIN_STREAMS.has(stream)) {
    return stream;
  }
  if (TAG_STREAMS.has(stream) && typeof tag === "string") {
    const name = normalizeTag(tag.replace(/^#/, "").trim());
    return name !== "" && name.length <= MAX_TAG_LENGTH && !/\s/.test(name) ? `${stream} ${name}` : null;
  }
  const id = typeof list === "number" ? String(list) : list;
  return stream === "list" && typeof id === "string" && LIST_ID.test(id) ? `list ${id}` : null;
}

function mayRead(channel: string, { statuses, notifications }: Subscriptions): boolean {
  return channel === "user:notification" ? notifications : statuses;
}

// RFC 6455 §7.4: endpoints may only send 1000 or 3000-4999 in a Close frame (never 1005/1006/1015 from abrupt drops),
// and a Close reason must not exceed 123 UTF-8 bytes.
export function safeCloseArgs(code: number, reason: string): { code: number; reason: string } {
  const normalizedCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
  let normalizedReason = reason;
  while (new TextEncoder().encode(normalizedReason).byteLength > 123) {
    normalizedReason = normalizedReason.slice(0, -1);
  }
  return { code: normalizedCode, reason: normalizedReason };
}

const refusal = (error: string, status: number) => Response.json({ error }, { status });

function parsed(message: string | ArrayBuffer): (StreamRequest & { type?: unknown }) | null {
  if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(message);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

export class UserStream extends DurableObject<Env> {
  // The upgrade the Worker forwards for a token it authenticated: `statuses` and `notifications` say what the token's
  // scopes let it read, and `stream` (with `tag` or `list`) names a first subscription.
  override fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Promise.resolve(new Response("Expected WebSocket upgrade", { status: 426 }));
    }
    const params = new URL(request.url).searchParams;
    const subscriptions: Subscriptions = {
      streams: [],
      statuses: params.has("statuses"),
      notifications: params.has("notifications"),
    };
    if (params.has("stream")) {
      const channel = channelOf({ stream: params.get("stream"), tag: params.get("tag"), list: params.get("list") });
      if (channel === null) {
        return Promise.resolve(refusal("Unknown stream type", 400));
      }
      if (!mayRead(channel, subscriptions)) {
        return Promise.resolve(refusal("Access token does not have the required scopes", 401));
      }
      subscriptions.streams.push(channel);
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(subscriptions);
    return Promise.resolve(new Response(null, { status: 101, webSocket: pair[0] }));
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const request = parsed(message);
    if (request === null || (request.type !== "subscribe" && request.type !== "unsubscribe")) {
      return;
    }
    const subscriptions = ws.deserializeAttachment() as Subscriptions;
    const channel = channelOf(request);
    const others = subscriptions.streams.filter((stream) => stream !== channel);
    let error: { error: string; status: number } | null = null;
    if (channel === null) {
      error = { error: "Unknown stream type", status: 400 };
    } else if (request.type === "unsubscribe") {
      ws.serializeAttachment({ ...subscriptions, streams: others });
    } else if (!mayRead(channel, subscriptions)) {
      error = { error: "Access token does not have the required scopes", status: 401 };
    } else if (others.length >= MAX_SUBSCRIPTIONS) {
      error = { error: "Too many subscriptions", status: 400 };
    } else {
      try {
        ws.serializeAttachment({ ...subscriptions, streams: [...others, channel] });
      } catch {
        // The runtime bounds an attachment's size.
        error = { error: "Too many subscriptions", status: 400 };
      }
    }
    if (error !== null) {
      ws.send(JSON.stringify(error));
    }
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const safe = safeCloseArgs(code, reason);
    try {
      ws.close(safe.code, safe.reason);
    } catch {
      // Already closed by peer or runtime.
    }
  }

  override webSocketError(ws: WebSocket): void {
    try {
      ws.close(1000, "WebSocket error");
    } catch {
      // Already closed by runtime.
    }
  }

  // Sends each frame to every socket once per channel of the frame it subscribed to, named as Mastodon names it.
  // A notification reaches only a socket whose token may read notifications. Answers how many messages went out.
  broadcast(frames: StreamFrame[]): number {
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const { streams, notifications } = ws.deserializeAttachment() as Subscriptions;
      const readable = frames.filter((frame) => frame.event !== "notification" || notifications);
      const messages = readable.flatMap(({ channels, event, payload }) =>
        channels
          .filter((channel) => streams.includes(channel))
          .map((channel) => JSON.stringify({ stream: channel.split(" "), event, payload })),
      );
      try {
        for (const message of messages) {
          ws.send(message);
          sent++;
        }
      } catch {
        // Disconnected sockets are cleaned up by the runtime.
      }
    }
    return sent;
  }
}

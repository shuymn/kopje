import { DurableObject } from "cloudflare:workers";

// UserStream: per-local-account stateless WebSocket Hibernation Durable Object.
// Responsibilities: holding active client WebSocket connections and broadcasting ephemeral streaming events.
// Non-responsibilities: NO SQLite storage (.sql is forbidden by lint) and NO database imports.

export type StreamPayload = {
  readonly stream: string[];
  readonly event: string;
  readonly payload?: string;
};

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

export class UserStream extends DurableObject<Env> {
  override fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Promise.resolve(new Response("Expected WebSocket upgrade", { status: 426 }));
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const url = new URL(request.url);
    const stream = url.searchParams.get("stream") ?? "user";
    this.ctx.acceptWebSocket(server, [stream]);
    return Promise.resolve(new Response(null, { status: 101, webSocket: client }));
  }

  override webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {
    // Subscription multiplexing (subscribe / unsubscribe messages) will be wired in M3a.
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

  broadcast(event: StreamPayload, tag?: string): number {
    const frame = JSON.stringify(event);
    const sockets = tag === undefined ? this.ctx.getWebSockets() : this.ctx.getWebSockets(tag);
    let sent = 0;
    for (const ws of sockets) {
      try {
        ws.send(frame);
        sent++;
      } catch {
        // Disconnected sockets are cleaned up by the runtime.
      }
    }
    return sent;
  }
}

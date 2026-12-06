import { errorFields } from "../platform/error-message";
import { toHex } from "../platform/hex";
import { base64ToBytes, bytesToBase64 } from "../security/key-wrap";

// Inbox requests the Store cannot take are spooled to the Queue and answered 202; one that does not fit one message
// (no chunking) is answered 503.

export { INBOX_BODY_LIMIT } from "../platform/body";
// Queue messages are limited to 128 KB; keep room for serialization overhead.
export const SPOOL_MESSAGE_LIMIT = 120 * 1024;

// No new request is accepted while the Queue holds this much; the sender retries.
export const SPOOL_BACKLOG_MESSAGES = 10_000;
export const SPOOL_BACKLOG_BYTES = 256 * 1024 * 1024;
const BACKLOG_READING_MS = 10_000;

export type Admission = { full(queue: Queue): Promise<boolean> };

// Fails closed: when the occupancy cannot be read, nothing is admitted.
export function createAdmission(now: () => number): Admission {
  let reading: { at: number; full: boolean } | null = null;
  return {
    async full(queue) {
      if (reading !== null && now() - reading.at < BACKLOG_READING_MS) {
        return reading.full;
      }
      const metrics = (queue as Partial<Pick<Queue, "metrics">>).metrics;
      if (typeof metrics !== "function") {
        console.warn({ event: "kopje.spool.metrics-unavailable" });
        return true;
      }
      try {
        const { backlogCount, backlogBytes } = await metrics.call(queue);
        reading = { at: now(), full: backlogCount >= SPOOL_BACKLOG_MESSAGES || backlogBytes >= SPOOL_BACKLOG_BYTES };
      } catch {
        console.warn({ event: "kopje.spool.metrics-unavailable" });
        return true;
      }
      return reading.full;
    },
  };
}

// v8, so the deflated body travels as bytes.
export const spoolMessageOptions: QueueSendOptions = { contentType: "v8" };

export type SpoolMessage = {
  kind: "spool";
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array; // deflated
  spooledAt: number;
};

export async function spoolInbox(request: Request, body: Uint8Array, queue: Queue, now: number): Promise<Response> {
  const deflated = await deflate(body);
  const message: SpoolMessage = {
    kind: "spool",
    url: request.url,
    method: request.method,
    headers: [...request.headers],
    body: deflated,
    spooledAt: now,
  };
  const envelope = new TextEncoder().encode(JSON.stringify({ ...message, body: null })).byteLength;
  if (deflated.byteLength + envelope > SPOOL_MESSAGE_LIMIT) {
    return new Response(null, { status: 503 });
  }
  try {
    await queue.send(message, spoolMessageOptions);
  } catch (error) {
    console.error({ event: "kopje.spool.failed", ...errorFields(error) });
    return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 202 });
}

async function deflate(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// The same for every copy the maintenance requeue makes and every redelivery (platform/store-admin.ts).
export async function spoolDigest(message: SpoolMessage): Promise<string> {
  const json = JSON.stringify({ ...message, body: bytesToBase64(message.body) });
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json)));
}

// Nothing is lost or reinterpreted, so the request can still be verified against the time it was spooled
// (docs/cutover-runbook.md).
export async function encodeSpoolRecord(message: SpoolMessage): Promise<Uint8Array> {
  const json = JSON.stringify({ ...message, body: bytesToBase64(message.body) });
  return deflate(new TextEncoder().encode(json));
}

export async function decodeSpoolRecord(bytes: Uint8Array): Promise<SpoolMessage | null> {
  try {
    const value = JSON.parse(new TextDecoder().decode(await inflate(bytes))) as Record<string, unknown>;
    const headers = value.headers;
    if (
      value.kind !== "spool" ||
      typeof value.url !== "string" ||
      typeof value.method !== "string" ||
      typeof value.body !== "string" ||
      typeof value.spooledAt !== "number" ||
      !Array.isArray(headers) ||
      !headers.every((h) => Array.isArray(h) && h.length === 2 && h.every((part) => typeof part === "string"))
    ) {
      return null;
    }
    return {
      kind: "spool",
      url: value.url,
      method: value.method,
      headers: headers as [string, string][],
      body: base64ToBytes(value.body),
      spooledAt: value.spooledAt,
    };
  } catch {
    return null;
  }
}

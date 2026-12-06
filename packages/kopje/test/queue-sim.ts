import { vi } from "vitest";

export const MAX_RETRIES = 100;
export const MESSAGE_LIMIT = 128_000;

type Stored = { id: string; body: unknown; timestamp: Date; attempts: number; retries: number; delaySeconds: number };

// An upper bound of the V8 serialization size (workerd does not implement node:v8 serialize). Strings outside
// Latin-1 count two bytes per code unit, binary counts its bytes, and every value adds a small header.
export function v8SizeEstimate(value: unknown): number {
  const header = 8;
  if (typeof value === "string") {
    const latin1 = Array.from(value).every((char) => char.charCodeAt(0) <= 0xff);
    return header + (latin1 ? value.length : value.length * 2);
  }
  if (ArrayBuffer.isView(value)) {
    return header + value.byteLength;
  }
  if (value instanceof ArrayBuffer) {
    return header + value.byteLength;
  }
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, item) => sum + v8SizeEstimate(item), header);
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).reduce((sum, [key, item]) => sum + v8SizeEstimate(key) + v8SizeEstimate(item), header);
  }
  return header;
}

export class QueueSim {
  pending: Stored[] = [];
  dropped: Stored[] = [];
  retries = 0;
  #next = 0;

  readonly send = vi.fn((body: unknown, options?: QueueSendOptions): Promise<void> => {
    const cloned = structuredClone(body);
    const size = v8SizeEstimate(cloned);
    if (size > MESSAGE_LIMIT) {
      return Promise.reject(new Error(`Queue send failed: message too large (${size} bytes)`));
    }
    this.pending.push({
      id: String(++this.#next),
      body: cloned,
      timestamp: new Date(0),
      attempts: 1,
      retries: 0,
      delaySeconds: options?.delaySeconds ?? 0,
    });
    return Promise.resolve();
  });

  metrics(): Promise<QueueMetrics> {
    const backlogBytes = this.pending.reduce((sum, m) => sum + v8SizeEstimate(m.body), 0);
    const backlogCount = this.pending.filter((m) => m.delaySeconds === 0).length;
    return Promise.resolve({ backlogCount, backlogBytes });
  }

  get queue(): Queue {
    return { send: this.send, metrics: () => this.metrics() } as unknown as Queue;
  }

  async deliver(handler: (batch: MessageBatch) => Promise<void> | void, { ready = false } = {}): Promise<void> {
    const stored = ready ? this.pending.filter((m) => m.delaySeconds === 0) : this.pending.splice(0);
    if (ready) {
      this.pending = this.pending.filter((m) => m.delaySeconds !== 0);
    }
    const outcome = new Map<string, "ack" | { delaySeconds: number }>();
    const settle = (id: string, value: "ack" | { delaySeconds: number }) => {
      if (!outcome.has(id)) {
        outcome.set(id, value);
      }
    };
    const retry = (id: string, options?: QueueRetryOptions) => settle(id, { delaySeconds: options?.delaySeconds ?? 0 });
    const messages = stored.map((m) => ({
      id: m.id,
      timestamp: m.timestamp,
      body: m.body,
      attempts: m.attempts,
      ack: () => settle(m.id, "ack"),
      retry: (options?: QueueRetryOptions) => retry(m.id, options),
    }));
    const batch = {
      queue: "kopje",
      messages,
      ackAll: () => stored.forEach((m) => settle(m.id, "ack")),
      retryAll: (options?: QueueRetryOptions) => stored.forEach((m) => retry(m.id, options)),
    } as unknown as MessageBatch;
    let threw = false;
    try {
      await handler(batch);
    } catch {
      threw = true;
    }
    for (const m of stored) {
      const result = outcome.get(m.id) ?? (threw ? { delaySeconds: 0 } : "ack");
      if (result !== "ack") {
        this.retries++;
        const next = { ...m, attempts: m.attempts + 1, retries: m.retries + 1, delaySeconds: result.delaySeconds };
        (next.retries > MAX_RETRIES ? this.dropped : this.pending).push(next);
      }
    }
  }
}

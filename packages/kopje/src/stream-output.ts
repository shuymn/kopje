// Held stream output (RES-6). The charges model workerd's allocations (each block rounded up to a power of two, plus 16
// bytes of header); test-node/stream-output.test.ts derives every constant here from workerd's and KJ's source.

export function alloc(bytes: number): number {
  return 2 ** Math.ceil(Math.log2(Math.max(1, bytes))) + 16;
}

const ARENA = 1024;

export function frame(bytes: number): number {
  return alloc(bytes + 1) + 2 * alloc(ARENA);
}

const QUEUE_ROW = 96;
const QUEUE_LINK = 8;

export function capacity(n: number): number {
  if (n <= 0) {
    return 0;
  }
  const rows = Math.max(4, 2 ** Math.ceil(Math.log2(n)));
  const links = Math.max(8, 2 ** (Math.floor(Math.log2(n)) + 1));
  return (
    alloc(QUEUE_ROW * rows) +
    alloc((QUEUE_ROW / 2) * rows) +
    alloc(QUEUE_LINK * links) +
    alloc((QUEUE_LINK / 2) * links)
  );
}

// The runtime's limit on an attachment's structured clone, and on a close reason's UTF-8 bytes.
export const ATTACHMENT_MAX = 16 * 1024;
const CLOSE_REASON_MAX = 123;

export const SOCKET_OBJECTS = 59_552;

export const SOCKET_BYTES = alloc(ATTACHMENT_MAX) + frame(CLOSE_REASON_MAX) + SOCKET_OBJECTS;

// The idle Store isolate as its bench measured it, re-measured before a release (RELEASING.md).
export const STORE_BASELINE = { bytes: 20_908_707, workerd: "1.20261118.1", date: "2026-11-23" };

// RES-6. Tests set them.
export const STREAM_OUTPUT = { socketBytes: 5 * 1024 * 1024, instanceBytes: 16 * 1024 * 1024 };

export function socketCharge(charged: number, frames: number): number {
  return SOCKET_BYTES + charged + capacity(frames + 1);
}

export function outputNeed(frames: number, sizes: readonly number[]): number {
  return (
    sizes.reduce((sum, bytes) => sum + frame(bytes), 0) + capacity(frames + 1 + sizes.length) - capacity(frames + 1)
  );
}

export function validOut(out: unknown): out is [number, number] {
  return (
    Array.isArray(out) &&
    out.length === 2 &&
    out.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    (out[0] as number) <= STREAM_OUTPUT.socketBytes
  );
}

// An upper bound on V8's structured clone: 16 bytes a value besides strings, 1 or 2 bytes a code unit.
export function cloneBound(value: unknown): number {
  if (typeof value === "string") {
    let latin1 = true;
    for (let i = 0; i < value.length && latin1; i++) {
      latin1 = value.charCodeAt(i) <= 0xff;
    }
    return 16 + (latin1 ? value.length : 2 * value.length);
  }
  if (Array.isArray(value)) {
    return value.reduce((sum: number, item: unknown) => sum + cloneBound(item), 16);
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).reduce((sum, [key, item]) => sum + cloneBound(key) + cloneBound(item), 16);
  }
  return 16;
}

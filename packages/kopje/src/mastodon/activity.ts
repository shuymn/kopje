import { errorFields } from "../platform/error-message";
import { StoreUnavailableError } from "../platform/store-errors";
import { type AfterResponse, afterResponse, type ApiDeps, storeCall } from "./context";

// RES-6: the Worker's side of activity recording (domain/instance-activity.ts). The memo only suppresses repeats, best
// effort; the Store's conditional UPDATE, one row write per account and UTC day, bounds the writes.
export const ACTIVITY_MEMO_LIMIT = 1024;

// An entry is a fresh marker, removed on failure only while it is still that marker, so a late failure never removes a
// newer entry.
export class ActivityMemo {
  #day = "";
  readonly #entries = new Map<string, object>();

  note(tokenHash: string, now: number, send: () => Promise<unknown>): Promise<unknown> | null {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.#day) {
      this.#entries.clear();
      this.#day = day;
    }
    if (this.#entries.has(tokenHash)) {
      return null;
    }
    if (this.#entries.size >= ACTIVITY_MEMO_LIMIT) {
      this.#entries.clear();
    }
    const marker = {};
    this.#entries.set(tokenHash, marker);
    return send().catch((error: unknown) => {
      if (this.#entries.get(tokenHash) === marker) {
        this.#entries.delete(tokenHash);
      }
      throw error;
    });
  }

  get size(): number {
    return this.#entries.size;
  }

  has(tokenHash: string): boolean {
    return this.#entries.has(tokenHash);
  }
}

// A Store refusal is dropped: the day is not marked, so a later request records it.
export function noteActivitySoon(
  c: AfterResponse,
  deps: Pick<ApiDeps, "build" | "store" | "now" | "activity">,
  tokenHash: string,
): void {
  const now = deps.now();
  const sent = deps.activity?.note(tokenHash, now, () =>
    storeCall(c, deps, (s, b) => s.noteActivity(b, { tokenHash, now })),
  );
  if (sent === undefined || sent === null) {
    return;
  }
  afterResponse(
    c,
    sent.catch((error: unknown) => {
      if (!(error instanceof StoreUnavailableError)) {
        console.error({ event: "kopje.activity.failed", ...errorFields(error) });
      }
    }),
  );
}

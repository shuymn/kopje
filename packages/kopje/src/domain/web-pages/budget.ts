import { ACTOR_URI_LIMIT, STATUS_URI_LIMIT } from "../../platform/identity-bounds";
import { STATUS_URL_LIMIT } from "../../platform/stored-bounds";
import type { AccountAdmission } from "../accounts";
import { admit, type Admitted, ANSWER_BYTES, itemBytes, jsonBytes } from "../answer-budget";
import { USERNAME_LIMIT } from "../profile-bounds";
import type { Status } from "../status-presenter";
import type { StatusAdmission } from "../timelines";

// RES-3: a page read's composite budget, one answer within WEB_PAGE_BYTES of JSON, or past it only the head and at
// most one stub or one first account.

// A page's HTML is at most five times its JSON plus the emoji allowance and 512 KiB; an 8 MiB feed rendered 18.8 MB
// of HTML, past what the isolate holds.
export const WEB_PAGE_BYTES = 1024 * 1024;

export type PageBudget = { remaining: number; ceiling: number };

export function pageBudget(frame: object, pageBytes = WEB_PAGE_BYTES): PageBudget {
  const bytes = jsonBytes(frame);
  return { remaining: pageBytes - bytes, ceiling: ANSWER_BYTES - bytes };
}

export function charge(budget: PageBudget, bytes: number): void {
  budget.remaining -= bytes;
  budget.ceiling -= bytes;
}

// An image's description renders twice (alt and popover), so the second copy is charged again to keep a page's HTML
// within five times its JSON.
type Rendered = {
  media_attachments: readonly { type: string; description: string | null }[];
  reblog?: Rendered | null;
  quote?: object | null;
};

export function altCopyBytes(item: Rendered): number {
  let bytes = 0;
  for (const media of item.media_attachments) {
    if (media.type === "image" && (media.description ?? "").trim() !== "") {
      bytes += jsonBytes(media.description);
    }
  }
  const quoted =
    item.quote !== null && item.quote !== undefined && "quoted_status" in item.quote
      ? (item.quote.quoted_status as Rendered | null)
      : null;
  return bytes + (item.reblog ? altCopyBytes(item.reblog) : 0) + (quoted ? altCopyBytes(quoted) : 0);
}

export function pageItemBytes(item: Rendered): number {
  return itemBytes(item) + altCopyBytes(item);
}

// "Maxima of presented units" in docs/threat-model.md.
export function admitMandatory(budget: PageBudget, value: unknown, extra = 0): void {
  charge(budget, jsonBytes(value) + extra);
  if (budget.ceiling < 0) {
    throw new Error("a page head passed its answer budget");
  }
}

export function admitStrict<T>(
  budget: PageBudget,
  entries: Iterable<T | undefined>,
  size: (item: T) => number = itemBytes,
): Admitted<T> {
  const admitted = admit(entries, Math.max(0, budget.remaining), false, size);
  charge(budget, admitted.bytes);
  return admitted;
}

export function admitHead<T, S>(
  budget: PageBudget,
  entry: T,
  stub: { of: (entry: T) => S; reserved: number },
  size: (item: T) => number = itemBytes,
): { item: T; bytes: number } | { stub: S } {
  const bytes = size(entry);
  if (bytes <= budget.remaining) {
    charge(budget, bytes);
    return { item: entry, bytes };
  }
  const value = stub.of(entry);
  const over = Math.max(0, jsonBytes(value) - stub.reserved);
  if (over > budget.ceiling) {
    throw new Error("a stub passed its answer budget");
  }
  charge(budget, over);
  return { stub: value };
}

// Each field within a shared bound whatever the row holds (an imported value has none); a field past it is null.
const ESCAPING = "\u0001";
const LONGEST_URL = ESCAPING.repeat(Math.max(STATUS_URI_LIMIT, STATUS_URL_LIMIT, ACTOR_URI_LIMIT));
const LONGEST_ACCT = ESCAPING.repeat(USERNAME_LIMIT + 1 + ACTOR_URI_LIMIT - "https://".length);
const LONGEST_TIME = "+275760-09-13T00:00:00.000Z";
export const LINK_URL_JSON_BYTES = jsonBytes(LONGEST_URL);
export const LINK_ACCT_JSON_BYTES = jsonBytes(LONGEST_ACCT);
const TIME_INPUT_LIMIT = 64;

export function linkUrl(url: string | null | undefined): string | null {
  return url === null || url === undefined || jsonBytes(url) > LINK_URL_JSON_BYTES ? null : url;
}

export function linkAcct(acct: string): string | null {
  return jsonBytes(acct) > LINK_ACCT_JSON_BYTES ? null : acct;
}

function linkTime(value: string): string | null {
  if (value.length > TIME_INPUT_LIMIT) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

export type StatusStub = { id: string; url: string | null; acct: string | null; created_at: string | null };

function statusStub(status: Status): StatusStub {
  const target = status.reblog ?? status;
  return {
    id: status.id,
    url: linkUrl(target.url ?? target.uri),
    acct: linkAcct(target.account.acct),
    created_at: linkTime(target.created_at),
  };
}

export function replyOf(status: Status): string | null {
  return (status.reblog ?? status).in_reply_to_id;
}

export const LONGEST_STATUS_STUB: StatusStub = {
  id: "9".repeat(19),
  url: LONGEST_URL,
  acct: LONGEST_ACCT,
  created_at: LONGEST_TIME,
};

export const PARENT_ENTRY_BYTES = jsonBytes({ ["9".repeat(19)]: { url: LONGEST_URL, acct: LONGEST_ACCT } }) - 2 + 1;

export function statusItemBytes(status: Status): number {
  return pageItemBytes(status) + (replyOf(status) === null ? 0 : PARENT_ENTRY_BYTES);
}

// After a stub the list ends, so its continuation moves past the stubbed item and every page makes progress.
export function statusList(
  budget: PageBudget,
  options: { size?: (status: Status) => number; afterHead?: () => void } = {},
): { admission: StatusAdmission; stub: () => StatusStub | null } {
  const { size = statusItemBytes, afterHead = () => {} } = options;
  let stub: StatusStub | null = null;
  const admission: StatusAdmission = (entries) => {
    const iterator = entries[Symbol.iterator]();
    let consumed = 0;
    for (let next = iterator.next(); next.done !== true; next = iterator.next()) {
      consumed++;
      const first = next.value;
      if (first === undefined) {
        continue;
      }
      const head = admitHead(budget, first, { of: statusStub, reserved: jsonBytes(LONGEST_STATUS_STUB) }, size);
      afterHead();
      if ("stub" in head) {
        stub = head.stub;
        return { items: [], bytes: 0, consumed, cut: true };
      }
      const rest = admitStrict(budget, { [Symbol.iterator]: () => iterator }, size);
      return {
        items: [first, ...rest.items],
        bytes: head.bytes + rest.bytes,
        consumed: consumed + rest.consumed,
        cut: rest.cut,
      };
    }
    afterHead();
    return { items: [], bytes: 0, consumed, cut: false };
  };
  return { admission, stub: () => stub };
}

// No stub: an account is at most the account maximum of "Maxima of presented units", so the first stands in for its
// own stub.
export function accountList(budget: PageBudget, afterHead: () => void = () => {}): AccountAdmission {
  return (entries) => {
    const iterator = entries[Symbol.iterator]();
    let consumed = 0;
    for (let next = iterator.next(); next.done !== true; next = iterator.next()) {
      consumed++;
      const first = next.value;
      if (first === undefined) {
        continue;
      }
      const bytes = itemBytes(first);
      charge(budget, bytes);
      if (budget.ceiling < 0) {
        throw new Error("a list head passed its answer budget");
      }
      afterHead();
      const rest = admitStrict(budget, { [Symbol.iterator]: () => iterator });
      return {
        items: [first, ...rest.items],
        bytes: bytes + rest.bytes,
        consumed: consumed + rest.consumed,
        cut: rest.cut,
      };
    }
    afterHead();
    return { items: [], bytes: 0, consumed, cut: false };
  };
}

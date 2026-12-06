import { ACTOR_URI_LIMIT, STATUS_URI_LIMIT } from "../../platform/identity-bounds";
import { STATUS_URL_LIMIT } from "../../platform/stored-bounds";
import type { AccountAdmission } from "../accounts";
import { admit, type Admitted, ANSWER_BYTES, itemBytes, jsonBytes } from "../answer-budget";
import { USERNAME_LIMIT } from "../profile-bounds";
import type { Status } from "../status-presenter";
import type { StatusAdmission } from "../timelines";

// RES-3: a page read's composite budget, one answer within WEB_PAGE_BYTES of JSON shared in a fixed priority. A page's
// frame is its answer shape with empty lists, cursors at their longest, every flag set and one stub reserved; then the
// mandatory head, then a list's first item (admitHead: the item, or its stub), then the rest strictly (admitStrict),
// each item with its parent link reserved. The head is admitted whatever the page budget leaves, held only to
// ANSWER_BYTES; so is the first account of a list of accounts (accountList), which has no stub. So the answer is within
// WEB_PAGE_BYTES, or holds past it only the head and at most one stub or one first account.

// A page's HTML is at most five times its JSON plus the emoji allowance and 512 KiB, so 1 MiB keeps a page and its
// rendering well within the isolate's memory, where the API's 8 MiB would not (an 8 MiB feed rendered 18.8 MB of HTML).
export const WEB_PAGE_BYTES = 1024 * 1024;

// `remaining`: what the page budget leaves (negative once a head passed it); `ceiling`: what ANSWER_BYTES leaves.
export type PageBudget = { remaining: number; ceiling: number };

export function pageBudget(frame: object, pageBytes = WEB_PAGE_BYTES): PageBudget {
  const bytes = jsonBytes(frame);
  return { remaining: pageBytes - bytes, ceiling: ANSWER_BYTES - bytes };
}

// A negative amount refunds.
export function charge(budget: PageBudget, bytes: number): void {
  budget.remaining -= bytes;
  budget.ceiling -= bytes;
}

// An image's description renders twice, as its alt and in its ALT badge's popover (a player once), and the second copy
// is charged as its JSON bytes again, so a page's HTML stays within five times its counted JSON. The boost and accepted
// quote are counted with the status.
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

// Admitted whatever the page budget leaves: within its unit maximum, far below what the frame leaves of ANSWER_BYTES
// ("Maxima of presented units" in docs/threat-model.md). `extra`: rendered past its JSON (altCopyBytes).
export function admitMandatory(budget: PageBudget, value: unknown, extra = 0): void {
  charge(budget, jsonBytes(value) + extra);
  if (budget.ceiling < 0) {
    throw new Error("a page head passed its answer budget");
  }
}

// The first that does not fit ends them (cut).
export function admitStrict<T>(
  budget: PageBudget,
  entries: Iterable<T | undefined>,
  size: (item: T) => number = itemBytes,
): Admitted<T> {
  const admitted = admit(entries, Math.max(0, budget.remaining), false, size);
  charge(budget, admitted.bytes);
  return admitted;
}

// The stub is measured and its excess over `reserved` charged too, so the answer stays within budget even if the
// reservation were short (a stub that cannot be charged within the ceiling is refused).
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

// A link a page holds for a status it does not show (a stub's, a parent's): each field within a shared bound whatever
// the row holds (an imported value has none): url at most LINK_URL_JSON_BYTES, acct at most LINK_ACCT_JSON_BYTES as
// JSON, and a time re-serialized from its parsed date. A field past its bound, or an unparseable time, is null.
//
// The bounds: a url or uri is at most STATUS_URI_LIMIT UTF-8 bytes (STATUS_URL_LIMIT for a url), a local one's derives
// from an actor id within ACTOR_URI_LIMIT; an acct is USERNAME_LIMIT plus a domain within ACTOR_URI_LIMIT less
// `https://`; each byte escapes to at most six in JSON. A Date re-serialization is at most 27 characters
// (+275760-09-13T00:00:00.000Z).
const ESCAPING = "\u0001";
const LONGEST_URL = ESCAPING.repeat(Math.max(STATUS_URI_LIMIT, STATUS_URL_LIMIT, ACTOR_URI_LIMIT));
const LONGEST_ACCT = ESCAPING.repeat(USERNAME_LIMIT + 1 + ACTOR_URI_LIMIT - "https://".length);
const LONGEST_TIME = "+275760-09-13T00:00:00.000Z";
export const LINK_URL_JSON_BYTES = jsonBytes(LONGEST_URL);
export const LINK_ACCT_JSON_BYTES = jsonBytes(LONGEST_ACCT);
// An ISO time is 24 to 27 characters; a longer input is not read.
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

// For a boost, the original's link and author, which the presenter shows only when the anonymous viewer may see it; the
// id stays the boost's, the list's cursor.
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

// A boost's original's parent, else the status's own.
export function replyOf(status: Status): string | null {
  return (status.reblog ?? status).in_reply_to_id;
}

// A 19-digit status id: what a page's frame reserves for a stub.
export const LONGEST_STATUS_STUB: StatusStub = {
  id: "9".repeat(19),
  url: LONGEST_URL,
  acct: LONGEST_ACCT,
  created_at: LONGEST_TIME,
};

// One `parents` entry at most, with its separator: reserved for each admitted reply (parents.ts).
export const PARENT_ENTRY_BYTES = jsonBytes({ ["9".repeat(19)]: { url: LONGEST_URL, acct: LONGEST_ACCT } }) - 2 + 1;

export function statusItemBytes(status: Status): number {
  return pageItemBytes(status) + (replyOf(status) === null ? 0 : PARENT_ENTRY_BYTES);
}

// After a stub the list ends, cut, so its continuation moves past the stubbed item and every page makes progress.
// `afterHead` runs once the first item is admitted or stubbed, or the list read none: a part of the page between them
// in priority (the status page's ancestors).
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

// Beside a head that may pass the page budget (a status page's Boosts and Favourites tabs): the first account admitted
// whole, held only to the ceiling as a head is, the rest strictly. No stub: an account is at most the account maximum
// of "Maxima of presented units", of a stub's order, so the first stands in for its own stub.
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

import type { StatusRecord } from "./model";

// A page of statuses as CoreStore reads it. Ids are decimal strings of one width, so they order as text.

export type TimelineScope =
  // Every status of the account itself, what the accounts it follows let their followers read (but for the members
  // of any of its exclusive lists), and the public statuses under a hashtag it follows.
  | { kind: "home"; accountId: string }
  // What the members of a list of the account's let it read, but for the replies the list's policy leaves out.
  | { kind: "list"; accountId: string; listId: string }
  | { kind: "public" }
  | { kind: "tag"; tag: string }
  // What the account's profile lists for the viewer (core/visibility.ts profileVisibilities).
  | { kind: "account"; accountId: string; tagged: string | null }
  // The public and unlisted replies to a status, oldest first.
  | { kind: "replies"; statusId: string }
  | { kind: "quotes"; statusId: string }
  // What the account favourited and may still read, latest favourite first, paged by the favourites' ids.
  | { kind: "favourites"; accountId: string }
  // What the account bookmarked and may still read, latest bookmark first, paged by the bookmarks' ids.
  | { kind: "bookmarks"; accountId: string }
  // What the account pinned to its profile, latest pin first, as the profile lists statuses for the viewer.
  | { kind: "pinned"; accountId: string };

export type TimelineQuery = {
  scope: TimelineScope;
  viewerId: string | null;
  origin: "local" | "remote" | null;
  excludeReplies: boolean;
  excludeReblogs: boolean;
  onlyMedia: boolean;
  maxId: string | null;
  sinceId: string | null;
  minId: string | null;
  limit: number;
};

// In the scope's order. `more` is true only when a further status lies past the page's far end: the newer side for a
// page read from min_id, the older side otherwise (the opposite two for replies).
// `newest` and `oldest` are the cursors of the page's two ends, null for an empty page.
export type TimelinePage = { statuses: StatusRecord[]; more: boolean; newest: string | null; oldest: string | null };

// Every id CoreStore mints from 2018 until 2453 has this many digits (a millisecond timestamp shifted 16 bits).
const ID_DIGITS = 18;
const CURSOR = /^[0-9]{1,19}$/;

// A client's max_id, since_id or min_id as text that orders against the ids: null when it is not a decimal id.
export function cursorId(value: string | null | undefined): string | null {
  if (value === null || value === undefined || !CURSOR.test(value)) {
    return null;
  }
  const digits = value.replace(/^0+(?=[0-9])/, "");
  return digits.length > ID_DIGITS ? "9".repeat(ID_DIGITS) : digits.padStart(ID_DIGITS, "0");
}

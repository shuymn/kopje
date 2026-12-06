// A page URL's cursor is the API's own for the same list (a status id for statuses), `max_id` or `min_id`, at most 19
// digits; anything else serves the first page.

// A request with both reads by `max_id`.
export type PageCursor = { maxId: string } | { minId: string } | null;

function cursorId(value: string | null | undefined): string | null {
  return value !== undefined && value !== null && /^\d{1,19}$/.test(value) ? value : null;
}

export function pageCursor(maxId: string | null | undefined, minId: string | null | undefined): PageCursor {
  const older = cursorId(maxId);
  if (older !== null) {
    return { maxId: older };
  }
  const newer = cursorId(minId);
  return newer === null ? null : { minId: newer };
}

// Each end only as an id a page URL takes. `more`: whether more may lie past the far end: a row the read passed, or a
// window or answer cut before the range ended (windowPage's `more`), never only a full page.
export type Paging = { newest: string | null; oldest: string | null; more: boolean };

// What a page's frame reserves.
export const LONGEST_PAGING: Paging = { newest: "9".repeat(19), oldest: "9".repeat(19), more: true };

export function pagingOf(read: Paging | null): Paging {
  return read === null
    ? { newest: null, oldest: null, more: false }
    : { newest: cursorId(read.newest), oldest: cursorId(read.oldest), more: read.more };
}

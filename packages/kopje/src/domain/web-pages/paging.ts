// The API's own cursor for the same list; anything else serves the first page.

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

// `more` is never only a full page.
export type Paging = { newest: string | null; oldest: string | null; more: boolean };

export const LONGEST_PAGING: Paging = { newest: "9".repeat(19), oldest: "9".repeat(19), more: true };

export function pagingOf(read: Paging | null): Paging {
  return read === null
    ? { newest: null, oldest: null, more: false }
    : { newest: cursorId(read.newest), oldest: cursorId(read.oldest), more: read.more };
}

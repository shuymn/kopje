import type { PageCursor, Paging } from "../../domain/web-pages/paging";

// The pager of a newest-first list, from the request's cursor and the read's paging facts only. `more` means a row may
// lie past the read's far end, never only that the page is full (docs/visibility.md, "Read bounds").
//
// | Request  | Older (?max_id=)                       | Newer (?min_id=)                                          |
// | none     | oldest when more                       | none                                                      |
// | max_id=X | oldest when more                       | newest when known; else ?min_id=X−1, or the first page    |
// |          |                                        | for X = 0                                                 |
// | min_id=X | oldest when known; else the first page | newest when more                                          |
//
// An unknown end means no row a page shows lies on that side of X. X−1 is derived from the request alone and discloses
// nothing. No older link names id 0, the lowest a cursor takes.

export type PagerLinks = { newer: string | null; older: string | null };

function pageLink(base: string) {
  return (name: "max_id" | "min_id", id: string | null) =>
    id === null || (name === "max_id" && BigInt(id) === 0n) ? null : `${base}?${name}=${id}`;
}

function belowMax(base: string, maxId: string, paging: Paging): PagerLinks {
  const link = pageLink(base);
  const below = BigInt(maxId) - 1n;
  return {
    newer:
      paging.newest !== null ? link("min_id", paging.newest) : below < 0n ? base : link("min_id", below.toString()),
    older: paging.more ? link("max_id", paging.oldest) : null,
  };
}

export function newestFirstPager(base: string, cursor: PageCursor, paging: Paging): PagerLinks {
  const link = pageLink(base);
  if (cursor === null) {
    return { newer: null, older: paging.more ? link("max_id", paging.oldest) : null };
  }
  if ("maxId" in cursor) {
    return belowMax(base, cursor.maxId, paging);
  }
  return {
    newer: paging.more ? link("min_id", paging.newest) : null,
    older: paging.oldest !== null ? link("max_id", paging.oldest) : base,
  };
}

// The pager of an oldest-first list: a status's replies.
//
// | Request  | Earlier (?max_id=)                      | Later (?min_id=)                                         |
// | none     | none                                    | newest when more                                         |
// | min_id=X | oldest when known; else ?max_id=X+1     | newest when more                                         |
// | max_id=X | oldest when more                        | newest when known; else ?min_id=X−1, or the first page   |
// |          |                                         | for X = 0                                                |
//
// An earlier link never names id 0 and stays within the 19 digits a cursor takes.

export type RepliesPagerLinks = { earlier: string | null; later: string | null };

const LAST_CURSOR = 10n ** 19n - 1n;

export function repliesPager(base: string, cursor: PageCursor, paging: Paging): RepliesPagerLinks {
  const link = pageLink(base);
  if (cursor === null) {
    return { earlier: null, later: paging.more ? link("min_id", paging.newest) : null };
  }
  if ("maxId" in cursor) {
    const { newer, older } = belowMax(base, cursor.maxId, paging);
    return { earlier: older, later: newer };
  }
  const above = BigInt(cursor.minId) + 1n;
  return {
    earlier:
      paging.oldest !== null
        ? link("max_id", paging.oldest)
        : link("max_id", (above > LAST_CURSOR ? LAST_CURSOR : above).toString()),
    later: paging.more ? link("min_id", paging.newest) : null,
  };
}

import type { Db } from "../db/sql";

// Candidate windows: the bound, the cut and the continuation of every paged read whose rule hides rows, and the cursor
// rule its candidates keep, are docs/visibility.md "Read bounds" (RES-7).

export function readWindow(limit: number): number {
  return Math.max(3 * limit, 40);
}

export function streamWindow(limit: number): number {
  return Math.max(2 * limit, 40);
}

// GROUP_WALK's figure, a separate constant so the two can change apart.
export const CONDITION_WALK = 2_000;

export type Window = {
  readonly candidates: readonly { id: string; o: number }[];
  readonly cut: boolean;
  readonly end?: string;
};

// No CTE: SQLite expands a CTE's body once per reference, and from 3.54.1 refuses a reference resolved after too many
// cursors (docs/engineering.md, "Queries"). Streams: ids are TEXT, `o` is constant within a stream, and a stream's
// JSON is at most 21 × per + 1 bytes.
export function mergedWindow(
  db: Db,
  query: { streams: string; ascending: boolean; per: number; size: number },
  ...params: SqlStorageValue[]
): Window {
  const order = query.ascending ? "ASC" : "DESC";
  const [end, highest] = query.ascending ? ["max", "min"] : ["min", "max"];
  const rows = db.all<MergedRow>(
    `SELECT j.value AS id, sum(DISTINCT g.o) AS o, ${highest}(g.edge) AS edge
		FROM (SELECT CASE WHEN count(*) >= ${int(query.per)} THEN ${end}(id) END AS edge, max(o) AS o,
				json_group_array(id) AS members
			FROM (${query.streams}) GROUP BY k) g
		CROSS JOIN json_each(g.members) j
		GROUP BY 1 ORDER BY 1 ${order} LIMIT ${int(query.size) + 1}`,
    ...params,
  );
  return boundedWindow(rows, query.ascending, query.size);
}

export type MergedRow = { id: SqlStorageValue; o: number; edge: SqlStorageValue };

export function boundedWindow(rows: readonly MergedRow[], ascending: boolean, size: number): Window {
  const text = (value: SqlStorageValue): string => {
    if (typeof value !== "string") {
      throw new Error("a merged window's candidate is not TEXT");
    }
    return value;
  };
  let bound: string | null = null;
  for (const row of rows) {
    if (row.edge !== null) {
      const edge = text(row.edge);
      if (bound === null || (ascending ? edge < bound : edge > bound)) {
        bound = edge;
      }
    }
  }
  const kept = rows
    .map((row) => ({ id: text(row.id), o: row.o }))
    .filter(({ id }) => bound === null || (ascending ? id <= bound : id >= bound));
  return { candidates: kept.slice(0, size), cut: kept.length > size || bound !== null };
}

export function singleWindow(db: Db, candidates: string, size: number, ...params: SqlStorageValue[]): Window {
  return windowOf(
    db.all<{ id: string }>(candidates, ...params).map(({ id }) => id),
    size,
  );
}

export function windowOf(ids: readonly string[], size: number): Window {
  return { candidates: ids.map((id) => ({ id, o: 0 })), cut: ids.length >= size };
}

export function windowJson(window: Window): string {
  return JSON.stringify(window.candidates);
}

// docs/visibility.md, "Read bounds".
export function walkedWindow(
  round: (range: { max: string; min: string }, per: number) => Window,
  passing: ((candidates: Window["candidates"]) => ReadonlySet<string>) | null,
  start: { max: string; min: string; ascending: boolean },
  first: number,
  streams: number,
  size: number,
): Window {
  let range = { max: start.max, min: start.min };
  let per = Math.min(first, Math.floor(CONDITION_WALK / streams));
  let spent = 0;
  let rejected = false;
  const kept: Window["candidates"][number][] = [];
  for (;;) {
    const window = round(range, int(per));
    if (passing === null) {
      return window;
    }
    spent += streams * per;
    const passed = window.candidates.length === 0 ? new Set<string>() : passing(window.candidates);
    kept.push(...window.candidates.filter(({ id }) => passed.has(id)));
    if (kept.length >= size) {
      return { candidates: kept.slice(0, size), cut: window.cut || kept.length > size };
    }
    rejected ||= passed.size < window.candidates.length;
    if (!window.cut || !rejected) {
      return { candidates: kept, cut: window.cut };
    }
    const last = window.candidates.at(-1)?.id;
    if (last === undefined) {
      throw new Error("a cut round has no candidates");
    }
    per = Math.min(Math.max(first, Math.floor(spent / streams)), Math.floor((CONDITION_WALK - spent) / streams));
    if (per < 1) {
      return { candidates: kept, cut: true, end: last };
    }
    range = start.ascending ? { ...range, min: last } : { ...range, max: last };
  }
}

export function windowPage<R>(
  window: Window,
  passed: readonly R[],
  key: (row: R) => string,
  limit: number,
  ascending: boolean,
): { rows: R[]; newest: string | null; oldest: string | null; cut: boolean; more: boolean } {
  const byKey = new Map(passed.map((row) => [key(row), row]));
  const ordered = window.candidates.flatMap(({ id }) => byKey.get(id) ?? []);
  const taken = ordered.slice(0, limit);
  const full = taken.length >= limit;
  const first = taken[0];
  const last = taken.at(-1);
  const near = first !== undefined ? key(first) : window.cut ? (window.candidates[0]?.id ?? null) : null;
  const far =
    full && last !== undefined
      ? key(last)
      : window.cut
        ? (window.end ?? window.candidates.at(-1)?.id ?? null)
        : last === undefined
          ? null
          : key(last);
  const cut = window.cut && !full;
  const more = ordered.length > limit || window.cut;
  return ascending
    ? { rows: taken.toReversed(), newest: far, oldest: near, cut, more }
    : { rows: taken, newest: near, oldest: far, cut, more };
}

function int(n: number): number {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`a window size must be a positive integer, not ${n}`);
  }
  return n;
}

// SQLite compares INTEGER and REAL by value, so a REAL beyond either end of the INTEGER range stands for no cursor.
export function edgeRangeSql(column: string, max: string, min: string): string {
  return `${column} < coalesce(CAST(${max} AS INTEGER), 1e19) AND ${column} > coalesce(CAST(${min} AS INTEGER), -1e19)`;
}

const STATUS_ID_LENGTH = 18;

// Status ids are 18-digit TEXT compared as TEXT; a longer cursor is ABOVE_EVERY_ID, never the largest id itself.
export function statusCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) {
    return null;
  }
  cursor = cursor.replace(/^0+(?=\d)/, "");
  if (cursor.length > STATUS_ID_LENGTH) {
    return ABOVE_EVERY_ID;
  }
  return cursor.padStart(STATUS_ID_LENGTH, "0");
}

export const ABOVE_EVERY_ID = ":";
export const BELOW_EVERY_ID = "";

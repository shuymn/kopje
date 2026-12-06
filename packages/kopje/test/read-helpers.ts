import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import { storeSqlView } from "../src/db/sql";
import type { StoreStub } from "../src/platform/store-client";
import type { StoreOperation } from "../src/platform/store-kernel";
import { type ApiHarness, type App, form, login, registerApp, sql } from "./api-helpers";

export const DAY_MS = 86_400_000;

// Mastodon's TagSerializer#history.
export function tagHistoryOf(now: number, counts: Readonly<Record<number, readonly [number, number]>> = {}) {
  const today = now - (now % DAY_MS);
  return Array.from({ length: 7 }, (_, ago) => ({
    day: String((today - ago * DAY_MS) / 1000),
    uses: String(counts[ago]?.[0] ?? 0),
    accounts: String(counts[ago]?.[1] ?? 0),
  }));
}

export async function appToken(h: ApiHarness, given?: App): Promise<string> {
  const app = given ?? (await registerApp(h));
  const response = await h.request(
    "/oauth/token",
    form({ grant_type: "client_credentials", client_id: app.client_id, client_secret: app.client_secret }),
  );
  return (await response.json<{ access_token: string }>()).access_token;
}

export async function appTokenWith(h: ApiHarness, scope: string): Promise<string> {
  const app = await registerApp(h, { scopes: scope });
  const response = await h.request(
    "/oauth/token",
    form({ grant_type: "client_credentials", client_id: app.client_id, client_secret: app.client_secret, scope }),
  );
  return (await response.json<{ access_token: string }>()).access_token;
}

export async function scopedToken(h: ApiHarness, scope: string): Promise<string> {
  const app = await registerApp(h, { scopes: scope });
  return (await login(h, { app, scope, email: "alice@example.com" })).token;
}

export async function rowsRead<I>(
  h: Pick<ApiHarness, "store">,
  operation: StoreOperation<I, unknown>,
  input: I,
): Promise<number> {
  return (await measuredRead(h, operation, input)).rows;
}

export async function measuredRead<I, O>(
  h: Pick<ApiHarness, "store">,
  operation: StoreOperation<I, O>,
  input: I,
): Promise<{ output: O; rows: number }> {
  return runInDurableObject(h.store, (_instance, state) => {
    let read = 0;
    const real = state.storage.sql;
    const counting = storeSqlView(real, (query, ...params) => {
      const cursor = real.exec(query, ...params);
      return watchedCursor(cursor, () => (read += cursor.rowsRead));
    });
    const output = operation.run(counting, input, (fn) => state.storage.transactionSync(fn));
    return { output, rows: read };
  });
}

export type MeasuredStatement = { query: string; rows: number; returned: number };

// With `transaction`, in one Store transaction, as a write operation runs.
export async function measuredStatements<I, O>(
  h: Pick<ApiHarness, "store">,
  operation: StoreOperation<I, O>,
  input: I,
  transaction = false,
): Promise<{ output: O; statements: MeasuredStatement[] }> {
  return runInDurableObject(h.store, (_instance, state) => {
    const statements: MeasuredStatement[] = [];
    const real = state.storage.sql;
    const counting = storeSqlView(real, (query, ...params) => {
      const cursor = real.exec(query, ...params);
      const entry: MeasuredStatement = { query, rows: 0, returned: 0 };
      statements.push(entry);
      return watchedCursor(
        cursor,
        () => (entry.rows = cursor.rowsRead),
        (rows) => (entry.returned = rows.length),
      );
    });
    const run = () => operation.run(counting, input, (fn) => state.storage.transactionSync(fn));
    const output = transaction ? state.storage.transactionSync(run) : run();
    return { output, statements };
  });
}

// RES-7. `shows` keeps a read that answered nothing from passing as flat; `extra` is rows the caller names a reason
// for.
export type GrownRead = {
  name: string;
  operation: StoreOperation<never, unknown>;
  input: unknown;
  manyInput?: unknown;
  shows: (output: unknown, store: "few" | "many") => boolean;
  extra?: number;
};

// The answer is each read whose rows grew by more than `allowance` (and its `extra`), as "name: few -> many".
export async function grownReads(
  few: StoreStub,
  many: StoreStub,
  reads: readonly GrownRead[],
  options: { allowance: number; same?: (output: unknown) => unknown },
): Promise<string[]> {
  const grown: string[] = [];
  for (const read of reads) {
    const a = await measuredRead({ store: few }, read.operation, read.input as never);
    const b = await measuredRead(
      { store: many },
      read.operation,
      ("manyInput" in read ? read.manyInput : read.input) as never,
    );
    expect([read.name, read.shows(a.output, "few"), read.shows(b.output, "many")]).toEqual([read.name, true, true]);
    if (options.same !== undefined) {
      expect([read.name, options.same(b.output)]).toEqual([read.name, options.same(a.output)]);
    }
    if (b.rows > a.rows + options.allowance + (read.extra ?? 0)) {
      grown.push(`${read.name}: ${a.rows} -> ${b.rows}`);
    }
  }
  return grown;
}

export async function remoteAccounts(
  h: Pick<ApiHarness, "store">,
  domains: number,
  perDomain: number,
  base = 500000000000000000n,
) {
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
		INSERT INTO accounts (id, uri, username, domain)
		SELECT CAST(? + i AS TEXT), 'https://d' || (i % ?) || '.example/users/u' || i, 'u' || i, 'd' || (i % ?) || '.example'
		FROM n`,
    domains * perDomain,
    String(base),
    domains,
    domains,
  );
}

export async function localAccounts(h: Pick<ApiHarness, "store">, count: number, base = 600000000000000000n) {
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO accounts (id, uri, username) SELECT CAST(?2 + i AS TEXT), 'https://kopje.test/ap/users/local' || i, 'local' || i
		FROM n`,
    count,
    String(base),
  );
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
		SELECT CAST(?2 + i AS TEXT), 'local' || i || '@example.com', X'00', X'00', 'test' FROM n`,
    count,
    String(base),
  );
}

export const seedStatuses = (store: StoreStub, account: string, count: number, base: bigint, at: string) =>
  sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO statuses (id, uri, account_id, visibility, published_at)
		SELECT CAST(?2 + i AS TEXT), 'https://kopje.test/ap/o/h' || ?2 || '-' || i, ?3, 'public', ?4
		FROM n`,
    count,
    String(base),
    account,
    at,
  );

export type ActiveAccount = { activeOn: string | null; suspendedAt?: string };

export async function activeAccounts(store: StoreStub, rows: readonly ActiveAccount[], base = 600000000000000000n) {
  await localAccounts({ store }, rows.length, base);
  for (const [i, { activeOn, suspendedAt }] of rows.entries()) {
    await sql(
      store,
      "UPDATE local_accounts SET active_on = ?1, suspended_at = ?2 WHERE account_id = ?3",
      activeOn,
      suspendedAt ?? null,
      String(base + BigInt(i)),
    );
  }
}

// Users 6, activeMonth 2, activeHalfyear 4.
export const ACTIVE_EDGES_DAY = "2026-06-01";
export const ACTIVE_EDGES: readonly ActiveAccount[] = [
  { activeOn: "2026-06-01" },
  { activeOn: "2026-05-04" },
  { activeOn: "2026-05-03" },
  { activeOn: "2025-12-15" },
  { activeOn: "2025-12-14" },
  { activeOn: "2026-06-02" },
  { activeOn: "2026-06-01", suspendedAt: "2026-05-31T00:00:00.000Z" },
  { activeOn: "2026-06-01", suspendedAt: "" },
];

export type SqlRow = Record<string, SqlStorageValue>;

// A view of the Store's handle (storeSqlView), so the domain code decides over it as it does over the Store's.
export function observedSql(real: SqlStorage, observe: (rows: readonly SqlRow[], query: string) => void): SqlStorage {
  return storeSqlView(real, (query, ...params) =>
    watchedCursor(
      real.exec(query, ...params),
      () => {},
      (rows) => observe(rows, query),
    ),
  );
}

// workerd runs a write's statement to completion at exec, so it is done when rowsWritten is read and its reads
// (subqueries, triggers) are counted too.
export function watchedCursor(cursor: SqlStorageCursor<SqlRow>, done: () => void, seen?: (rows: SqlRow[]) => void) {
  let counted = false;
  const finished = (rows: SqlRow[]) => {
    seen?.(rows);
    if (!counted) {
      counted = true;
      done();
    }
    return rows;
  };
  return {
    toArray: () => finished(cursor.toArray()),
    one: () => finished([cursor.one()])[0]!,
    // An adapter over another reads it (plannedSql over observedSql, test/search-plans.test.ts).
    get rowsRead() {
      return cursor.rowsRead;
    },
    get rowsWritten() {
      const written = cursor.rowsWritten;
      finished([]);
      return written;
    },
    [Symbol.iterator](): IterableIterator<SqlRow> {
      const rows: SqlRow[] = [];
      let open = true;
      const close = () => {
        if (open) {
          open = false;
          finished(rows);
        }
      };
      return {
        next: () => {
          const step = cursor.next();
          if (step.done === true) {
            close();
          } else if (seen !== undefined) {
            rows.push(step.value);
          }
          return step;
        },
        return: (value?: unknown) => {
          close();
          return { done: true, value };
        },
        [Symbol.iterator]() {
          return this;
        },
      } as IterableIterator<SqlRow>;
    },
  };
}

export function longestString(rows: readonly SqlRow[]): number {
  let most = 0;
  for (const value of rows.flatMap((row) => Object.values(row))) {
    most = Math.max(most, typeof value === "string" ? value.length : 0);
  }
  return most;
}

export function explainPlan(sql: SqlStorage, query: string, ...params: SqlStorageValue[]): string {
  return sql
    .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
    .toArray()
    .map((row) => row.detail)
    .join(" | ");
}

export type PlannedStatement = { query: string; params: SqlStorageValue[]; plan: string[]; rows: number };

export function plannedSql(
  real: SqlStorage,
  pattern: RegExp,
  plans: PlannedStatement[],
  explainFirst = true,
): SqlStorage {
  const explain = (query: string, params: SqlStorageValue[]) =>
    real
      .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
      .toArray()
      .map((row) => row.detail);
  return storeSqlView(real, (query, ...params) => {
    if (!pattern.test(query)) {
      return real.exec(query, ...params);
    }
    const before = explainFirst ? explain(query, params) : [];
    const cursor = real.exec(query, ...params);
    const entry = { query, params, plan: explainFirst ? before : explain(query, params), rows: 0 };
    plans.push(entry);
    return watchedCursor(cursor, () => (entry.rows += cursor.rowsRead));
  });
}

// RES-7: a search by key is not a scan; a scan through an index, covering or not, is. A plan names a CTE and a table
// alike.
export function scansOf(plan: readonly string[], aliases: readonly string[]): string[] {
  return plan.filter((detail) => {
    const scanned = /^SCAN (?:main\.)?(\S+)/.exec(detail)?.[1];
    return scanned !== undefined && aliases.includes(scanned) && !detail.includes("VIRTUAL TABLE");
  });
}

export async function plannedRun<I, O>(
  h: Pick<ApiHarness, "store">,
  pattern: RegExp,
  operation: Pick<StoreOperation<I, O>, "run">,
  input: I,
  transaction = false,
): Promise<{ result: O; plans: PlannedStatement[] }> {
  return runInDurableObject(h.store, (_instance, state) => {
    const plans: PlannedStatement[] = [];
    // The storage's savepoint, as the kernel passes it (Db.savepoint).
    const run = () =>
      operation.run(plannedSql(state.storage.sql, pattern, plans), input, (fn) => state.storage.transactionSync(fn));
    const result = transaction ? state.storage.transactionSync(run) : run();
    return { result, plans };
  });
}

// RES-7: `settle` runs after the statistics and before the first capture.
export async function staleStatistics<T>(
  h: Pick<ApiHarness, "store">,
  steps: {
    settle?: () => Promise<unknown>;
    capture: (phase: "before" | "after") => Promise<T>;
    grow: () => Promise<unknown>;
  },
): Promise<{ before: T; after: T }> {
  await sql(h.store, "ANALYZE");
  await steps.settle?.();
  const before = await steps.capture("before");
  await steps.grow();
  const after = await steps.capture("after");
  return { before, after };
}

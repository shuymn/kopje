import { runInDurableObject } from "cloudflare:test";

import { migratedStore } from "./helpers";
import type { PlanRow, PlanSchema } from "./plan-audit";

// The Store the plan audit plans on (test/plan-audit.ts): migrated as every test's Store, with singleton statistics.

// Singleton statistics (each table and index estimated at one row, one per key), built from the live schema so a new
// migration's index is covered, then reloaded (ANALYZE sqlite_schema); prepared statements re-plan on the reload.
export function singletonStatistics(sql: SqlStorage): void {
  // ANALYZE creates sqlite_stat1 if missing; its figures for the rows already present are replaced below.
  sql.exec("ANALYZE");
  sql.exec("DELETE FROM sqlite_stat1");
  const objects = sql
    .exec<{ type: string; name: string; tbl_name: string }>(
      `SELECT type, name, tbl_name FROM sqlite_schema WHERE type IN ('table', 'index')
			AND substr(tbl_name, 1, 4) <> '_cf_' AND substr(tbl_name, 1, 7) <> 'sqlite_'`,
    )
    .toArray();
  for (const { type, name, tbl_name: table } of objects) {
    if (type === "table") {
      sql.exec("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, NULL, '1')", table);
    } else {
      sql.exec("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, '1 1')", table, name);
    }
  }
  sql.exec("ANALYZE sqlite_schema");
}

export function planSchema(sql: SqlStorage): PlanSchema {
  const objects = sql
    .exec<{ type: string; name: string; tbl_name: string }>(
      "SELECT type, name, tbl_name FROM sqlite_schema WHERE type IN ('table', 'index')",
    )
    .toArray();
  return {
    tables: new Set(objects.filter((o) => o.type === "table").map((o) => o.name.toLowerCase())),
    indexes: new Map(objects.filter((o) => o.type === "index").map((o) => [o.name, o.tbl_name.toLowerCase()])),
  };
}

export function queryPlan(sql: SqlStorage, query: string, params: readonly SqlStorageValue[]): PlanRow[] {
  return sql
    .exec<PlanRow>(`EXPLAIN QUERY PLAN ${query}`, ...params)
    .toArray()
    .map(({ id, parent, detail }) => ({ id, parent, detail }));
}

export type PlannedOrRefused = { plan: PlanRow[]; error?: string };

export async function auditStore(): Promise<{
  schema: PlanSchema;
  plan: (statements: readonly { sql: string; params: readonly SqlStorageValue[] }[]) => Promise<PlannedOrRefused[]>;
}> {
  const store = await migratedStore();
  const schema = await runInDurableObject(store, (_instance, state) => {
    singletonStatistics(state.storage.sql);
    return planSchema(state.storage.sql);
  });
  return {
    schema,
    plan: (statements) =>
      runInDurableObject(store, (_instance, state) =>
        statements.map(({ sql, params }) => {
          try {
            return { plan: queryPlan(state.storage.sql, sql, params) };
          } catch (error) {
            return { plan: [], error: String(error) };
          }
        }),
      ),
  };
}

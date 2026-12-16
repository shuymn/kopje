import initSql from "../../migrations/0001_init.sql";
import { all, one } from "./sql";

const MIGRATIONS: readonly { readonly name: string; readonly sql: string }[] = [{ name: "0001_init", sql: initSql }];

// The tables whose ids CoreStore mints.
const ID_TABLES = [
  "accounts",
  "statuses",
  "favourites",
  "notifications",
  "media_attachments",
  "status_flags",
  "conversations",
  "lists",
  "scheduled_statuses",
];

export function appliedMigrations(sql: SqlStorage): string[] {
  return all<{ name: string }>(sql, "SELECT name FROM _migrations ORDER BY name").map((row) => row.name);
}

// Brings the schema up to date on a cold start and returns the highest id minted so far, so ids keep increasing.
export function migrate(storage: DurableObjectStorage): bigint {
  const sql = storage.sql;
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    ) STRICT
  `);
  const applied = new Set(appliedMigrations(sql));
  const now = Date.now();
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) {
      continue;
    }
    storage.transactionSync(() => {
      sql.exec(migration.sql);
      sql.exec("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)", migration.name, now);
    });
  }
  return highestId(sql);
}

export function highestId(sql: SqlStorage): bigint {
  // One query per table: Durable Object SQLite takes no more than five terms in a compound SELECT.
  let highest = 0n;
  for (const table of ID_TABLES) {
    const numeric = `SELECT id FROM ${table} WHERE id NOT GLOB '*[^0-9]*' ORDER BY length(id) DESC, id DESC LIMIT 1`;
    const id = BigInt(one<{ id: string }>(sql, numeric)?.id ?? "0");
    highest = id > highest ? id : highest;
  }
  return highest;
}

import { quoteIdentifier } from "../../src/platform/dump-literals";
import { toHex } from "../../src/platform/hex";

// A digest of what the migration bench's seed left in a Store (test/fixtures/bench-seed-snapshot.json). A column whose
// default reads the clock is masked.

const CLOCK_DEFAULT = /'now'|current_(?:timestamp|date|time)|unixepoch\(\s*\)/i;

type SeedDigest = Record<string, { rows: number; sha256: string }>;

export async function seedDigest(sql: SqlStorage): Promise<SeedDigest> {
  const tables = sql
    .exec<{ name: string }>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND lower(substr(name, 1, 4)) <> '_cf_'
        AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 6) <> 'kopje_' ORDER BY name`,
    )
    .toArray()
    .map((row) => row.name);
  const digest: SeedDigest = {};
  for (const table of tables) {
    const columns = sql
      .exec<{ name: string; dflt_value: string | null; pk: number }>(
        "SELECT name, dflt_value, pk FROM pragma_table_info(?) ORDER BY cid",
        table,
      )
      .toArray();
    const values = columns
      .map((c) =>
        c.dflt_value !== null && CLOCK_DEFAULT.test(c.dflt_value) ? "'masked'" : `quote(${quoteIdentifier(c.name)})`,
      )
      .join(" || ',' || ");
    const keys = columns
      .filter((c) => c.pk > 0)
      .toSorted((a, b) => a.pk - b.pk)
      .map((c) => quoteIdentifier(c.name));
    const order = keys.length > 0 ? keys.join(", ") : "rowid";
    const rows = sql
      .exec<{ r: string }>(`SELECT ${values} AS r FROM ${quoteIdentifier(table)} ORDER BY ${order}`)
      .toArray()
      .map((row) => row.r);
    const bytes = new TextEncoder().encode(rows.join("\n"));
    digest[table] = { rows: rows.length, sha256: toHex(await crypto.subtle.digest("SHA-256", bytes)) };
  }
  return digest;
}

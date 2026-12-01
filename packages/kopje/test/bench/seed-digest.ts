// A digest of what the migration bench's seed left in a Store, so that a change to how the seed is written can be shown
// to leave the same rows (test/fixtures/bench-seed-snapshot.json). Each table but the kernel's own (kopje_*) and
// workerd's and SQLite's (_cf_*, sqlite_*) is read whole, every column through quote(), rows in primary-key order
// (rowid order for a table without one); a column whose declared default reads the clock is masked, since a row that
// takes it holds the time of the run.

const CLOCK_DEFAULT = /'now'|current_(?:timestamp|date|time)|unixepoch\(\s*\)/i;

export type SeedDigest = Record<string, { rows: number; sha256: string }>;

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
    const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const values = columns
      .map((c) => (c.dflt_value !== null && CLOCK_DEFAULT.test(c.dflt_value) ? "'masked'" : `quote(${ident(c.name)})`))
      .join(" || ',' || ");
    const keys = columns
      .filter((c) => c.pk > 0)
      .toSorted((a, b) => a.pk - b.pk)
      .map((c) => ident(c.name));
    const order = keys.length > 0 ? keys.join(", ") : "rowid";
    const rows = sql
      .exec<{ r: string }>(`SELECT ${values} AS r FROM ${ident(table)} ORDER BY ${order}`)
      .toArray()
      .map((row) => row.r);
    const bytes = new TextEncoder().encode(rows.join("\n"));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    digest[table] = { rows: rows.length, sha256: [...hash].map((b) => b.toString(16).padStart(2, "0")).join("") };
  }
  return digest;
}

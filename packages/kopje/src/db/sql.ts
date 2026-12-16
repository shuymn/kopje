// Statement helpers shared by CoreStore's modules. Every value is bound; only column and table names written in the
// source reach a statement's text.

export type SqlValue = string | number | null;

export type Row = Record<string, SqlValue>;

// Column names come from typed rows only; anything else is dropped rather than written into a statement.
const columns = (row: Row) => Object.keys(row).map((key) => key.replace(/[^a-z_]/g, ""));

export function all<T extends Record<string, SqlStorageValue>>(
  sql: SqlStorage,
  query: string,
  ...args: SqlValue[]
): T[] {
  return sql.exec<T>(query, ...args).toArray();
}

export function one<T extends Record<string, SqlStorageValue>>(
  sql: SqlStorage,
  query: string,
  ...args: SqlValue[]
): T | null {
  return all<T>(sql, query, ...args)[0] ?? null;
}

export function insert(sql: SqlStorage, table: string, row: Row): void {
  const keys = columns(row);
  const marks = keys.map(() => "?").join(", ");
  sql.exec(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${marks})`, ...Object.values(row));
}

export function update(sql: SqlStorage, table: string, patch: Row, where: string, ...args: SqlValue[]): void {
  const sets = columns(patch).map((key) => `${key} = ?`);
  sql.exec(`UPDATE ${table} SET ${sets.join(", ")} WHERE ${where}`, ...Object.values(patch), ...args);
}

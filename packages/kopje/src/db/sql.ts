type Row = Record<string, SqlStorageValue>;

// A nested transactionSync of the Store's storage, inside the operation's transaction: a named SQLite savepoint, which
// commits into the enclosing transaction or rolls back to where it began. Its rollback does not reduce total_changes().
export type Savepoint = <T>(fn: () => T) => T;

// The Store's own SQLite handles (#1815, VIS-33): the one object the Store's constructor registers (registerStoreSql,
// which only src/store.ts imports) and the views a test derives from it (storeSqlView, which no module under src/
// imports): kopje/store-sql-registration, lint/store-sql-registration.js. Only a Db over one of them reads a setting
// a decision may rest on (storeDomainRow).
const storeHandles = new WeakSet<object>();

export function registerStoreSql(sql: SqlStorage): void {
  storeHandles.add(sql);
}

// The part of a cursor Db uses: toArray (all, unmetered), rowsWritten (run) and iteration (iterate).
export type DbCursor = { toArray(): Row[]; readonly rowsWritten: number; [Symbol.iterator](): Iterator<Row> };

// A registered handle whose statements run through `exec`, for a test that observes the Store's statements over its
// own handle `real`; throws unless `real` is registered. It gives nothing a holder of `real` lacks: that holder can
// already write any setting.
export function storeSqlView(
  real: SqlStorage,
  exec: (query: string, ...params: SqlStorageValue[]) => DbCursor,
): SqlStorage {
  if (!storeHandles.has(real)) {
    throw new TypeError("not the Store's database");
  }
  const view = { exec } as unknown as SqlStorage;
  storeHandles.add(view);
  return view;
}

// The domain setting's read: the text instance-domain.ts builds as INSTANCE_DOMAIN_SQL from its column map, which db
// may not import (test/instance-domain.test.ts holds the two equal). A key lookup of instance_settings' primary key.
export const STORE_DOMAIN_SQL = "SELECT s.value AS value FROM instance_settings s WHERE s.name = 'domain'";

// The domain setting's row read from the Store's own SQLite (a registered handle) under `db`, else a TypeError, before
// any statement. It is read through a Db of the class's own over that handle, with no meter and no savepoint, so no
// override of db's methods or properties takes part, and only its first row is taken from the cursor; the caller's
// meter is then charged with a copy of it (the same heap: it may refuse the read, not change the row). No row, nothing
// charged.
export function storeDomainRow(db: Db): Row | undefined {
  return domainRowOf(db);
}

// storeDomainRow's body, set in Db's static block, which alone reads #sql.
let domainRowOf: (db: Db) => Row | undefined;

// Thin typed access to the Store's SQLite. Only used inside a Store transaction.
export class Db {
  // The handle, in an ECMAScript private field: no code outside Db reads it or puts another in its place
  // (storeDomainRow).
  readonly #sql: SqlStorage;

  // The operation's own Db: each operation runs on one (operation.ts), and every metered view of it shares its root,
  // so a memo of the operation (admin-authority.ts) keys on it.
  readonly root: Db;

  static {
    domainRowOf = (db) => {
      if (!storeHandles.has(db.#sql)) {
        throw new TypeError("not the Store's database");
      }
      const rows = new Db(db.#sql).iterate(STORE_DOMAIN_SQL);
      const row = rows.next().value;
      rows.return(undefined);
      if (row !== undefined) {
        db.meter?.add({ ...row });
      }
      return row;
    };
  }

  // savepoint: absent where no nested transaction can run (a Db over another SQLite, maintenance-render.ts).
  constructor(
    sql: SqlStorage,
    private readonly nested?: Savepoint,
    private readonly meter?: RowMeter,
    root?: Db,
  ) {
    this.#sql = sql;
    this.root = root ?? this;
  }

  // Runs fn in a savepoint of the enclosing transaction: its writes commit with that transaction, or are rolled back
  // alone when fn throws (the error propagates). Refused without the capability, never run inline.
  savepoint<T>(fn: () => T): T {
    if (this.nested === undefined) {
      throw new Error("savepoint unavailable");
    }
    return this.nested(fn);
  }

  all<T extends Row>(query: string, ...params: SqlStorageValue[]): T[] {
    return this.meter === undefined
      ? this.#sql.exec<T>(query, ...params).toArray()
      : [...this.iterate<T>(query, ...params)];
  }

  first<T extends Row>(query: string, ...params: SqlStorageValue[]): T | undefined {
    return this.all<T>(query, ...params)[0];
  }

  run(query: string, ...params: SqlStorageValue[]): number {
    return this.#sql.exec(query, ...params).rowsWritten;
  }

  // The rows of `query` one at a time, as the cursor steps: workerd's SqlStorageCursor runs the statement lazily, one
  // row per step (test/status-rows.test.ts), so a meter that throws stops the statement at the row that passed its cap.
  *iterate<T extends Row>(query: string, ...params: SqlStorageValue[]): Generator<T, undefined> {
    for (const row of this.#sql.exec<T>(query, ...params)) {
      this.meter?.add(row);
      yield row;
    }
  }

  metered(meter: RowMeter): Db {
    return new Db(this.#sql, this.nested, meter, this.root);
  }
}

// A row's heap as a JavaScript object, in bytes, by the model of "Heap at 8 MiB per answer" (docs/threat-model.md);
// shared by rowHeapSql (src/db/columns.ts) and RowMeter.
export const ROW_OBJECT_BYTES = 64;
export const VALUE_BYTES = 32;

export function rowHeapBytes(row: Row): number {
  let bytes = ROW_OBJECT_BYTES;
  for (const value of Object.values(row)) {
    bytes +=
      VALUE_BYTES +
      (typeof value === "string" ? 2 * value.length : value instanceof ArrayBuffer ? value.byteLength : 0);
  }
  return bytes;
}

export class RowCapExceeded extends Error {
  constructor(readonly cap: number) {
    super(`the rows read passed ${cap} bytes of heap`);
    this.name = "RowCapExceeded";
  }
}

// The runtime backstop of a memory bound that rests on an estimate: it adds each row's heap (rowHeapBytes) as the row
// arrives and throws RowCapExceeded once the total passes `cap`, so the rows held are at most `cap` plus the last row.
export class RowMeter {
  total = 0;

  constructor(readonly cap: number) {}

  add(row: Row): void {
    this.total += rowHeapBytes(row);
    if (this.total > this.cap) {
      throw new RowCapExceeded(this.cap);
    }
  }
}

import { Db } from "../db/sql";
import type { OperationKind, StoreClock, StoreOperation, TimedOperation } from "../platform/store-kernel";

// The Store runs an operation as one RPC inside one transactionSync, so "read, decide, write" is atomic.
function declare(kind: OperationKind) {
  const operation = <I, O>(run: (db: Db, input: I) => O): StoreOperation<I, O> => ({
    kind,
    run: (sql, input, savepoint) => run(new Db(sql, savepoint), input),
  });
  const atStoreTime =
    <C extends StoreClock>(clock: C) =>
    <I extends Record<C, number>, O>(run: (db: Db, input: I) => O): TimedOperation<I, O, C> => ({
      ...operation(run),
      clock,
    });
  return Object.assign(operation, { atStoreTime });
}

export const readOperation = declare("read");

// Still served while the Store is readonly: a login or Web Push registration write.
export const sessionOperation = declare("session");

export const writeOperation = declare("write");

// Also refused while the media rebuild holds its lease (platform/store-flags.ts).
export const mediaDeleteOperation = declare("media-delete");

// Admitted in readonly maintenance and while an import is unpublished. Nothing else may be declared with it.
export const mediaRebuildOperation = declare("media-rebuild");

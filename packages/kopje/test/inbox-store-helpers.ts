import { runInDurableObject } from "cloudflare:test";

import { Db } from "../src/db/sql";
import type { InboundActivity, ReceiveResult } from "../src/domain/inbox";
import type { StoreStub } from "../src/platform/store-client";
import { NOW } from "./app-helpers";
import { BUILD } from "./helpers";
import { LOCAL } from "./inbox-helpers";

// As the Worker passes it once verified and parsed; `now` is the Worker's clock (the Store adds its own).
export function storeReceive(
  store: StoreStub,
  actorUri: string,
  activity: InboundActivity,
  now = NOW,
): Promise<ReceiveResult> {
  return store.receiveActivity(BUILD, { now, origin: LOCAL, actorUri, actor: null, actorRevision: null, activity });
}

// The rows it wrote, by SQLite's total_changes().
export function writtenBy<T>(store: StoreStub, step: (db: Db) => T): Promise<{ result: T; rows: number }> {
  return runInDurableObject(store, (_instance, state) => {
    const db = new Db(state.storage.sql, (fn) => state.storage.transactionSync(fn));
    const changes = () => db.first<{ n: number }>("SELECT total_changes() AS n")!.n;
    const before = changes();
    const result = state.storage.transactionSync(() => step(db));
    return { result, rows: changes() - before };
  });
}

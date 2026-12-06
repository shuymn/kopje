import { runInDurableObject } from "cloudflare:test";

import type { StoreStub } from "../src/platform/store-client";

export async function withoutTriggers(store: StoreStub): Promise<void> {
  await runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec("DROP TRIGGER status_pins_cap_insert");
    state.storage.sql.exec("DROP TRIGGER status_pins_cap_update");
  });
}

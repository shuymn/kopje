import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { migratedStore } from "./helpers";
import { flatCteAfter, recursiveCteAfter } from "./sql-cursor-pads";

// The cursor rule's success side on the Store's runtime (docs/engineering.md "Queries"); the refusal side is enforced
// on Node alone (test-node/sql-depth.ts), since workerd from 1.20261111.1 backs the rule out.
describe("the runtime's cursor rule", () => {
  it("prepares a CTE resolved at its count", async () => {
    const store = await migratedStore();
    const outcomes = await runInDurableObject(store, (_instance, state) => {
      const outcome = (sql: string) => {
        try {
          state.storage.sql.exec(sql).toArray();
          return "prepares";
        } catch (error) {
          return String(error);
        }
      };
      return [outcome(flatCteAfter(98, "accounts")), outcome(recursiveCteAfter(97, "accounts"))];
    });
    expect(outcomes).toEqual(["prepares", "prepares"]);
  });
});

import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { expect } from "vitest";

import {
  hostCoveredSql,
  hostMediaRejectedSql,
  MAX_BLOCK_LABELS,
  presentedMediaRejectedSql,
} from "../src/domain/audience";
import { DNS_NAME_UTF8_BYTES } from "../src/platform/domain-name";
import {
  blockSetsArbitrary,
  checkKey,
  keyArbitrary,
  type KeySeen,
  tally,
  walkStatements,
} from "./domain-walk-reference";
import { migratedStore } from "./helpers";

const BOUND = { labels: MAX_BLOCK_LABELS, bytes: DNS_NAME_UTF8_BYTES };

// The exactness property of the domain-block walk (test/domain-walk-reference.ts checkKey) on a Store of the workerd
// `runtime` the suite runs on: 300 keys of any bytes, each under its block sets, and the classes the rule distinguishes
// each reached. test/domain-suffix-walk.test.ts runs it on the current runtime, test/main-runtime/ on the previous.
export async function walkExactness(runtime: string): Promise<void> {
  const store = await migratedStore();
  const statements = walkStatements({ hostCoveredSql, hostMediaRejectedSql, presentedMediaRejectedSql });
  const seen: KeySeen[] = [];
  await fc.assert(
    fc.asyncProperty(keyArbitrary(BOUND), fc.gen(), async (key, gen) => {
      const result = await runInDurableObject(store, (_instance, state) =>
        checkKey(
          { all: (sql, ...params) => state.storage.sql.exec(sql, ...params).toArray() },
          statements,
          key,
          (mainRows) => gen(blockSetsArbitrary, key, mainRows, BOUND),
          BOUND,
        ),
      );
      if ("mismatch" in result) {
        expect.fail(result.mismatch);
      }
      seen.push(result);
    }),
    { numRuns: 300 },
  );
  const counts = tally(seen, BOUND);
  console.log(JSON.stringify({ event: "domain_walk_exactness", runtime, ...counts }));
  expect(counts.strayRunAnchored).toBeGreaterThan(0);
  expect(counts.past).toBeGreaterThan(0);
  expect(counts.matched).toBeGreaterThan(0);
}

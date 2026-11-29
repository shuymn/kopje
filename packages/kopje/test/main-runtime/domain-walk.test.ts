import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  hostCoveredSql,
  hostMediaRejectedSql,
  MAX_BLOCK_LABELS,
  presentedMediaRejectedSql,
  uriHostSql,
} from "../../src/domain/audience";
import { DNS_NAME_UTF8_BYTES } from "../../src/platform/domain-name";
import {
  blockSetsArbitrary,
  checkUriHost,
  EMPTY_HOST_URIS,
  checkKey,
  keyArbitrary,
  type KeySeen,
  tally,
  toHex,
  uriArbitrary,
  type UriHostRow,
  uriHostStatement,
  walkStatements,
} from "../domain-walk-reference";
import { migratedStore } from "../helpers";

// The domain-block walk (audience.ts ruledSql) and the actor host it keys an account by (uriHostSql) on the previous
// runtime, whose SQLite (3.53.4) counts a stray continuation byte as a character of its own where 3.54.1 groups it
// with the byte before (test/domain-walk-reference.ts): the same properties as test/domain-suffix-walk.test.ts and
// test-node/domain-walk-exactness.test.ts.

const BOUND = { labels: MAX_BLOCK_LABELS, bytes: DNS_NAME_UTF8_BYTES };

describe("the domain-block walk on the previous runtime", () => {
  it("walks the literal suffixes of any key's bytes and answers their rule", async () => {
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
    console.log(JSON.stringify({ event: "domain_walk_exactness", runtime: "previous workerd", ...counts }));
    expect(counts.ungroupedAnchored).toBeGreaterThan(0);
    expect(counts.past).toBeGreaterThan(0);
    expect(counts.matched).toBeGreaterThan(0);
  }, 120_000);

  it("reads an actor id's host by its bytes, as main did on valid UTF-8", async () => {
    const store = await migratedStore();
    const statement = uriHostStatement(uriHostSql);
    const ids = [...EMPTY_HOST_URIS, ...fc.sample(uriArbitrary(BOUND), { numRuns: 2_000, seed: 1875 })];
    const rows = await runInDurableObject(store, (_instance, state) =>
      ids.map((bytes) => state.storage.sql.exec<UriHostRow>(statement, toHex(bytes)).one()),
    );
    expect(rows.slice(0, EMPTY_HOST_URIS.length).map((row) => [row.host, row.hostNull])).toEqual(
      EMPTY_HOST_URIS.map(() => ["", 0]),
    );
    const valid = ids.filter((bytes, n) => checkUriHost(bytes, rows[n]!)).length;
    expect(valid).toBeGreaterThan(0);
    expect(valid).toBeLessThan(ids.length);
  });
});

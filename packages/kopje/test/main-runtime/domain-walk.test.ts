import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MAX_BLOCK_LABELS, uriHostSql } from "../../src/domain/audience";
import { DNS_NAME_UTF8_BYTES } from "../../src/platform/domain-name";
import {
  checkUriHost,
  EMPTY_HOST_URIS,
  toHex,
  uriArbitrary,
  type UriHostRow,
  uriHostStatement,
} from "../domain-walk-reference";
import { walkExactness } from "../domain-walk-workerd";
import { migratedStore } from "../helpers";

// The domain-block walk (audience.ts ruledSql) and the actor host it keys an account by (uriHostSql) on the previous
// runtime, whose SQLite (3.53.4) counts a stray continuation byte as a character of its own where 3.54.1 groups it
// with the byte before (test/domain-walk-reference.ts): the same properties as test/domain-suffix-walk.test.ts and
// test-node/domain-walk-exactness.test.ts.

const BOUND = { labels: MAX_BLOCK_LABELS, bytes: DNS_NAME_UTF8_BYTES };

describe("the domain-block walk on the previous runtime", () => {
  it(
    "walks the literal suffixes of any key's bytes and answers their rule",
    () => walkExactness("previous workerd"),
    120_000,
  );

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
    const compared = ids.filter((bytes, n) => checkUriHost(bytes, rows[n]!)).length;
    expect(compared).toBeGreaterThan(0);
    expect(compared).toBeLessThan(ids.length);
  });
});

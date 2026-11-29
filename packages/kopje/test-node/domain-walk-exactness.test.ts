import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createKopjeDatabase } from "../cli/lib/cutover/kopje-db.js";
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
  type WalkDb,
} from "../test/domain-walk-reference.js";

// The domain-block walk (audience.ts ruledSql) on Node's SQLite against the reference of its rule over a key's bytes
// (test/domain-walk-reference.ts): rows, coverage, cached and presented media, on keys of any bytes. The same property
// runs on workerd (test/domain-suffix-walk.test.ts) and on the previous runtime (test/main-runtime/).

// The Store's SQL builders, loaded by a computed specifier: audience.ts is typed against the Workers runtime, which
// this suite's TypeScript project does not include.
const builders = (await import(new URL("../src/domain/audience.ts", import.meta.url).href)) as Parameters<
  typeof walkStatements
>[0] & { MAX_BLOCK_LABELS: number; uriHostSql: (uri: string) => string };
const { DNS_NAME_UTF8_BYTES } = (await import(new URL("../src/platform/domain-name.ts", import.meta.url).href)) as {
  DNS_NAME_UTF8_BYTES: number;
};
const BOUND = { labels: builders.MAX_BLOCK_LABELS, bytes: DNS_NAME_UTF8_BYTES };

describe("the domain-block walk on Node's SQLite", () => {
  it("walks the literal suffixes of any key's bytes and answers their rule", () => {
    const db = createKopjeDatabase();
    const walkDb: WalkDb = { all: (sql, ...params) => db.prepare(sql).all(...params) };
    const statements = walkStatements(builders);
    const seen: KeySeen[] = [];
    fc.assert(
      fc.property(keyArbitrary(BOUND), fc.gen(), (key, gen) => {
        const result = checkKey(
          walkDb,
          statements,
          key,
          (mainRows) => gen(blockSetsArbitrary, key, mainRows, BOUND),
          BOUND,
        );
        if ("mismatch" in result) {
          expect.fail(result.mismatch);
        }
        seen.push(result);
      }),
      { numRuns: 2_000 },
    );
    const counts = tally(seen, BOUND);
    console.log(JSON.stringify({ event: "domain_walk_exactness", runtime: "node", ...counts }));
    // The generator reached each class the rule distinguishes.
    expect(counts.ungroupedAnchored).toBeGreaterThan(0);
    expect(counts.past).toBeGreaterThan(0);
    expect(counts.nul).toBeGreaterThan(0);
    expect(counts.matched).toBeGreaterThan(0);
    db.close();
  }, 120_000);

  // M1: the actor host the walk keys an account by is cut by bytes, and on valid UTF-8 equals main's character cut.
  it("reads an actor id's host by its bytes, as main did on valid UTF-8", () => {
    const db = createKopjeDatabase();
    const statement = db.prepare(uriHostStatement(builders.uriHostSql));
    const read = (bytes: Uint8Array) => statement.get(toHex(bytes)) as UriHostRow;
    expect(EMPTY_HOST_URIS.map((bytes) => [read(bytes).host, read(bytes).hostNull])).toEqual(
      EMPTY_HOST_URIS.map(() => ["", 0]),
    );
    EMPTY_HOST_URIS.forEach((bytes) => checkUriHost(bytes, read(bytes)));
    let [valid, malformed] = [0, 0];
    fc.assert(
      fc.property(uriArbitrary(BOUND), (bytes) => {
        if (checkUriHost(bytes, read(bytes))) {
          valid++;
        } else {
          malformed++;
        }
      }),
      { numRuns: 5_000 },
    );
    console.log(JSON.stringify({ event: "uri_host_exactness", runtime: "node", grouped: valid, ungrouped: malformed }));
    expect(Math.min(valid, malformed)).toBeGreaterThan(0);
    db.close();
  });
});

import { describe, expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { normalizeOnce } from "../src/domain/tag-name";
import { deriveTagKeyTables, tagKeyLiterals, tagKeyRows } from "./tag-key-tables";

// The fixed-point proof rests on the tables test-node/tag-key-fixed-points.test.ts derives on Node; workerd's must
// equal the same literals for it to hold on the Store's runtime.
describe("the Unicode tables of hashtag keys in workerd", () => {
  it("are the literals of 0087_tag_key_fixed_points", () => {
    const migration = MIGRATIONS.find((m) => m.name === "0087_tag_key_fixed_points")!;
    expect(migration.sql).toContain(`\n\n${tagKeyLiterals(tagKeyRows(deriveTagKeyTables(normalizeOnce)))}\n`);
  }, 60_000);
});

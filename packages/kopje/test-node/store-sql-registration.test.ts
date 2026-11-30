import { RuleTester } from "oxlint/plugins-dev";
import { describe, expect, it } from "vitest";

import { storeSqlRegistration } from "../lint/store-sql-registration.js";
import { lintProbe } from "./lint-probe.js";

// The kopje/store-sql-registration rule (lint/store-sql-registration.js; #1815, VIS-33): only src/store.ts imports
// registerStoreSql, no module under src/ imports storeSqlView, whatever the local name, and no namespace import,
// literal import() or re-export of src/db/sql hands either on.
RuleTester.describe = describe;
RuleTester.it = it;

const at = (filename: string, code: string) => ({ code, filename: `/r/packages/kopje/${filename}` });
const refused = (filename: string, code: string, errors = 1) => ({ ...at(filename, code), errors });

new RuleTester().run("store-sql-registration", storeSqlRegistration, {
  valid: [
    at("src/store.ts", 'import { Db, registerStoreSql } from "./db/sql";\nregisterStoreSql(ctx.storage.sql);'),
    at("src/domain/probe.ts", 'import { Db, RowMeter, storeDomainRow } from "../db/sql";'),
    at("src/domain/probe.ts", 'export { Db } from "../db/sql";'),
    at(
      "src/domain/probe.ts",
      'import type * as other from "../db/columns";\nimport * as columns from "../db/columns";',
    ),
    at("test/probe.ts", 'import { registerStoreSql, storeSqlView } from "../src/db/sql";'),
  ],
  invalid: [
    refused("src/domain/probe.ts", 'import { registerStoreSql } from "../db/sql";'),
    refused("src/domain/probe.ts", 'import { registerStoreSql as mark } from "../db/sql";'),
    refused("src/domain/probe.ts", 'import { registerStoreSql } from "../db//sql";'),
    refused("src/domain/probe.ts", 'import { registerStoreSql } from ".././db/sql";'),
    refused("src/domain/probe.tsx", 'import { Db, registerStoreSql } from "../db/sql.ts";'),
    refused("src/domain/probe.js", 'import { registerStoreSql } from "../db/sql.js";'),
    refused("src/domain/probe.ts", 'import * as sql from "../db/sql";'),
    refused("src/store.ts", 'import * as sql from "./db/sql";'),
    refused("src/domain/probe.ts", 'const sql = await import("../db/sql");'),
    refused("src/domain/probe.cjs", 'const { registerStoreSql } = require("../db/sql");'),
    refused("src/domain/probe.ts", 'export * from "../db/sql";'),
    refused("src/domain/probe.ts", 'export * as sql from "../db/sql";'),
    refused("src/domain/probe.ts", 'export { registerStoreSql as mark, storeSqlView } from "../db/sql";', 2),
    refused("src/domain/probe.ts", 'import { storeSqlView } from "../db/sql";'),
    refused("src/store.ts", 'import { storeSqlView as view } from "./db/sql";'),
  ],
});

// The root .oxlintrc.json registers the plugin and turns the rule on for every source module under packages/kopje/src,
// with kopje/layering, which refuses an import() whose specifier the rule cannot read.
const EXTENSIONS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"];

describe("store-sql-registration in the lint config", () => {
  it("refuses the registrar outside src/store.ts in every source module, and nowhere else", () => {
    const code = 'import { registerStoreSql } from "../db/sql";\nexport const mark = registerStoreSql;\n';
    // A CommonJS module takes no import declaration.
    const script = 'const { registerStoreSql } = require("../db/sql");\nmodule.exports = registerStoreSql;\n';
    const flagged = lintProbe({
      ...Object.fromEntries(
        EXTENSIONS.map((extension) => [
          `packages/kopje/src/domain/probe.${extension}`,
          extension === "cjs" ? script : code,
        ]),
      ),
      "packages/kopje/test/probe.ts": code.replace("../db/sql", "../src/db/sql"),
    })
      .filter((d) => d.code === "kopje(store-sql-registration)")
      .map((d) => d.filename)
      .toSorted();
    expect(flagged).toEqual(EXTENSIONS.map((extension) => `packages/kopje/src/domain/probe.${extension}`).toSorted());
  });

  it("refuses a template or computed import() in every source module, and nowhere else", () => {
    const template = "export const load = () => import(`../db/sql`);\n";
    const computed = 'const at = "../db/" + "sql";\nexport const load = () => import(at);\n';
    const script = "module.exports = () => import(`../db/sql`);\n";
    const flagged = lintProbe({
      ...Object.fromEntries(
        EXTENSIONS.map((extension, i) => [
          `packages/kopje/src/domain/probe.${extension}`,
          extension === "cjs" ? script : i % 2 ? computed : template,
        ]),
      ),
      "packages/kopje/probe-outside.mjs": template,
    })
      .filter((d) => d.code === "kopje(layering)")
      .map((d) => d.filename)
      .toSorted();
    expect(flagged).toEqual(EXTENSIONS.map((extension) => `packages/kopje/src/domain/probe.${extension}`).toSorted());
  });
});

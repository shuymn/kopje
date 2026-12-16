import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// Global anti-bloat & architectural-boundary canary for Kopje v0.11.0.
// Every assertion carries a self-correcting "Desirable state" diagnostic so agents resolve structural issues properly
// rather than resorting to workarounds or code-golfing.

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

// Honest stepped backend LOC canary (counts all of src/ including src/app/, excluding only pure src/web/ JSX templates
// and standalone src/client/ browser bundle):
// M0: 1,500 | M1: 4,800 | M2a: 6,500 | M2: 8,000 | M3a-1: 9,300 | M3a: 10,500 | M3b-1: 11,000 | M3b-2a: 12,000 |
// M3b: 13,000 | M4-M5 (v0.11.0 GA): 14,500.
const MILESTONE_BACKEND_LOC_BUDGET = 12000;
const MAX_BACKEND_FILES = 105;
const MAX_TABLES = 22;
const MAX_STORE_RPC_METHODS = 48;
const MAX_NODE_TEST_FILES = 5;

function listFiles(dir: string, predicate: (path: string) => boolean): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(predicate)
    .toSorted();
}

function countCodeLines(file: string): number {
  const text = readFileSync(file, "utf8");
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//") && !line.startsWith("/*") && !line.startsWith("*")).length;
}

describe("v0.11.0 architecture & simplicity budgets", () => {
  it("keeps backend LOC, file count, and pure src/web/ view boundary healthy", () => {
    const srcDir = join(PKG_ROOT, "src");
    const backendFiles = listFiles(srcDir, (file) => {
      const rel = relative(srcDir, file).replaceAll("\\", "/");
      return /\.(ts|tsx)$/.test(rel) && !rel.startsWith("web/") && !rel.startsWith("client/");
    });
    const backendLoc = backendFiles.reduce((sum, file) => sum + countCodeLines(file), 0);

    expect(
      backendFiles.length,
      `Backend file count (${backendFiles.length}) exceeded ${MAX_BACKEND_FILES}. Desirable state: group cohesive domain logic into focused modules rather than proliferating tiny wrapper files (and never hide backend routes inside src/web/).`,
    ).toBeLessThanOrEqual(MAX_BACKEND_FILES);

    expect(
      backendLoc,
      `Backend LOC (${backendLoc}) exceeded milestone canary (${MILESTONE_BACKEND_LOC_BUDGET}). Desirable state: 1) remove any out-of-scope negative-space feature, custom retry/job engine, or unnecessary abstraction; 2) NEVER code-golf, shorten identifiers, or compress readable lines to fit under this number — if straightforward, idiomatic in-scope code needs more room, stop and ask the Coordinator/User to raise MILESTONE_BACKEND_LOC_BUDGET.`,
    ).toBeLessThanOrEqual(MILESTONE_BACKEND_LOC_BUDGET);

    const webFiles = listFiles(join(srcDir, "web"), (file) => /\.(ts|tsx)$/.test(file));
    for (const file of webFiles) {
      const content = readFileSync(file, "utf8");
      expect(
        content,
        `${relative(PKG_ROOT, file)} registers Hono routes inside src/web/. Desirable state: keep src/web/ strictly for stateless JSX view components and view helpers; place all HTTP route controllers in src/app/ or src/mastodon/.`,
      ).not.toMatch(/\b(?:app|api)\.(?:get|post|put|patch|delete|use|all|route)\s*\(/);
    }
  });

  it("keeps CoreStore public RPC surface coarse-grained", () => {
    const dbFiles = listFiles(join(PKG_ROOT, "src", "db"), (file) => file.endsWith(".ts"));
    let publicMethods = 0;
    for (const file of dbFiles) {
      const classMatch = /export\s+class\s+CoreStore\b[\s\S]*?\n\}/.exec(readFileSync(file, "utf8"));
      if (classMatch === null) {
        continue;
      }
      // A member is declared at the class body's own indent; statements inside a method (`if (`, a call) sit deeper.
      for (const line of classMatch[0].split("\n")) {
        if (
          /^ {2}(?:async\s+)?[a-zA-Z][a-zA-Z0-9_]*\s*(?:<[^>]+>)?\s*\(/.test(line) &&
          !line.startsWith("  constructor(")
        ) {
          publicMethods++;
        }
      }
    }
    expect(
      publicMethods,
      `CoreStore exposes ${publicMethods} public RPC methods (cap: ${MAX_STORE_RPC_METHODS}). Desirable state: design coarse-grained atomic domain transactions (e.g. commitActivity, createStatus, redeemCode) instead of chatty per-table CRUD getters/setters that cost multiple Worker-to-DO round-trips.`,
    ).toBeLessThanOrEqual(MAX_STORE_RPC_METHODS);
  });

  it("enforces a single STRICT schema with zero triggers, zero INDEXED BY pins, and zero custom job tables", () => {
    const migrationsDir = join(PKG_ROOT, "migrations");
    const sqlFiles = listFiles(migrationsDir, (file) => file.endsWith(".sql"));
    expect(
      sqlFiles.map((file) => relative(migrationsDir, file)),
      "Desirable state: keep a single migrations/0001_init.sql baseline until v0.11.0 GA ships; append 0002_*.sql migrations only after v0.11.0 is released.",
    ).toEqual(["0001_init.sql"]);

    const schema = readFileSync(sqlFiles[0]!, "utf8");
    const stripped = schema.replace(/--.*$/gm, "");
    const createTables = [
      ...stripped.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*(STRICT)?\s*;/gi),
    ];

    expect(createTables.length).toBeGreaterThanOrEqual(1);
    expect(
      createTables.length,
      `Schema has ${createTables.length} tables (cap: ${MAX_TABLES}). Desirable state: keep CoreStore lean (use *_json columns for bounded per-entity metadata such as fields_json, edits_json, preferences_json, markers_json rather than auxiliary tables).`,
    ).toBeLessThanOrEqual(MAX_TABLES);

    for (const [, tableName, , strictKeyword] of createTables) {
      expect(
        strictKeyword?.toUpperCase(),
        `Table "${tableName}" is missing STRICT. Desirable state: end every CREATE TABLE (...) STRICT; in migrations/0001_init.sql so SQLite enforces column types at write time.`,
      ).toBe("STRICT");
      expect(
        tableName,
        `Table "${tableName}" looks like a custom SQLite job/lease polling table. Desirable state: offload asynchronous and retriable background work directly to Cloudflare Queues (env.QUEUE.send) instead of polling SQLite inside CoreStore.`,
      ).not.toMatch(/_(?:jobs|leases|attempts)$/i);
    }

    expect(
      stripped,
      "SQL triggers are forbidden. Desirable state: enforce domain invariants explicitly in pure TypeScript reducers (src/core/reducers/) and apply multi-row updates in one explicit CoreStore transactionSync block.",
    ).not.toMatch(/\bCREATE\s+TRIGGER\b/i);

    const allSrcFiles = listFiles(join(PKG_ROOT, "src"), (file) => /\.(ts|tsx)$/.test(file));
    for (const file of allSrcFiles) {
      const content = readFileSync(file, "utf8");
      expect(
        content,
        `${relative(PKG_ROOT, file)} uses INDEXED BY. Desirable state: write clean normalized SQL queries with matching composite B-tree indexes so SQLite's query planner selects them naturally without brittle index-name pins.`,
      ).not.toMatch(/\bINDEXED\s+BY\b/i);
      expect(
        content,
        `${relative(PKG_ROOT, file)} uses CREATE TRIGGER. Desirable state: keep state transitions explicit in TypeScript + CoreStore transactionSync rather than hidden database triggers.`,
      ).not.toMatch(/\bCREATE\s+TRIGGER\b/i);
    }
  });

  it("caps meta-tests and keeps total test volume proportional to source volume", () => {
    const nodeTests = listFiles(join(PKG_ROOT, "test-node"), (file) => file.endsWith(".test.ts"));
    expect(
      nodeTests.length,
      `test-node/ has ${nodeTests.length} files (cap: ${MAX_NODE_TEST_FILES}). Desirable state: test runtime behavior in workerd (test/*.test.ts) and reserve test-node/ strictly for CLI and repository budget checks, never regex-scanning source text for implementation details.`,
    ).toBeLessThanOrEqual(MAX_NODE_TEST_FILES);

    const srcLoc = listFiles(join(PKG_ROOT, "src"), (file) => /\.(ts|tsx)$/.test(file)).reduce(
      (sum, file) => sum + countCodeLines(file),
      0,
    );
    const testLoc = [
      ...listFiles(join(PKG_ROOT, "test"), (file) => file.endsWith(".ts")),
      ...listFiles(join(PKG_ROOT, "test-node"), (file) => file.endsWith(".ts")),
    ].reduce((sum, file) => sum + countCodeLines(file), 0);

    expect(
      testLoc,
      `Total test LOC (${testLoc}) exceeded 2x total src/ LOC (${srcLoc * 2}). Desirable state: write high-signal end-to-end and property-based tests around public contracts rather than repetitive micro-assertions.`,
    ).toBeLessThanOrEqual(Math.max(2500, srcLoc * 2));
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// Structural architecture checks for Kopje v0.11.0: boundaries a reviewer cannot see in one diff. None of them is a
// size cap on source, tables or RPC methods. Every assertion carries a "Desirable state" diagnostic so a structural
// issue is resolved properly rather than worked around.

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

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

describe("v0.11.0 architecture boundaries", () => {
  it("keeps src/web/ free of Hono route registration", () => {
    const webFiles = listFiles(join(PKG_ROOT, "src", "web"), (file) => /\.(ts|tsx)$/.test(file));
    for (const file of webFiles) {
      const content = readFileSync(file, "utf8");
      expect(
        content,
        `${relative(PKG_ROOT, file)} registers Hono routes inside src/web/. Desirable state: keep src/web/ strictly for stateless JSX view components and view helpers; place all HTTP route controllers in src/app/ or src/mastodon/.`,
      ).not.toMatch(/\b(?:app|api)\.(?:get|post|put|patch|delete|use|all|route)\s*\(/);
    }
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

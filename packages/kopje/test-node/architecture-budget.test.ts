import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// Global anti-bloat ratchet for Kopje v0.11.0.
// Prevents horizontal sprawl, file-splitting bypasses of max-lines, defensive SQL triggers/pins, custom DB job engines,
// negative-space route creep, and meta-test proliferation.

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

// Stepped backend budget (excludes preserved src/web/ and src/client/):
// M0: 1,500 | M1: 3,500 | M2: 6,500 | M3a: 8,500 | M3b: 11,000 | M4-M5 (v0.11.0 GA): 12,000.
const MILESTONE_BACKEND_LOC_BUDGET = 1500;
const MAX_BACKEND_FILES = 80;
const MAX_TABLES = 22;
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
  it("keeps backend LOC and file count within the milestone budget", () => {
    const srcDir = join(PKG_ROOT, "src");
    const backendFiles = listFiles(srcDir, (file) => {
      const rel = relative(srcDir, file).replaceAll("\\", "/");
      return /\.(ts|tsx)$/.test(rel) && !rel.startsWith("web/") && !rel.startsWith("client/");
    });
    const backendLoc = backendFiles.reduce((sum, file) => sum + countCodeLines(file), 0);

    expect(backendFiles.length).toBeLessThanOrEqual(MAX_BACKEND_FILES);
    expect(backendLoc).toBeLessThanOrEqual(MILESTONE_BACKEND_LOC_BUDGET);
  });

  it("enforces a single STRICT schema with zero triggers, zero INDEXED BY pins, and zero custom job tables", () => {
    const migrationsDir = join(PKG_ROOT, "migrations");
    const sqlFiles = listFiles(migrationsDir, (file) => file.endsWith(".sql"));
    expect(sqlFiles.map((file) => relative(migrationsDir, file))).toEqual(["0001_init.sql"]);

    const schema = readFileSync(sqlFiles[0]!, "utf8");
    const stripped = schema.replace(/--.*$/gm, "");
    const createTables = [
      ...stripped.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*(STRICT)?\s*;/gi),
    ];

    expect(createTables.length).toBeGreaterThanOrEqual(1);
    expect(createTables.length).toBeLessThanOrEqual(MAX_TABLES);

    for (const [, tableName, , strictKeyword] of createTables) {
      expect(strictKeyword?.toUpperCase(), `table ${tableName} must be STRICT`).toBe("STRICT");
      expect(tableName, `table ${tableName} looks like a custom DB job/lease table; use Queues`).not.toMatch(
        /_(?:jobs|leases|attempts)$/i,
      );
    }

    expect(stripped).not.toMatch(/\bCREATE\s+TRIGGER\b/i);

    const allSrcFiles = listFiles(join(PKG_ROOT, "src"), (file) => /\.(ts|tsx)$/.test(file));
    for (const file of allSrcFiles) {
      const content = readFileSync(file, "utf8");
      expect(content, `${relative(PKG_ROOT, file)} uses INDEXED BY`).not.toMatch(/\bINDEXED\s+BY\b/i);
      expect(content, `${relative(PKG_ROOT, file)} uses CREATE TRIGGER`).not.toMatch(/\bCREATE\s+TRIGGER\b/i);
    }
  });

  it("caps meta-tests and keeps total test volume proportional to source volume", () => {
    const nodeTests = listFiles(join(PKG_ROOT, "test-node"), (file) => file.endsWith(".test.ts"));
    expect(nodeTests.length).toBeLessThanOrEqual(MAX_NODE_TEST_FILES);

    const srcLoc = listFiles(join(PKG_ROOT, "src"), (file) => /\.(ts|tsx)$/.test(file)).reduce(
      (sum, file) => sum + countCodeLines(file),
      0,
    );
    const testLoc = [
      ...listFiles(join(PKG_ROOT, "test"), (file) => file.endsWith(".ts")),
      ...listFiles(join(PKG_ROOT, "test-node"), (file) => file.endsWith(".ts")),
    ].reduce((sum, file) => sum + countCodeLines(file), 0);

    expect(testLoc).toBeLessThanOrEqual(Math.max(2500, srcLoc * 2));
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// RES-4 (docs/dump-format.md, "Stored bounds"): a new file naming the table asks again whether Kopje's one writer still
// keeps the bound an import is held to. Only literal INSERT or REPLACE INTO with a bare or double-quoted name is seen.

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const NAMING_FILES = [
  "migrations/0002_web_push.sql",
  "migrations/0054_remote_reports.sql",
  "src/domain/collections.ts",
  "src/domain/deliveries.ts",
  "src/domain/inbox.ts",
  "src/domain/notifications.ts",
  "src/domain/push.ts",
  "src/domain/remote-suspension.ts",
  "src/domain/statuses.ts",
  "src/domain/suspension.ts",
  "src/platform/store-import.ts",
];

function files(dir: string): string[] {
  return readdirSync(`${ROOT}${dir}`, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath.slice(ROOT.length)}/${entry.name}`.replace(/^\/+/, ""));
}

const INSERT = /\b(?:INSERT|REPLACE)\b[^;`"]*?\bINTO\s+"?push_deliveries\b/gi;

describe("the writers of push_deliveries (RES-4)", () => {
  const sources = ["src", "cli", "migrations"].flatMap(files).map((path) => ({
    path,
    text: readFileSync(`${ROOT}${path}`, "utf8"),
  }));

  it("is named only in the files reviewed for the push backlog's import check", () => {
    expect(
      sources
        .filter((source) => source.text.includes("push_deliveries"))
        .map((source) => source.path)
        .toSorted(),
    ).toEqual(NAMING_FILES);
  });

  it("is inserted into only by notifications.ts", () => {
    const inserts = sources.flatMap((source) => [...source.text.matchAll(INSERT)].map(() => source.path));
    expect(inserts).toEqual(["src/domain/notifications.ts"]);
  });
});

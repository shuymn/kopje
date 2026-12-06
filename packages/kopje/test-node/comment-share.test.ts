import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";

// The share of comment lines per tree stays at or under its ceiling (docs/engineering.md "Documents and comments").
// A ceiling is lowered when a trim lands and raised only with a reason in the pull request.
const CEILINGS: Readonly<Record<string, number>> = {
  src: 9.5,
  test: 2.5,
  "test-node": 7,
  cli: 17,
  scripts: 25.5,
  lint: 11,
};

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const CODE = /\.(?:ts|tsx|js|mjs)$/;

type Count = { comment: number; total: number };

function count(path: string, text: string): Count {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  const total = text.endsWith("\n") ? starts.length - 1 : starts.length;
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  };
  const result = parseSync(path, text);
  const error = result.errors[0];
  if (error !== undefined) {
    throw new Error(`${path}: ${error.message}`);
  }
  const covered = new Set<number>();
  for (const comment of result.comments) {
    for (let line = lineOf(comment.start); line <= lineOf(comment.end - 1); line++) {
      covered.add(line);
    }
  }
  return { comment: covered.size, total };
}

function tracked(tree: string): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", tree], { cwd: PACKAGE, encoding: "utf8" })
    .split("\0")
    .filter((path) => CODE.test(path));
}

describe("comment share", () => {
  it("counts the lines comment spans cover, never string or template literals", () => {
    const text = [
      'const a = "// not a comment";',
      "const b = `/* nor",
      "this */`;",
      "/* one",
      "   two */ const c = 1;",
      "// six",
      "",
    ].join("\n");
    expect(count("fixture.ts", text)).toEqual({ comment: 3, total: 6 });
  });

  it.each(Object.entries(CEILINGS))("%s stays at or under its ceiling", (tree, ceiling) => {
    const files = tracked(tree).map((path) => ({ path, ...count(path, readFileSync(`${PACKAGE}${path}`, "utf8")) }));
    const comment = files.reduce((sum, file) => sum + file.comment, 0);
    const total = files.reduce((sum, file) => sum + file.total, 0);
    expect(files.length).toBeGreaterThan(0);
    expect(comment).toBeGreaterThan(0);
    const share = (100 * comment) / total;
    const top = files
      .toSorted((a, b) => b.comment - a.comment)
      .slice(0, 5)
      .map((file) => `  ${file.path}: ${file.comment}`);
    expect(
      share,
      [
        `${tree}: comment lines are ${share.toFixed(2)}% of ${total} lines, over the ceiling of ${ceiling}%.`,
        `Trim comments to docs/engineering.md "Documents and comments". Most comment lines:`,
        ...top,
      ].join("\n"),
    ).toBeLessThanOrEqual(ceiling);
  });
});

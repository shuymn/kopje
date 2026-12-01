import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INPUTS, inputDigest } from "../bench/migration-cpu/inputs.mjs";

// The input digest of a measure of the upgrade's steps (bench/migration-cpu/inputs.mjs, #1761): over a fixture
// repository, a byte changed in any input changes it, a change elsewhere does not, and the command prints it.

const SCRIPT = fileURLToPath(new URL("../bench/migration-cpu/inputs.mjs", import.meta.url));
const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

// A file at each input (one inside each directory) and one outside them.
const FILES = [
  "packages/kopje/src/store.ts",
  "packages/kopje/migrations/0001_a.sql",
  "packages/kopje/package.json",
  "packages/kopje/wrangler.jsonc",
  "deploy/wrangler.jsonc",
  "pnpm-lock.yaml",
  "packages/kopje/test/bench/seed.ts",
  "packages/kopje/bench/migration-cpu/run.mjs",
];
const OUTSIDE = "packages/kopje/docs/upgrade.md";

let repo: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...GIT, ...args], { encoding: "utf8" }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commit = (message: string) => {
  git("add", "--all");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "kopje-bench-cpu-inputs-"));
  git("init", "-q", "-b", "main");
  for (const path of [...FILES, OUTSIDE]) {
    write(path, `${path}\n`);
  }
  commit("base");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("the input digest", () => {
  it("covers every input the fixture holds a file of", () => {
    expect(INPUTS.map((input) => FILES.find((file) => file === input || file.startsWith(`${input}/`)))).not.toContain(
      undefined,
    );
  });

  for (const path of FILES) {
    it(`changes with one byte of ${path}`, () => {
      const base = git("rev-parse", "HEAD");
      write(path, `${path}!\n`);
      const changed = commit(`change ${path}`);
      expect(inputDigest(repo, changed)).not.toBe(inputDigest(repo, base));
      write(path, `${path}\n`);
      // The same inputs again, in another commit: the same digest.
      expect(inputDigest(repo, commit(`restore ${path}`))).toBe(inputDigest(repo, base));
    });
  }

  it("does not change with a file outside the inputs, and the command prints it", () => {
    const base = git("rev-parse", "HEAD");
    write(OUTSIDE, "changed\n");
    const changed = commit("docs");
    expect(inputDigest(repo, changed)).toBe(inputDigest(repo, base));
    const printed = execFileSync("node", [SCRIPT, base], { cwd: repo, encoding: "utf8" }).trim();
    expect(printed).toMatch(/^[0-9a-f]{64}$/);
    expect(printed).toBe(inputDigest(repo, base));
  });
});

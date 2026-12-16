import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const script = new URL("./test-affected.sh", import.meta.url).pathname;
const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

/** @type {string} */
let work;
/** @type {string} */
let bin;
/** @type {string} */
let repo;

/** @param {string[]} args */
function git(...args) {
  const result = spawnSync("git", ["-C", repo, ...GIT, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** @param {string[]} paths */
function suites(...paths) {
  const result = spawnSync("bash", [script, "suites"], { input: paths.join("\n"), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
}

/**
 * @param {Record<string, string>} [env]
 * @param {string[]} args
 */
function run(env = {}, ...args) {
  writeFileSync(join(work, "pnpm.log"), "");
  const result = spawnSync("bash", [script, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, KOPJE: "", KOPJE_CODE: "", ...env },
  });
  return { status: result.status, stderr: result.stderr, pnpm: readFileSync(join(work, "pnpm.log"), "utf8").trim() };
}

/**
 * @param {boolean} kopje
 * @param {boolean} kopjeCode
 */
const B = (kopje, kopjeCode) => ({
  kopje: `${kopje}`,
  kopje_code: `${kopjeCode}`,
});

describe("suites", () => {
  it("runs only the Node suite for Kopje Markdown", () => {
    assert.deepEqual(suites("packages/kopje/docs/setup.md", "packages/kopje/CHANGELOG.md"), B(true, false));
    assert.deepEqual(suites("deploy/README.md"), B(true, false));
  });

  it("runs no suite for Markdown outside the packages", () => {
    assert.deepEqual(suites("AGENTS.md", "README.md"), B(false, false));
  });

  it("runs every suite for code, root config and an empty list", () => {
    assert.deepEqual(suites("packages/kopje/docs/x.md", "packages/kopje/src/worker.ts"), B(true, true));
    assert.deepEqual(suites(".oxlintrc.json"), B(true, true));
    assert.deepEqual(suites("pnpm-lock.yaml"), B(true, true));
    assert.deepEqual(suites(), B(true, true));
  });
});

describe("runs", () => {
  before(() => {
    work = mkdtempSync(join(tmpdir(), "test-affected-test-"));
    bin = join(work, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      [
        "#!/usr/bin/env bash",
        `echo "$*" >>"${join(work, "pnpm.log")}"`,
        'echo "vitest output"',
        `exit "$(cat "${join(work, "pnpm.exit")}")"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "pnpm"), 0o755);
  });

  after(() => rmSync(work, { recursive: true, force: true }));

  beforeEach(() => {
    repo = mkdtempSync(join(work, "repo-"));
    writeFileSync(join(work, "pnpm.exit"), "0");
    mkdirSync(join(repo, "packages/kopje/src"), { recursive: true });
    writeFileSync(join(repo, "packages/kopje/src/a.ts"), "1\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "a");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(repo, "packages/kopje/src/a.ts"), "2\n");
    git("commit", "-q", "-am", "b");
  });

  it("runs Kopje suites for code and forwards vitest args", () => {
    assert.equal(run(undefined, "--shard", "1/4").pnpm, "run test --project kopje --project kopje-cli --shard 1/4");
    writeFileSync(join(work, "pnpm.exit"), "1");
    assert.equal(run().status, 1);
  });

  it("runs only the Node suite when CI decided the change is Kopje Markdown", () => {
    assert.equal(run({ KOPJE: "true", KOPJE_CODE: "false" }).pnpm, "run test --project kopje-cli");
  });

  it("clamps or skips shards when fewer test files exist than the shard count", () => {
    mkdirSync(join(repo, "packages/kopje/test"), { recursive: true });
    mkdirSync(join(repo, "packages/kopje/test-node"), { recursive: true });
    writeFileSync(join(repo, "packages/kopje/test/a.test.ts"), "1\n");
    writeFileSync(join(repo, "packages/kopje/test-node/b.test.ts"), "1\n");
    assert.equal(run(undefined, "--shard", "1/4").pnpm, "run test --project kopje --project kopje-cli --shard 1/2");
    assert.equal(run(undefined, "--shard", "2/4").pnpm, "run test --project kopje --project kopje-cli --shard 2/2");
    const skipped = run(undefined, "--shard", "3/4");
    assert.equal(skipped.status, 0);
    assert.equal(skipped.pnpm, "");
    assert.equal(run({ KOPJE: "true", KOPJE_CODE: "false" }, "--shard", "1/4").pnpm, "run test --project kopje-cli");
    assert.equal(run({ KOPJE: "true", KOPJE_CODE: "false" }, "--shard", "2/4").pnpm, "");
  });

  it("runs nothing when no suite reads the change", () => {
    git("reset", "-q", "--hard", "origin/main");
    writeFileSync(join(repo, "AGENTS.md"), "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "docs");
    const result = run();
    assert.equal(result.status, 0);
    assert.equal(result.pnpm, "");
    assert.match(result.stderr, /no suite reads/);
  });
});

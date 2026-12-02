// Offline checks of kopje-bench-range.sh's parsing and verdicts, with pnpm stubbed: in each checkout, run N at scale S
// prints line N of its bench-S.out, or fails when that line is `EXIT <code>`. Run: pnpm run test:scripts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const script = new URL("./kopje-bench-range.sh", import.meta.url).pathname;
const inputs = new URL("../packages/kopje/bench/migration-cpu/inputs.mjs", import.meta.url).pathname;
const GIT = [
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@example.com",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
];

/** @type {string} */
let work;

/**
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, ...args) {
  const result = spawnSync("git", ["-C", dir, ...GIT, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

// A checkout whose newest release tag carries 0001_a and whose HEAD adds 0002_b (unless `second` is false), with the
// input digest's script.
/**
 * @param {string} name
 * @param {boolean} [second]
 */
function checkout(name, second = true) {
  const dir = join(work, name);
  mkdirSync(join(dir, "packages/kopje/migrations"), { recursive: true });
  mkdirSync(join(dir, "packages/kopje/bench/migration-cpu"), { recursive: true });
  copyFileSync(inputs, join(dir, "packages/kopje/bench/migration-cpu/inputs.mjs"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "packages/kopje/migrations/0001_a.sql"), "SELECT 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "a");
  git(dir, "tag", "kopje-v0.1.0");
  if (second) {
    writeFileSync(join(dir, "packages/kopje/migrations/0002_b.sql"), "SELECT 2;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "b");
  }
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

before(() => {
  work = mkdtempSync(join(tmpdir(), "kopje-bench-range-test-"));
  const bin = join(work, "bin");
  mkdirSync(bin);
  // The stub answers in the checkout the script runs it in, counting its runs there at each scale.
  writeFileSync(
    join(bin, "pnpm"),
    [
      "#!/usr/bin/env bash",
      'runs="$PWD/bench-$KOPJE_BENCH_SCALE.runs"',
      'n=$(( $(cat "$runs") + 1 )); echo "$n" >"$runs"',
      'line=$(sed -n "${n}p" "$PWD/bench-$KOPJE_BENCH_SCALE.out")',
      'if [ "${line%% *}" = EXIT ]; then echo "bench crashed"; exit "${line#EXIT }"; fi',
      'echo "$line"',
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  checkout("head");
  checkout("base");
  checkout("old", false);
});

after(() => rmSync(work, { recursive: true, force: true }));

// The fields every bench line has, in the bench's order; a legacy line ends after them.
const BASE_FIELDS = (/** @type {number} */ ms) => ({
  migrations: ["0002_b"],
  scale: 1,
  seeded: { accounts: 1 },
  ms,
  budgetMs: 20000,
});
const LEGACY = (/** @type {number} */ ms) => JSON.stringify(BASE_FIELDS(ms));

/** @typedef {[path: string, phase: string, name: string, ms: number]} Step */
/**
 * @param {number} ms
 * @param {string} check
 * @param {number} retry
 * @param {Step[]} [steps]
 */
const CURRENT = (ms, check, retry, steps = [["normal", "apply", "0002_b", ms]]) =>
  JSON.stringify({
    ...BASE_FIELDS(ms),
    foreignKeyCheck: check,
    retryEstimateMs: retry,
    steps: steps.map(([path, phase, name, stepMs]) => ({ path, phase, name, ms: stepMs })),
    seed: { rowsWritten: 1234, databaseSize: 5678 },
  });

/** @typedef {string | string[]} Lines */
/**
 * Runs the script: head's lines at each scale (a bare value is scale 1's), base's at scale 1, or no base.
 * @param {{ head: Lines | Record<string, Lines>, base?: Lines, baseDir?: string, runs?: number, scales?: string }} options
 */
function run({ head, base, baseDir = "base", runs = 1, scales = "1" }) {
  const byScale = typeof head === "string" || Array.isArray(head) ? { 1: head } : head;
  for (const [scale, lines] of Object.entries(byScale)) {
    writeFileSync(join(work, "head", `bench-${scale}.out`), `${[lines].flat().join("\n")}\n`);
    writeFileSync(join(work, "head", `bench-${scale}.runs`), "0");
  }
  if (base !== undefined) {
    writeFileSync(join(work, baseDir, "bench-1.out"), `${[base].flat().join("\n")}\n`);
    writeFileSync(join(work, baseDir, "bench-1.runs"), "0");
  }
  const summary = join(work, "summary.md");
  writeFileSync(summary, "");
  const args = [script, join(work, "head"), ...(base === undefined ? [] : [join(work, baseDir)])];
  const result = spawnSync("bash", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(work, "bin")}:${process.env.PATH}`,
      RUNS: String(runs),
      SCALES: scales,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  return { status: result.status, out: result.stdout + result.stderr, summary: readFileSync(summary, "utf8") };
}

describe("kopje-bench-range.sh", () => {
  it("reads a legacy base line as a whole-Store check without a retry estimate, beside the head's fields", () => {
    const { status, out, summary } = run({ head: CURRENT(400, "skipped", 13500), base: LEGACY(13000) });
    assert.equal(status, 0, out);
    assert.match(summary, /\| head \| 1 \| 0002_b \| skipped \| 400 \| 400 \| 13500 \| 1234 \| 5678 \|/);
    assert.match(summary, /\| base \| 1 \| 0002_b \| store \| 13000 \| 13000 \| - \| - \| - \|/);
  });

  it("prints the head's input digest", () => {
    const { status, out, summary } = run({ head: CURRENT(400, "store", 400) });
    assert.equal(status, 0, out);
    const digest = spawnSync("node", [inputs], { cwd: join(work, "head"), encoding: "utf8" }).stdout.trim();
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.ok(summary.includes(`Input digest \`${digest}\`.`), summary);
  });

  it("fails when the head reports no foreign-key check or retry estimate", () => {
    const { status, out } = run({ head: LEGACY(400), base: LEGACY(13000) });
    assert.notEqual(status, 0);
    assert.match(out, /head-1-1 reported no foreignKeyCheck or retryEstimateMs/);
  });

  it("fails when the head reports no steps or seed", () => {
    const line = CURRENT(400, "store", 400).replace(/,"steps":.*$/, "}");
    const { status, out } = run({ head: line });
    assert.notEqual(status, 0);
    assert.match(out, /head-1-1 reported no steps or seed/);
  });

  it("fails when the head reports no time", () => {
    const { status, out } = run({ head: "no measurement", base: LEGACY(13000) });
    assert.notEqual(status, 0);
    assert.match(out, /head-1-1 reported no time/);
  });

  for (const failing of ["head", "base"]) {
    it(`fails, showing its output, when a ${failing} run fails`, () => {
      const ok = CURRENT(400, "skipped", 13500);
      const { status, out } = run({
        head: failing === "head" ? "EXIT 3" : ok,
        base: failing === "base" ? "EXIT 3" : ok,
      });
      assert.notEqual(status, 0);
      assert.match(out, new RegExp(`::error::${failing}-1-1 failed`));
      assert.match(out, /bench crashed/);
    });
  }

  it("warns, without failing, when the head's upgrade is past the budget", () => {
    const over = run({ head: CURRENT(20001, "store", 400), base: CURRENT(13000, "store", 13000) });
    assert.equal(over.status, 0, over.out);
    assert.match(over.out, /::warning::the release-range upgrade's median 20001 ms is past the 20000 ms budget/);
    const at = run({ head: CURRENT(20000, "store", 400), base: CURRENT(13000, "store", 13000) });
    assert.equal(at.status, 0, at.out);
    assert.doesNotMatch(at.out, /past the 20000 ms budget/);
  });

  it("warns, without failing, about a step whose median at scale 1 is above 30,000 ms", () => {
    /** @type {(ms: number) => Step[]} */
    const steps = (ms) => [
      ["normal", "apply", "0002_b", ms],
      ["marker", "verify", "follows", 30000],
    ];
    const head = {
      1: [30001, 29000, 31000].map((ms) => CURRENT(400, "store", 400, steps(ms))),
      // A step's time at another scale is not read.
      0.1: [0, 1, 2].map(() => CURRENT(40, "store", 40, [["marker", "verify", "accounts", 40000]])),
    };
    const { status, out } = run({ head, runs: 3, scales: "1 0.1" });
    assert.equal(status, 0, out);
    assert.match(out, /::warning::normal apply 0002_b took 30001 ms \(median\) at scale 1, above 30000 ms/);
    assert.equal((out.match(/ms \(median\) at scale 1, above/g) ?? []).length, 1, out);
  });

  it("takes the medians of three varying runs, and lists each foreign-key check once", () => {
    const head = [CURRENT(500, "skipped", 14000), CURRENT(300, "skipped", 12000), CURRENT(900, "store", 13000)];
    const base = [LEGACY(13500), LEGACY(12500), LEGACY(16000)];
    const { status, out, summary } = run({ head, base, runs: 3 });
    assert.equal(status, 0, out);
    assert.match(summary, /\| head \| 1 \| 0002_b \| skipped store \| 500 300 900 \| 500 \| 13000 \| 1234 \| 5678 \|/);
    assert.match(summary, /\| base \| 1 \| 0002_b \| store \| 13500 12500 16000 \| 13500 \| - \| - \| - \|/);
  });

  it("warns, without failing, when the head's retry estimate is past the budget", () => {
    const { status, out, summary } = run({
      head: CURRENT(400, "skipped", 20500),
      base: CURRENT(13000, "store", 13000),
    });
    assert.equal(status, 0, out);
    assert.match(out, /::warning::the head's retry estimate 20500 ms is past the 20000 ms budget/);
    assert.match(summary, /\| base \| 1 \| 0002_b \| store \| 13000 \| 13000 \| 13000 \| - \| - \|/);
  });

  it("warns, without failing, when the head's median is more than 1.10 times the base's", () => {
    const warned = run({ head: CURRENT(1110, "store", 1110), base: CURRENT(1000, "store", 1000) });
    assert.equal(warned.status, 0, warned.out);
    assert.match(warned.summary, /Head\/base ratio of the scale-1 medians: 1\.11/);
    assert.match(warned.out, /::warning::the head's scale-1 median is 1\.11 times the base's/);
    const quiet = run({ head: CURRENT(1100, "store", 1100), base: CURRENT(1000, "store", 1000) });
    assert.equal(quiet.status, 0, quiet.out);
    assert.match(quiet.summary, /Head\/base ratio of the scale-1 medians: 1\.10/);
    assert.doesNotMatch(quiet.out, /::warning::the head's scale-1 median/);
  });

  it("gives no head/base ratio for a head-only run or a base without the range's first file", () => {
    const alone = run({ head: CURRENT(2000, "store", 2000) });
    assert.equal(alone.status, 0, alone.out);
    assert.doesNotMatch(alone.summary + alone.out, /ratio of the scale-1 medians|times the base's/);
    const old = run({ head: CURRENT(2000, "store", 2000), base: CURRENT(1000, "store", 1000), baseDir: "old" });
    assert.equal(old.status, 0, old.out);
    assert.match(old.out, /base has no 0002_b: measuring the head only/);
    assert.doesNotMatch(old.summary + old.out, /ratio of the scale-1 medians|times the base's|\| base \|/);
  });

  it("lists the head's five largest steps at each scale by median", () => {
    /** @type {(scale: number) => Step[]} */
    const steps = (scale) => [
      ["normal", "bookmark", "bookmark", scale],
      ["normal", "apply", "0002_b", 60 * scale],
      ["normal", "verify", "accounts", 50 * scale],
      ["normal", "verify", "follows", 40 * scale],
      ["marker", "verify", "accounts", 30 * scale],
      ["marker", "verify", "follows", 20 * scale],
    ];
    const { status, out, summary } = run({
      head: { 1: CURRENT(400, "store", 400, steps(10)), 0.1: CURRENT(40, "store", 40, steps(1)) },
      scales: "1 0.1",
    });
    assert.equal(status, 0, out);
    for (const [scale, factor] of /** @type {const} */ ([
      ["1", 10],
      ["0.1", 1],
    ])) {
      const section = (summary.split(`#### Largest steps at scale ${scale}\n`)[1]?.split("####")[0] ?? "")
        .split("\n")
        .filter((line) => line.startsWith("| ") && !line.startsWith("| Path "))
        .join("\n");
      assert.deepEqual(
        section.split("\n").map((line) => line.split(" | ").slice(1, 3).join(" ")),
        ["apply 0002_b", "verify accounts", "verify follows", "verify accounts", "verify follows"],
        section,
      );
      assert.match(section, new RegExp(`^\\| normal \\| apply \\| 0002_b \\| ${60 * factor} \\| ${60 * factor} \\|`));
    }
  });

  it("classes each step's growth from scale 0.1 to 1, its runs paired by path, phase and name", () => {
    /** @type {(runs: Record<string, number>) => Step[]} */
    const steps = (runs) => Object.entries(runs).map(([name, ms]) => ["normal", "verify", name, ms]);
    // Per step, three runs at 0.1 and three at 1.
    /** @type {Record<string, [number[], number[]]>} */
    const fixture = {
      coarse: [
        [49, 60, 60],
        [4000, 4000, 4000],
      ],
      clear: [
        [100, 101, 102],
        [4200, 4300, 4400],
      ],
      unsure: [
        [95, 100, 110],
        [3900, 4100, 4300],
      ],
      flat: [
        [100, 100, 100],
        [1000, 1000, 1000],
      ],
    };
    const lines = (/** @type {0 | 1} */ at) =>
      [0, 1, 2].map((i) => {
        /** @type {Record<string, number>} */
        const runs = Object.fromEntries(Object.entries(fixture).map(([name, values]) => [name, values[at][i] ?? 0]));
        if (at === 1) {
          runs.later = 500;
        }
        return CURRENT(400, "store", 400, steps(runs));
      });
    const { status, out, summary } = run({ head: { 1: lines(1), 0.1: lines(0) }, runs: 3, scales: "1 0.1" });
    assert.equal(status, 0, out);
    const growth = summary.split("#### Growth from scale 0.1 to 1\n")[1] ?? "";
    assert.match(
      growth,
      /\| verify \| coarse \| 49 60 60 \| 4000 4000 4000 \| 4000 \| 66\.7 \| 66\.7 \| insufficient timing resolution \|/,
    );
    assert.match(
      growth,
      /\| verify \| clear \| 100 101 102 \| 4200 4300 4400 \| 4300 \| 42\.6 \| 41\.2 \| clear exceedance \|/,
    );
    assert.match(
      growth,
      /\| verify \| unsure \| 95 100 110 \| 3900 4100 4300 \| 4100 \| 41\.0 \| 35\.5 \| inconclusive \|/,
    );
    assert.match(growth, /\| verify \| flat \| 100 100 100 \| 1000 1000 1000 \| 1000 \| 10\.0 \| 10\.0 \| within \|/);
    assert.match(growth, /\| verify \| later \| - \| 500 500 500 \| 500 \| - \| - \| unpaired \|/);
    assert.match(
      out,
      /::warning::normal verify clear grew 42\.6 times \(median\) from scale 0\.1 to 1: clear exceedance/,
    );
    assert.match(out, /::warning::normal verify unsure grew 41\.0 times \(median\) from scale 0\.1 to 1: inconclusive/);
    assert.doesNotMatch(out, /::warning::normal verify (coarse|flat|later)/);
  });

  it("keeps each step's path, phase and name whole, spaces, quotes and bars included", () => {
    /** @type {(ms: number) => Step[]} */
    const steps = (ms) => [
      ["normal", "verify", "two words", ms],
      ["normal", "verify", "two names", 2 * ms],
      ["marker", "verify", 'with"quote', 3 * ms],
      ["marker", "verify", "a|b", 4 * ms],
    ];
    const { status, out, summary } = run({
      head: { 1: CURRENT(400, "store", 400, steps(1000)), 0.1: CURRENT(40, "store", 40, steps(100)) },
      scales: "1 0.1",
    });
    assert.equal(status, 0, out);
    const growth = (summary.split("#### Growth from scale 0.1 to 1\n")[1] ?? "")
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| Path "));
    assert.deepEqual(growth, [
      "| normal | verify | two words | 100 | 1000 | 1000 | 10.0 | 10.0 | within |",
      "| normal | verify | two names | 200 | 2000 | 2000 | 10.0 | 10.0 | within |",
      '| marker | verify | with\\"quote | 300 | 3000 | 3000 | 10.0 | 10.0 | within |',
      "| marker | verify | a\\|b | 400 | 4000 | 4000 | 10.0 | 10.0 | within |",
    ]);
  });

  it("reads the budget at scale 1 however SCALES spells it, and refuses a list without 1 or with a bad scale", () => {
    const over = CURRENT(40001, "store", 40001).replace('"budgetMs":20000', '"budgetMs":40000');
    const spelled = run({ head: { 1: over, 0.1: CURRENT(40, "store", 40) }, scales: "1.0 0.10" });
    assert.equal(spelled.status, 0, spelled.out);
    assert.match(spelled.out, /::warning::the release-range upgrade's median 40001 ms is past the 40000 ms budget/);
    for (const scales of ["1x", "0", "-1", "1 1.0", "", " ", "0.1", "1.000000001 0.1"]) {
      const refused = run({ head: { 1: over, 0.1: CURRENT(40, "store", 40) }, scales });
      assert.notEqual(refused.status, 0, scales);
      assert.match(refused.out, /::error::SCALES holds/, scales);
      // Refused before any run.
      assert.equal(readFileSync(join(work, "head", "bench-1.runs"), "utf8"), "0", scales);
    }
  });

  it("reads a line among terminal escapes", () => {
    const { status, out, summary } = run({
      head: `\u001b[32m${CURRENT(400, "store", 400)}\u001b[0m`,
      base: `${LEGACY(13000)}\u001b[0m`,
    });
    assert.equal(status, 0, out);
    assert.match(summary, /\| head \| 1 \| 0002_b \| store \| 400 \| 400 \| 400 \| 1234 \| 5678 \|/);
    assert.match(summary, /\| base \| 1 \| 0002_b \| store \| 13000 \| 13000 \| - \| - \| - \|/);
  });

  it("reads a step name whole when a character's bytes straddle a 64 KiB read", () => {
    const at = (/** @type {number} */ pad) =>
      CURRENT(400, "store", 400, [["normal", "verify", `${"x".repeat(pad)}café`, 400]]);
    // The pad that puts the first byte of é last in the first 65,536 bytes of the line.
    const base = at(0);
    const pad = 65_535 - Buffer.byteLength(base.slice(0, base.indexOf("é")));
    const line = at(pad);
    assert.equal(Buffer.from(line).subarray(65_535, 65_537).toString(), "é");
    const { status, out, summary } = run({ head: line });
    assert.equal(status, 0, out);
    assert.ok(summary.includes(`| normal | verify | ${"x".repeat(pad)}café | 400 | 400 |`), "café whole");
  });

  it("gives no growth table without both scales", () => {
    const { status, out, summary } = run({ head: CURRENT(400, "store", 400) });
    assert.equal(status, 0, out);
    assert.doesNotMatch(summary, /Growth from scale/);
  });
});

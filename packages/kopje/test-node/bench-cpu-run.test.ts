import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { shipped, type Shipped } from "../bench/migration-cpu/cloud.mjs";
import type { TraceRow } from "../bench/migration-cpu/evaluate.mjs";
import { dirtyInputs } from "../bench/migration-cpu/git.mjs";
import { inputDigest } from "../bench/migration-cpu/inputs.mjs";
import {
  approvedWrites,
  configsOf,
  Crash,
  type Ctx,
  locked,
  main,
  makeContext,
  markerEnded,
  measure,
  normalEnded,
  pollChain,
  promote,
  rangeEstimate,
  requireLedger,
  seed,
  status,
  verify,
} from "../bench/migration-cpu/run.mjs";
import {
  chargeSpend,
  MONTH_LIMIT_ROWS,
  monotonicNow,
  noteChild,
  releaseLock,
  takeLock,
  unlock,
} from "../bench/migration-cpu/state.mjs";
import { Q8_SQL } from "../bench/migration-cpu/synthetic.js";
import promoteStates from "../test/fixtures/bench-cpu-promote-states.json" with { type: "json" };
import { type Entry, FakeCloud, type FakeState, fixtureRepo } from "./bench-cpu-fake.js";

// The release screen's driver (bench/migration-cpu/run.mjs) against a fake of its Workers (test-node/bench-cpu-fake.ts)
// and a fixture repository with release tags: the chain's poll and the marker path's barrier (C5), `verify` (C7), the
// ledger a measure starts from (C8), the restore after every measure (C9), the deployed cap (C15), the record's verdict
// (C17), the journal and the lock (C18, A3), the promote and its recovery on the kernel's own states (C19, A1), and the
// spending rule (A6). No test reaches the network: every Cloudflare operation goes through the fake.

const RUN_MJS = fileURLToPath(new URL("../bench/migration-cpu/run.mjs", import.meta.url));
const TABLES = { p: { rows: 10, indexes: 1 }, c1: { rows: 5, indexes: 1 }, empty_t: { rows: 0, indexes: 0 } };
const REFERENCING = ["c1"];
const EARLY = "the Store was read before the chain's end was witnessed: the read may have taken an alarm's CPU";

let base: string;
let repo: string;
let fixture: ReturnType<typeof fixtureRepo>;
let ship: Shipped;
let head: Entry[];
let previous: Entry[];

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "kopje-bench-cpu-run-"));
  repo = join(base, "repo");
  fixture = fixtureRepo(repo);
  // Tagged once measured: a promote's tag; its inputs are main's head's.
  ship = await shipped();
  head = fixture.catalog("HEAD");
  previous = fixture.catalog("kopje-v0.2.0");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

// A call's cap on the fake clock: it passes only when nothing else answered first (a macrotask later), and then moves
// the clock by its length.
const fakeTimer = (cloud: FakeCloud) => (ms: number, signal: AbortSignal) =>
  new Promise((done, fail) =>
    setImmediate(() => {
      if (signal.aborted) {
        fail(new Error("aborted"));
        return;
      }
      cloud.clock += ms;
      done(undefined);
    }),
  );

type World = { cloud: FakeCloud; ctx: Ctx; logs: string[]; root: string };

let roots = 0;
function world(over: Partial<Ctx> = {}, root = join(base, `state-${(roots += 1)}`)): World {
  const cloud = new FakeCloud(head, REFERENCING, TABLES);
  const logs: string[] = [];
  const ctx = makeContext({ repo, root, target: null, cloud, ship, log: (line) => logs.push(line), mainRef: "main" });
  let ids = 0;
  Object.assign(ctx, {
    now: cloud.now,
    clock: cloud.now,
    timer: fakeTimer(cloud),
    sleep: (ms: number) => {
      cloud.clock += ms;
      return Promise.resolve();
    },
    random: () => (ids += 1).toString(16).padStart(32, "0"),
    pid: 1_000 + roots,
    isAlive: () => false,
    ...over,
  });
  return { cloud, ctx, logs, root };
}

// The same state directory and Store, a new process.
function next(w: World, over: Partial<Ctx> = {}): World {
  const ctx = { ...w.ctx, pid: w.ctx.pid + 1, crash: undefined, ...over } as Ctx;
  delete (ctx as { crash?: unknown }).crash;
  // A killed command leaves its lock: the owner runs unlock before the next one (a live holder's stays).
  try {
    unlock(ctx.root, ctx.isAlive);
  } catch (error) {
    if (!String(error).includes("still runs")) {
      throw error;
    }
  }
  return { ...w, ctx };
}

// The first seed is exempt but recorded (A6): the measures that follow run in the next month, under the limit.
const MONTH_MS = 32 * 86_400_000;

async function seeded(w: World = world()) {
  await locked(w.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }));
  w.cloud.clock += MONTH_MS;
  w.cloud.calls.length = 0;
  w.cloud.deploys.length = 0;
  return w;
}

// The command line's dependencies over a world's state directory, fake cloud and clock.
const cliDeps = (w: World) => ({
  repo,
  root: w.root,
  mainRef: "main",
  ship,
  log: () => {},
  cloud: () => w.cloud,
  context: {
    now: w.ctx.now,
    clock: w.ctx.clock,
    timer: w.ctx.timer,
    sleep: w.ctx.sleep,
    random: w.ctx.random,
    isAlive: () => false,
  },
});

// A new process on the same state directory that only takes the lock, recovering whatever is pending.
const recoverAfterCrash = (w: World) => locked(next(w).ctx, () => Promise.resolve(null));

const crashAt = (point: string) => (at: string) => {
  if (at === point) {
    throw new Crash(at);
  }
};

const journalOf = (w: World) =>
  existsSync(join(w.root, "journal.json"))
    ? (JSON.parse(readFileSync(join(w.root, "journal.json"), "utf8")) as Record<string, unknown>)
    : null;

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("a measure", () => {
  it("runs both paths after the previous migration-bearing tag, restores, and records a pass", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record).toMatchObject({
      verdict: "pass",
      // v0.2.1 adds no migration: the range starts after v0.2.0, and the record names it (C8).
      previousTag: "kopje-v0.2.0",
      range: ["0003_d", "0004_e"],
      cpu_ms: 60_000,
      S: 750,
      foreignKeyCheck: "store",
    });
    const methods = w.cloud.methods();
    expect(methods.filter((m) => m === "start")).toHaveLength(2);
    // The restore, the Store read back, fenced again and its proof read.
    expect(methods.slice(-4)).toEqual(["restore", "probe", "fence", "probe"]);
    expect(journalOf(w)).toBeNull();
    expect(w.cloud.store("kept").state.ledger).toEqual(previous);
  });

  describe("the ledger it starts from (C8)", () => {
    it("refuses one checksum differing", async () => {
      const w = await seeded();
      w.cloud.store("kept").state.ledger[1] = { name: previous[1]!.name, checksum: "0".repeat(64) };
      expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
        /matches no tag.*stop for the owner/,
      );
      expect(w.cloud.methods()).not.toContain("bookmark");
    });

    it("names the promote a Store behind by a tag needs", async () => {
      const w = await seeded();
      w.cloud.store("kept").state.ledger = fixture.catalog("kopje-v0.1.0");
      expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
        /at kopje-v0\.1\.0, not kopje-v0\.2\.0: promote kopje-v0\.2\.0 first/,
      );
    });

    it("names the migration-bearing tag among tags of one catalog", () => {
      const tags = [
        { tag: "kopje-v0.2.1", catalog: previous },
        { tag: "kopje-v0.2.0", catalog: previous },
        { tag: "kopje-v0.1.0", catalog: fixture.catalog("kopje-v0.1.0") },
      ];
      expect(() => requireLedger(tags[2]!.catalog, { tag: "kopje-v0.2.0", catalog: previous }, tags)).toThrow(
        /promote kopje-v0\.2\.0 first/,
      );
    });
  });

  describe("restores the bookmark journaled before arming, whatever ends it (C9)", () => {
    const orderOf = (w: World) => {
      const calls = w.cloud.calls;
      const bookmark = calls.findIndex((c) => c.method === "bookmark");
      const start = calls.findIndex((c) => c.method === "start");
      const restore = calls.findIndex((c) => c.method === "restore");
      return { bookmark, start, restore, restored: calls[restore]?.args[1] };
    };

    const outcomes: Record<string, (w: World) => void> = {
      pass: () => {},
      failed: (w) => {
        w.cloud.store("kept").onStep = (_path, i) => (i.phase === "apply" ? { row: { cpuTime: 751 } } : undefined);
      },
      incomplete: (w) => {
        w.cloud.store("kept").onStep = (_path, i) => (i.phase === "apply" ? { drop: true } : undefined);
      },
      deadline: (w) => {
        w.cloud.store("kept").onStep = (_path, i) => (i.phase === "apply" ? { stop: true } : undefined);
      },
      sigterm: (w) => {
        w.cloud.beforeCall = (_store, method) => {
          if (method === "state") {
            w.ctx.signal.aborted = true;
          }
        };
      },
    };
    for (const [name, arrange] of Object.entries(outcomes)) {
      it(`after ${name}`, async () => {
        const w = await seeded();
        arrange(w);
        const ended = await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })));
        const order = orderOf(w);
        expect(order.bookmark).toBeGreaterThan(-1);
        expect(order.bookmark).toBeLessThan(order.start);
        expect(order.start).toBeLessThan(order.restore);
        expect(order.restored).toBe("bookmark-1");
        expect(journalOf(w)).toBeNull();
        expect(w.cloud.store("kept").state.ledger).toEqual(previous);
        expect(ended).toBe(name === "sigterm" ? "interrupted" : "resolved");
      });
    }

    it("records the verdicts it reached", async () => {
      const verdicts: Record<string, string> = {};
      for (const name of ["failed", "incomplete", "deadline"]) {
        const w = await seeded();
        outcomes[name]!(w);
        const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
        verdicts[name] = `${record.verdict}/${record.paths.normal?.verdict}/${String(record.markerSkipped)}`;
      }
      expect(verdicts).toEqual({
        failed: "failed/failed/the normal path did not pass",
        incomplete: "incomplete/incomplete/the normal path did not pass",
        deadline: "failed/failed/the normal path's last step was not witnessed",
      });
    });

    it("restores a measure cut after its bookmark before the next command does anything", async () => {
      const w = await seeded();
      await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
      expect(journalOf(w)).toMatchObject({ op: "measure", phase: "armed-normal", bookmark: "bookmark-1" });
      expect(w.cloud.store("kept").state.latch).not.toBeNull();
      w.cloud.calls.length = 0;
      w.cloud.deploys.length = 0;
      const after = next(w);
      const record = await locked(after.ctx, (c) => measure(c, { ref: "HEAD" }));
      // Fenced first, then restored, before anything else.
      expect(w.cloud.calls.slice(0, 2)).toMatchObject([
        { method: "fence" },
        { method: "restore", args: [expect.any(String), "bookmark-1"] },
      ]);
      expect(w.cloud.deploys).toHaveLength(1);
      expect(record.verdict).toBe("pass");
    });

    it("leaves the journal pending when the restore brings back another seed, and refuses until it verifies", async () => {
      const w = await seeded();
      w.cloud.store("kept").restoreChanges = (state) => {
        state.seed = { ...state.seed!, id: "another" };
      };
      expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
        /seed identity changed; the journal stays pending/,
      );
      expect(journalOf(w)).toMatchObject({ op: "measure", bookmark: "bookmark-1" });
      expect(await rejection(locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
        /the journal stays pending/,
      );
      expect(w.cloud.deploys).toHaveLength(1);
    });

    it("expects the restore call to be refused", async () => {
      const w = await seeded();
      w.cloud.store("kept").restoreAnswers = true;
      expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/the restore was answered/);
      expect(journalOf(w)).not.toBeNull();
    });
  });

  describe("the chain's poll and the marker path's barrier (C5)", () => {
    it("returns only once the ledger is full and neither marker nor alarm is left", async () => {
      const target = head;
      const states = [
        {
          ledgerCount: 3,
          last: previous.at(-1),
          marker: null,
          hold: null,
          alarm: 5,
          latch: null,
          n: 0,
          rejected: null,
        },
        { ledgerCount: 4, last: head[3], marker: "{}", hold: null, alarm: 5, latch: null, n: 2, rejected: null },
        { ledgerCount: 5, last: head[4], marker: null, hold: null, alarm: null, latch: null, n: 3, rejected: null },
      ];
      const w = world();
      let polled = 0;
      w.ctx.cloud = { ...w.cloud, call: () => Promise.resolve(states[polled++]) } as unknown as FakeCloud;
      const result = await pollChain(w.ctx, "kept", "r", normalEnded(target), 60_000);
      expect(polled).toBe(3);
      expect(result.reason).toBe("ended");
      // The last row alone is not the target's ledger: a count short of it has not ended.
      expect(normalEnded(target)({ ...states[2], ledgerCount: 4 } as never)).toBe(false);
      expect(markerEnded(states[0] as never)).toBe(false);
      expect(markerEnded(states[2] as never)).toBe(true);
    });

    it("never arms the marker path when the normal path's last trace is missing, and restores", async () => {
      const w = await seeded();
      w.cloud.store("kept").onStep = (path, invocation) =>
        path === "normal" && invocation.done ? { drop: true } : undefined;
      const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      // With no witness of its end, the Store was read on a stall: failed, whatever else is missing.
      expect(record.verdict).toBe("failed");
      expect(w.cloud.calls.filter((c) => c.method === "start").map((c) => c.args[2])).toEqual(["normal"]);
      expect(w.cloud.methods()).toContain("restore");
    });

    it("arms the marker path only after a read of the traces holds the normal path's last", async () => {
      const w = await seeded();
      await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      const markerStart = w.cloud.calls.findIndex((c) => c.method === "start" && c.args[2] === "marker");
      const normalTraces = 4;
      const read = w.cloud.eventsCalls.find((e) => e.rows >= normalTraces);
      expect(read).toBeDefined();
      expect(read!.at).toBeLessThanOrEqual(markerStart);
    });
  });

  describe("the record's verdict (C17)", () => {
    it("fails when the normal path passes and the marker path fails, and verify refuses it", async () => {
      const w = await seeded();
      w.cloud.store("kept").onStep = (path) => (path === "marker" ? { row: { cpuTime: 751 } } : undefined);
      const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      expect(record.paths.normal?.verdict).toBe("pass");
      expect(record.paths.marker?.verdict).toBe("failed");
      expect(record.verdict).toBe("failed");
      expect(verify(w.ctx, { ref: "HEAD", digest: record.digest })).toMatchObject({ ok: false });
    });

    it("fails a trace without CPU time, which only the local self-check's stand-in may carry", async () => {
      const noCpu = (_path: string) => ({ row: { cpuTime: null } });
      const cloudRun = await seeded();
      cloudRun.cloud.store("kept").onStep = noCpu;
      const failed = await locked(cloudRun.ctx, (c) => measure(c, { ref: "HEAD" }));
      expect(failed.paths.normal?.failed).toContainEqual(expect.stringMatching(/: no numeric cpuTime$/));
      expect(failed.verdict).toBe("failed");
      const local = await seeded(world({ ship: { ...ship, local: true } }));
      local.cloud.store("kept").onStep = noCpu;
      const passed = await locked(local.ctx, (c) => measure(c, { ref: "HEAD" }));
      expect(passed.paths.marker?.verdict).toBe("pass");
      expect(passed.verdict).toBe("pass");
    });
  });

  it("refuses a range that names an empty table before arming, unless accepted (C10)", async () => {
    const w = await seeded();
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toBe("resolved");
    // 0004_e names empty_t only in a comment; a file naming it is refused.
    const named = await seeded();
    expect(
      await rejection(locked(named.ctx, (c) => measure(c, { ref: "HEAD", synthetic: "UPDATE empty_t SET k = 1;" }))),
    ).toMatch(/the range names empty_t, empty on the kept Store/);
    expect(named.cloud.methods()).not.toContain("bookmark");
    const accepted = await seeded();
    const record = await locked(accepted.ctx, (c) =>
      measure(c, { ref: "HEAD", synthetic: "UPDATE empty_t SET k = 1;", acceptEmpty: ["empty_t"] }),
    );
    expect(record.acceptedEmpty).toEqual(["empty_t"]);
  });
});

describe("the deployed cap (C15)", () => {
  it("is the package's limits.cpu_ms in every config a command deploys", async () => {
    const shippedCap = (await shipped(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)))).cpuMs;
    expect(shippedCap).toBe(60_000);
    const w = world();
    await locked(w.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }));
    w.cloud.clock += MONTH_MS;
    await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(w.cloud.deploys.length).toBe(2);
    for (const configs of [...w.cloud.deploys, configsOf(w.ctx, { synthetic: "SELECT 1;" })]) {
      expect(configs.harness["limits"]).toEqual({ cpu_ms: shippedCap });
      expect(configs.tail["limits"]).toEqual({ cpu_ms: shippedCap });
    }
    // Deployed configs carry no local or qualification switch.
    for (const configs of w.cloud.deploys) {
      expect(Object.keys(configs.harness["vars"] as object).toSorted()).toEqual(["BENCH_BUILD", "BENCH_OWNER"]);
      expect(configs.harness["tail_consumers"]).toEqual([{ service: "kopje-bench-cpu-tail" }]);
      expect(configs.harness).not.toHaveProperty("services");
      expect(configs.tail["vars"]).not.toHaveProperty("LOCAL_TRACES");
    }
    // The real cloud writes where the Workers answer on a deploy; the fake was the only one used.
    expect(existsSync(join(w.root, "workers.json"))).toBe(false);
  });
});

describe("verify (C7)", () => {
  let v: { w: World; digest: string; a: string; git: (...args: string[]) => string };
  const vrepo = () => join(base, "verify-repo");

  beforeAll(async () => {
    const own = fixtureRepo(vrepo());
    const w = world();
    w.ctx.repo = vrepo();
    await seeded(w);
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).toBe("pass");
    v = { w, digest: record.digest, a: own.git("rev-parse", "HEAD"), git: own.git };
  });

  const vgit = (...args: string[]) => v.git(...args);
  // A commit on A with one file changed, made without moving the checkout.
  const commitOnA = (path: string) => {
    vgit("checkout", "-q", "--detach", v.a);
    writeFileSync(join(vrepo(), path), `${readFileSync(join(vrepo(), path), "utf8")}x`);
    vgit("add", path);
    vgit("commit", "-q", "-m", `change ${path}`);
    const sha = vgit("rev-parse", "HEAD");
    vgit("checkout", "-q", "main");
    return sha;
  };

  it("passes A and a commit on it that changes no input", () => {
    expect(verify(v.w.ctx, { ref: v.a, digest: v.digest })).toMatchObject({ ok: true, previousTag: "kopje-v0.2.0" });
    expect(verify(v.w.ctx, { ref: commitOnA("packages/kopje/docs/upgrade.md"), digest: v.digest }).ok).toBe(true);
  });

  for (const path of [
    "packages/kopje/migrations/0003_d.sql",
    "packages/kopje/src/store.ts",
    "packages/kopje/src/worker.ts",
    "deploy/wrangler.jsonc",
    "packages/kopje/wrangler.jsonc",
    "pnpm-lock.yaml",
    "packages/kopje/package.json",
    "packages/kopje/bench/migration-cpu/run.mjs",
  ]) {
    it(`refuses one byte changed in ${path}, naming it`, () => {
      const result = verify(v.w.ctx, { ref: commitOnA(path), digest: v.digest });
      expect(result).toMatchObject({ ok: false });
      expect(result.ok ? "" : result.why).toContain(path);
    });
  }

  it("passes a rebase with identical inputs", () => {
    const rebased = vgit("commit-tree", `${v.a}^{tree}`, "-p", "kopje-v0.1.0", "-m", "rebased");
    expect(verify(v.w.ctx, { ref: rebased, digest: v.digest }).ok).toBe(true);
  });

  it("refuses inputs with no record", () => {
    const other = commitOnA("pnpm-lock.yaml");
    const digest = inputDigest(vrepo(), other);
    expect(verify(v.w.ctx, { ref: other, digest })).toEqual({ ok: false, why: `no record of a measure of ${digest}` });
  });

  describe("with the record or the state changed", () => {
    let saved: string;
    let savedBaseline: string;
    const file = () => join(v.w.root, "results", `${v.digest}.json`);
    beforeEach(() => {
      saved = readFileSync(file(), "utf8");
      savedBaseline = readFileSync(join(v.w.root, "baseline.json"), "utf8");
      return () => {
        writeFileSync(file(), saved);
        writeFileSync(join(v.w.root, "baseline.json"), savedBaseline);
        rmSync(join(v.w.root, "journal.json"), { force: true });
      };
    });
    type Saved = { verdict: string; previousTag: string; paths: { marker: { verdict: string } } };
    const edit = (change: (record: Saved) => void) => {
      const record = JSON.parse(saved) as Saved;
      change(record);
      writeFileSync(file(), JSON.stringify(record));
    };
    const why = () => {
      const result = verify(v.w.ctx, { ref: v.a, digest: v.digest });
      return result.ok ? "passed" : result.why;
    };

    it("refuses a failed record", () => {
      edit((r) => (r.verdict = "failed"));
      expect(why()).toMatch(/did not pass both paths/);
    });
    it("refuses a record whose marker path did not pass", () => {
      edit((r) => (r.paths.marker.verdict = "incomplete"));
      expect(why()).toMatch(/did not pass both paths/);
    });
    it("refuses a record measured after another tag", () => {
      edit((r) => (r.previousTag = "kopje-v0.1.0"));
      expect(why()).toMatch(/measured after kopje-v0\.1\.0/);
    });
    it("refuses a record of another baseline (a reseed since)", () => {
      const baseline = JSON.parse(savedBaseline) as { seed: { id: string } };
      baseline.seed.id = "reseeded";
      writeFileSync(join(v.w.root, "baseline.json"), JSON.stringify(baseline));
      expect(why()).toMatch(/another baseline/);
    });
    it("refuses while a journal is pending", () => {
      writeFileSync(join(v.w.root, "journal.json"), JSON.stringify({ op: "measure" }));
      expect(why()).toMatch(/a journal is pending/);
    });

    it("stops the checklist's block before its tag", () => {
      const runner = join(base, "verify-runner.mjs");
      writeFileSync(
        runner,
        `import { main } from ${JSON.stringify(RUN_MJS)};\n` +
          `const [repo, root, ref, digest] = process.argv.slice(2);\n` +
          `const ship = { date: "2026-10-11", flags: [], rules: [], cpuMs: 60000 };\n` +
          `main(["verify", "--ref", ref, "--digest", digest], { repo, root, mainRef: "main", ship, log: () => {} })\n` +
          `  .then(() => process.exit(0), (e) => { console.error(String(e)); process.exit(1); });\n`,
      );
      // D5's block: verify, then tag the same commit, stopping on the first failure.
      const block = (tag: string) =>
        spawnSync(
          "bash",
          [
            "-c",
            `set -e; node "$0" "$1" "$2" "$3" "$4"; git -c tag.gpgsign=false -C "$1" tag ${tag} "$3"`,
            runner,
            vrepo(),
            v.w.root,
            v.a,
            v.digest,
          ],
          { encoding: "utf8", env: { ...process.env, GIT_EDITOR: "false" } },
        );
      expect(block("kopje-v9.0.0").status).toBe(0);
      expect(vgit("tag", "--list", "kopje-v9.0.0")).toBe("kopje-v9.0.0");
      vgit("tag", "-d", "kopje-v9.0.0");
      edit((r) => (r.verdict = "failed"));
      expect(block("kopje-v9.0.1").status).not.toBe(0);
      expect(vgit("tag", "--list", "kopje-v9.0.1")).toBe("");
    });
  });
});

describe("the journal and the lock (C18, A3)", () => {
  it("refuses a command while the lock's process is alive", async () => {
    const w = await seeded();
    writeFileSync(join(w.root, "lock"), JSON.stringify({ pid: 4242 }));
    const alive = next(w, { isAlive: (pid: number) => pid === 4242 });
    expect(await rejection(locked(alive.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /another command holds the lock \(pid 4242/,
    );
    expect(w.cloud.calls).toEqual([]);
  });

  it("refuses a command while the journal's process is alive", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("bookmarked") }, (c) => measure(c, { ref: "HEAD" })));
    rmSync(join(w.root, "lock"));
    const alive = next(w, { isAlive: (pid: number) => pid === w.ctx.pid });
    w.cloud.calls.length = 0;
    expect(await rejection(locked(alive.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/still runs/);
    expect(w.cloud.calls).toEqual([]);
  });

  it("closes a measure cut before its bookmark without a restore", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (method === "bookmark") {
        throw new Crash("before the bookmark");
      }
    };
    await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })));
    expect(journalOf(w)).toMatchObject({ phase: "started" });
    w.cloud.beforeCall = null;
    w.cloud.calls.length = 0;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
    expect(w.cloud.methods()).toEqual(["fence"]);
  });

  it("resumes a seed from the Store's progress index under the journaled plan", async () => {
    const w = world();
    await rejection(
      locked({ ...w.ctx, crash: crashAt("seeded-0") }, (c) =>
        seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }),
      ),
    );
    expect(journalOf(w)).toMatchObject({ op: "seed", phase: "seeding", plan: "plan-digest", total: 3 });
    w.cloud.calls.length = 0;
    await recoverAfterCrash(w);
    expect(w.cloud.calls.filter((c) => c.method === "seed").map((c) => c.args[1])).toEqual([1, 2]);
    expect(w.cloud.methods()).not.toContain("prepare");
    expect(JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8"))).toMatchObject({
      store: "kept",
      tag: "kopje-v0.2.0",
      ledger: previous,
    });
  });

  it("abandons a prepare that was cut short and prepares a fresh Store from the journaled catalog", async () => {
    const w = world();
    await rejection(
      locked({ ...w.ctx, crash: crashAt("prepared") }, (c) =>
        seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }),
      ),
    );
    const journaled = journalOf(w)!;
    expect(journaled).toMatchObject({ phase: "preparing", store: "kept" });
    w.cloud.calls.length = 0;
    await recoverAfterCrash(w);
    const prepares = w.cloud.calls.filter((c) => c.method === "prepare");
    expect(prepares).toHaveLength(1);
    expect(prepares[0]!.store).toMatch(/^kept-[0-9a-f]{12}$/);
    expect(prepares[0]!.args.slice(1)).toEqual([previous.length, journaled["catalog"]]);
    expect(w.cloud.methods(prepares[0]!.store)).toEqual([
      "fence",
      "probe",
      "prepare",
      "seedPlan",
      "seedPlan",
      "probe",
      "seed",
      "seed",
      "seed",
      "seedFinish",
      "probe",
    ]);
    const baseline = JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8")) as { store: string };
    expect(baseline.store).toBe(prepares[0]!.store);
    expect(w.logs.join("\n")).toMatch(/abandoned Stores: kept/);
  });

  it("stops for the owner when the kept Store is not empty before the first seed, and on every later command", async () => {
    const w = world();
    w.cloud.newStoresUsed = true;
    expect(await rejection(locked(w.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false })))).toMatch(
      /the Store kept was not empty before its first prepare: stop for the owner/,
    );
    w.cloud.calls.length = 0;
    expect(await rejection(locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /the Store kept was not empty before its first prepare: stop for the owner/,
    );
    expect([...w.cloud.stores.keys()]).toEqual(["kept"]);
    expect(w.cloud.methods()).toEqual([]);
    expect(journalOf(w)).toMatchObject({ phase: "stopped", store: "kept", abandoned: [] });
  });

  it("stops for the owner rather than abandon a fresh Store that is not empty", async () => {
    const w = world();
    await rejection(
      locked({ ...w.ctx, crash: crashAt("prepared") }, (c) =>
        seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }),
      ),
    );
    w.cloud.newStoresUsed = true;
    w.cloud.calls.length = 0;
    expect(await rejection(recoverAfterCrash(w))).toMatch(
      /the Store kept-[0-9a-f]{12} was not empty before its first prepare: stop for the owner/,
    );
    expect(w.cloud.methods()).not.toContain("prepare");
    expect(journalOf(w)).toMatchObject({ phase: "stopped", abandoned: ["kept"] });
  });

  it("stops for the owner when the Store has a latch and no journal is pending", async () => {
    const w = await seeded();
    w.cloud.store("kept").state.latch = { run: "x", path: "normal", count: 5 };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /a latch and no journal is pending/,
    );
    expect(w.cloud.methods()).not.toContain("bookmark");
  });

  it("binds a reseed to a new identity, so that verify refuses the records before it", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(verify(w.ctx, { ref: "HEAD", digest: record.digest }).ok).toBe(true);
    await locked(w.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: true, approved: 21_000_000 }));
    const baseline = JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8")) as {
      store: string;
      seed: { id: string };
    };
    expect(baseline.store).toMatch(/^kept-/);
    expect(verify(w.ctx, { ref: "HEAD", digest: record.digest })).toMatchObject({
      ok: false,
      why: expect.stringMatching(/another baseline/),
    });
  });

  it("prints the pending operation without recovering it", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("bookmarked") }, (c) => measure(c, { ref: "HEAD" })));
    w.cloud.calls.length = 0;
    expect(status(w.ctx).journal).toMatchObject({ op: "measure", phase: "bookmarked" });
    expect(w.cloud.calls).toEqual([]);
  });
});

describe("a promote (C19, A1)", () => {
  const TAG = "kopje-v0.3.0";

  beforeAll(() => {
    fixture.git("tag", TAG, "HEAD");
  });
  afterAll(() => {
    fixture.git("tag", "-d", TAG);
  });

  async function measured() {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).toBe("pass");
    w.cloud.calls.length = 0;
    return w;
  }

  const baselineOf = (w: World) =>
    JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8")) as { ledger: Entry[]; tag: string };

  it("refuses a tag with no passing record for its inputs", async () => {
    const w = await seeded();
    expect(await rejection(locked(w.ctx, (c) => promote(c, { tag: TAG })))).toMatch(
      /no passing measure of kopje-v0\.3\.0/,
    );
    expect(w.cloud.methods()).not.toContain("start");
  });

  it("replays the tag's range from the previous catalog and moves the baseline", async () => {
    const w = await measured();
    expect(await locked(w.ctx, (c) => promote(c, { tag: TAG }))).toMatchObject({ tag: TAG, invocations: 4 });
    expect(baselineOf(w)).toMatchObject({ ledger: head, tag: TAG });
    expect(w.cloud.methods()).not.toContain("restore");
    expect(journalOf(w)).toBeNull();
  });

  it("reports a last step retried after it committed, and leaves the journal for recovery to finish", async () => {
    const w = await measured();
    w.cloud.store("kept").onStep = (_path, _i, n) => (n === 4 ? { retry: "rejected" } : undefined);
    expect(await rejection(locked(w.ctx, (c) => promote(c, { tag: TAG })))).toMatch(
      /the promote's chain ended by rejected \(a platform retry at ordinal 5\); the journal stays pending \(.*\); the next command's recovery decides/,
    );
    expect(journalOf(w)).not.toBeNull();
    expect(baselineOf(w).tag).not.toBe(TAG);
    w.cloud.store("kept").onStep = null;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
    expect(baselineOf(w)).toMatchObject({ ledger: head, tag: TAG });
  });

  it("reports a retry rejected between its last poll and its disarm", async () => {
    const w = await measured();
    const store = w.cloud.store("kept");
    w.cloud.beforeCall = (_store, method) => {
      const run = store.state.latch?.run;
      if (method === "disarm" && run !== undefined) {
        store.state.rejected[run] = 5;
      }
    };
    expect(await rejection(locked(w.ctx, (c) => promote(c, { tag: TAG })))).toMatch(
      /ended by rejected \(a platform retry at ordinal 5\); the journal stays pending/,
    );
    expect(journalOf(w)).not.toBeNull();
    w.cloud.beforeCall = null;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
    expect(baselineOf(w)).toMatchObject({ ledger: head, tag: TAG });
  });

  it("does nothing for a tag without migrations", async () => {
    const w = await seeded();
    expect(await locked(w.ctx, (c) => promote(c, { tag: "kopje-v0.2.1" }))).toBeNull();
    expect(w.cloud.calls).toEqual([]);
  });

  it("closes a promote cut after its last apply, and retries one cut before it", async () => {
    const after = await measured();
    await rejection(locked({ ...after.ctx, crash: crashAt("promote-ended") }, (c) => promote(c, { tag: TAG })));
    after.cloud.calls.length = 0;
    await recoverAfterCrash(after);
    expect(after.cloud.methods()).toEqual(["fence", "probe", "probe", "disarm", "probe"]);
    expect(baselineOf(after).tag).toBe(TAG);

    const before = await measured();
    await rejection(locked({ ...before.ctx, crash: crashAt("promote-armed") }, (c) => promote(c, { tag: TAG })));
    before.cloud.calls.length = 0;
    const retried = next(before);
    expect(await locked(retried.ctx, (c) => promote(c, { tag: TAG }))).toMatchObject({ tag: TAG });
    expect(before.cloud.calls.find((c) => c.method === "restore")?.args).toEqual([
      expect.any(String),
      "bookmark-2",
      { ledgerCount: 3 },
    ]);
    expect(before.logs.join("\n")).toMatch(/can be run again/);
    expect(baselineOf(before).tag).toBe(TAG);
  });

  it("stops for the owner on a ledger between the catalogs, and on a held chain", async () => {
    const between = await measured();
    await rejection(locked({ ...between.ctx, crash: crashAt("promote-armed") }, (c) => promote(c, { tag: TAG })));
    between.cloud.store("kept").state.ledger = head.slice(0, 4);
    expect(await rejection(recoverAfterCrash(between))).toMatch(/incident: the ledger is neither/);
    expect(journalOf(between)).toMatchObject({ op: "promote" });

    const held = await measured();
    held.cloud.store("kept").onStep = (_path, invocation) =>
      invocation.phase === "apply" ? { hold: true } : undefined;
    expect(await rejection(locked(held.ctx, (c) => promote(c, { tag: TAG })))).toMatch(
      /incident: the promote's chain ended by hold/,
    );
    expect(journalOf(held)).toMatchObject({ op: "promote", phase: "armed" });
    expect(held.cloud.methods()).not.toContain("restore");
  });

  // The Store as the real kernel leaves it (test/fixtures/bench-cpu-promote-states.json), under a promote's journal.
  async function cutWith(name: keyof typeof promoteStates) {
    const w = await measured();
    await rejection(locked({ ...w.ctx, crash: crashAt("promote-armed") }, (c) => promote(c, { tag: TAG })));
    const shape = promoteStates[name];
    const state: FakeState = w.cloud.store("kept").state;
    state.ledger = shape.ledger === "target" ? [...head] : [...previous];
    state.marker = shape.marker ? "{}" : null;
    state.hold = shape.hold ? '{"reason":"upgrade-failed"}' : null;
    state.alarm = shape.alarm ? 5 : null;
    state.latch = shape.latch ? { run: "r", path: "normal", count: head.length } : null;
    w.cloud.store("kept").chain = null;
    w.cloud.calls.length = 0;
    return w;
  }

  it("restores and retries after the bookmark's step", async () => {
    const w = await cutWith("afterBookmark");
    await recoverAfterCrash(w);
    expect(w.cloud.methods()).toEqual(["fence", "probe", "probe", "restore", "probe", "fence", "probe"]);
    expect(journalOf(w)).toBeNull();
    expect(baselineOf(w).ledger).toEqual(previous);
  });

  for (const name of ["holdBeforeMarker", "heldVerify"] as const) {
    it(`never restores a hold (${name})`, async () => {
      const w = await cutWith(name);
      expect(await rejection(recoverAfterCrash(w))).toMatch(/incident: the Store holds/);
      // The first read decides: no wait for the chain and no second read.
      expect(w.cloud.methods()).toEqual(["fence", "probe"]);
      expect(journalOf(w)).toMatchObject({ op: "promote" });
    });
  }

  it("refuses the rollback in the harness when the Store holds by the time the restore arrives", async () => {
    const w = await cutWith("afterBookmark");
    const store = w.cloud.store("kept");
    store.beforeRestore = (s) => {
      s.state.hold = '{"reason":"upgrade-failed"}';
    };
    expect(await rejection(recoverAfterCrash(w))).toMatch(/incident: the Store holds/);
    expect(store.state.hold).not.toBeNull();
    expect(journalOf(w)).toMatchObject({ op: "promote" });
  });

  it("waits for a target ledger still running, then stops for the owner", async () => {
    const w = await cutWith("finished");
    const store = w.cloud.store("kept");
    store.state.marker = "{}";
    store.state.alarm = 5;
    expect(await rejection(recoverAfterCrash(w))).toMatch(/incident: the promoted chain did not finish in time/);
    expect(w.cloud.methods()).not.toContain("restore");
    expect(w.cloud.methods().filter((m) => m === "probe").length).toBeGreaterThan(2);
    expect(journalOf(w)).toMatchObject({ op: "promote" });
  });

  it("retries a previous ledger left clean without a restore, fenced first against a start in flight", async () => {
    const w = await cutWith("afterBookmark");
    const state = w.cloud.store("kept").state;
    Object.assign(state, { marker: null, alarm: null, latch: null });
    const dead = state.op;
    await recoverAfterCrash(w);
    expect(w.cloud.methods()).toEqual(["fence", "probe"]);
    expect(journalOf(w)).toBeNull();
    expect(await rejection(w.cloud.call("kept", "start", [dead, "f".repeat(32), "normal", head.length]))).toMatch(
      /is not the current one/,
    );
  });

  it("finishes when the chain completed between its first read and the rollback", async () => {
    const w = await cutWith("afterBookmark");
    const store = w.cloud.store("kept");
    let probes = 0;
    store.onProbe = (s) => {
      probes += 1;
      if (probes === 2) {
        const done = promoteStates.finished;
        s.state.ledger = [...head];
        s.state.marker = done.marker ? "{}" : null;
        s.state.alarm = done.alarm ? 5 : null;
      }
    };
    await recoverAfterCrash(w);
    expect(w.cloud.methods()).not.toContain("restore");
    expect(w.cloud.methods()).toContain("disarm");
    expect(baselineOf(w)).toMatchObject({ ledger: head, tag: TAG });
  });

  it("finishes when the chain had finished before the runner disarmed", async () => {
    const w = await cutWith("finished");
    await recoverAfterCrash(w);
    expect(w.cloud.methods()).toEqual(["fence", "probe", "probe", "disarm", "probe"]);
    expect(baselineOf(w).tag).toBe(TAG);
  });
});

describe("the spending rule (A6)", () => {
  it("estimates three passes over the rows and indexes of the tables a range names", () => {
    expect(rangeEstimate({ a: { rows: 100, indexes: 2 }, b: { rows: 10, indexes: 0 } })).toBe(3 * (300 + 10));
    expect(rangeEstimate(undefined)).toBe(2_000_000);
    // A range that names no existing table cannot be estimated from it.
    expect(rangeEstimate({})).toBe(2_000_000);
  });

  it("refuses past the month's limit with the projected total, and passes once the owner approves", async () => {
    const w = await seeded();
    const month = new Date(w.cloud.clock).toISOString().slice(0, 7);
    const spend = JSON.parse(readFileSync(join(w.root, "spend.json"), "utf8")) as Record<string, { rows: number }>;
    writeFileSync(
      join(w.root, "spend.json"),
      JSON.stringify({ [month]: { rows: MONTH_LIMIT_ROWS - 10, entries: [] } }),
    );
    expect(Object.values(spend).some((m) => m.rows > 0)).toBe(true);
    // c1 is named: 3 × 5 × 2 = 30 rows.
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      new RegExp(`reach ${MONTH_LIMIT_ROWS + 20} rows .* --approved-writes 30`),
    );
    expect(w.cloud.methods()).not.toContain("bookmark");
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD", approved: 29 })))).toMatch(
      /--approved-writes 30/,
    );
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD", approved: 30 }));
    expect(record.verdict).toBe("pass");
    expect(readFileSync(join(w.root, "approvals.log"), "utf8")).toMatch(/"approved":30,"estimate":30/);
  });

  it("charges nothing for the restore that closes an armed run", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
    const before = readFileSync(join(w.root, "spend.json"), "utf8");
    await recoverAfterCrash(w);
    expect(readFileSync(join(w.root, "spend.json"), "utf8")).toBe(before);
  });

  it("exempts the first seed and a qualification Worker that qualify create made, and no other", async () => {
    const w = world();
    const month = new Date(w.cloud.clock).toISOString().slice(0, 7);
    await locked(w.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }));
    const spend = JSON.parse(readFileSync(join(w.root, "spend.json"), "utf8")) as Record<string, { rows: number }>;
    expect(spend[month]!.rows).toBe(21_000_000);
    const q = world();
    const ctx = makeContext({
      repo,
      root: q.root,
      target: "kopje-bench-cpu-qual-0a1b2c3d",
      cloud: q.cloud,
      ship,
      log: () => {},
      mainRef: "main",
    });
    Object.assign(ctx, {
      now: q.cloud.now,
      clock: q.cloud.now,
      timer: q.ctx.timer,
      sleep: q.ctx.sleep,
      random: q.ctx.random,
      isAlive: () => false,
    });
    // A qualification name alone is not the owner's approval: not for its first seed, nor for a measure.
    expect(await rejection(locked(ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false })))).toMatch(
      /--approved-writes 21000000/,
    );
    expect(q.cloud.deploys).toEqual([]);
    writeFileSync(join(ctx.root, "created.json"), JSON.stringify({ target: "kopje-bench-cpu-qual-0a1b2c3d" }));
    await locked(ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }));
    writeFileSync(
      join(ctx.root, "spend.json"),
      JSON.stringify({ [month]: { rows: MONTH_LIMIT_ROWS * 2, entries: [] } }),
    );
    expect((await locked(ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    rmSync(join(ctx.root, "created.json"));
    expect(await rejection(locked(ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/--approved-writes/);
    expect(q.cloud.deploys[0]!.harness["name"]).toBe("kopje-bench-cpu-qual-0a1b2c3d");
  });
});

describe("the command line", () => {
  it("runs only through the cloud it is given", async () => {
    const w = world();
    const made: string[] = [];
    await main(["seed", "--tag", "kopje-v0.2.0", "--scale", "0.1"], {
      repo,
      root: w.root,
      mainRef: "main",
      ship,
      log: () => {},
      cloud: (dir) => {
        made.push(dir);
        return w.cloud;
      },
    });
    expect(made).toEqual([w.root]);
    expect(w.cloud.deploys).toHaveLength(1);
    expect(existsSync(join(w.root, "workers.json"))).toBe(false);
    expect(
      await rejection(
        main(["measure", "--ref", "HEAD", "--fault", "prefault"], {
          repo,
          root: w.root,
          mainRef: "main",
          ship,
          log: () => {},
          cloud: () => w.cloud,
        }),
      ),
    ).toMatch(/qualification Worker only/);
    expect(
      await rejection(main(["retire"], { repo, root: w.root, ship, log: () => {}, cloud: () => w.cloud })),
    ).toMatch(/--confirm kopje-bench-cpu/);
    expect(w.cloud.removed).toEqual([]);
  });
});

describe("the release scale and the record's kind", () => {
  it("seeds the kept Store at 0.1 only, and measures and verifies nothing else", async () => {
    const small = world();
    expect(
      await rejection(locked(small.ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.001, reseed: false }))),
    ).toMatch(/scale 0.001, not 0.1/);
    const w = await seeded();
    const baseline = JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8")) as { seed: { scale: number } };
    writeFileSync(
      join(w.root, "baseline.json"),
      JSON.stringify({ ...baseline, seed: { ...baseline.seed, scale: 0.001 } }),
    );
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/scale 0.001, not 0.1/);
    expect(w.cloud.methods()).not.toContain("bookmark");
  });

  it("refuses a record of another scale or kind, one filed under another digest, and a qualification's", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record).toMatchObject({ kind: "release", scale: 0.1 });
    expect(verify(w.ctx, { ref: "HEAD", digest: record.digest }).ok).toBe(true);
    const file = join(w.root, "results", `${record.digest}.json`);
    const kept = readFileSync(file, "utf8");
    for (const [change, why] of [
      [{ scale: 0.001 }, /a release measure at scale 0.001, not a release one at 0.1/],
      [{ kind: "qualification" }, /a qualification measure/],
      [{ digest: "0".repeat(64) }, /is of 0{64}/],
    ] as const) {
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(kept) as object), ...change }));
      expect(verify(w.ctx, { ref: "HEAD", digest: record.digest })).toMatchObject({
        ok: false,
        why: expect.stringMatching(why),
      });
    }
    writeFileSync(file, kept);
    const q = makeContext({ repo, root: w.root, target: "kopje-bench-cpu-qual-0a1b2c3d", cloud: w.cloud, ship });
    expect(verify(q, { ref: "HEAD", digest: record.digest })).toMatchObject({
      ok: false,
      why: expect.stringMatching(/never a qualification's/),
    });
  });

  it("verifies under the lock, and nothing once the Store is retired", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    takeLock(w.root, 4242, () => true);
    expect(verify({ ...w.ctx, isAlive: () => true }, { ref: "HEAD", digest: record.digest })).toMatchObject({
      ok: false,
      why: expect.stringMatching(/another command holds the lock \(pid 4242/),
    });
    rmSync(join(w.root, "lock"));
    await main(["retire", "--confirm", "kopje-bench-cpu"], {
      repo,
      root: w.root,
      mainRef: "main",
      ship,
      log: () => {},
      cloud: () => w.cloud,
    });
    expect(w.cloud.removed).toEqual(["kopje-bench-cpu", "kopje-bench-cpu-tail"]);
    expect(verify(w.ctx, { ref: "HEAD", digest: record.digest })).toMatchObject({
      ok: false,
      why: expect.stringMatching(/another baseline/),
    });
  });

  it("names a record's commit missing from the repository instead of failing on it", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    const other = "f".repeat(64);
    writeFileSync(
      join(w.root, "results", `${other}.json`),
      JSON.stringify({ ...record, digest: other, commit: "0123456789abcdef0123456789abcdef01234567" }),
    );
    expect(verify(w.ctx, { ref: "HEAD", digest: other })).toMatchObject({
      ok: false,
      why: expect.stringMatching(
        /the record's commit 0123456789abcdef0123456789abcdef01234567 is not in this repository/,
      ),
    });
  });
});

describe("arming, restoring and the Store's own counts", () => {
  it("refuses a start that arrives after the recovery fenced the dead operation out", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (method === "start") {
        throw new Crash("start in flight");
      }
    };
    await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })));
    const late = w.cloud.calls.find((c) => c.method === "start")!;
    w.cloud.beforeCall = null;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
    expect(await rejection(w.cloud.call("kept", "start", late.args))).toMatch(/is not the current one/);
    expect(w.cloud.store("kept").state.latch).toBeNull();
  });

  it("keeps the journal when the restore never reached the Store, though its ledger and flags look restored", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("bookmarked") }, (c) => measure(c, { ref: "HEAD" })));
    w.cloud.beforeCall = (_store, method) => {
      if (method === "restore") {
        throw new Error("fetch failed");
      }
    };
    expect(await rejection(recoverAfterCrash(w))).toMatch(/the operation's record after its bookmark is still there/);
    expect(journalOf(w)).toMatchObject({ op: "measure", phase: "bookmarked" });
  });

  it("fails a path whose stale delivery the Store counted, though its trace was lost", async () => {
    const w = await seeded();
    const store = w.cloud.store("kept");
    store.onStep = (path, invocation) => {
      if (path === "normal" && invocation.phase === "apply") {
        const run = store.state.latch!.run;
        store.state.stale[run] = 1;
      }
      return undefined;
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.failed).toContain("the Store counted 1 stale deliveries of the run");
    expect(record.verdict).toBe("failed");
  });

  it("stops collecting traces and arms no marker path once interrupted", async () => {
    const w = await seeded();
    let events = 0;
    const read = w.cloud.events.bind(w.cloud);
    w.cloud.events = (since: number) => {
      // Interrupted at the chain's first Tail read (the Tail proof's reads come before the arm).
      if (w.cloud.methods().includes("start")) {
        events += 1;
        w.ctx.signal.aborted = true;
      }
      return read(since);
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
    expect(events).toBe(1);
    expect(w.cloud.calls.filter((c) => c.method === "start").map((c) => c.args[2])).toEqual(["normal"]);
    expect(journalOf(w)).toBeNull();
  });

  it("arms nothing when interrupted while it waits for the Store to run this deploy", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (
        method === "probe" &&
        w.cloud.deploys.length > 0 &&
        w.cloud.methods().filter((m) => m === "probe").length > 1
      ) {
        w.ctx.signal.aborted = true;
      }
    };
    const store = w.cloud.store("kept");
    const handle = store.handle.bind(store);
    store.handle = (method: string, args: unknown[]) => {
      const answer = handle(method, args);
      return method === "probe" ? { ...(answer as object), version: "an-older-version" } : answer;
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
    expect(w.cloud.methods()).not.toContain("start");
  });

  it("arms no marker path when interrupted after the normal path's traces were read", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (method === "probe" && w.cloud.methods().includes("disarm")) {
        w.ctx.signal.aborted = true;
      }
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
    expect(w.cloud.calls.filter((c) => c.method === "start").map((c) => c.args[2])).toEqual(["normal"]);
  });

  it("restore-checks a qualification Worker whose build carries one file past its ledger", async () => {
    const q = world();
    const target = ["--target", "kopje-bench-cpu-qual-0a1b2c3d"];
    const deps = cliDeps(q);
    await main(["seed", ...target, "--tag", "kopje-v0.2.0", "--scale", "0.001"], deps);
    Object.assign(q.cloud, { build: head.slice(0, 4) });
    const result = (await main(["qualify", "restore-check", ...target], deps)) as { late: number };
    expect(result).toEqual({ late: 0 });
    expect(q.cloud.methods()).toContain("restore");
  });

  it("restore-checks a Worker whose apply was seen in the same poll as a rejected retry", async () => {
    const q = world();
    const target = ["--target", "kopje-bench-cpu-qual-0a1b2c3d"];
    const deps = cliDeps(q);
    await main(["seed", ...target, "--tag", "kopje-v0.2.0", "--scale", "0.001"], deps);
    Object.assign(q.cloud, { build: head.slice(0, 4) });
    for (const store of q.cloud.stores.values()) {
      // The apply commits, and its invocation is then retried and rejected.
      store.onStep = (_path, invocation) => (invocation.phase === "apply" ? { retry: "rejected" } : undefined);
    }
    const result = (await main(["qualify", "restore-check", ...target], deps)) as { late: number };
    expect(result).toEqual({ late: 0 });
    expect(q.cloud.methods()).toEqual(expect.arrayContaining(["restore", "bookmarkAt"]));
  });

  it("records each step by path, phase and name", async () => {
    const w = await seeded();
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.steps.map((s) => `${s.phase} ${s.name}`)).toEqual([
      "bookmark bookmark",
      "apply 0003_d",
      "apply 0004_e",
      ...REFERENCING.map((t) => `verify ${t}`),
    ]);
    expect(record.paths.normal?.steps[1]).toMatchObject({ cpuTime: 10, wallTime: 12 });
  });
});

describe("the command line's checks", () => {
  it("deletes a qualification Worker only when --target names one", async () => {
    const w = world();
    expect(await rejection(main(["qualify", "delete"], cliDeps(w)))).toMatch(/qualify delete needs --target/);
    expect(w.cloud.removed).toEqual([]);
  });

  it("takes --approved-writes as a whole number of rows only, as the spending rule does", () => {
    expect(approvedWrites(undefined)).toBeNull();
    expect(approvedWrites("21000000")).toBe(21_000_000);
    for (const typo of ["typo", "1e7", "-5", "2.5", "", "99999999999999999999"]) {
      expect(() => approvedWrites(typo)).toThrow(/whole number of rows/);
    }
    const dir = mkdtempSync(join(base, "spend-"));
    expect(() =>
      chargeSpend(dir, { op: "measure", estimate: 10, approved: Number.NaN, exempt: false, now: 0 }),
    ).toThrow(/not a whole number of rows/);
  });

  it("exits non-zero on a measure that did not pass, after restoring and recording it", async () => {
    const w = await seeded();
    w.cloud.store("kept").onStep = (_path, i) => (i.phase === "apply" ? { row: { cpuTime: 751 } } : undefined);
    expect(await rejection(main(["measure", "--ref", "HEAD"], cliDeps(w)))).toMatch(/the verdict is failed/);
    expect(w.cloud.methods()).toContain("restore");
    expect(journalOf(w)).toBeNull();
  });

  it("deploys Q8's shared workload for --synthetic q8", async () => {
    const w = await seeded();
    await main(["measure", "--ref", "HEAD", "--synthetic", "q8"], cliDeps(w)).catch(() => null);
    expect((w.cloud.deploys[0]!.harness["vars"] as Record<string, string>)["SYNTHETIC_SQL"]).toBe(Q8_SQL);
  });

  it("deletes a qualification Worker whose journal is pending without recovering it", async () => {
    const w = world();
    const target = "kopje-bench-cpu-qual-0a1b2c3d";
    const dir = join(w.root, "qual", target);
    const held = {
      op: "promote",
      pid: 1,
      phase: "armed",
      startedAt: 0,
      store: "kept",
      tag: "t",
      target: [],
      previous: [],
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "journal.json"), JSON.stringify(held));
    expect(await main(["cleanup"], cliDeps(w))).toEqual({ removed: [target] });
    expect(w.cloud.removed).toEqual([target, `${target}-tail`]);
    expect(w.cloud.calls).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it("promotes only from a checkout whose inputs are the tag's", async () => {
    const w = await seeded();
    fixture.git("tag", "kopje-v0.3.0", "HEAD");
    try {
      await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      w.cloud.deploys.length = 0;
      fixture.write("packages/kopje/src/store.ts", "changed\n");
      expect(await rejection(locked(w.ctx, (c) => promote(c, { tag: "kopje-v0.3.0" })))).toMatch(
        /the checkout's inputs are not clean: packages\/kopje\/src\/store.ts/,
      );
      expect(w.cloud.deploys).toEqual([]);
    } finally {
      fixture.write("packages/kopje/src/store.ts", "packages/kopje/src/store.ts\n");
      fixture.git("tag", "-d", "kopje-v0.3.0");
    }
  });
});

describe("the lock", () => {
  it("refuses a command while its holder runs, or a wrangler the holder started does", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    takeLock(dir, 10, () => false);
    expect(() => takeLock(dir, 30, (pid) => pid === 10)).toThrow(/another command holds the lock \(pid 10/);
    noteChild(dir, 10, 11, true);
    noteChild(dir, 10, 12, true);
    noteChild(dir, 10, 12, false);
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ pid: 10, children: [11] });
    // The holder 10 was killed; its wrangler 11 runs on.
    expect(() => takeLock(dir, 30, (pid) => pid === 11)).toThrow(/another command holds the lock \(pid 11/);
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ pid: 10, children: [11] });
  });

  it("is removed from the command line by unlock, which changes nothing else", async () => {
    const w = await seeded();
    writeFileSync(join(w.root, "lock"), JSON.stringify({ pid: 4242 }));
    const before = readdirSync(w.root).toSorted();
    const logs: string[] = [];
    expect(await main(["unlock"], { ...cliDeps(w), log: (line: string) => logs.push(line) })).toMatch(
      /^removed the lock of pid 4242, all exited/,
    );
    expect(logs).toEqual([expect.stringMatching(/^unlock: removed the lock of pid 4242/)]);
    expect(readdirSync(w.root).toSorted()).toEqual(before.filter((name) => name !== "lock"));
    expect(w.cloud.calls).toEqual([]);
    expect(w.cloud.deploys).toEqual([]);
  });

  it("refuses a command once every recorded process exited, and advises unlock", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    takeLock(dir, 10, () => false);
    expect(() => takeLock(dir, 30, () => false)).toThrow(
      "its holder (pid 10) has exited; run `bench:migration-cpu unlock` alone, then the command again",
    );
    // Never taken over.
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ pid: 10 });
  });

  it("is removed by unlock only once every recorded process exited", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    takeLock(dir, 10, () => false);
    noteChild(dir, 10, 11, true);
    expect(() => unlock(dir, (pid) => pid === 11)).toThrow(/pid 11 of the lock still runs; nothing was removed/);
    expect(existsSync(join(dir, "lock"))).toBe(true);
    expect(unlock(dir, () => false)).toMatch(/^removed the lock of pid 10 and its wrangler 11, all exited/);
    expect(existsSync(join(dir, "lock"))).toBe(false);
    expect(unlock(dir, () => false)).toMatch(/^no lock/);
    takeLock(dir, 30, () => false);
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ pid: 30 });
  });

  it("refuses on an empty lock, which unlock removes", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    writeFileSync(join(dir, "lock"), "");
    expect(() => takeLock(dir, 30, () => true)).toThrow(/the lock is empty or unreadable; run `.*unlock` alone/);
    expect(unlock(dir, () => true)).toMatch(/^removed an empty or unreadable lock/);
    takeLock(dir, 30, () => false);
  });

  it("refuses to record a running wrangler without the holder's lock, and drops an ended one only from it", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    expect(() => noteChild(dir, 10, 11, true)).toThrow(/not pid 10's lock; wrangler 11 cannot be recorded/);
    takeLock(dir, 10, () => false);
    expect(() => noteChild(dir, 99, 11, true)).toThrow(/not pid 99's lock/);
    noteChild(dir, 99, 11, false);
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ pid: 10 });
  });

  it("stays held at release while a wrangler the holder started runs", () => {
    const dir = mkdtempSync(join(base, "lock-"));
    takeLock(dir, 10, () => false);
    noteChild(dir, 10, 11, true);
    releaseLock(dir, 10, (pid) => pid === 11);
    expect(() => takeLock(dir, 30, (pid) => pid === 11)).toThrow(/another command holds the lock \(pid 11/);
    releaseLock(dir, 10, () => false);
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("lets no second command reserve writes while the first holds the lock", async () => {
    const w = await seeded();
    const before = readFileSync(join(w.root, "spend.json"), "utf8");
    takeLock(w.root, 4242, () => false);
    const second = next(w, { isAlive: (pid) => pid === 4242 });
    expect(await rejection(locked(second.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /another command holds the lock \(pid 4242/,
    );
    expect(readFileSync(join(w.root, "spend.json"), "utf8")).toBe(before);
    expect(w.cloud.deploys).toHaveLength(0);
  });
});

describe("fencing a dead operation's calls (A8)", () => {
  const TAG = "kopje-v0.3.0";

  it("refuses a measure's restore that arrives after a later promote", async () => {
    fixture.git("tag", TAG, "HEAD");
    try {
      const w = await seeded();
      w.cloud.beforeCall = (_store, method) => {
        if (method === "restore") {
          throw new Crash("restore in flight");
        }
      };
      await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })));
      const late = w.cloud.calls.find((c) => c.method === "restore")!;
      w.cloud.beforeCall = null;
      const measured = await locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" }));
      expect(measured.verdict).toBe("pass");
      await locked(next(w).ctx, (c) => promote(c, { tag: TAG }));
      expect(w.cloud.store("kept").state.ledger).toEqual(head);
      expect(await rejection(w.cloud.call("kept", "restore", late.args))).toMatch(/is not the current one/);
      expect(w.cloud.store("kept").state.ledger).toEqual(head);
    } finally {
      fixture.git("tag", "-d", TAG);
    }
  });

  it("refuses a measure's bookmark that arrives during the next measure, whose own restore is then proven", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (method === "bookmark") {
        throw new Crash("bookmark in flight");
      }
    };
    await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })));
    const late = w.cloud.calls.find((c) => c.method === "bookmark")!;
    w.cloud.beforeCall = null;
    await rejection(locked({ ...next(w).ctx, crash: crashAt("bookmarked") }, (c) => measure(c, { ref: "HEAD" })));
    expect(await rejection(w.cloud.call("kept", "bookmark", late.args))).toMatch(/is not the current one/);
    // B's restore never arrives: its own record after its bookmark is still there, and the journal stays.
    w.cloud.beforeCall = (_store, method) => {
      if (method === "restore") {
        throw new Error("fetch failed");
      }
    };
    expect(await rejection(recoverAfterCrash(w))).toMatch(/the operation's record after its bookmark is still there/);
    w.cloud.beforeCall = null;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
  });

  for (const point of ["bookmarked", "armed-normal", "armed-marker"]) {
    it(`recovers a measure cut at ${point} to the verified baseline`, async () => {
      const w = await seeded();
      await rejection(locked({ ...w.ctx, crash: crashAt(point) }, (c) => measure(c, { ref: "HEAD" })));
      expect(journalOf(w)).toMatchObject({ op: "measure", phase: point });
      await recoverAfterCrash(w);
      expect(journalOf(w)).toBeNull();
      expect(w.cloud.store("kept").state).toMatchObject({ ledger: previous, latch: null, marker: null, alarm: null });
    });
  }

  for (const point of ["prepared", "seeded-0", "seeded-2"]) {
    it(`recovers a seed cut at ${point} to a verified baseline`, async () => {
      const w = world();
      await rejection(
        locked({ ...w.ctx, crash: crashAt(point) }, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false })),
      );
      await recoverAfterCrash(w);
      expect(journalOf(w)).toBeNull();
      expect(JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8"))).toMatchObject({ ledger: previous });
    });
  }
});

describe("retire, Q4 and interruption", () => {
  it("retires a kept Store cut mid-measure, so that a new seed starts afresh", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
    writeFileSync(join(w.root, "workers.json"), "{}");
    await main(["retire", "--confirm", "kopje-bench-cpu"], cliDeps(next(w)));
    expect(journalOf(w)).toBeNull();
    expect(existsSync(join(w.root, "workers.json"))).toBe(false);
    await main(["retire", "--confirm", "kopje-bench-cpu"], cliDeps(next(w)));
    await locked(next(w).ctx, (c) => seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }));
    expect(JSON.parse(readFileSync(join(w.root, "baseline.json"), "utf8"))).toMatchObject({ store: "kept" });
  });

  const qualified = async () => {
    const q = world();
    const target = ["--target", "kopje-bench-cpu-qual-0a1b2c3d"];
    await main(["seed", ...target, "--tag", "kopje-v0.2.0", "--scale", "0.001"], cliDeps(q));
    return { q, target, dir: join(q.root, "qual", "kopje-bench-cpu-qual-0a1b2c3d") };
  };

  it("charges Q4's range before arming", async () => {
    const { q, target, dir } = await qualified();
    const month = new Date(q.cloud.clock).toISOString().slice(0, 7);
    writeFileSync(join(dir, "spend.json"), JSON.stringify({ [month]: { rows: MONTH_LIMIT_ROWS, entries: [] } }));
    q.cloud.calls.length = 0;
    expect(await rejection(main(["qualify", "restore-check", ...target], cliDeps(q)))).toMatch(/--approved-writes/);
    expect(q.cloud.methods()).not.toContain("start");
  });

  it("fails Q4 when no file was seen applied before the restore, after restoring", async () => {
    const { q, target, dir } = await qualified();
    q.cloud.store("kept").onStep = () => ({ hold: true });
    expect(await rejection(main(["qualify", "restore-check", ...target], cliDeps(q)))).toMatch(
      /no file was seen applied before the restore/,
    );
    expect(q.cloud.methods()).toContain("restore");
    expect(existsSync(join(dir, "journal.json"))).toBe(false);
  });

  it("records nothing when interrupted during the last Tail read or the restore", async () => {
    for (const when of ["events", "restore"]) {
      const w = await seeded();
      // The first complete read is the last: the interrupt comes with the answer that would end the wait.
      w.ctx.timings.quietMs = 0;
      const read = w.cloud.events.bind(w.cloud);
      let abortedAt = -1;
      w.cloud.events = (since: number) => {
        if (when === "events" && w.cloud.methods().filter((m) => m === "start").length === 2) {
          w.ctx.signal.aborted = true;
          abortedAt = w.cloud.calls.length;
        }
        return read(since);
      };
      w.cloud.beforeCall = (_store, method) => {
        if (when === "restore" && method === "restore") {
          w.ctx.signal.aborted = true;
        }
      };
      expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
      expect(existsSync(join(w.root, "results"))).toBe(false);
      expect(journalOf(w)).toBeNull();
      if (when === "events") {
        // Nothing more is read once the Tail's answer comes back interrupted: the next call is the restore.
        expect(w.cloud.calls[abortedAt]?.method).toBe("restore");
      }
    }
  });

  it("names both paths of a staged rename among the dirty inputs", () => {
    fixture.git("mv", "packages/kopje/src/worker.ts", "packages/kopje/src/moved.ts");
    try {
      expect(dirtyInputs(repo).toSorted()).toEqual(["packages/kopje/src/moved.ts", "packages/kopje/src/worker.ts"]);
    } finally {
      fixture.git("mv", "packages/kopje/src/moved.ts", "packages/kopje/src/worker.ts");
    }
  });

  it("promotes only on a passing release record filed under its own digest", async () => {
    fixture.git("tag", "kopje-v0.3.0", "HEAD");
    try {
      const w = await seeded();
      const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      const file = join(w.root, "results", `${record.digest}.json`);
      for (const change of [{ kind: "qualification" }, { digest: "0".repeat(64) }]) {
        writeFileSync(file, JSON.stringify({ ...record, ...change }));
        expect(await rejection(locked(w.ctx, (c) => promote(c, { tag: "kopje-v0.3.0" })))).toMatch(
          /no passing measure of kopje-v0\.3\.0/,
        );
      }
    } finally {
      fixture.git("tag", "-d", "kopje-v0.3.0");
    }
  });
});

describe("the id a restore brings back, and the generation of ids (A8)", () => {
  // Delivers `args` as a late `start` the moment the Store comes back from a restore, before the driver fences again.
  function lateStartAfterRestore(w: World, args: () => unknown[]) {
    const store = w.cloud.store("kept");
    const answers: string[] = [];
    w.cloud.beforeCall = (_store, method) => {
      if (method === "probe" && store.pendingRestore !== null) {
        try {
          store.handle("start", args());
          answers.push("accepted");
        } catch (error) {
          answers.push(String(error));
        }
      }
    };
    return answers;
  }

  it("refuses a measure's own start delivered again after its restore, and after it closed", async () => {
    const w = await seeded();
    const startArgs = () => w.cloud.calls.find((c) => c.method === "start")!.args;
    const answers = lateStartAfterRestore(w, startArgs);
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    expect(answers).toEqual([expect.stringMatching(/is not the current one/)]);
    expect(await rejection(w.cloud.call("kept", "start", startArgs()))).toMatch(/is not the current one/);
    expect(w.cloud.store("kept").state).toMatchObject({ latch: null, ledger: previous });
  });

  it("refuses a dead measure's start delivered between the recovery's restore and its fence", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
    const late = w.cloud.calls.findLast((c) => c.method === "start")!.args;
    const answers = lateStartAfterRestore(w, () => late);
    await recoverAfterCrash(w);
    expect(answers).toEqual([expect.stringMatching(/is not the current one/)]);
    expect(journalOf(w)).toBeNull();
    expect(w.cloud.store("kept").state).toMatchObject({ latch: null, ledger: previous });
  });

  const generations = (w: World) =>
    w.cloud.calls.filter((c) => c.method === "fence").map((c) => Number(String(c.args[0]).split("-")[0]));

  it("recovers with a clock stepped back between the crash and the recovery", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
    w.cloud.clock -= 500;
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
  });

  it("hands out a greater id after a fence the Store accepted but whose answer was lost", async () => {
    const w = await seeded();
    await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
    const call = w.cloud.call.bind(w.cloud);
    let lost = false;
    w.cloud.call = async (store: string, method: string, args: unknown[]) => {
      const answer = await call(store, method, args);
      if (method === "fence" && !lost) {
        lost = true;
        throw new Error("fetch failed");
      }
      return answer;
    };
    w.cloud.calls.length = 0;
    expect(await rejection(recoverAfterCrash(w))).toMatch(/fetch failed/);
    await recoverAfterCrash(w);
    expect(journalOf(w)).toBeNull();
    const seen = generations(w);
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.every((g, i) => i === 0 || g > seen[i - 1]!)).toBe(true);
  });
});

describe("a lost or reset generation file (A8)", () => {
  for (const [name, lose] of [
    ["deleted", (root: string) => rmSync(join(root, "generation.json"))],
    ["reset", (root: string) => writeFileSync(join(root, "generation.json"), JSON.stringify({ n: 0 }))],
  ] as const) {
    it(`recovers a pending measure past the journal's generation when the file is ${name}`, async () => {
      const w = await seeded();
      await rejection(locked({ ...w.ctx, crash: crashAt("armed-normal") }, (c) => measure(c, { ref: "HEAD" })));
      lose(w.root);
      await recoverAfterCrash(w);
      expect(journalOf(w)).toBeNull();
      expect(w.cloud.store("kept").state).toMatchObject({ latch: null, ledger: previous });
    });
  }

  it("stops for the owner with the Store's current id when nothing here records a later generation", async () => {
    const w = await seeded();
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    const current = String(w.cloud.store("kept").state.op);
    rmSync(join(w.root, "generation.json"));
    const error = await rejection(locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" })));
    expect(error).toContain(`current operation ${current}`);
    expect(error).toContain("Stop for the owner");
    // The Store's generation is only a lower bound of what was issued: the value to write leaves a margin above it.
    const floor = Number(current.slice(0, 15));
    expect(error).toContain(`{"n": ${floor + 1_000_000}}`);
    expect(error).not.toContain(`{"n": ${floor}}`);
  });
});

describe("a failed ordinal's evidence", () => {
  it("writes the raw traces of the failed ordinal and the harness's other traces carrying its entries", async () => {
    const w = await seeded();
    w.cloud.store("kept").onStep = (path, _i, n) => (path === "marker" && n === 1 ? { misplace: true } : undefined);
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).toBe("failed");
    const line = w.logs.find((l) => l.includes("the raw traces: "));
    expect(line).toBeDefined();
    const file = line!.split("the raw traces: ")[1]!;
    expect(file.startsWith(join(w.root, "diagnostics"))).toBe(true);
    const written = JSON.parse(readFileSync(file, "utf8")) as {
      path: string;
      ordinals: number[];
      rows: TraceRow[];
      other: TraceRow[];
    };
    expect(written).toMatchObject({ path: "marker", ordinals: [1], unidentified: [] });
    // Each alarm trace of the run in brief: its ordinal, slot, start and version.
    expect((written as unknown as { alarms: unknown[] }).alarms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          n: 1,
          event: "bench.alarm",
          scheduledTime: expect.any(Number),
          version: "fake-version",
        }),
      ]),
    );
    expect(written.rows).toEqual([
      expect.objectContaining({
        cpuTime: 10,
        outcome: "ok",
        truncated: false,
        logs: [expect.objectContaining({ n: 1 })],
      }),
    ]);
    expect(written.other).toEqual([
      expect.objectContaining({
        kind: "other",
        logs: expect.arrayContaining([expect.objectContaining({ event: "kopje.store.upgrade.step" })]),
      }),
    ]);
  });

  it("writes none for a path that passes, whatever other events' traces the window holds", async () => {
    const w = await seeded();
    w.cloud.rows.push({
      eventTimestamp: w.cloud.now(),
      scheduledTime: null,
      cpuTime: 1,
      wallTime: 1,
      outcome: "ok",
      truncated: false,
      scriptVersionId: null,
      durableObjectId: null,
      logs: [{ event: "kopje.store.upgrade.step", step: "x", invocation: { run: "an-older-run", n: 1 } }],
      kind: "other",
    });
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    expect(w.logs.some((l) => l.includes("the raw traces: "))).toBe(false);
    expect(existsSync(join(w.root, "diagnostics"))).toBe(false);
  });
});

describe("a seed that recovery finished", () => {
  const interrupted = async () => {
    const w = world();
    await rejection(
      locked({ ...w.ctx, crash: crashAt("seeded-0") }, (c) =>
        seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }),
      ),
    );
    return w;
  };

  it("is reported done when the same seed is asked for again", async () => {
    const w = await interrupted();
    const baseline = await main(["seed", "--tag", "kopje-v0.2.0", "--scale", "0.1"], cliDeps(next(w)));
    expect(baseline).toMatchObject({ store: "kept", tag: "kopje-v0.2.0", ledger: previous });
    expect(w.cloud.deploys).toHaveLength(1);
  });

  it("still refuses another seed, and the same one once nothing was recovered", async () => {
    const w = await interrupted();
    expect(await rejection(main(["seed", "--tag", "kopje-v0.1.0", "--scale", "0.1"], cliDeps(next(w))))).toMatch(
      /seeded already/,
    );
    expect(await rejection(main(["seed", "--tag", "kopje-v0.2.0", "--scale", "0.1"], cliDeps(next(w))))).toMatch(
      /seeded already/,
    );
  });
});

describe("a measured chain's wait (no call to the Store while it runs)", () => {
  it.each(["rejected", "recovered"] as const)(
    "ends at once on a platform retry the harness rejected, by reason rejected (recovery %s)",
    async (retry) => {
      const w = await seeded();
      w.cloud.store("kept").onStep = (path, _i, n) =>
        path === "normal" && n === 2 ? { retry, row: { outcome: "exceededCpu" } } : undefined;
      let armedAt = -1;
      let stateReadAt = -1;
      const call = w.cloud.call.bind(w.cloud);
      w.cloud.call = (store: string, method: string, args: unknown[]) => {
        if (method === "start" && armedAt < 0) {
          armedAt = w.cloud.clock;
        } else if (method === "state" && armedAt >= 0 && stateReadAt < 0) {
          stateReadAt = w.cloud.clock;
        }
        return call(store, method, args);
      };
      const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
      const normal = record.paths.normal!;
      expect(normal.verdict).toBe("failed");
      expect(normal.failed).toEqual(
        expect.arrayContaining([
          "ordinal 2: outcome exceededCpu",
          "the chain ended by rejected",
          "the Store rejected a platform retry at ordinal 3",
        ]),
      );
      expect(normal.failed).not.toContain(EARLY);
      // The first Store read is the one after the witnessed end: no stall, no deadline.
      expect(stateReadAt - armedAt).toBeLessThan(w.ctx.timings.stallMs);
      expect(w.cloud.store("kept").state).toMatchObject({ latch: null, ledger: previous });
    },
  );

  it("reads the Store only once the Tail witnessed the chain's end", async () => {
    const w = await seeded();
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    expect(w.cloud.store("kept").statesWhileArmed).toBe(0);
  });

  it("reads the Store after a stall with no witness of the end, and fails the path for it", async () => {
    const w = await seeded();
    // The last invocation's trace never arrives: no witness of the end.
    w.cloud.store("kept").onStep = (path, invocation) =>
      path === "normal" && invocation.done ? { drop: true } : undefined;
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).toBe("failed");
    expect(record.paths.normal?.failed).toContain(EARLY);
    // Read after the stall, long before the chain's deadline.
    expect(record.paths.normal?.elapsedMs).toBeLessThan(5 * 60_000);
  });

  it("takes no end from the run's done entry in another event's trace", async () => {
    const w = await seeded();
    w.cloud.store("kept").onStep = (path, invocation) =>
      path === "normal" && invocation.done ? { misplace: true } : undefined;
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.failed).toContain(EARLY);
  });

  it("takes no end from an answer that came after the chain's deadline, and bounds each read by the time left", async () => {
    const w = await seeded();
    const read = w.cloud.events.bind(w.cloud);
    const bounds: (number | undefined)[] = [];
    w.cloud.events = async (since: number, options?: { timeoutMs?: number }) => {
      bounds.push(options?.timeoutMs);
      const rows = await read(since);
      // The answer that holds the chain's end arrives past the chain's deadline.
      if (rows.some((row) => row.logs.some((e) => e.event === "kopje.store.upgrade.done")) && w.cloud.clock < late) {
        late = 0;
        w.cloud.clock += w.ctx.timings.chainMs + 1;
      }
      return rows;
    };
    let late = Number.POSITIVE_INFINITY;
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.failed).toEqual(expect.arrayContaining([EARLY]));
    expect(bounds.every((b) => typeof b === "number" && b > 0)).toBe(true);
  });

  it("proves the Tail delivers this deploy's traces before it arms, and arms nothing when it does not", async () => {
    const w = await seeded();
    w.cloud.tailDown = true;
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /the Tail delivered no trace of this deploy's probe within 120 s: nothing was armed/,
    );
    expect(w.cloud.methods()).not.toContain("bookmark");
    expect(w.cloud.methods()).not.toContain("start");
    expect(journalOf(w)).toBeNull();
    expect(w.cloud.probes.length).toBeGreaterThan(1);
    w.cloud.tailDown = false;
    w.cloud.calls.length = 0;
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    // The probe's trace came before the first call that arms.
    expect(w.cloud.probes.length).toBeGreaterThan(0);
  });
});

describe("a seed recovery finished, asked for again at a tag that moved", () => {
  it("refuses: the Store holds the journaled catalog, not the tag's", async () => {
    const w = world();
    await rejection(
      locked({ ...w.ctx, crash: crashAt("seeded-0") }, (c) =>
        seed(c, { tag: "kopje-v0.2.0", scale: 0.1, reseed: false }),
      ),
    );
    const was = fixture.git("rev-parse", "kopje-v0.2.0");
    fixture.git("tag", "-f", "kopje-v0.2.0", "HEAD");
    try {
      expect(await rejection(main(["seed", "--tag", "kopje-v0.2.0", "--scale", "0.1"], cliDeps(next(w))))).toMatch(
        /now names another \(5 files\): the Store holds the journaled one/,
      );
      expect(journalOf(w)).toBeNull();
    } finally {
      fixture.git("tag", "-f", "kopje-v0.2.0", was);
    }
  });
});

describe("the deadlines' clock", () => {
  it("never steps back when the wall clock does", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const before = monotonicNow();
      vi.setSystemTime(Date.now() - 60_000);
      expect(monotonicNow()).toBeGreaterThanOrEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Store's own record of calls during an alarm, and late answers", () => {
  it("fails a path whose Store took a call during an alarm, with no trace of that call at all", async () => {
    const w = await seeded();
    const store = w.cloud.store("kept");
    store.onStep = (path, _i, n) => {
      if (path === "normal" && n === 2) {
        store.noteOverlap(store.state.latch!.run, "probe");
      }
      return undefined;
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).toBe("failed");
    expect(record.paths.normal?.failed).toContain(
      "the Store took 1 calls while the run's chain was armed (probe): each may have taken an alarm's CPU",
    );
    // Read before the restore: the record is gone with it.
    expect(store.state.overlaps).toEqual({});
  });

  it("takes no decision from a Store answer that came after the chain's deadline", async () => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    let late = true;
    w.cloud.call = async (store: string, method: string, args: unknown[]) => {
      const answer = await call(store, method, args);
      if (method === "state" && late && w.cloud.methods().includes("start")) {
        late = false;
        w.cloud.clock += w.ctx.timings.chainMs + 1;
      }
      return answer;
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.failed).toContain("the chain ended by deadline");
  });

  it("takes no traces from a collection answer that came after the Tail's deadline", async () => {
    const w = await seeded();
    const read = w.cloud.events.bind(w.cloud);
    w.cloud.events = async (since: number) => {
      const rows = await read(since);
      // Once the normal path is disarmed, its collection's first answer comes past the deadline.
      if (w.cloud.methods().includes("disarm") && !w.cloud.methods().includes("restore") && rows.length > 0) {
        w.cloud.clock += w.ctx.timings.tailMs + 1;
        w.cloud.events = read;
      }
      return rows;
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.verdict).toBe("incomplete");
  });

  it("refuses a deploy without a version id, and a probe trace of another version", async () => {
    const w = await seeded();
    w.cloud.versionId = null as unknown as string;
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/gave no version id/);
    w.cloud.versionId = "fake-version";
    w.cloud.probeVersion = "an-older-version";
    expect(await rejection(locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /the Tail delivered no trace of this deploy's probe/,
    );
    expect(w.cloud.methods()).not.toContain("start");
  });
});

describe("a Tail or Store call that never answers, and a run with no traces", () => {
  const hangAfterStart = (w: World) => {
    const read = w.cloud.events.bind(w.cloud);
    w.cloud.events = (since: number) =>
      w.cloud.methods().includes("start") && !w.cloud.methods().includes("disarm")
        ? new Promise<never>(() => {})
        : read(since);
  };

  it("reads the Store on the stall within stallMs and one call's cap, not at the chain's deadline", async () => {
    const w = await seeded();
    hangAfterStart(w);
    const call = w.cloud.call.bind(w.cloud);
    let startedAt = -1;
    let firstRead = -1;
    w.cloud.call = (store: string, method: string, args: unknown[]) => {
      if (method === "start") {
        startedAt = w.cloud.clock;
      } else if (method === "state" && startedAt >= 0 && firstRead < 0) {
        firstRead = w.cloud.clock;
      }
      return call(store, method, args);
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.verdict).not.toBe("pass");
    expect(record.paths.normal?.failed).toContain(EARLY);
    const { stallMs, callMs, pollMs } = w.ctx.timings;
    expect(firstRead - startedAt).toBeGreaterThanOrEqual(stallMs);
    expect(firstRead - startedAt).toBeLessThanOrEqual(stallMs + callMs + pollMs);
  });

  it("notes each Tail read's outcome, the rows by version and what the collector received", async () => {
    const w = await seeded();
    hangAfterStart(w);
    await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    const line = w.logs.find((l) => l.includes("the raw traces: "))!;
    const written = JSON.parse(readFileSync(line.split("the raw traces: ")[1]!, "utf8")) as {
      tailCalls: { phase: string; outcome: string }[];
      byVersion: Record<string, number>;
      received: unknown;
      rowsAnswered: number;
    };
    expect(written.tailCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: "chain", outcome: "capped" }),
        expect.objectContaining({ phase: "collect", outcome: "rows" }),
      ]),
    );
    expect(written.rowsAnswered).toBeGreaterThan(0);
    expect(Object.keys(written.byVersion).length).toBeGreaterThan(0);
    expect(written.received).toEqual([expect.objectContaining({ batch: expect.any(Object) })]);
  });

  // The Store answers the previous version to its first `stale` probes after the deploy.
  const staleFor = (w: World, stale: number) => {
    const store = w.cloud.store("kept");
    const handle = store.handle.bind(store);
    let probes = 0;
    let deployed = 0;
    store.handle = (method: string, args: unknown[]) => {
      const answer = handle(method, args);
      if (w.cloud.deploys.length !== deployed) {
        deployed = w.cloud.deploys.length;
        probes = 0;
      }
      if (method !== "probe" || w.cloud.methods().includes("start")) {
        return answer;
      }
      probes += 1;
      return probes <= stale ? { ...(answer as object), version: "an-older-version" } : answer;
    };
  };

  it("arms nothing when the Store keeps another version than this deploy's past the wait", async () => {
    const w = await seeded();
    staleFor(w, Infinity);
    const deployed = () => w.cloud.clock;
    let from = -1;
    const deploy = w.cloud.deploy.bind(w.cloud);
    w.cloud.deploy = (configs) => {
      from = deployed();
      return deploy(configs);
    };
    // A probe sent at or past the deadline would repeat without the clock moving: the fake refuses past one per poll.
    const call = w.cloud.call.bind(w.cloud);
    let probes = 0;
    w.cloud.call = (store: string, method: string, args: unknown[]) => {
      if (method === "probe" && from >= 0 && (probes += 1) > w.ctx.timings.versionMs / w.ctx.timings.pollMs + 1) {
        return Promise.reject(new Error("a probe past the wait's deadline"));
      }
      return call(store, method, args);
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      `the Store runs version an-older-version, not this deploy's fake-version, after ${w.ctx.timings.versionMs / 1000} s: nothing was armed`,
    );
    expect(w.cloud.methods()).not.toContain("start");
    const { versionMs, tailProofMs, pollMs } = w.ctx.timings;
    expect(w.cloud.clock - from).toBeGreaterThanOrEqual(versionMs);
    expect(w.cloud.clock - from).toBeLessThanOrEqual(tailProofMs + versionMs + pollMs);
  });

  // Every call after the measure's deploy.
  const afterDeploy = (w: World) => {
    const at = w.cloud.calls.findIndex((c) => c.method === "probe");
    return w.cloud.calls.slice(at).map((c) => c.method);
  };

  it("arms nothing once a version read hit its cap, which may still reach the Store", async () => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    let hung = false;
    w.cloud.call = (store: string, method: string, args: unknown[]) => {
      if (method === "probe" && w.cloud.deploys.length > 0 && !hung) {
        hung = true;
        return new Promise<never>(() => {});
      }
      return call(store, method, args);
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      `a probe of the Store's version did not answer within ${w.ctx.timings.callMs / 1000} s, and may still reach ` +
        "it: nothing was armed; measure again",
    );
    expect(hung).toBe(true);
    expect(w.cloud.methods()).not.toContain("start");
  });

  it("takes no match that answered past its own cap, the timers starved", async () => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    w.cloud.call = (store: string, method: string, args: unknown[]) =>
      method === "probe" && w.cloud.deploys.length > 0 && !w.cloud.methods().includes("start")
        ? call(store, method, args).then((answer) => {
            w.cloud.clock += w.ctx.timings.callMs + 1;
            return answer;
          })
        : call(store, method, args);
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/did not answer within 30 s/);
    expect(w.cloud.methods()).not.toContain("start");
  });

  it("takes no match that answered past the wait's deadline, and sends no probe after it", async () => {
    const w = await seeded();
    // A deadline the first probe's answer reaches exactly.
    w.ctx.timings.versionMs = 1;
    const call = w.cloud.call.bind(w.cloud);
    w.cloud.call = (store: string, method: string, args: unknown[]) =>
      method === "probe" && w.cloud.deploys.length > 0 && !w.cloud.methods().includes("start")
        ? call(store, method, args).then((answer) => {
            w.cloud.clock += 1;
            return answer;
          })
        : call(store, method, args);
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      /not this deploy's fake-version, after 0\.001 s: nothing was armed/,
    );
    expect(afterDeploy(w).filter((m) => m === "probe")).toHaveLength(1);
    expect(w.cloud.methods()).not.toContain("start");
  });

  it("sends nothing to the Store when interrupted with a matching answer, nor arms when interrupted after", async () => {
    const w = await seeded();
    w.cloud.beforeCall = (_store, method) => {
      if (method === "probe" && w.cloud.deploys.length > 0) {
        w.ctx.signal.aborted = true;
      }
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
    expect(afterDeploy(w)).not.toContain("bookmark");
    expect(w.cloud.methods()).not.toContain("start");
    const v = next(w);
    v.cloud.beforeCall = (_store, method) => {
      if (method === "bookmark") {
        v.ctx.signal.aborted = true;
      }
    };
    v.ctx.signal.aborted = false;
    expect(await rejection(locked(v.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/interrupted/);
    expect(v.cloud.methods()).not.toContain("start");
  });

  it("deploys the harness for its Store object to adopt each deploy at once", async () => {
    const w = await seeded();
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    const configs = w.cloud.deploys[0]!;
    expect(configs.harness["durable_objects"]).toMatchObject({ code_update_strategy: { mode: "immediate" } });
  });

  it("arms once the Store runs this deploy's version, every version read before the arm", async () => {
    const w = await seeded();
    staleFor(w, 3);
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    const methods = w.cloud.methods("kept");
    const firstStart = methods.indexOf("start");
    expect(methods.slice(0, firstStart).filter((m) => m === "probe").length).toBeGreaterThanOrEqual(4);
  });

  it("keeps waiting for the restored Store past a read that never answers", async () => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    let hung = false;
    w.cloud.call = (store: string, method: string, args: unknown[]) => {
      if (method === "probe" && w.cloud.methods().includes("restore") && !hung) {
        hung = true;
        return new Promise<never>(() => {});
      }
      return call(store, method, args);
    };
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    expect(hung).toBe(true);
  });

  it("never passes a path whose traces all went missing", async () => {
    const w = await seeded();
    w.cloud.store("kept").onStep = () => ({ drop: true });
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).not.toBe("pass");
  });
});

describe("the version armed, the collection's confirmation, the final reads and a Tail read that throws", () => {
  it("asks the Store to arm only on this deploy's version", async () => {
    const w = await seeded();
    expect((await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    const starts = w.cloud.calls.filter((c) => c.method === "start");
    expect(starts.map((c) => c.args[4])).toEqual(["fake-version", "fake-version"]);
  });

  it("is incomplete when no read that answered in time confirmed the quiet period", async () => {
    const w = await seeded();
    const read = w.cloud.events.bind(w.cloud);
    let collecting = 0;
    w.cloud.events = (since: number) => {
      if (w.cloud.methods().includes("disarm") && !w.cloud.methods().includes("restore")) {
        collecting += 1;
        // The collection's first read answers every ordinal; every later one hangs.
        return collecting === 1 ? read(since) : new Promise<never>(() => {});
      }
      return read(since);
    };
    const record = await locked(w.ctx, (c) => measure(c, { ref: "HEAD" }));
    expect(record.paths.normal?.verdict).toBe("incomplete");
    expect(record.paths.normal?.incomplete).toEqual([
      `no Tail read answered in time confirmed every ordinal after ${w.ctx.timings.quietMs / 1000} s quiet by the ` +
        "collection's deadline",
    ]);
  });

  it.each([
    ["disarm", "disarm"],
    ["state", "the final state read"],
    ["probe", "the final probe"],
  ])("caps the final %s at one call's cap, and the recovery restores the Store", async (method, what) => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    let hung = false;
    w.cloud.call = (store: string, name: string, args: unknown[]) => {
      const methods = w.cloud.methods();
      const after = method === "disarm" ? methods.includes("start") : methods.includes("disarm");
      if (name === method && after && !methods.includes("restore") && !hung) {
        hung = true;
        return new Promise<never>(() => {});
      }
      return call(store, name, args);
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      `${what} did not answer within ${w.ctx.timings.callMs / 1000} s`,
    );
    w.cloud.call = call;
    expect((await locked(next(w).ctx, (c) => measure(c, { ref: "HEAD" }))).verdict).toBe("pass");
    expect(w.cloud.store("kept").state).toMatchObject({ latch: null, ledger: previous });
  });

  it("refuses a final answer that came after its cap while the timers were starved", async () => {
    const w = await seeded();
    const call = w.cloud.call.bind(w.cloud);
    let late = false;
    w.cloud.call = (store: string, name: string, args: unknown[]) => {
      if (name === "probe" && w.cloud.methods().includes("disarm") && !w.cloud.methods().includes("restore") && !late) {
        late = true;
        // The answer wins the race against a timer that has not run, its clock already past the cap.
        return call(store, name, args).then((answer) => {
          w.cloud.clock += w.ctx.timings.callMs + 1;
          return answer;
        });
      }
      return call(store, name, args);
    };
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(
      `the final probe did not answer within ${w.ctx.timings.callMs / 1000} s`,
    );
    expect(late).toBe(true);
  });

  it.each([
    ["chain's wait", "start"],
    ["collection", "disarm"],
  ])("writes the evidence when a Tail read throws in the %s", async (phase, after) => {
    const w = await seeded();
    const read = w.cloud.events.bind(w.cloud);
    w.cloud.events = (since: number) =>
      w.cloud.methods().includes(after) ? Promise.reject(new Error("the collector broke")) : read(since);
    expect(await rejection(locked(w.ctx, (c) => measure(c, { ref: "HEAD" })))).toMatch(/the collector broke/);
    const dir = join(w.root, "diagnostics");
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const written = JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as {
      failed: string[];
      tailCalls: { outcome: string }[];
      received: unknown;
    };
    expect(written.failed).toEqual([`the ${phase} threw: Error: the collector broke`]);
    expect(written.tailCalls.at(-1)).toMatchObject({ outcome: "error" });
    expect(written.received).toEqual([expect.objectContaining({ batch: expect.any(Object) })]);
  });
});

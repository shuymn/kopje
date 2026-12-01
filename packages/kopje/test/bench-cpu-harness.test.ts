import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  chainEndWitnessed,
  evaluatePath,
  expectedInvocations,
  finalStateProblems,
  type TraceRow,
} from "../bench/migration-cpu/evaluate.mjs";
import { ARM_DELAY_MS, Harness } from "../bench/migration-cpu/harness";
import { MIGRATIONS } from "../src/db/migrations";
import { type Migration, REFERENCING_TABLES_SQL, sha256, type UpgradeInjection } from "../src/platform/store-kernel";
import promoteStates from "./fixtures/bench-cpu-promote-states.json";
import { freshStore } from "./helpers";
import { alarmRecorder } from "./upgrade-observe";

// The release screen's harness (bench/migration-cpu/harness.ts) over the real StoreKernel, driven one alarm invocation
// at a time as the platform would deliver them: its traces against the oracle (bench/migration-cpu/evaluate.mjs), its
// fencing of stale deliveries and platform retries, and the states a promote's recovery decides on
// (test/fixtures/bench-cpu-promote-states.json, which test-node/bench-cpu-run.test.ts drives its fake Store with).

const BUILD = "kopje-bench-cpu@test";
const RUN = "0123456789abcdef0123456789abcdef";
const OTHER_RUN = "fedcba9876543210fedcba9876543210";

const PARENT: Migration = {
  name: "0001_bench_parent",
  sql:
    "CREATE TABLE bp (k TEXT PRIMARY KEY); CREATE TABLE bc1 (k TEXT REFERENCES bp (k)); " +
    "CREATE TABLE bc2 (k TEXT REFERENCES bp (k));",
};
const PLAIN: Migration = { name: "0001_bench_plain", sql: "CREATE TABLE bq (k TEXT);" };
const RANGES: Record<string, { base: Migration[]; range: Migration[] }> = {
  declared: {
    base: [PARENT],
    range: [
      { name: "0002_bench_index", sql: "CREATE INDEX bp_k1 ON bc1 (k);", foreignKeys: "unchanged" },
      { name: "0003_bench_index", sql: "CREATE INDEX bp_k2 ON bc2 (k);", foreignKeys: "unchanged" },
    ],
  },
  undeclared: {
    base: [PARENT],
    range: [
      { name: "0002_bench_child", sql: "CREATE TABLE bc3 (k TEXT REFERENCES bp (k));" },
      { name: "0003_bench_index", sql: "CREATE INDEX bp_k1 ON bc1 (k);" },
    ],
  },
  unreferenced: {
    base: [PLAIN],
    range: [{ name: "0002_bench_plain", sql: "CREATE TABLE bq2 (k TEXT);" }],
  },
};

type Driven = { harness: Harness; logs: Record<string, unknown>[]; state: DurableObjectState };

// A harness over the Store object's storage, its alarms an hour later than asked (alarmRecorder), so that the object's
// own alarm never runs beside it; the harness's slot keeps the time asked for, which is what a delivery is given here.
function harnessOver(state: DurableObjectState, migrations: Migration[], inject?: (at: UpgradeInjection) => void) {
  const logs: Record<string, unknown>[] = [];
  const shifted = alarmRecorder(state).state;
  const harness = new Harness(shifted, {
    build: BUILD,
    migrations,
    log: (entry) => logs.push(entry),
    ...(inject === undefined ? {} : { inject }),
  });
  return { harness, logs, state };
}

// The operation the tests run as (A8): fenced in before the first write.
const OP = `${"1".padStart(15, "0")}-${"a".repeat(32)}`;
const LATER_OP = `${"2".padStart(15, "0")}-${"b".repeat(32)}`;

// Arms a path as the driver does, under the current operation.
function arm(harness: Harness, run: string, path: "normal" | "marker", count: number) {
  return harness.start(OP, run, path, count);
}

async function checksums(migrations: Migration[]) {
  return Promise.all(migrations.map(async (m) => ({ name: m.name, checksum: await sha256(m.sql) })));
}

const slotOf = (state: DurableObjectState) => state.storage.kv.get<{ at: number; setAt: number }>("slot");

// Delivers the run's alarms one at a time until the chain ends (no marker and no alarm left) or the Store holds, each
// delivery a trace of the entries it logged.
async function deliverAll({ harness, logs, state }: Driven, run: string): Promise<TraceRow[]> {
  const rows: TraceRow[] = [];
  for (let i = 0; i < 100; i += 1) {
    const now = await harness.state(run);
    if (rows.length > 0 && ((now.marker === null && now.alarm === null) || now.hold !== null)) {
      return rows;
    }
    const slot = slotOf(state);
    expect(slot, "a chain that has not ended has a slot").toBeDefined();
    const from = logs.length;
    await harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slot!.at });
    rows.push({
      eventTimestamp: 1_000 + i,
      scheduledTime: slot!.at,
      cpuTime: 1,
      wallTime: 1,
      outcome: "ok",
      truncated: false,
      scriptVersionId: null,
      durableObjectId: null,
      logs: logs.slice(from),
    });
  }
  throw new Error("the chain did not end in 100 deliveries");
}

async function prepared(
  state: DurableObjectState,
  base: Migration[],
  range: Migration[],
  inject?: (at: UpgradeInjection) => void,
) {
  const driven = harnessOver(state, [...base, ...range], inject);
  driven.harness.fence(OP);
  await driven.harness.prepare(OP, base.length, await checksums(base));
  return driven;
}

const referencingOf = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ name: string }>(REFERENCING_TABLES_SQL)
    .toArray()
    .map((row) => row.name);

describe("the oracle", () => {
  for (const [label, { base, range }] of Object.entries(RANGES)) {
    for (const path of ["normal", "marker"] as const) {
      it(`is the kernel's transitions: ${label} range, ${path} path`, async () => {
        const store = freshStore();
        const result = await runInDurableObject(store, async (_instance, state) => {
          let driven = await prepared(state, base, range);
          const all = [...base, ...range];
          if (path === "marker") {
            // The marker path runs on the Store at the candidate's catalog, as a measure arms it after the normal path.
            await arm(driven.harness, OTHER_RUN, "normal", all.length);
            await deliverAll(driven, OTHER_RUN);
            await driven.harness.disarm(OP);
            driven = harnessOver(state, all);
          }
          await arm(driven.harness, RUN, path, all.length);
          const rows = await deliverAll(driven, RUN);
          await driven.harness.disarm(OP);
          const n = (await driven.harness.state(RUN)).n ?? 0;
          const probe = await driven.harness.probe([]);
          const oracle = expectedInvocations({
            path,
            pending: path === "normal" ? range.map((m) => m.name) : [],
            declared: range.every((m) => m.foreignKeys === "unchanged"),
            referencing: referencingOf(state),
          });
          const judged = evaluatePath({
            rows,
            run: RUN,
            oracle,
            n,
            windowStart: 0,
            windowEnd: 10_000,
            versionId: null,
            objectId: null,
            cpuMs: 60_000,
            finalProblems: finalStateProblems(probe, await checksums(all)),
          });
          await state.storage.deleteAlarm();
          return { judged, n, oracle, steps: judged.steps.map((s) => `${s.phase} ${s.name}`) };
        });
        expect(result.judged.failed).toEqual([]);
        expect(result.judged.incomplete).toEqual([]);
        expect(result.judged.verdict).toBe("pass");
        expect(result.n).toBe(result.oracle.length);
        expect(result.steps).toEqual(result.oracle.map((i) => `${i.phase} ${i.name}`));
      });
    }
  }

  it("expects the checks of every referencing table, in order, after an undeclared range", async () => {
    const store = freshStore();
    const oracle = await runInDurableObject(store, async (_instance, state) => {
      await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      state.storage.sql.exec("CREATE TABLE bc3 (k TEXT REFERENCES bp (k))");
      return expectedInvocations({
        path: "normal",
        pending: ["0002_bench_child"],
        declared: false,
        referencing: referencingOf(state),
      });
    });
    expect(oracle.map((i) => `${i.phase} ${i.name}${i.done ? " done" : ""}`)).toEqual([
      "bookmark bookmark",
      "apply 0002_bench_child",
      "verify bc1",
      "verify bc2",
      "verify bc3 done",
    ]);
  });
});

describe("the harness's alarm", () => {
  it("runs each successor the kernel schedules, and rejects a delivery of a slot it did not set last", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      const { armedAt } = await arm(driven.harness, RUN, "normal", 3);
      const first = slotOf(state)!;
      // A delivery comes at its slot's time or later: the clock moves past it first.
      await new Promise((done) => setTimeout(done, 5));
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: first.at });
      const successor = slotOf(state)!;
      const marker = (await driven.harness.state(RUN)).marker;
      // A late delivery of the arm's own slot, after the kernel set its successor.
      const from = driven.logs.length;
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: armedAt });
      const stale = driven.logs.slice(from);
      const after = await driven.harness.state(RUN);
      // The successor itself runs.
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: successor.at });
      const ran = await driven.harness.state(RUN);
      await state.storage.deleteAlarm();
      return {
        first,
        successor,
        marker,
        stale,
        after,
        slotAfter: slotOf(state),
        ran,
        ledgerAfterStale: after.ledgerCount,
      };
    });
    expect(seen.marker).not.toBeNull();
    expect(seen.successor.at).not.toBe(seen.first.at);
    expect(seen.stale).toEqual([
      expect.objectContaining({ event: "bench.stale", run: RUN, scheduledTime: seen.first.at }),
    ]);
    // Rejected before the counter and the kernel: one invocation counted, no file applied, the alarm still set.
    expect(seen.after.n).toBe(1);
    expect(seen.ledgerAfterStale).toBe(1);
    expect(seen.after.alarm).not.toBeNull();
    expect(seen.ran.n).toBe(2);
    expect(seen.ran.ledgerCount).toBe(2);
  });

  it("rejects a platform retry of an admitted delivery after counting it, before any kernel work", async () => {
    const store = freshStore();
    for (const [i, info] of [
      { isRetry: true, retryCount: 0 },
      { isRetry: false, retryCount: 1 },
    ].entries()) {
      // A run of its own each: the prefault fires once per run.
      const run = `${i}`.padStart(32, "a");
      const seen = await runInDurableObject(store, async (_instance, state) => {
        await state.storage.deleteAll();
        const { base, range } = RANGES.undeclared!;
        await prepared(state, base, range);
        const logs: Record<string, unknown>[] = [];
        const harness = new Harness(alarmRecorder(state).state, {
          build: BUILD,
          migrations: [...base, ...range],
          log: (entry) => logs.push(entry),
          fault: "prefault",
        });
        await harness.start(OP, run, "normal", 3);
        const at = slotOf(state)!.at;
        // The first delivery is admitted, then fails before its ordinal (the qualification's fault).
        const failed = await harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: at }).then(
          () => null,
          (error: unknown) => String(error),
        );
        const from = logs.length;
        await harness.alarm({ ...info, scheduledTime: at });
        const after = await harness.state(run);
        await state.storage.deleteAlarm();
        return { failed, logs: logs.slice(from), after, slot: slotOf(state) ?? null };
      });
      expect(seen.failed).toMatch(/the qualification fault/);
      expect(seen.logs).toEqual([expect.objectContaining({ event: "bench.alarm", run, n: 1, ...info })]);
      expect(seen.after).toMatchObject({ n: 1, rejected: 1, marker: null, ledgerCount: 1, stale: 0 });
      // The run's alarm went with the rejection.
      expect(seen.slot).toBeNull();
    }
  });

  it("counts as stale a retry of a time this run never admitted, such as another run's", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      await state.storage.deleteAll();
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      await arm(driven.harness, OTHER_RUN, "normal", 3);
      const earlier = slotOf(state)!.at;
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: earlier });
      await driven.harness.disarm(OP);
      await state.storage.deleteAlarm();
      state.storage.kv.delete("slot");
      // As the earlier run's restore leaves it: no marker.
      state.storage.sql.exec("DELETE FROM kopje_state WHERE name = 'upgrade'");
      await arm(driven.harness, RUN, "normal", 3);
      // The earlier run's retry, delayed until this run is armed.
      await driven.harness.alarm({ isRetry: true, retryCount: 1, scheduledTime: earlier });
      const after = await driven.harness.state(RUN);
      await driven.harness.disarm(OP);
      await state.storage.deleteAlarm();
      return after;
    });
    expect(seen).toMatchObject({ n: 0, rejected: null, stale: 1 });
  });

  it("rejects a platform retry of a slot the kernel has since moved as a retry, not as a stale slot", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      await state.storage.deleteAll();
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      await arm(driven.harness, RUN, "normal", 3);
      const first = slotOf(state)!.at;
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: first });
      // The kernel set its next alarm (as it reserves a recovery one before each step's work, #1761 Q3).
      const moved = slotOf(state)!.at;
      const from = driven.logs.length;
      await driven.harness.alarm({ isRetry: true, retryCount: 1, scheduledTime: first });
      const after = await driven.harness.state(RUN);
      const slot = slotOf(state) ?? null;
      const logs = driven.logs.slice(from);
      // The recovery alarm, queued before the rejection deleted it, and its slot as it stood: it never reaches the
      // kernel.
      state.storage.kv.put("slot", { at: moved, setAt: 0 });
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: moved });
      const later = await driven.harness.state(RUN);
      await driven.harness.disarm(OP);
      await state.storage.deleteAlarm();
      return { first, moved, logs, after, slot, later };
    });
    expect(seen.moved).not.toBe(seen.first);
    expect(seen.logs).toEqual([
      expect.objectContaining({ event: "bench.alarm", run: RUN, n: 2, isRetry: true, retryCount: 1 }),
    ]);
    expect(seen.after).toMatchObject({ n: 2, rejected: 2, stale: 0 });
    expect(seen.slot).toBeNull();
    expect(seen.later).toMatchObject({ n: 2, rejected: 2, stale: 1, ledgerCount: seen.after.ledgerCount });
    // The driver's wait ends at once: the retry's trace witnesses the chain's end, and the Store reports the rejection.
    const row: TraceRow = {
      eventTimestamp: 1,
      scheduledTime: seen.first,
      cpuTime: 1,
      wallTime: 1,
      outcome: "ok",
      truncated: false,
      scriptVersionId: null,
      durableObjectId: null,
      logs: seen.logs,
    };
    expect(chainEndWitnessed([row], { run: RUN, versionId: null, objectId: null })).toBe(true);
  });

  it("hands the local stand-in for the Tail each invocation's own entries, without CPU time", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      await state.storage.deleteAll();
      const { base, range } = RANGES.unreferenced!;
      await prepared(state, base, range);
      const traces: TraceRow[] = [];
      const harness = new Harness(alarmRecorder(state).state, {
        build: BUILD,
        migrations: [...base, ...range],
        log: () => {},
        localTrace: (row) => {
          traces.push(row);
          return Promise.resolve();
        },
      });
      await arm(harness, RUN, "normal", base.length + range.length);
      await harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(state)!.at });
      await harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(state)!.at });
      await harness.disarm(OP);
      await state.storage.deleteAlarm();
      return traces;
    });
    expect(seen).toHaveLength(2);
    expect(seen.map((row) => row.logs[0])).toEqual([
      expect.objectContaining({ event: "bench.alarm", run: RUN, n: 1 }),
      expect.objectContaining({ event: "bench.alarm", run: RUN, n: 2 }),
    ]);
    expect(seen.every((row) => row.cpuTime === null && row.outcome === "ok")).toBe(true);
    expect(seen.map((row) => row.logs.slice(1).map((entry) => entry["event"]))).toEqual([
      ["kopje.store.upgrade.start"],
      ["kopje.store.upgrade.step"],
    ]);
    // Each kernel entry names its invocation, even if the platform puts it in another event's trace.
    expect(seen.map((row) => row.logs.slice(1).map((entry) => entry["invocation"]))).toEqual([
      [{ run: RUN, n: 1 }],
      [{ run: RUN, n: 2 }],
    ]);
  });

  it("does nothing without a latch but log and delete the alarm", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      const driven = await prepared(state, [PLAIN], []);
      await alarmRecorder(state).state.storage.setAlarm(Date.now());
      const from = driven.logs.length;
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: 1 });
      return { logs: driven.logs.slice(from), alarm: await state.storage.getAlarm() };
    });
    expect(seen.logs).toEqual([expect.objectContaining({ event: "bench.unarmed" })]);
    expect(seen.alarm).toBeNull();
  });

  it("arms the first slot in the future, so that its delivery carries that time", async () => {
    const store = freshStore();
    const slot = await runInDurableObject(store, async (_instance, state) => {
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      await arm(driven.harness, RUN, "normal", 3);
      const set = slotOf(state)!;
      await driven.harness.disarm(OP);
      await state.storage.deleteAlarm();
      return set;
    });
    // A while after `start`, so that `start` has answered before the first alarm and stays out of the window.
    expect(slot.at - slot.setAt).toBeGreaterThanOrEqual(ARM_DELAY_MS);
  });

  it("refuses every write of an operation once a later one is fenced in, and an older fence", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      const { harness } = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      const { bookmark } = await harness.bookmark(OP);
      harness.fence(LATER_OP);
      const refusal = (call: () => unknown) =>
        Promise.resolve()
          .then(call)
          .then(
            () => null,
            (error: unknown) => String(error),
          );
      const refused = {
        start: await refusal(() => harness.start(OP, RUN, "normal", 3)),
        bookmark: await refusal(() => harness.bookmark(OP)),
        restore: await refusal(() => harness.restore(OP, bookmark)),
        disarm: await refusal(() => harness.disarm(OP)),
        seedPlan: await refusal(() => harness.seedPlan(OP, 0.001)),
        seed: await refusal(() => harness.seed(OP, 0, "0".repeat(64))),
        seedFinish: await refusal(() => harness.seedFinish(OP, "a".repeat(32), "t")),
        prepare: await refusal(() => harness.prepare(OP, 1, [])),
      };
      const olderFence = await refusal(() => harness.fence(OP));
      const probe = await harness.probe([]);
      return { refused, olderFence, latch: probe.latch, alarm: probe.alarm };
    });
    for (const refusal of Object.values(seen.refused)) {
      expect(refusal).toMatch(/is not the current one/);
    }
    expect(seen.olderFence).toMatch(/is older than the current operation/);
    expect(seen).toMatchObject({ latch: null, alarm: null });
  });

  describe("records every call between the arm and the kernel's end (the window), and none outside it", () => {
    it("records a call whose handler runs after the arm and before the first alarm, and one during the chain", async () => {
      const store = freshStore();
      const seen = await runInDurableObject(store, async (_instance, state) => {
        await state.storage.deleteAll();
        const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
        driven.harness.noteRequest("state");
        // The start that opens the window runs before the latch exists.
        driven.harness.noteRequest("start");
        await arm(driven.harness, RUN, "normal", 3);
        // A late start (a dead operation's) whose handler runs in the window.
        driven.harness.noteRequest("start");
        // Delivered with the first alarm, run before its first line.
        driven.harness.noteRequest("state");
        await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(state)!.at });
        driven.harness.noteRequest("probe");
        const overlaps = (await driven.harness.state(RUN)).overlaps;
        await driven.harness.disarm(OP);
        await state.storage.deleteAlarm();
        return overlaps;
      });
      expect(seen).toEqual({ count: 3, methods: ["start", "state", "probe"] });
    });

    it("closes the window at disarm, the chain not ended", async () => {
      const store = freshStore();
      const seen = await runInDurableObject(store, async (_instance, state) => {
        await state.storage.deleteAll();
        const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
        await arm(driven.harness, RUN, "normal", 3);
        await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(state)!.at });
        const open = state.storage.kv.get(`window:${RUN}`);
        await driven.harness.disarm(OP);
        const closed = state.storage.kv.get(`window:${RUN}`);
        await state.storage.deleteAlarm();
        return { open, closed };
      });
      expect(seen).toEqual({ open: "open", closed: "closed" });
    });

    it("records nothing after the kernel ended the chain, nor during a local trace's send", async () => {
      const store = freshStore();
      const seen = await runInDurableObject(store, async (_instance, state) => {
        await state.storage.deleteAll();
        const { base, range } = RANGES.unreferenced!;
        await prepared(state, base, range);
        const harness: Harness = new Harness(alarmRecorder(state).state, {
          build: BUILD,
          migrations: [...base, ...range],
          log: () => {},
          // A call the platform delivers while the last invocation's trace is being sent.
          localTrace: () => {
            harness.noteRequest("state");
            return Promise.resolve();
          },
        });
        await arm(harness, RUN, "normal", base.length + range.length);
        let invocations = 0;
        for (
          let now = await harness.state(RUN);
          now.marker !== null || now.alarm !== null;
          now = await harness.state(RUN)
        ) {
          await harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(state)!.at });
          invocations += 1;
        }
        const ended = { ...(await harness.state(RUN)), invocations };
        harness.noteRequest("state");
        harness.noteRequest("disarm");
        await harness.disarm(OP);
        return { ended, overlaps: (await harness.state(RUN)).overlaps };
      });
      expect(seen.ended).toMatchObject({ marker: null, alarm: null });
      // Each invocation's send but the last fell inside the window; the last one's, after the kernel's end, none.
      expect(seen.overlaps).toEqual({
        count: seen.ended.invocations - 1,
        methods: Array.from({ length: seen.ended.invocations - 1 }, () => "state"),
      });
      expect(seen.ended.invocations).toBeGreaterThan(1);
    });

    it("closes the window where a platform retry ends the chain", async () => {
      const store = freshStore();
      const seen = await runInDurableObject(store, async (_instance, state) => {
        await state.storage.deleteAll();
        const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
        await arm(driven.harness, RUN, "normal", 3);
        const first = slotOf(state)!.at;
        await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: first });
        await driven.harness.alarm({ isRetry: true, retryCount: 1, scheduledTime: first });
        driven.harness.noteRequest("disarm");
        const after = await driven.harness.state(RUN);
        await driven.harness.disarm(OP);
        await state.storage.deleteAlarm();
        return after;
      });
      expect(seen).toMatchObject({ rejected: 2, overlaps: null });
    });
  });

  it("counts a delivery of any time but the slot's exact one, or with no slot, as stale in the Store", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      await state.storage.deleteAll();
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      await arm(driven.harness, RUN, "normal", 3);
      const at = slotOf(state)!.at;
      // A platform retry is rejected as one only of a time the run admitted (above); these are first deliveries.
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: at - 2 });
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: at + 1 });
      await driven.harness.alarm(undefined);
      state.storage.kv.delete("slot");
      await driven.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: at });
      const after = await driven.harness.state(RUN);
      await driven.harness.disarm(OP);
      await state.storage.deleteAlarm();
      return { after, final: await driven.harness.state(RUN) };
    });
    expect(seen.after).toMatchObject({ n: 0, stale: 4, rejected: null });
    expect(seen.final).toMatchObject({ stale: 4 });
  });

  it("records each operation's bookmark after it, and refuses a guarded restore when the Store holds or its ledger moved", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      const { harness } = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      const before = (await harness.probe([], OP)).afterBookmark;
      const { bookmark } = await harness.bookmark(OP);
      const after = (await harness.probe([], OP)).afterBookmark;
      const other = (await harness.probe([], LATER_OP)).afterBookmark;
      const moved = await harness.restore(OP, bookmark, { ledgerCount: 2 });
      state.storage.sql.exec("INSERT INTO kopje_state (name, value) VALUES ('hold', '{}')");
      const held = await harness.restore(OP, bookmark, { ledgerCount: 1 });
      return { before, after, other, moved, held };
    });
    expect(seen).toMatchObject({ before: false, after: true, other: false });
    expect(seen.moved).toMatchObject({ refused: true, state: { ledgerCount: 1, hold: null } });
    expect(seen.held).toMatchObject({ refused: true, state: { ledgerCount: 1, hold: "{}" } });
  });

  it("refuses to arm when the Store runs another version than the driver's, or none it knows", async () => {
    const store = freshStore();
    const seen = await runInDurableObject(store, async (_instance, state) => {
      await state.storage.deleteAll();
      const { base, range } = RANGES.undeclared!;
      await prepared(state, base, range);
      const over = (version: string | null) =>
        new Harness(alarmRecorder(state).state, {
          build: BUILD,
          migrations: [...base, ...range],
          log: () => {},
          version,
        });
      const refusal = (call: () => Promise<unknown>) =>
        call().then(
          () => null,
          (error: unknown) => String(error),
        );
      const other = await refusal(() => over("v-old").start(OP, RUN, "normal", 3, "v-new"));
      const none = await refusal(() => over(null).start(OP, RUN, "normal", 3, "v-new"));
      const latchBefore = state.storage.kv.get("latch") ?? null;
      await over("v-new").start(OP, RUN, "normal", 3, "v-new");
      const latch = state.storage.kv.get("latch") ?? null;
      await over("v-new").disarm(OP);
      await state.storage.deleteAlarm();
      return { other, none, latchBefore, latch };
    });
    expect(seen.other).toMatch(/runs version v-old, not v-new/);
    expect(seen.none).toMatch(/runs version null, not v-new/);
    expect(seen.latchBefore).toBeNull();
    expect(seen.latch).toMatchObject({ run: RUN });
  });

  it("refuses to arm a Store with a latch, a marker, a hold or an alarm", async () => {
    const store = freshStore();
    const refusals = await runInDurableObject(store, async (_instance, state) => {
      const driven = await prepared(state, RANGES.undeclared!.base, RANGES.undeclared!.range);
      await arm(driven.harness, RUN, "normal", 3);
      const again = await arm(driven.harness, OTHER_RUN, "normal", 3).then(
        () => null,
        (error: unknown) => String(error),
      );
      await state.storage.deleteAlarm();
      return again;
    });
    expect(refusals).toMatch(/a latch, an alarm/);
  });
});

// The four states of a promote's recovery (A1), as the real kernel leaves them, in the fixture's terms.
describe("the states a promote's recovery decides on", () => {
  const summarize = (probe: Awaited<ReturnType<Harness["probe"]>>, previous: number, target: number) => ({
    ledger: probe.ledger.length === previous ? "previous" : probe.ledger.length === target ? "target" : "between",
    marker: probe.marker !== null,
    hold: probe.hold !== null,
    alarm: probe.alarm !== null,
    latch: probe.latch !== null,
  });
  const { base, range } = RANGES.undeclared!;
  const total = base.length + range.length;

  const cases: Record<string, (d: Driven) => Promise<void>> = {
    // The runner died once the bookmark's step had run: the marker is written, the chain goes on.
    afterBookmark: async (d) => {
      await arm(d.harness, RUN, "normal", total);
      await d.harness.alarm({ isRetry: false, retryCount: 0, scheduledTime: slotOf(d.state)!.at });
    },
    // The chain finished before the runner disarmed.
    finished: async (d) => {
      await arm(d.harness, RUN, "normal", total);
      await deliverAll(d, RUN);
    },
  };
  const injected: Record<string, UpgradeInjection> = {
    // The bookmark's step failed before it wrote the marker: a hold alone.
    holdBeforeMarker: "bookmark",
    // The last (unscoped) apply ran, then a check failed: the target ledger with a hold.
    heldVerify: "verify",
  };

  it("matches the fixture", async () => {
    const seen: Record<string, unknown> = {};
    for (const [name, run] of Object.entries(cases)) {
      const store = freshStore();
      seen[name] = await runInDurableObject(store, async (_instance, state) => {
        const driven = await prepared(state, base, range);
        await run(driven);
        const probe = await driven.harness.probe([]);
        await state.storage.deleteAlarm();
        return summarize(probe, base.length, total);
      });
    }
    for (const [name, at] of Object.entries(injected)) {
      const store = freshStore();
      seen[name] = await runInDurableObject(store, async (_instance, state) => {
        let armed = false;
        const driven = await prepared(state, base, range, (point) => {
          if (armed && point === at) {
            throw new Error(`injected at ${at}`);
          }
        });
        armed = true;
        await arm(driven.harness, RUN, "normal", total);
        await deliverAll(driven, RUN);
        const probe = await driven.harness.probe([]);
        await state.storage.deleteAlarm();
        return summarize(probe, base.length, total);
      });
    }
    expect(seen).toEqual(promoteStates);
  });
});

describe("prepare and seed", () => {
  it("brings an empty Store to a catalog, refuses a Store that is not empty, and seeds in order once", async () => {
    const store = freshStore();
    const at = MIGRATIONS.findIndex((m) => m.name === "0120_tagged_collections");
    const seen = await runInDurableObject(store, async (_instance, state) => {
      const driven = harnessOver(state, [...MIGRATIONS]);
      const catalog = await checksums(MIGRATIONS.slice(0, at));
      driven.harness.fence(OP);
      await driven.harness.prepare(OP, at, catalog);
      const again = await driven.harness.prepare(OP, at, catalog).then(
        () => null,
        (error: unknown) => String(error),
      );
      const plan = await driven.harness.seedPlan(OP, 0.0001);
      const outOfOrder = await driven.harness.seed(OP, 1, plan.digest).then(
        () => null,
        (error: unknown) => String(error),
      );
      const wrongPlan = await driven.harness.seed(OP, 0, "0".repeat(64)).then(
        () => null,
        (error: unknown) => String(error),
      );
      for (let i = 0; i < plan.total; i += 1) {
        await driven.harness.seed(OP, i, plan.digest);
      }
      const repeated = await driven.harness.seed(OP, 0, plan.digest);
      const early = await driven.harness.probe([]);
      const identity = driven.harness.seedFinish(OP, "a".repeat(32), "kopje-v0.0.0");
      const probe = await driven.harness.probe(["accounts", "ACCOUNTS", "no_such_table"]);
      return { again, outOfOrder, wrongPlan, repeated, early, identity, probe, catalog };
    });
    expect(seen.again).toMatch(/not empty/);
    expect(seen.outOfOrder).toMatch(/statement 1 asked for, 0 is next/);
    expect(seen.wrongPlan).toMatch(/no such plan/);
    expect(seen.repeated).toMatchObject({ skipped: true });
    expect(seen.early.seed).toBeNull();
    expect(seen.identity).toMatchObject({ id: "a".repeat(32), tag: "kopje-v0.0.0", scale: 0.0001 });
    expect(seen.probe.seed).toEqual(seen.identity);
    expect(seen.probe.ledger).toEqual(seen.catalog);
    expect(Object.keys(seen.probe.tables)).toEqual(["accounts"]);
    expect(seen.probe.tables["accounts"]!.rows).toBeGreaterThan(0);
    expect(seen.probe).toMatchObject({ marker: null, hold: null, alarm: null, latch: null });
  });
});

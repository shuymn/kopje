import { describe, expect, it } from "vitest";

import { decodeQuoted, emptyNamedTables, namedIdentifiers } from "../bench/migration-cpu/coverage.mjs";
import {
  bindTraces,
  chainEndWitnessed,
  evaluatePath,
  expectedInvocations,
  finalStateProblems,
  type Invocation,
  lastWitnessed,
  ordinalsOf,
  overallVerdict,
  pathWindow,
  screenThreshold,
  type TraceRow,
  WINDOW_SLACK_MS,
} from "../bench/migration-cpu/evaluate.mjs";

// The release screen's judgement of one path (bench/migration-cpu/evaluate.mjs) and its coverage names
// (bench/migration-cpu/coverage.mjs): the threshold's edges, binding and completeness, the final state, the record's
// verdict, and the tables a range names. test/bench-cpu-harness.test.ts holds the oracle to the kernel itself.

const RUN = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const IDS = { run: RUN, versionId: null, objectId: null };
const START = 100_000;
const CATALOG = [
  { name: "0001_a", checksum: "a" },
  { name: "0002_b", checksum: "b" },
];
const ORACLE = expectedInvocations({ path: "normal", pending: ["0002_b"], declared: false, referencing: ["c1", "c2"] });

// The trace the harness and the kernel would leave for `invocation`, as the ordinal-th invocation of `run`.
function trace(
  invocation: Invocation,
  ordinal: number,
  over: Partial<TraceRow> = {},
  bench: Record<string, unknown> = {},
): TraceRow {
  const kernel: Record<string, unknown>[] =
    invocation.phase === "bookmark"
      ? [
          {
            event: "kopje.store.upgrade.start",
            pending: invocation.pending,
            foreignKeyCheck: invocation.foreignKeyCheck,
          },
        ]
      : invocation.phase === "finish"
        ? []
        : [{ event: "kopje.store.upgrade.step", step: invocation.name, phase: invocation.phase, attempt: 1 }];
  if (invocation.done) {
    kernel.push({ event: "kopje.store.upgrade.done" });
  }
  // The harness stamps each kernel entry with the invocation it ran in.
  const stamp = { run: bench["run"] ?? RUN, n: bench["n"] ?? ordinal };
  return {
    eventTimestamp: START + ordinal,
    scheduledTime: START + ordinal,
    cpuTime: 10,
    wallTime: 12,
    outcome: "ok",
    truncated: false,
    scriptVersionId: null,
    durableObjectId: null,
    logs: [
      { event: "bench.alarm", run: RUN, n: ordinal, isRetry: false, retryCount: 0, ...bench },
      ...kernel.map((entry) => ({ ...entry, invocation: stamp })),
    ],
    ...over,
  };
}

const traces = (oracle: Invocation[] = ORACLE) => oracle.map((invocation, i) => trace(invocation, i + 1));
const CLEAN = { ledger: CATALOG, marker: null, hold: null, alarm: null, latch: null };

function judge(rows: TraceRow[], over: Partial<Parameters<typeof evaluatePath>[0]> = {}) {
  return evaluatePath({
    rows,
    run: RUN,
    oracle: ORACLE,
    n: ORACLE.length,
    windowStart: START - WINDOW_SLACK_MS,
    windowEnd: START + 600_000,
    versionId: null,
    objectId: null,
    cpuMs: 60_000,
    finalProblems: [],
    ...over,
  });
}

describe("the screen (C1)", () => {
  it("is cpu_ms / 2 / 40", () => {
    expect(screenThreshold(60_000)).toBe(750);
    expect(screenThreshold(120_000)).toBe(1_500);
  });

  for (const [cpuMs, edge] of [
    [60_000, 750],
    [120_000, 1_500],
  ] as const) {
    it(`passes ${edge} ms and fails ${edge + 1} ms at cpu_ms ${cpuMs}`, () => {
      const at = (cpu: number) => {
        const rows = traces();
        rows[1] = { ...rows[1]!, cpuTime: cpu };
        return judge(rows, { cpuMs });
      };
      expect(at(edge).verdict).toBe("pass");
      const over = at(edge + 1);
      expect(over.verdict).toBe("failed");
      expect(over.failed).toEqual([expect.stringMatching(/ordinal 2 \(apply 0002_b\): cpuTime \d+ ms is over/)]);
    });
  }

  for (const cpuTime of [undefined, "10", null, Number.NaN]) {
    it(`fails a cpuTime of ${String(cpuTime)}`, () => {
      const rows = traces();
      rows[0] = { ...rows[0]!, cpuTime };
      expect(judge(rows).failed).toEqual(["ordinal 1: no numeric cpuTime"]);
    });
  }
});

describe("binding and completeness (C4)", () => {
  it("passes a complete chain", () => {
    const judged = judge(traces());
    expect(judged).toMatchObject({ verdict: "pass", failed: [], incomplete: [] });
    expect(judged.largest).toMatchObject({ phase: "bookmark", cpuTime: 10 });
  });

  it("ignores a trace of another run", () => {
    const rows = [...traces(), trace(ORACLE[1]!, 1, {}, { run: OTHER })];
    expect(judge(rows)).toMatchObject({ verdict: "pass", other: 1 });
  });

  it("fails an unidentified trace inside the window's slack and ignores one before it", () => {
    const unarmed = (at: number): TraceRow => ({
      ...trace(ORACLE[0]!, 1),
      eventTimestamp: at,
      logs: [{ event: "bench.unarmed", isRetry: false, retryCount: 0 }],
    });
    expect(judge([...traces(), unarmed(START - 20_000)]).verdict).toBe("failed");
    expect(judge([...traces(), unarmed(START - 40_000)]).verdict).toBe("pass");
    // The end of the window has the same slack as its start.
    const window = pathWindow(START, START + 600_000);
    expect(judge([...traces(), unarmed(START + 600_000 + 20_000)], window).verdict).toBe("failed");
    expect(judge([...traces(), unarmed(START + 600_000 + 40_000)], window).verdict).toBe("pass");
    // A trace with no entry at all (a cut log) is unidentified as well.
    expect(judge([...traces(), { ...unarmed(START + 5), logs: [] }]).verdict).toBe("failed");
  });

  it("fails a path with an entry of its run in another event's trace, and binds no path to that trace", () => {
    const other = (row: TraceRow, logs = row.logs): TraceRow => ({ ...row, scheduledTime: null, logs, kind: "other" });
    // The alarm trace whole, and another event holding a copy of its step: still failed, the alarm's CPU unproven.
    const step = trace(ORACLE[1]!, 2);
    const judged = judge([...traces(), other(step, step.logs.slice(1))]);
    expect(judged).toMatchObject({ verdict: "failed", other: 0 });
    expect(judged.failed).toEqual([
      expect.stringMatching(/^ordinal 2: its kopje.store.upgrade.step entry is in another/),
    ]);
    // The alarm's own bench.alarm entry in another event's trace (its alarm trace left with no entry).
    expect(judge([...traces(), other(step, step.logs.slice(0, 1))]).failed).toEqual([
      expect.stringMatching(/^ordinal 2: its bench.alarm entry is in another event's trace/),
    ]);
    // Another run's entries in another event's trace are not this path's.
    expect(judge([...traces(), other(trace(ORACLE[1]!, 2, {}, { run: OTHER }))]).verdict).toBe("pass");
  });

  it("fails a kernel entry that names another invocation, or none, and does not credit its step", () => {
    const restamped = (stamp: unknown): TraceRow => {
      const row = trace(ORACLE[1]!, 2);
      return { ...row, logs: row.logs.map((e, i) => (i === 0 ? e : { ...e, invocation: stamp })) };
    };
    for (const stamp of [{ run: OTHER, n: 2 }, { run: RUN, n: 3 }, undefined]) {
      const rows = traces().map((row, i) => (i === 1 ? restamped(stamp) : row));
      const judged = judge(rows);
      expect(judged.verdict).toBe("failed");
      expect(judged.failed).toContain("ordinal 2: 1 kernel entries name another invocation, or none");
      expect(judged.failed).toContain("ordinal 2: ran no step, the oracle expects apply 0002_b");
      expect(lastWitnessed(rows, IDS, ORACLE)).toBe(true);
    }
    // The last invocation's trace with a foreign stamp is no witness.
    const last = traces().map((row, i, all) =>
      i === all.length - 1
        ? { ...row, logs: row.logs.map((e, j) => (j === 0 ? e : { ...e, invocation: { run: RUN, n: 1 } })) }
        : row,
    );
    expect(lastWitnessed(last, IDS, ORACLE)).toBe(false);
  });

  it("fails an ordinal another event of the Store started during, and not one before it", () => {
    const store = (at: number): TraceRow => ({
      ...trace(ORACLE[0]!, 1),
      eventTimestamp: at,
      logs: [],
      durableObjectId: "do1",
      kind: "other",
      source: { event: "jsrpc call" },
    });
    const ids = { objectId: "do1" };
    // Each trace lasts 1 ms here: the ordinal 2 trace runs from START + 2 to START + 3.
    const short = () => traces().map((row) => ({ ...row, wallTime: 1 }));
    expect(judge([...short(), store(START + 2.5)], ids).failed).toEqual([
      `ordinal 2: another event of the Store started during it (jsrpc call at ${START + 2.5}), which took its CPU from then on`,
    ]);
    expect(judge([...short(), store(START + 0.5)], ids).verdict).toBe("pass");
    expect(chainEndWitnessed(traces(), IDS)).toBe(true);
  });

  it("collects and witnesses only the deployment's alarm traces of the run", () => {
    const foreign = traces().map((row): TraceRow => ({ ...row, scriptVersionId: "v-old" }));
    const ids = { ...IDS, versionId: "v-new" };
    expect(ordinalsOf(foreign, ids)).toEqual([]);
    expect(lastWitnessed(foreign, ids, ORACLE)).toBe(false);
    expect(chainEndWitnessed(foreign, ids)).toBe(false);
    expect(chainEndWitnessed(traces().slice(0, -1), IDS)).toBe(false);
  });

  it("collects and witnesses only alarm traces of the run, never another event's", () => {
    const asOther = traces().map((row): TraceRow => ({ ...row, scheduledTime: null, kind: "other" }));
    expect(ordinalsOf(asOther, IDS)).toEqual([]);
    expect(lastWitnessed(asOther, IDS, ORACLE)).toBe(false);
    expect(ordinalsOf(traces(), IDS)).toEqual(ORACLE.map((_, i) => i + 1));
  });

  it("fails a platform retry by either field, a kernel attempt above 1, and an outcome other than ok", () => {
    const fails = (row: TraceRow) => {
      const rows = traces();
      rows[1] = row;
      return judge(rows).failed;
    };
    expect(fails(trace(ORACLE[1]!, 2, {}, { isRetry: true, retryCount: 0 }))).toEqual([
      "ordinal 2: a platform retry, or no retry field (isRetry true)",
    ]);
    expect(fails(trace(ORACLE[1]!, 2, {}, { isRetry: undefined }))).toEqual([
      "ordinal 2: a platform retry, or no retry field (isRetry undefined)",
    ]);
    expect(fails(trace(ORACLE[1]!, 2, {}, { retryCount: Number.NaN }))).toEqual([
      "ordinal 2: a platform retry (retryCount NaN)",
    ]);
    expect(fails(trace(ORACLE[1]!, 2, {}, { isRetry: false, retryCount: 1 }))).toEqual([
      "ordinal 2: a platform retry (retryCount 1)",
    ]);
    const retried = trace(ORACLE[1]!, 2);
    retried.logs[1] = { ...retried.logs[1], attempt: 2 };
    expect(fails(retried)).toEqual(["ordinal 2: a kernel step attempt above 1 (2)"]);
    expect(fails(trace(ORACLE[1]!, 2, { outcome: "exceededCpu" }))).toEqual(["ordinal 2: outcome exceededCpu"]);
  });

  it("fails a truncated trace, and one that logs more than one kernel step", () => {
    const fails = (row: TraceRow) => {
      const rows = traces();
      rows[1] = row;
      return judge(rows).failed;
    };
    expect(fails(trace(ORACLE[1]!, 2, { truncated: true }))).toEqual(["ordinal 2: the Tail truncated the trace"]);
    const twice = trace(ORACLE[1]!, 2);
    twice.logs.push({
      event: "kopje.store.upgrade.step",
      step: "0099_extra",
      phase: "apply",
      attempt: 1,
      invocation: { run: RUN, n: 2 },
    });
    expect(fails(twice)).toEqual(["ordinal 2: more than one kernel step in one invocation"]);
  });

  it("fails two traces of one ordinal", () => {
    expect(judge([...traces(), trace(ORACLE[1]!, 2)]).failed).toEqual(["two traces claim ordinal 2"]);
  });

  it("is incomplete when an ordinal up to the counter has no trace", () => {
    const rows = traces();
    // Ordinals 1..4 of a counter at 5.
    const four = judge(rows.slice(0, 4), { n: 5, oracle: [...ORACLE, ...ORACLE.slice(0, 1)] });
    expect(four.verdict).toBe("incomplete");
    expect(four.incomplete).toContain("ordinal 5 of 5 has no trace");
    // Ordinals 1, 2 and 4 of a counter at 4.
    const gap = judge([rows[0]!, rows[1]!, rows[3]!]);
    expect(gap).toMatchObject({ verdict: "incomplete", incomplete: ["ordinal 3 of 4 has no trace"] });
  });

  it("fails an invocation other than the oracle's at its ordinal, and one past the oracle", () => {
    const rows = traces();
    rows[2] = trace(ORACLE[3]!, 3);
    expect(judge(rows).failed).toEqual(["ordinal 3: ran verify c2 (done), the oracle expects verify c1"]);
    expect(judge([...traces(), trace(ORACLE[3]!, 5)], { n: 5 }).failed).toEqual([
      "ordinal 5: verify c2 (done), beyond the oracle's 4 invocations",
    ]);
  });

  it("fails an alarm trace in the window of another version or none, and ignores one outside it", () => {
    const versioned = (version: string | null) => traces().map((row) => ({ ...row, scriptVersionId: version }));
    expect(judge(versioned("v-new"), { versionId: "v-new", objectId: "o" }).verdict).toBe("pass");
    for (const version of ["v-old", null]) {
      const judged = judge(versioned(version), { versionId: "v-new" });
      expect(judged.verdict).toBe("failed");
      expect(judged.failed).toContain(
        `an alarm trace in the window of version ${String(version)}, not this deploy's v-new (at ${START + 1})`,
      );
    }
    // Locally no version is known: an absent one binds.
    expect(judge(versioned(null)).verdict).toBe("pass");
    const before = traces().map((row) => ({ ...row, scriptVersionId: "v-old", eventTimestamp: 1 }));
    expect(judge([...versioned("v-new"), ...before], { versionId: "v-new" })).toMatchObject({
      verdict: "pass",
      other: 4,
    });
    const otherObject = versioned("v-new").map((row) => ({ ...row, durableObjectId: "o2" }));
    expect(judge(otherObject, { versionId: "v-new", objectId: "o" })).toMatchObject({
      verdict: "incomplete",
      other: 4,
    });
  });

  describe("an unidentified alarm delivery the platform canceled (#1761, run 20)", () => {
    const rows = () =>
      traces().map((row) => ({ ...row, scriptVersionId: "v", logTimes: row.logs.map(() => row.eventTimestamp!) }));
    // The chain's end: the last bound invocation's start and wall time.
    const end = () => {
      const last = rows().at(-1)!;
      return last.eventTimestamp! + (last.wallTime as number);
    };
    const canceled = (over: Partial<TraceRow> = {}): TraceRow => ({
      eventTimestamp: end() + 3,
      scheduledTime: end() - 500,
      cpuTime: 0,
      wallTime: 2,
      outcome: "canceled",
      truncated: false,
      scriptVersionId: "v",
      durableObjectId: null,
      logs: [],
      logCount: 0,
      ...over,
    });

    it("passes after the chain's end, with no line and no CPU, and is counted", () => {
      expect(judge([...rows(), canceled()], { versionId: "v" })).toMatchObject({ verdict: "pass", afterChain: 1 });
    });

    it.each([
      ["before the chain's end", { eventTimestamp: end() - 1 }],
      ["in the chain's last millisecond", { eventTimestamp: end() }],
      ["within the truncations' 2 ms after the recorded end", { eventTimestamp: end() + 2 }],
      ["with CPU", { cpuTime: 1 }],
      ["with a line", { logs: [{ event: "kopje.store.upgrade.step" }] }],
      ["with a line the collector filtered out", { logCount: 1 }],
      ["without its line count", { logCount: undefined }],
      ["truncated", { truncated: true }],
      ["not canceled", { outcome: "exception" }],
      ["without a start", { eventTimestamp: null }],
    ] as [string, Partial<TraceRow>][])("fails %s", (_label, over) => {
      const judged = judge([...rows(), canceled(over)], { versionId: "v" });
      expect(judged.verdict).toBe("failed");
      expect(judged.afterChain).toBe(0);
    });

    it("fails one of another version, and one when no invocation is bound or one has no time", () => {
      expect(judge([...rows(), canceled({ scriptVersionId: "w" })], { versionId: "v" }).verdict).toBe("failed");
      expect(judge([canceled()], { versionId: "v" }).verdict).toBe("failed");
      const timeless = rows().map((row, i) => (i === 0 ? { ...row, wallTime: undefined } : row));
      expect(judge([...timeless, canceled()], { versionId: "v" }).verdict).toBe("failed");
    });

    it("fails one that a bound invocation's line logged after, or when one has no log times", () => {
      const lateLine = rows().map((row, i) => (i === 0 ? { ...row, logTimes: row.logs.map(() => end() + 5) } : row));
      expect(judge([...lateLine, canceled()], { versionId: "v" }).verdict).toBe("failed");
      expect(judge([...lateLine, canceled({ eventTimestamp: end() + 6 })], { versionId: "v" }).verdict).toBe("pass");
      // Lines kept without their log times: the last moment is not known.
      const timesLost = rows().map((row, i) => (i === 0 ? { ...row, logTimes: [] } : row));
      expect(judge([...timesLost, canceled()], { versionId: "v" }).verdict).toBe("failed");
      const untimed = rows().map((row, i) => {
        if (i !== 0) {
          return row;
        }
        const { logTimes: _times, ...bare } = row;
        return bare;
      });
      expect(judge([...untimed, canceled()], { versionId: "v" }).verdict).toBe("failed");
    });
  });

  it("fails a stale delivery of the run", () => {
    const stale = { ...trace(ORACLE[0]!, 1), logs: [{ event: "bench.stale", run: RUN, scheduledTime: 5 }] };
    expect(judge([...traces(), stale]).failed).toEqual(["a delivery of a slot the run did not set (scheduled 5)"]);
  });

  it("finds the last oracle invocation witnessed only when its trace is in", () => {
    expect(lastWitnessed(traces(), IDS, ORACLE)).toBe(true);
    expect(lastWitnessed(traces().slice(0, 3), IDS, ORACLE)).toBe(false);
    expect(
      bindTraces(traces(), { run: RUN, windowStart: 0, windowEnd: 1, versionId: null, objectId: null }).ours,
    ).toHaveLength(4);
  });
});

describe("the oracle's shapes", () => {
  it("finishes on the last declared apply, on the last check, or standalone", () => {
    const names = (list: Invocation[]) => list.map((i) => `${i.phase} ${i.name}${i.done ? "!" : ""}`);
    expect(
      names(expectedInvocations({ path: "normal", pending: ["a", "b"], declared: true, referencing: ["t"] })),
    ).toEqual(["bookmark bookmark", "apply a", "apply b!"]);
    expect(names(expectedInvocations({ path: "normal", pending: ["a"], declared: false, referencing: [] }))).toEqual([
      "bookmark bookmark",
      "apply a",
      "finish finish!",
    ]);
    expect(
      names(expectedInvocations({ path: "marker", pending: [], declared: false, referencing: ["t", "u"] })),
    ).toEqual(["verify t", "verify u!"]);
    expect(names(expectedInvocations({ path: "marker", pending: [], declared: false, referencing: [] }))).toEqual([
      "finish finish!",
    ]);
  });
});

describe("the final state (C6)", () => {
  it("is the candidate's ledger and nothing left", () => {
    expect(finalStateProblems(CLEAN, CATALOG)).toEqual([]);
    expect(finalStateProblems({ ...CLEAN, hold: "{}" }, CATALOG)).toEqual(['a hold is left: "{}"']);
    expect(finalStateProblems({ ...CLEAN, marker: "{}" }, CATALOG)).toEqual(["a marker is left"]);
    expect(finalStateProblems({ ...CLEAN, alarm: 5 }, CATALOG)).toEqual(["an alarm is left"]);
    expect(finalStateProblems({ ...CLEAN, latch: {} }, CATALOG)).toEqual(["a latch is left"]);
    const differing = [CATALOG[0]!, { name: "0002_b", checksum: "c" }];
    expect(finalStateProblems({ ...CLEAN, ledger: differing }, CATALOG)).toEqual([
      "the ledger is not the candidate's catalog (2 rows for 2; first difference at 1)",
    ]);
  });

  it("fails a path whose traces all passed", () => {
    expect(judge(traces(), { finalProblems: ["a hold is left"] })).toMatchObject({
      verdict: "failed",
      failed: ["final state: a hold is left"],
    });
  });
});

describe("the record's verdict (C17)", () => {
  it("passes only when both paths passed", () => {
    const pass = { verdict: "pass" };
    expect(overallVerdict({ normal: pass, marker: pass })).toBe("pass");
    expect(overallVerdict({ normal: pass, marker: { verdict: "failed" } })).toBe("failed");
    expect(overallVerdict({ normal: pass, marker: { verdict: "incomplete" } })).toBe("incomplete");
    expect(overallVerdict({ normal: pass, marker: null })).toBe("incomplete");
  });
});

describe("the tables a range names (C10)", () => {
  const TABLES = { quiet: { rows: 0 }, busy: { rows: 3 } };
  const empty = (sql: string, accepted: string[] = []) => emptyNamedTables(namedIdentifiers([sql]), TABLES, accepted);

  it("refuses an empty table the range updates, however it is quoted", () => {
    for (const sql of [
      "UPDATE quiet SET k = 1;",
      'UPDATE "quiet" SET k = 1;',
      "UPDATE `quiet` SET k = 1;",
      "UPDATE [quiet] SET k = 1;",
      "UPDATE QUIET SET k = 1;",
    ]) {
      expect(empty(sql), sql).toEqual({ refused: ["quiet"], accepted: [] });
    }
  });

  it("decodes a doubled quote inside a quoted name", () => {
    expect(decodeQuoted('x "t""x" y', 2)).toBe('t"x');
    expect(decodeQuoted("`a``b`", 0)).toBe("a`b");
    expect(decodeQuoted("[a]]", 0)).toBe("a");
    expect(namedIdentifiers(['UPDATE "t""x" SET a = 1'])).toContain('t"x');
  });

  it("does not see a name in a comment or a string", () => {
    expect(empty("-- quiet\nUPDATE busy SET k = 'quiet'; /* quiet */")).toEqual({ refused: [], accepted: [] });
  });

  it("accepts a table named by --accept-empty, and leaves alone a table with rows or one the Store lacks", () => {
    expect(empty("UPDATE quiet SET k = 1;", ["QUIET"])).toEqual({ refused: [], accepted: ["quiet"] });
    expect(empty("UPDATE busy SET k = 1; CREATE TABLE fresh (k TEXT);")).toEqual({ refused: [], accepted: [] });
  });
});

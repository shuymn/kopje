// The release screen's judgement of one armed path (#1761): the oracle of the invocations the kernel runs, which traces
// are the path's, and the verdict. Pure: `run.mjs` feeds it the collector's rows (`trace.ts`) and the Store's final
// state, and test/bench-cpu-harness.test.ts holds the oracle to the kernel's own transitions.
//
// Oracle (StoreKernel.upgrade, src/platform/store-kernel.ts):
//   normal path (files f1..fn pending, no marker): the bookmark (its start log names the pending files and
//     `foreignKeyCheck` "skipped" when every file is declared, otherwise "store"), then apply f1..fn. Declared: the last
//     apply finishes. Otherwise a verify of each referencing table (REFERENCING_TABLES_SQL's order), the last one
//     finishing; with none, a standalone finish.
//   marker path (a marker without a plan, nothing pending): a verify of each referencing table, the last finishing;
//     with none, a standalone finish.
//
// Binding: a trace is the path's when it is an alarm invocation's (not `kind: "other"`) and its first entry is the
// harness's bench.alarm (or bench.stale) naming the path's run; another run's is ignored, as is one whose populated
// version or object id is not the deployment's or the Store's. Any other alarm trace (bench.unarmed, no entry, a cut
// log) is unidentified, and fails the path when its time lies in [start sent − WINDOW_SLACK_MS, the end of the Tail
// wait + WINDOW_SLACK_MS] (or it has none). The collection, the barrier and the verdict use this one rule.
//
// Attribution: workerd charges an object's logs and resource use to its newest unfinished incoming request
// (IoContext::getCurrentIncomingRequest), so a request arriving during an alarm takes the alarm's later entries and
// CPU into its own trace. Every kernel entry carries the alarm invocation it ran in (`invocation: {run, n}`): one that
// names another invocation, or none, makes its trace fail; an entry of the run found in another event's trace, or
// another event of the Store that started during one of the path's alarms (it took that alarm's CPU from its start),
// fails the path.
//
// Verdict: failed when a trace of the path is not ok, is truncated, is a platform retry or lacks the retry fields, logs
// more than one kernel step, a kernel attempt above 1 or a failure, has no numeric cpuTime or one above the screen, or
// runs another invocation than the oracle's at its ordinal; when two traces claim one ordinal; when a delivery was
// stale; when an unidentified trace falls in the window; when a kernel entry in a trace names another invocation or
// none, or an entry of the run is in another event's trace; or when the final state is not the candidate's. Incomplete
// when an ordinal in 1..N or an oracle invocation has no trace. Pass otherwise.

// The screen's growth factor from scale 0.1 to 1 (D3), and the slack around a path's window for host clock skew.
export const F = 40;
export const WINDOW_SLACK_MS = 30_000;

/**
 * The screening threshold S = cpu_ms / 2 / F.
 * @param {number} cpuMs the shipped `limits.cpu_ms`
 */
export function screenThreshold(cpuMs) {
  return cpuMs / 2 / F;
}

/**
 * @typedef {{ phase: "bookmark" | "apply" | "verify" | "finish", name: string, done: boolean,
 *   foreignKeyCheck?: "skipped" | "store", pending?: string[] }} Invocation
 */

/**
 * The invocations the kernel runs for a path, in order.
 * @param {{ path: "normal" | "marker", pending: string[], declared: boolean, referencing: string[] }} input
 * @returns {Invocation[]}
 */
export function expectedInvocations({ path, pending, declared, referencing }) {
  /** @type {Invocation[]} */
  const list = [];
  if (path === "normal") {
    if (pending.length === 0) {
      throw new Error("the normal path needs a pending file");
    }
    list.push({
      phase: "bookmark",
      name: "bookmark",
      done: false,
      foreignKeyCheck: declared ? "skipped" : "store",
      pending,
    });
    for (const name of pending) {
      list.push({ phase: "apply", name, done: false });
    }
    if (declared) {
      /** @type {Invocation} */ (list.at(-1)).done = true;
      return list;
    }
  }
  for (const name of referencing) {
    list.push({ phase: "verify", name, done: false });
  }
  if (referencing.length === 0) {
    list.push({ phase: "finish", name: "finish", done: true });
  } else {
    /** @type {Invocation} */ (list.at(-1)).done = true;
  }
  return list;
}

/**
 * @typedef {{ eventTimestamp: number | null, scheduledTime: number | null, cpuTime: unknown, wallTime: unknown,
 *   outcome: string, truncated?: boolean, scriptVersionId: string | null, durableObjectId: string | null,
 *   logs: Record<string, unknown>[], kind?: "other", source?: { event: string }, logTimes?: number[],
 *   logCount?: number }} TraceRow
 */

/**
 * The path's traces, the unidentified ones in its window, the alarm traces in its window of another version or none
 * (`unversioned`: a deployment's alarms all carry its version), and how many were another run's.
 * @param {TraceRow[]} rows
 * @param {{ run: string, windowStart: number, windowEnd: number, versionId: string | null, objectId: string | null }} at
 */
export function bindTraces(rows, { run, windowStart, windowEnd, versionId, objectId }) {
  /** @type {TraceRow[]} */
  const ours = [];
  /** @type {TraceRow[]} */
  const unidentified = [];
  /** @type {TraceRow[]} */
  const unversioned = [];
  let other = 0;
  for (const row of rows) {
    if (row.kind === "other") {
      // Not an alarm invocation: never bound to a path (an entry of the run in it fails the path: misplacedOf).
      continue;
    }
    const ids = { run, versionId, objectId };
    const first = row.logs[0];
    // A stale delivery of the run is bound too, to fail the path; any other trace naming a run is another run's.
    const stale =
      first?.event === "bench.stale" && first.run === run && ofVersion(row, versionId) && !foreignTo(row, ids);
    const named = first?.event === "bench.alarm" || first?.event === "bench.stale";
    const inWindow =
      row.eventTimestamp === null || (row.eventTimestamp >= windowStart && row.eventTimestamp <= windowEnd);
    if (isAlarmOf(row, ids) || stale) {
      ours.push(row);
    } else if (inWindow && !ofVersion(row, versionId)) {
      unversioned.push(row);
    } else if (named || foreignTo(row, ids)) {
      other += 1;
    } else if (inWindow) {
      unidentified.push(row);
    }
  }
  return { ours, unidentified, unversioned, other };
}

/**
 * @typedef {{ run: string, versionId: string | null, objectId: string | null }} PathIds the run, the deployment's
 *   version and the Store's object id (null when not known: locally)
 */

/**
 * Whether `row` carries a populated version or object id other than the deployment's or the Store's.
 * @param {TraceRow} row
 * @param {{ versionId: string | null, objectId: string | null }} ids
 */
function foreignTo(row, { versionId, objectId }) {
  return (
    (row.scriptVersionId !== null && versionId !== null && row.scriptVersionId !== versionId) ||
    (row.durableObjectId !== null && objectId !== null && row.durableObjectId !== objectId)
  );
}

/**
 * Whether `row` carries the deployment's version: always when it is not known (locally); a trace without a version is
 * never the deployment's.
 * @param {TraceRow} row
 * @param {string | null} versionId
 */
function ofVersion(row, versionId) {
  return versionId === null || row.scriptVersionId === versionId;
}

/**
 * Whether `row` is an alarm invocation of the path by its own stamp: an alarm trace of the deployment's version and the
 * Store whose first entry is the harness's bench.alarm naming the run. The one rule the chain's end, the collection,
 * the barrier and the verdict bind by.
 * @param {TraceRow} row
 * @param {PathIds} ids
 */
export function isAlarmOf(row, ids) {
  const first = row.logs[0];
  return (
    row.kind !== "other" &&
    first?.event === "bench.alarm" &&
    first.run === ids.run &&
    ofVersion(row, ids.versionId) &&
    !foreignTo(row, ids)
  );
}

/**
 * Whether the path's chain is witnessed ended: an alarm trace of the path whose kernel entries, all its own, finish
 * or fail the upgrade, or a platform retry of the run (which the harness rejects, ending the chain). An entry in
 * another event's trace is never a witness.
 * @param {TraceRow[]} rows
 * @param {PathIds} ids
 */
export function chainEndWitnessed(rows, ids) {
  return rows.some((row) => {
    if (!isAlarmOf(row, ids)) {
      return false;
    }
    const first = /** @type {Record<string, unknown>} */ (row.logs[0]);
    if (first.isRetry !== false || first.retryCount !== 0) {
      return true;
    }
    const { invocation, failed, foreign } = invocationOf(row);
    return foreign === 0 && (failed || invocation?.done === true);
  });
}

/**
 * The Store's other events that started during one of the path's alarms (each took that alarm's CPU from its start):
 * `{ordinal, at, event}` for each.
 * @param {TraceRow[]} rows
 * @param {PathIds} ids
 */
function overlapsOf(rows, ids) {
  /** @type {{ ordinal: unknown, at: number, event: string }[]} */
  const found = [];
  const alarms = rows.filter((row) => isAlarmOf(row, ids));
  for (const other of rows) {
    if (
      other.kind !== "other" ||
      other.durableObjectId === null ||
      (ids.objectId !== null && other.durableObjectId !== ids.objectId) ||
      other.eventTimestamp === null
    ) {
      continue;
    }
    for (const alarm of alarms) {
      if (
        alarm.eventTimestamp !== null &&
        typeof alarm.wallTime === "number" &&
        other.eventTimestamp >= alarm.eventTimestamp &&
        other.eventTimestamp < alarm.eventTimestamp + alarm.wallTime
      ) {
        found.push({ ordinal: alarm.logs[0]?.n, at: other.eventTimestamp, event: other.source?.event ?? "unknown" });
      }
    }
  }
  return found;
}

/**
 * The run's entries in other events' traces: each `{at, ordinal, event}` (ordinal null when the entry names none).
 * @param {TraceRow[]} rows
 * @param {string} run
 */
export function misplacedOf(rows, run) {
  /** @type {{ at: number | null, ordinal: number | null, event: string }[]} */
  const found = [];
  for (const row of rows) {
    if (row.kind !== "other") {
      continue;
    }
    for (const entry of row.logs) {
      const stamp = /** @type {{ run?: unknown, n?: unknown } | undefined} */ (entry.invocation);
      const ours = entry.event === "bench.alarm" ? entry.run === run : stamp?.run === run;
      if (ours) {
        const ordinal = entry.event === "bench.alarm" ? entry.n : stamp?.n;
        found.push({
          at: row.eventTimestamp,
          ordinal: typeof ordinal === "number" ? ordinal : null,
          event: String(entry.event),
        });
      }
    }
  }
  return found;
}

/**
 * The invocation a trace of the path ran, from the kernel's entries in it that name its own invocation (the bench.alarm
 * entry's run and n); null when it logged no step. `foreign` counts the kernel entries that name another invocation or
 * none.
 * @param {TraceRow} row
 * @returns {{ invocation: Invocation | null, attempts: number[], failed: boolean, extra: boolean, foreign: number }}
 */
function invocationOf(row) {
  const bench = row.logs[0];
  const own = (/** @type {Record<string, unknown>} */ e) => {
    const stamp = /** @type {{ run?: unknown, n?: unknown } | undefined} */ (e.invocation);
    return stamp?.run === bench?.run && stamp?.n === bench?.n && bench?.n !== undefined;
  };
  const entries = row.logs.slice(1).filter(own);
  const foreign = row.logs.length - 1 - entries.length;
  const count = (/** @type {string} */ event) => entries.filter((e) => e.event === event).length;
  const starts = count("kopje.store.upgrade.start");
  const stepCount = count("kopje.store.upgrade.step");
  // One invocation runs one step: more than one start, step or done, or a start beside a step, is not the kernel's.
  const extra = starts > 1 || stepCount > 1 || starts + stepCount > 1 || count("kopje.store.upgrade.done") > 1;
  const attempts = entries
    .filter((e) => e.event === "kopje.store.upgrade.step")
    .map((e) => (typeof e.attempt === "number" ? e.attempt : Number.NaN));
  const failed = entries.some((e) => e.event === "kopje.store.upgrade.failed");
  const done = entries.some((e) => e.event === "kopje.store.upgrade.done");
  const start = entries.find((e) => e.event === "kopje.store.upgrade.start");
  const step = entries.find((e) => e.event === "kopje.store.upgrade.step");
  /** @type {Invocation | null} */
  let invocation = null;
  if (start !== undefined) {
    invocation = {
      phase: "bookmark",
      name: "bookmark",
      done,
      foreignKeyCheck: /** @type {"skipped" | "store"} */ (start.foreignKeyCheck),
      pending: /** @type {string[]} */ (start.pending),
    };
  } else if (step !== undefined) {
    invocation = {
      phase: /** @type {"apply" | "verify"} */ (step.phase),
      name: String(step.step),
      done,
    };
  } else if (done) {
    invocation = { phase: "finish", name: "finish", done };
  }
  return { invocation, attempts, failed, extra, foreign };
}

/** @param {Invocation} a @param {Invocation} b */
function sameInvocation(a, b) {
  return (
    a.phase === b.phase &&
    a.name === b.name &&
    a.done === b.done &&
    (a.phase !== "bookmark" ||
      (a.foreignKeyCheck === b.foreignKeyCheck && JSON.stringify(a.pending) === JSON.stringify(b.pending)))
  );
}

/** @param {Invocation | null} i */
function describe(i) {
  return i === null ? "no step" : `${i.phase} ${i.name}${i.done ? " (done)" : ""}`;
}

/**
 * A path's window for unidentified traces: from the start sent and to the end of the Tail wait, each widened by
 * WINDOW_SLACK_MS for the host clock's skew.
 * @param {number} started
 * @param {number} collectedEnd
 */
export function pathWindow(started, collectedEnd) {
  return { windowStart: started - WINDOW_SLACK_MS, windowEnd: collectedEnd + WINDOW_SLACK_MS };
}

/**
 * The final state's departures from the candidate: its ledger (names and checksums), and no marker, hold, alarm or
 * latch.
 * @param {{ ledger: { name: string, checksum: string }[], marker: unknown, hold: unknown, alarm: unknown,
 *   latch: unknown }} state
 * @param {{ name: string, checksum: string }[]} catalog
 * @returns {string[]}
 */
export function finalStateProblems(state, catalog) {
  const problems = [];
  const ledger = state.ledger.map(({ name, checksum }) => `${name} ${checksum}`);
  const wanted = catalog.map(({ name, checksum }) => `${name} ${checksum}`);
  if (JSON.stringify(ledger) !== JSON.stringify(wanted)) {
    const at = wanted.findIndex((entry, i) => ledger[i] !== entry);
    problems.push(
      `the ledger is not the candidate's catalog (${ledger.length} rows for ${wanted.length}; first difference at ` +
        `${at === -1 ? ledger.length : at})`,
    );
  }
  if (state.marker !== null) {
    problems.push("a marker is left");
  }
  if (state.hold !== null) {
    problems.push(`a hold is left: ${JSON.stringify(state.hold)}`);
  }
  if (state.alarm !== null) {
    problems.push("an alarm is left");
  }
  if (state.latch !== null) {
    problems.push("a latch is left");
  }
  return problems;
}

/**
 * The verdict of one path.
 * @param {{ rows: TraceRow[], run: string, oracle: Invocation[], n: number, windowStart: number, windowEnd: number,
 *   versionId: string | null, objectId: string | null, cpuMs: number, finalProblems: string[] }} input
 */
export function evaluatePath({
  rows,
  run,
  oracle,
  n,
  windowStart,
  windowEnd,
  versionId,
  objectId,
  cpuMs,
  finalProblems,
}) {
  const threshold = screenThreshold(cpuMs);
  const { ours, unidentified, unversioned, other } = bindTraces(rows, {
    run,
    windowStart,
    windowEnd,
    versionId,
    objectId,
  });
  /** @type {string[]} */
  const failed = [];
  /** @type {string[]} */
  const incomplete = [];
  /** @type {Map<number, TraceRow>} */
  const byOrdinal = new Map();
  /** @type {{ ordinal: number, phase: string, name: string, cpuTime: number, wallTime: unknown }[]} */
  const steps = [];
  for (const row of ours) {
    const bench = /** @type {Record<string, unknown>} */ (row.logs[0]);
    if (bench.event === "bench.stale") {
      failed.push(`a delivery of a slot the run did not set (scheduled ${String(bench.scheduledTime)})`);
      continue;
    }
    const ordinal = bench.n;
    const label = `ordinal ${String(ordinal)}`;
    if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 1) {
      failed.push(`a trace of the run without an ordinal`);
      continue;
    }
    if (byOrdinal.has(ordinal)) {
      failed.push(`two traces claim ${label}`);
      continue;
    }
    byOrdinal.set(ordinal, row);
    if (row.outcome !== "ok") {
      failed.push(`${label}: outcome ${row.outcome}`);
    }
    if (row.truncated) {
      failed.push(`${label}: the Tail truncated the trace`);
    }
    if (bench.isRetry !== false) {
      failed.push(`${label}: a platform retry, or no retry field (isRetry ${String(bench.isRetry)})`);
    }
    if (typeof bench.retryCount !== "number" || !Number.isFinite(bench.retryCount) || bench.retryCount > 0) {
      failed.push(`${label}: a platform retry (retryCount ${String(bench.retryCount)})`);
    }
    const { invocation, attempts, failed: kernelFailed, extra, foreign } = invocationOf(row);
    if (foreign > 0) {
      failed.push(`${label}: ${foreign} kernel entries name another invocation, or none`);
    }
    if (extra) {
      failed.push(`${label}: more than one kernel step in one invocation`);
    }
    if (attempts.some((attempt) => !(attempt === 1))) {
      failed.push(`${label}: a kernel step attempt above 1 (${attempts.join(", ")})`);
    }
    if (kernelFailed) {
      failed.push(`${label}: the kernel logged a failure`);
    }
    if (typeof row.cpuTime !== "number" || !Number.isFinite(row.cpuTime)) {
      failed.push(`${label}: no numeric cpuTime`);
    } else if (row.cpuTime > threshold) {
      failed.push(`${label} (${describe(invocation)}): cpuTime ${row.cpuTime} ms is over the screen's ${threshold} ms`);
    }
    const expected = oracle[ordinal - 1];
    if (expected === undefined) {
      failed.push(`${label}: ${describe(invocation)}, beyond the oracle's ${oracle.length} invocations`);
    } else if (invocation === null || !sameInvocation(invocation, expected)) {
      failed.push(`${label}: ran ${describe(invocation)}, the oracle expects ${describe(expected)}`);
    }
    if (invocation !== null && typeof row.cpuTime === "number") {
      steps.push({
        ordinal,
        phase: invocation.phase,
        name: invocation.name,
        cpuTime: row.cpuTime,
        wallTime: row.wallTime,
      });
    }
  }
  for (const overlap of overlapsOf(rows, { run, versionId, objectId })) {
    failed.push(
      `ordinal ${String(overlap.ordinal)}: another event of the Store started during it (${overlap.event} at ` +
        `${overlap.at}), which took its CPU from then on`,
    );
  }
  for (const entry of misplacedOf(rows, run)) {
    failed.push(
      `${entry.ordinal === null ? "an entry" : `ordinal ${entry.ordinal}`}: its ${entry.event} entry is in another ` +
        `event's trace (at ${String(entry.at)})`,
    );
  }
  for (const row of unversioned) {
    failed.push(
      `an alarm trace in the window of version ${String(row.scriptVersionId)}, not this deploy's ` +
        `${String(versionId)} (at ${String(row.eventTimestamp)})`,
    );
  }
  // The chain's last moment: the latest end of a bound invocation, or of a line one logged (Infinity when one has no
  // time, or not a log time for each kept line). workerd truncates the start and the wall time to the millisecond each
  // on its own, so an end may be up to 2 ms later than their sum.
  const chainEnd = Math.max(
    ...ours.map((row) =>
      row.eventTimestamp !== null && typeof row.wallTime === "number" && row.logTimes?.length === row.logs.length
        ? Math.max(row.eventTimestamp + row.wallTime + END_SLACK_MS, ...row.logTimes)
        : Infinity,
    ),
  );
  /** @type {TraceRow[]} */
  const afterChain = [];
  for (const row of unidentified) {
    if (canceledAfter(row, chainEnd)) {
      afterChain.push(row);
      continue;
    }
    failed.push(
      `an unidentified trace in the window (at ${String(row.eventTimestamp)}, first entry ` +
        `${JSON.stringify(row.logs[0]?.event ?? "none")})`,
    );
  }
  for (let ordinal = 1; ordinal <= n; ordinal += 1) {
    if (!byOrdinal.has(ordinal)) {
      incomplete.push(`ordinal ${ordinal} of ${n} has no trace`);
    }
  }
  for (const ordinal of byOrdinal.keys()) {
    if (ordinal > n) {
      failed.push(`ordinal ${ordinal} is past the counter's ${n}`);
    }
  }
  if (n < oracle.length) {
    incomplete.push(`the oracle's invocations ${n + 1}..${oracle.length} have no ordinal`);
  }
  failed.push(...finalProblems.map((problem) => `final state: ${problem}`));
  const verdict = pathVerdict(failed, incomplete);
  const largest = steps.toSorted((a, b) => b.cpuTime - a.cpuTime)[0] ?? null;
  return { verdict, failed, incomplete, steps, largest, other, afterChain: afterChain.length, threshold };
}

// How much later than its recorded start plus wall time an invocation may have ended: each is truncated to the
// millisecond on its own (workerd's trace.c++).
const END_SLACK_MS = 2;

/**
 * Whether an unidentified alarm trace is a delivery the platform canceled after the chain had ended (#1761, run 20):
 * no CPU, no log line at all (before the collector's filter, and not truncated), and a start past the chain's last
 * moment, strictly: at the millisecond's resolution, a start equal to it may still fall inside the last invocation. An
 * unidentified trace that ran anything, took any CPU or did not start after the chain still fails the path.
 * @param {TraceRow} row
 * @param {number} chainEnd the chain's last moment (Infinity when it is not known, -Infinity when nothing is bound)
 */
function canceledAfter(row, chainEnd) {
  return (
    row.outcome === "canceled" &&
    row.cpuTime === 0 &&
    row.truncated === false &&
    row.logCount === 0 &&
    row.logs.length === 0 &&
    row.eventTimestamp !== null &&
    Number.isFinite(chainEnd) &&
    row.eventTimestamp > chainEnd
  );
}

/**
 * A path's verdict from its diagnostics: failed with any failure, otherwise incomplete with anything missing.
 * @param {string[]} failed
 * @param {string[]} incomplete
 * @returns {"failed" | "incomplete" | "pass"}
 */
export function pathVerdict(failed, incomplete) {
  return failed.length > 0 ? "failed" : incomplete.length > 0 ? "incomplete" : "pass";
}

/**
 * Whether the path's last oracle invocation has been witnessed: the barrier before the marker path is armed.
 * @param {TraceRow[]} rows
 * @param {PathIds} ids
 * @param {Invocation[]} oracle
 */
export function lastWitnessed(rows, ids, oracle) {
  const last = oracle.length;
  return rows.some((row) => {
    if (!isAlarmOf(row, ids) || row.logs[0]?.n !== last) {
      return false;
    }
    const { invocation, foreign } = invocationOf(row);
    if (foreign > 0) {
      return false;
    }
    const expected = oracle[last - 1];
    return invocation !== null && expected !== undefined && sameInvocation(invocation, expected);
  });
}

/**
 * The ordinals of the path's alarm traces among `rows`.
 * @param {TraceRow[]} rows
 * @param {PathIds} ids
 */
export function ordinalsOf(rows, ids) {
  return rows
    .filter((row) => isAlarmOf(row, ids) && typeof row.logs[0]?.n === "number")
    .map((row) => /** @type {number} */ (row.logs[0]?.n));
}

/**
 * The record's verdict: pass only when both paths passed.
 * @param {{ normal: { verdict: string } | null, marker: { verdict: string } | null }} paths
 */
export function overallVerdict({ normal, marker }) {
  const verdicts = [normal?.verdict ?? "incomplete", marker?.verdict ?? "incomplete"];
  return verdicts.includes("failed") ? "failed" : verdicts.every((v) => v === "pass") ? "pass" : "incomplete";
}

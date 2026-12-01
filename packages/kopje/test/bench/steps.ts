import type { StoreKernel } from "../../src/platform/store-kernel";

// The migration bench's upgrade, one step at a time (test/bench/migration-cost.ts): the kernel's upgrade() called until it
// is done or a step fails, with upgradeAll's checks (test/helpers.ts), each call timed and named from the kernel's own
// logs. Date.now() in workerd moves only between I/O events: each step ends on an awaited alarm write, so the clock read
// after a call includes it, and the clock read before the next call is the same instant (no I/O between them).

// The normal path runs the pending files from no marker; the marker path runs under a marker without a plan, as a retry
// that cleared a hold leaves it.
export type UpgradePath = "normal" | "marker";
// bookmark: the first step (kopje.store.upgrade.start); apply and verify: a counted step (kopje.store.upgrade.step),
// named by its file or table; finish: a done log with no step.
export type BenchStep = {
  path: UpgradePath;
  phase: "bookmark" | "apply" | "verify" | "finish";
  name: string;
  ms: number;
};

type LogEntry = Record<string, unknown>;

// Elapsed time across an await on each side, so that the clock has moved at both ends.
export async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  await scheduler.wait(1);
  const started = Date.now();
  const value = await run();
  await scheduler.wait(1);
  return { value, ms: Date.now() - started - 1 };
}

// The step one upgrade() call ran, from the log entries it wrote.
function stepOf(step: string | null, entries: LogEntry[]): Pick<BenchStep, "phase" | "name"> {
  const counted = entries.find((entry) => entry.event === "kopje.store.upgrade.step");
  if (counted !== undefined) {
    if (step === null || counted.step !== step || (counted.phase !== "apply" && counted.phase !== "verify")) {
      throw new Error(`the step logged ${String(counted.phase)} ${String(counted.step)}, the call answered ${step}`);
    }
    return { phase: counted.phase, name: step };
  }
  if (step !== null) {
    throw new Error(`the step ${step} logged no kopje.store.upgrade.step`);
  }
  if (entries.some((entry) => entry.event === "kopje.store.upgrade.start")) {
    return { phase: "bookmark", name: "bookmark" };
  }
  if (entries.some((entry) => entry.event === "kopje.store.upgrade.done")) {
    return { phase: "finish", name: "finish" };
  }
  throw new Error("an upgrade call ran no step");
}

// Runs the upgrade of `kernel`, whose log option appends to `logs`, step by step: the files applied and the bookmark,
// or the first failure; the steps run; and whether the last call logged kopje.store.upgrade.done.
export async function upgradeSteps(
  kernel: StoreKernel,
  logs: LogEntry[],
  path: UpgradePath,
): Promise<{
  result:
    | { ok: true; done: true; bookmark: string | null; applied: string[] }
    | { ok: false; bookmark: string | null; reason: string; detail: string };
  steps: BenchStep[];
  doneLogged: boolean;
}> {
  const steps: BenchStep[] = [];
  const applied: string[] = [];
  const seen = new Set<string>();
  let bookmark: string | null = null;
  let uncounted = 0;
  for (;;) {
    const from = logs.length;
    const started = Date.now();
    const result = await kernel.upgrade();
    const ms = Date.now() - started;
    if (!result.ok) {
      return { result, steps, doneLogged: false };
    }
    const entries = logs.slice(from);
    steps.push({ path, ...stepOf(result.step, entries), ms });
    bookmark = result.bookmark ?? bookmark;
    applied.push(...result.applied);
    if (result.step === null) {
      uncounted += 1;
    } else if (seen.has(result.step)) {
      throw new Error(`the step ${result.step} ran twice`);
    } else {
      seen.add(result.step);
    }
    if (result.done) {
      const doneLogged = entries.some((entry) => entry.event === "kopje.store.upgrade.done");
      return { result: { ok: true, done: true, bookmark, applied }, steps, doneLogged };
    }
    if (uncounted > 3) {
      throw new Error("more than three calls ran no step");
    }
  }
}

const CHECK = /^PRAGMA main\.foreign_key_check\("((?:[^"]|"")*)"\)$/;

// A stand-in for `state` whose SQL records the table of each foreign-key check a kernel over it runs (StoreKernel's
// `PRAGMA main.foreign_key_check(<quoted name>)`), so that a step logged without its check shows.
export function checkRecorder(state: DurableObjectState): { state: DurableObjectState; checked: string[] } {
  const checked: string[] = [];
  const sql = state.storage.sql;
  const exec = (query: string, ...bindings: SqlStorageValue[]) => {
    const table = CHECK.exec(query)?.[1];
    if (table !== undefined) {
      checked.push(table.replaceAll('""', '"'));
    }
    return sql.exec(query, ...bindings);
  };
  const recording = new Proxy(sql, { get: (target, key) => (key === "exec" ? exec : bound(target, key)) });
  const storage = new Proxy(state.storage, { get: (target, key) => (key === "sql" ? recording : bound(target, key)) });
  return {
    checked,
    state: new Proxy(state, { get: (target, key) => (key === "storage" ? storage : bound(target, key)) }),
  };
}

function bound(target: object, key: string | symbol): unknown {
  const value: unknown = Reflect.get(target, key, target);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}

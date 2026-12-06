import type { StoreKernel } from "../../src/platform/store-kernel";
import { upgradeAll } from "../helpers";
import { member, overriding } from "../upgrade-observe";

// The migration bench's upgrade, one step at a time (test/bench/migration-cost.ts).

type UpgradePath = "normal" | "marker";
type BenchStep = {
  path: UpgradePath;
  phase: "bookmark" | "apply" | "verify" | "finish";
  name: string;
  ms: number;
};

type LogEntry = Record<string, unknown>;

export async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  await scheduler.wait(1);
  const started = Date.now();
  const value = await run();
  await scheduler.wait(1);
  return { value, ms: Date.now() - started - 1 };
}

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

export async function upgradeSteps(kernel: StoreKernel, logs: LogEntry[], path: UpgradePath) {
  const steps: BenchStep[] = [];
  let doneLogged = false;
  const result = await upgradeAll(kernel, async () => {
    const from = logs.length;
    const started = Date.now();
    const answer = await kernel.upgrade();
    const ms = Date.now() - started;
    if (answer.ok) {
      const entries = logs.slice(from);
      steps.push({ path, ...stepOf(answer.step, entries), ms });
      doneLogged = answer.done && entries.some((entry) => entry.event === "kopje.store.upgrade.done");
    }
    return answer;
  });
  return { result, steps, doneLogged };
}

const CHECK = /^PRAGMA main\.foreign_key_check\("((?:[^"]|"")*)"\)$/;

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
  const recording = new Proxy(sql, { get: (target, key) => (key === "exec" ? exec : member(target, key)) });
  return { checked, state: overriding(state, { sql: recording }) };
}

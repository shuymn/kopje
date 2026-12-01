import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { type Migration, REFERENCING_TABLES_SQL } from "../src/platform/store-kernel";
import { timed, upgradeSteps } from "./bench/steps";
import { BUILD, migratedStore, testKernel } from "./helpers";
import { alarmRecorder } from "./upgrade-observe";

// The migration bench's steps (test/bench/steps.ts) are the kernel's: one per upgrade() call, named as the kernel's
// start, step and done logs name them, in order, each timed so that a file that does work shows time of its own and the
// steps together account for the whole upgrade's time.

// A file that does work: it counts 200,000 rows of a recursive CTE into a table of its own.
const COUNTING: Migration = {
  name: "9999_bench_steps_count",
  sql:
    "CREATE TABLE bench_steps_count AS WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 199999) " +
    "SELECT count(*) AS n FROM n;",
};

it("names and times each step of an upgrade as the kernel logs it", async () => {
  const store = await migratedStore();
  const { steps, ms, logged, referencing, doneLogged } = await runInDurableObject(store, async (_instance, state) => {
    const shifted = alarmRecorder(state).state;
    const logs: Record<string, unknown>[] = [];
    const kernel = testKernel(shifted, [...MIGRATIONS, COUNTING], { log: (entry) => logs.push(entry) });
    const {
      value: { result, steps, doneLogged },
      ms,
    } = await timed(() => upgradeSteps(kernel, logs, "normal"));
    expect(result).toMatchObject({ ok: true, applied: [COUNTING.name] });
    await state.storage.deleteAlarm();
    return {
      steps,
      ms,
      doneLogged,
      // The kernel's own account of its steps: the bookmark's start, then each counted step.
      logged: logs.flatMap((entry) =>
        entry.event === "kopje.store.upgrade.start"
          ? [["bookmark", "bookmark"]]
          : entry.event === "kopje.store.upgrade.step"
            ? [[entry.phase, entry.step]]
            : [],
      ),
      referencing: state.storage.sql
        .exec<{ name: string }>(REFERENCING_TABLES_SQL)
        .toArray()
        .map((row) => row.name),
    };
  });
  const named = steps.map((step) => [step.phase, step.name]);
  expect(named).toEqual(logged);
  expect(named).toEqual([
    ["bookmark", "bookmark"],
    ["apply", COUNTING.name],
    ...referencing.map((name) => ["verify", name]),
  ]);
  expect(steps.every((step) => step.path === "normal")).toBe(true);
  expect(doneLogged).toBe(true);
  expect(steps.find((step) => step.name === COUNTING.name)?.ms).toBeGreaterThanOrEqual(1);
  expect(steps.every((step) => step.ms >= 0)).toBe(true);
  // An upper bound only: the steps fit in the run's wall time. Their share of it has no lower bound, since under load the
  // time between steps grows without limit.
  const total = steps.reduce((sum, step) => sum + step.ms, 0);
  expect(total).toBeLessThanOrEqual(ms + steps.length);
});

it("names a finish that runs no counted step", async () => {
  const store = await migratedStore();
  const steps = await runInDurableObject(store, async (_instance, state) => {
    const shifted = alarmRecorder(state).state;
    const sql = state.storage.sql;
    // A marker whose plan is valid and vouches for every file: nothing is pending and nothing is left to check.
    const ledger = sql
      .exec<{ name: string }>("SELECT name FROM kopje_migrations ORDER BY name DESC LIMIT 1")
      .one().name;
    sql.exec(
      "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
      JSON.stringify({
        build: BUILD,
        bookmark: null,
        at: 0,
        plan: { build: BUILD, ledger, scoped: true, checked: null },
        step: null,
      }),
    );
    const logs: Record<string, unknown>[] = [];
    const { result, steps } = await upgradeSteps(
      testKernel(shifted, MIGRATIONS, { log: (entry) => logs.push(entry) }),
      logs,
      "marker",
    );
    expect(result).toMatchObject({ ok: true, applied: [] });
    await state.storage.deleteAlarm();
    return steps;
  });
  expect(steps.map(({ path, phase, name }) => ({ path, phase, name }))).toEqual([
    { path: "marker", phase: "finish", name: "finish" },
  ]);
});

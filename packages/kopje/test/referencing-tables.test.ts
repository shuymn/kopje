import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import { REFERENCING_TABLES_SQL } from "../src/platform/store-kernel";
import { BUILD, migratedStore, testKernel, upgradeAll } from "./helpers";
import { alarmRecorder } from "./upgrade-observe";

// REFERENCING_TABLES_SQL lists the tables an upgrade without a plan checks, in the order it checks them
// (StoreKernel.upgrade): run under a marker without a plan, the kernel's verify steps are that list, among them tables
// whose names sort by case and '_' (byte order: 'Z' < '_' < 'a'), one whose name starts like workerd's _cf_ tables, and
// none of a table without references.

const FIXTURE = [
  "CREATE TABLE ref_parent (k TEXT PRIMARY KEY)",
  "CREATE TABLE Zed_ref (k TEXT REFERENCES ref_parent (k))",
  "CREATE TABLE _cfa_ref (k TEXT REFERENCES ref_parent (k))",
  "CREATE TABLE aa_ref (k TEXT REFERENCES ref_parent (k))",
  "CREATE TABLE a_ref (k TEXT REFERENCES ref_parent (k))",
  "CREATE TABLE a_plain (k TEXT)",
];

it("lists every table the upgrade checks, in its order", async () => {
  const store = await migratedStore();
  const { listed, verified, done } = await runInDurableObject(store, async (_instance, state) => {
    const shifted = alarmRecorder(state).state;
    const sql = state.storage.sql;
    for (const statement of FIXTURE) {
      sql.exec(statement);
    }
    sql.exec(
      "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
      JSON.stringify({ build: BUILD, bookmark: null, at: 0, plan: null, step: null }),
    );
    const logs: Record<string, unknown>[] = [];
    const result = await upgradeAll(testKernel(shifted, undefined, { log: (entry) => logs.push(entry) }));
    await state.storage.deleteAlarm();
    return {
      listed: sql
        .exec<{ name: string }>(REFERENCING_TABLES_SQL)
        .toArray()
        .map((row) => row.name),
      verified: logs.filter((e) => e.event === "kopje.store.upgrade.step").map((e) => [e.phase, e.step]),
      done: result.ok && result.done,
    };
  });
  expect(done).toBe(true);
  expect(verified).toEqual(listed.map((name) => ["verify", name]));
  const fixture = listed.filter((name) => name.endsWith("_ref") || name.endsWith("_plain"));
  expect(fixture).toEqual(["Zed_ref", "_cfa_ref", "a_ref", "aa_ref"]);
  expect(listed.length).toBeGreaterThan(fixture.length);
});

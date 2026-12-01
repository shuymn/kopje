import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { registerApp } from "../src/domain/oauth";
import { StoreAdmin } from "../src/platform/store-admin";
import type { StoreStub } from "../src/platform/store-client";
import {
  type KernelOptions,
  type Migration,
  type StoreOperation,
  UPGRADE_RECOVERY_MS,
  type UpgradeInjection,
} from "../src/platform/store-kernel";
import { BUILD, freshStore, migratedStore, testKernel, upgradeAll } from "./helpers";
import { collectDump } from "./ops-helpers";
import { type AlarmWrite, type Key, member, observe, overriding, recordStoreAlarms, ruled } from "./upgrade-observe";

// The Store's upgrade in steps, one per alarm invocation (StoreKernel.upgrade; docs/upgrade.md, "What happens on
// deploy"), against the claims of its design: a step and its progress commit together or not at all, the next
// invocation runs a lost step again, a step lost three times holds the Store, and the alarm slot is written only as the
// steps, their reservations and #wake say. An invocation is lost by aborting the object where the kernel's inject seam
// says (`state.abort`, which discards the open implicit transaction); an invocation that ends commits (its callback
// returns, or `storage.sync()`). Every Store here records its alarm writes and sets the real slot an hour later
// (recordStoreAlarms), so that no alarm fires on its own beside the test's kernels; runDurableObjectAlarm runs one.

// Files after the shipped ones. A second application of each fails (a column or a table that exists).
const FILE_A: Migration = { name: "9997_steps_a", sql: "ALTER TABLE instance_settings ADD COLUMN steps_a INTEGER;" };
const FILE_B: Migration = { name: "9998_steps_b", sql: "CREATE TABLE steps_b (a);" };
const NEXT = [...MIGRATIONS, FILE_A, FILE_B];
const declared = (m: Migration): Migration => ({ ...m, foreignKeys: "unchanged" });

// Tables with references sorting first, in the middle and last of the Store, one WITHOUT ROWID, and one without
// references between them.
const TABLES: Migration = {
  name: "9996_steps_tables",
  sql:
    "CREATE TABLE aaa_steps_parent (k TEXT PRIMARY KEY);" +
    "CREATE TABLE aab_steps_first (k TEXT REFERENCES aaa_steps_parent (k));" +
    "CREATE TABLE mmm_steps_plain (k TEXT);" +
    "CREATE TABLE mmn_steps_middle (k TEXT REFERENCES aaa_steps_parent (k));" +
    "CREATE TABLE zzz_steps_last (k TEXT PRIMARY KEY REFERENCES aaa_steps_parent (k)) WITHOUT ROWID;",
};

const LOST = "upgrade step lost";

const created: StoreStub[] = [];
afterEach(async () => {
  for (const store of created.splice(0)) {
    await runInDurableObject(again(store), (_instance, state) => state.storage.deleteAlarm());
  }
});

// The Store's stub after an abort: the earlier stub stays broken.
const again = (store: StoreStub): StoreStub => env.STORE.get(store.id);

// A migrated Store whose alarm writes are recorded.
async function stepStore(): Promise<{ store: StoreStub; writes: AlarmWrite[] }> {
  const store = await migratedStore();
  created.push(store);
  return { store, writes: await recordStoreAlarms(store) };
}

// A Store where every shipped migration but the last `left` is applied, its alarm empty and its writes recorded: the
// Store's own alarm then runs the rest.
async function partlyUpgraded(left: number): Promise<{ store: StoreStub; writes: AlarmWrite[] }> {
  const store = freshStore();
  created.push(store);
  const writes = await recordStoreAlarms(store);
  await inside(store, async (state) => {
    expect(await upgradeAll(testKernel(state, MIGRATIONS.slice(0, -left)))).toMatchObject({ ok: true, done: true });
    expect(await state.storage.getAlarm()).toBeNull();
  });
  writes.length = 0;
  return { store, writes };
}

function inside<T>(store: StoreStub, fn: (state: DurableObjectState) => T | Promise<T>): Promise<T> {
  return runInDurableObject(again(store), (_instance, state) => fn(state));
}

// One invocation of a cold isolate: a new kernel, one step, committed when the callback returns.
async function invoke(store: StoreStub, migrations: readonly Migration[], options: Partial<KernelOptions> = {}) {
  return inside(store, (state) => testKernel(state, migrations, options).upgrade());
}

// Runs steps, each committed before the next, in one isolate until the upgrade first reaches `at`, where the object
// is aborted; the restarted object's alarm writes are recorded again.
async function lose(
  store: StoreStub,
  migrations: readonly Migration[],
  at: UpgradeInjection,
  options: Partial<KernelOptions> = {},
): Promise<void> {
  await expect(
    inside(store, async (state) => {
      let lost = false;
      const k = testKernel(state, migrations, {
        ...options,
        inject: (point) => {
          options.inject?.(point);
          if (point === at && !lost) {
            lost = true;
            state.abort(LOST);
          }
        },
      });
      for (let call = 0; call < 400; call += 1) {
        const result = await k.upgrade();
        if (!result.ok || result.done) {
          throw new Error(`the upgrade ended before it was lost: ${JSON.stringify(result)}`);
        }
        await state.storage.sync();
      }
    }),
  ).rejects.toThrow(LOST);
  await recordStoreAlarms(again(store));
}

type Marker = {
  build: string;
  bookmark: string;
  plan?: { build: string; ledger: string | null; scoped: boolean; checked: string | null } | null;
  step?: { build: string; phase: string; name: string; attempts: number } | null;
};

function readMarker(sql: SqlStorage): Marker | null {
  const row = sql.exec<{ value: string }>("SELECT value FROM kopje_state WHERE name = 'upgrade'").toArray()[0];
  return row === undefined ? null : (JSON.parse(row.value) as Marker);
}

function readHold(sql: SqlStorage): { reason: string; detail: string } | null {
  const row = sql.exec<{ value: string }>("SELECT value FROM kopje_state WHERE name = 'hold'").toArray()[0];
  return row === undefined ? null : (JSON.parse(row.value) as { reason: string; detail: string });
}

const ledger = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>("SELECT name FROM kopje_migrations ORDER BY name")
    .toArray()
    .map((m) => m.name);

const columns = (sql: SqlStorage, table: string) =>
  sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
    .toArray()
    .map((c) => c.name);

// The tables of the Store with references, by name: the oracle of the check steps, found table by table.
function referencing(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .toArray()
    .map((t) => t.name)
    .filter((name) => !name.toLowerCase().startsWith("_cf_") && !name.startsWith("sqlite_"))
    .filter((name) => sql.exec("SELECT 1 FROM pragma_foreign_key_list(?)", name).toArray().length > 0);
}

// Inserts rows no parent holds, with foreign keys off for the while. SQLite changes the setting only outside a
// transaction, so what is open is committed first.
async function orphans(state: DurableObjectState, table: string, n: number): Promise<void> {
  const sql = state.storage.sql;
  await state.storage.sync();
  sql.exec("PRAGMA foreign_keys = OFF");
  expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(0);
  for (let i = 0; i < n; i += 1) {
    sql.exec(`INSERT INTO ${table} (k) VALUES (?)`, `orphan-${table}-${i}`);
  }
  await state.storage.sync();
  sql.exec("PRAGMA foreign_keys = ON");
  expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
}

const stepLogs = (logs: Record<string, unknown>[]) => logs.filter((e) => e.event === "kopje.store.upgrade.step");

// Counts the times the upgrade reaches `at`.
function counter(at: UpgradeInjection) {
  const count = { n: 0, inject: (point: UpgradeInjection) => void (point === at && (count.n += 1)) };
  return count;
}

// Runs the Store's own alarm until none is set: the writes of each invocation. runDurableObjectAlarm deletes the alarm
// through the storage before it runs the handler, as the platform consumes it; that deletion is not the handler's.
async function driveAlarms(store: StoreStub, writes: AlarmWrite[], each?: () => void): Promise<Invocation[]> {
  const invocations: Invocation[] = [];
  for (let n = 0; n < 1000; n += 1) {
    each?.();
    const from = writes.length;
    const started = Date.now();
    if (!(await runDurableObjectAlarm(again(store)))) {
      return invocations;
    }
    const written = writes.slice(from);
    expect(written[0]).toBe("delete");
    invocations.push({ writes: written.slice(1), started, ended: Date.now() });
  }
  throw new Error("the alarm never stopped");
}

// The alarm writes of one invocation, and the clock before and after it.
type Invocation = { writes: AlarmWrite[]; started: number; ended: number };

async function timed(fn: () => Promise<unknown>, writes: AlarmWrite[]): Promise<Invocation> {
  const from = writes.length;
  const started = Date.now();
  await fn();
  return { writes: writes.slice(from), started, ended: Date.now() };
}

// The writes of one invocation, as D3 says: a step that leaves work sets its successor (UPGRADE_SUCCESSOR_MS after the
// clock it reads, so after the slot being delivered) after its reservation's recovery wake-up (UPGRADE_RECOVERY_MS
// after the clock); the bookmark step sets its successor alone; the last deletes the alarm.
function shape({ writes, started, ended }: Invocation): string {
  const [first, second] = writes;
  const successor = (at: number) => {
    expect(at).toBeGreaterThan(started);
    expect(at).toBeLessThanOrEqual(ended + 1);
  };
  if (writes.length === 1 && typeof first === "object") {
    successor(first.set);
    return "successor";
  }
  if (writes.length === 2 && typeof first === "object") {
    expect(first.set - started).toBeGreaterThanOrEqual(UPGRADE_RECOVERY_MS);
    expect(first.set - ended).toBeLessThanOrEqual(UPGRADE_RECOVERY_MS);
    if (second === "delete") {
      return "recovery, delete";
    }
    if (typeof second === "object") {
      successor(second.set);
      return "recovery, successor";
    }
  }
  return JSON.stringify(writes);
}

describe("a step lost with its invocation", () => {
  it("leaves a file unapplied when lost after its transaction, and the next invocations apply it once (C1)", async () => {
    const { store } = await stepStore();
    expect(await invoke(store, NEXT)).toMatchObject({ ok: true, done: false, step: null });
    const before = await inside(store, (state) => readMarker(state.storage.sql));
    await lose(store, NEXT, "step-end");
    await inside(store, async (state) => {
      const sql = state.storage.sql;
      expect(columns(sql, "instance_settings")).not.toContain("steps_a");
      expect(ledger(sql)).not.toContain(FILE_A.name);
      expect(readMarker(sql)).toEqual({
        ...before,
        step: { build: BUILD, phase: "apply", name: FILE_A.name, attempts: 1 },
      });
      // The reservation's recovery wake-up is what is left of the invocation.
      const slot = await state.storage.getAlarm();
      expect(slot).toBeGreaterThan(Date.now() + UPGRADE_RECOVERY_MS / 2);
      expect(slot).toBeLessThanOrEqual(Date.now() + UPGRADE_RECOVERY_MS);
    });
    for (let call = 0; ; call += 1) {
      expect(call).toBeLessThan(400);
      const result = await invoke(store, NEXT);
      expect(result).toMatchObject({ ok: true });
      if (result.ok && result.done) {
        break;
      }
    }
    await inside(store, (state) => {
      const sql = state.storage.sql;
      expect(columns(sql, "instance_settings").filter((c) => c === "steps_a")).toHaveLength(1);
      expect(ledger(sql).filter((name) => name === FILE_A.name)).toHaveLength(1);
      expect(readMarker(sql)).toBeNull();
    });
  });

  it("commits a file's SQL, its ledger row and the plan in one transaction (C2)", async () => {
    const { store } = await stepStore();
    expect(await invoke(store, NEXT)).toMatchObject({ ok: true, done: false });
    const before = await inside(store, (state) => readMarker(state.storage.sql));
    await inside(store, async (state) => {
      // Throws on the step's write of the marker, once the file's SQL has run.
      let armed = false;
      const sql = new Proxy(state.storage.sql, {
        get: (target, key) =>
          key !== "exec"
            ? member(target, key)
            : (query: string, ...bindings: SqlStorageValue[]) => {
                if (armed && query.startsWith("INSERT OR REPLACE INTO kopje_state") && bindings[0] === "upgrade") {
                  armed = false;
                  throw new Error("marker write failed");
                }
                const cursor = target.exec(query, ...bindings);
                armed ||= query === FILE_A.sql;
                return cursor;
              },
      });
      const result = await testKernel(overriding(state, { sql }), NEXT).upgrade();
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(armed).toBe(false);
    });
    await inside(store, (state) => {
      const sql = state.storage.sql;
      expect(columns(sql, "instance_settings")).not.toContain("steps_a");
      expect(ledger(sql)).not.toContain(FILE_A.name);
      expect(readMarker(sql)?.plan).toEqual(before?.plan);
    });
  });
});

describe("the alarm slot", () => {
  it("is written by each invocation of the Store's own alarm as the steps say, until the last deletes it (C3, warm)", async () => {
    const { store, writes } = await partlyUpgraded(2);
    // A request finds the upgrade unfinished and its slot empty, and schedules it: the one wake-up not from a step.
    await again(store).health(BUILD);
    expect(writes).toEqual([{ set: expect.any(Number) }]);
    writes.length = 0;
    const tables = await inside(store, (state) => referencing(state.storage.sql));
    const invocations = await driveAlarms(store, writes);
    const checked = MIGRATIONS.slice(-2).every((m) => m.foreignKeys === "unchanged") ? 0 : tables.length;
    expect(invocations.map(shape)).toEqual([
      "successor",
      ...Array<string>(2 + checked - 1).fill("recovery, successor"),
      "recovery, delete",
    ]);
    expect(await again(store).health(BUILD)).toMatchObject({ schema: { status: "current" }, upgrading: false });
    expect(await inside(store, (state) => state.storage.getAlarm())).toBeNull();
  });

  it("is written as the steps say by a new isolate for each invocation (C3, cold)", async () => {
    const { store, writes } = await stepStore();
    const invocations: Invocation[] = [];
    for (let call = 0; call < 400; call += 1) {
      let result: Awaited<ReturnType<typeof invoke>> | undefined;
      // A cold kernel's first read finds its own successor in the slot, and writes nothing more.
      invocations.push(await timed(async () => (result = await invoke(store, NEXT)), writes));
      expect(result?.ok).toBe(true);
      if (result?.ok && result.done) {
        break;
      }
    }
    const tables = await inside(store, (state) => referencing(state.storage.sql));
    expect(invocations.map(shape)).toEqual([
      "successor",
      ...Array<string>(2 + tables.length - 1).fill("recovery, successor"),
      "recovery, delete",
    ]);
  });
});

// The time one step may take as a real alarm delivery: about 8 ms each on CI.
const STEP_DELIVERY_MS = 50;

describe("the platform's scheduler", () => {
  it("runs a whole upgrade from one wake-up it delivers (C3, C4)", async () => {
    // Nothing records or shifts this Store's alarm, and nothing reads its health: workerd's scheduler alone runs it.
    const store = freshStore();
    created.push(store);
    const tables = await inside(store, async (state) => {
      expect(await upgradeAll(testKernel(state, MIGRATIONS.slice(0, -1)))).toMatchObject({ ok: true, done: true });
      expect(await state.storage.getAlarm()).toBeNull();
      return referencing(state.storage.sql).length;
    });
    // At most the bookmark, the file, every table's check and the finish, each one real delivery: the wait is sized by
    // their count (STEP_DELIVERY_MS each), since a loaded machine delivers them slower.
    const steps = 3 + tables;
    await inside(store, (state) => state.storage.setAlarm(Date.now()));
    let finished = false;
    for (let waited = 0; waited < steps * STEP_DELIVERY_MS && !finished; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      finished = await inside(
        store,
        (state) => readMarker(state.storage.sql) === null && ledger(state.storage.sql).length === MIGRATIONS.length,
      );
    }
    expect(finished).toBe(true);
    await inside(store, async (state) => {
      expect(readHold(state.storage.sql)).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  }, 60_000);
});

describe("the bound of one invocation", () => {
  it("completes an upgrade of several files and referencing tables, one counted step per invocation (C4)", async () => {
    const { store, writes } = await partlyUpgraded(3);
    // The meter: a second counted step (its reservation's flush) or a second foreign-key check in one invocation
    // aborts the object.
    const meter = { flushes: 0, checks: 0 };
    await inside(store, (state) => {
      const storage = state.storage;
      const sync = storage.sync.bind(storage);
      const exec = storage.sql.exec.bind(storage.sql);
      Object.assign(storage, {
        sync: () => {
          if (++meter.flushes > 1) {
            state.abort("a second counted step in one invocation");
          }
          return sync();
        },
      });
      Object.assign(storage.sql, {
        exec: (query: string, ...bindings: SqlStorageValue[]) => {
          if (query.includes("foreign_key_check") && ++meter.checks > 1) {
            state.abort("a second foreign-key check in one invocation");
          }
          return exec(query, ...bindings);
        },
      });
    });
    await again(store).health(BUILD);
    const tables = await inside(store, (state) => referencing(state.storage.sql));
    const invocations = await driveAlarms(store, writes, () => {
      meter.flushes = 0;
      meter.checks = 0;
    });
    const files = MIGRATIONS.slice(-3);
    const checked = files.every((m) => m.foreignKeys === "unchanged") ? 0 : tables.length;
    expect(invocations).toHaveLength(1 + files.length + checked);
    expect(await again(store).health(BUILD)).toMatchObject({ schema: { status: "current" }, upgrading: false });
  });
});

describe("the check, one table at a time", () => {
  it("reports for each table what PRAGMA foreign_key_check reports for it, and all of it together (C5)", async () => {
    const { store } = await stepStore();
    const next = [...MIGRATIONS, TABLES];
    const logs: Record<string, unknown>[] = [];
    const log = (entry: Record<string, unknown>) => void logs.push(entry);
    await inside(store, async (state) => {
      const sql = state.storage.sql;
      const k = testKernel(state, next, { log });
      expect(await k.upgrade()).toMatchObject({ ok: true, step: null });
      expect(await k.upgrade()).toMatchObject({ ok: true, step: TABLES.name });
      await orphans(state, "aab_steps_first", 2);
      await orphans(state, "mmn_steps_middle", 3);
      await orphans(state, "zzz_steps_last", 1);
      for (const [table, seeded] of [
        ["aab_steps_first", 2],
        ["mmn_steps_middle", 3],
        ["zzz_steps_last", 1],
      ] as const) {
        const oracle = sql
          .exec<{ table: string }>("PRAGMA foreign_key_check")
          .toArray()
          .filter((row) => row.table === table).length;
        expect(oracle).toBe(seeded);
        expect(await upgradeAll(testKernel(state, next, { log }))).toEqual({
          ok: false,
          bookmark: expect.any(String),
          reason: "verify-failed",
          detail: `foreign_key_check(${table}) reported ${oracle} violation(s)`,
        });
        sql.exec(`DELETE FROM ${table}`);
        expect(await testKernel(state, next).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      }
      logs.length = 0;
      expect(await upgradeAll(testKernel(state, next, { log }))).toMatchObject({ ok: true, done: true });
      // The last pass, from the first table after the retry: every table with references once, in order.
      expect(stepLogs(logs).map((e) => e.step)).toEqual(referencing(sql));
      expect(referencing(sql)).toEqual(
        expect.arrayContaining(["aab_steps_first", "mmn_steps_middle", "zzz_steps_last"]),
      );
      expect(referencing(sql)).not.toContain("mmm_steps_plain");
    });
  });

  it("holds verify-failed naming a table whose parent key lost its unique index, after one attempt (C6)", async () => {
    const { store } = await stepStore();
    const next = [
      ...MIGRATIONS,
      {
        name: "9996_steps_unique",
        sql:
          "CREATE TABLE ccc_steps_parent (k TEXT); CREATE UNIQUE INDEX ccc_steps_parent_k ON ccc_steps_parent (k);" +
          "CREATE TABLE ccc_steps_child (k TEXT REFERENCES ccc_steps_parent (k));" +
          "INSERT INTO ccc_steps_parent VALUES ('a'); INSERT INTO ccc_steps_child VALUES ('a');",
      },
      { name: "9997_steps_drop_unique", sql: "DROP INDEX ccc_steps_parent_k;" },
    ];
    await inside(store, async (state) => {
      const result = await upgradeAll(testKernel(state, next));
      expect(result).toMatchObject({ ok: false, reason: "verify-failed" });
      expect(!result.ok && result.detail).toMatch(/^foreign_key_check\(ccc_steps_child\): foreign key mismatch/);
      expect(readHold(state.storage.sql)).toMatchObject({ reason: "verify-failed" });
      expect(readMarker(state.storage.sql)?.step).toEqual({
        build: BUILD,
        phase: "verify",
        name: "ccc_steps_child",
        attempts: 1,
      });
    });
  });

  it("checks a table whose name is empty, as the whole-Store check does (C5)", async () => {
    const { store } = await stepStore();
    const next = [
      ...MIGRATIONS,
      {
        name: "9996_steps_empty_name",
        sql:
          "CREATE TABLE p (k TEXT); CREATE UNIQUE INDEX p_k ON p (k);" +
          'CREATE TABLE "" (k TEXT REFERENCES p (k));' +
          `INSERT INTO p VALUES ('x'); INSERT INTO "" VALUES ('x');`,
      },
      { name: "9997_steps_empty_drop", sql: "DROP INDEX p_k;" },
    ];
    await inside(store, async (state) => {
      const result = await upgradeAll(testKernel(state, next));
      expect(referencing(state.storage.sql)[0]).toBe("");
      expect(() => state.storage.sql.exec("PRAGMA foreign_key_check").toArray()).toThrow(/foreign key mismatch/);
      expect(result).toMatchObject({ ok: false, reason: "verify-failed" });
      expect(!result.ok && result.detail).toMatch(/^foreign_key_check\(\): foreign key mismatch/);
      expect(readMarker(state.storage.sql)).not.toBeNull();
    });
  });
});

describe("what the Store serves between steps", () => {
  // The state as stored: what a new isolate reports.
  function stored(sql: SqlStorage, migrations: readonly Migration[]): Key {
    const applied = ledger(sql);
    return {
      schema: migrations.every((m) => applied.includes(m.name)) ? "current" : "pending",
      hold: null,
      upgrading: readMarker(sql) !== null,
    };
  }

  it("refuses every operation between file steps and serves reads and sessions between checks, in the same and a new isolate (C7, P1)", async () => {
    const { store } = await stepStore();
    const next = [...MIGRATIONS, TABLES, FILE_A];
    await inside(store, async (state) => {
      const sql = state.storage.sql;
      const k = testKernel(state, next);
      const seen: Key[] = [];
      let sessionChecked = false;
      for (let call = 0; call < 400; call += 1) {
        const result = await k.upgrade();
        expect(result.ok).toBe(true);
        const key = stored(sql, next);
        for (const view of [k, testKernel(state, next)]) {
          const observed = await observe(view, sql);
          expect(observed.key).toEqual(key);
          expect(observed.admits).toEqual(ruled(key));
        }
        seen.push(key);
        if (key.schema === "current" && key.upgrading && !sessionChecked) {
          sessionChecked = true;
          // A sign-in write between check steps: admitted.
          const registered = await k.execute(BUILD, registerApp, {
            clientId: "steps-client",
            secret: "steps-secret",
            name: "steps",
            redirectUris: ["https://client.example/cb"],
            website: null,
            scopes: ["read"],
            now: Date.now(),
            credential: null,
          });
          expect(registered).toMatchObject({ status: "ok" });
          // P1: a session write is checked by SQLite as it runs: an orphan is refused, a row with its parent admitted.
          const insert: StoreOperation<string, void> = {
            kind: "session",
            run: (raw, value) => void raw.exec("INSERT INTO aab_steps_first (k) VALUES (?)", value),
          };
          await expect(k.execute(BUILD, insert, "no-parent")).rejects.toThrow(/FOREIGN KEY constraint failed/);
          sql.exec("INSERT INTO aaa_steps_parent (k) VALUES ('parent')");
          await k.execute(BUILD, insert, "parent");
        }
        if (result.ok && result.done) {
          break;
        }
      }
      expect(sessionChecked).toBe(true);
      expect(seen).toContainEqual({ schema: "pending", hold: null, upgrading: true });
      expect(seen).toContainEqual({ schema: "current", hold: null, upgrading: true });
      expect(seen.at(-1)).toEqual({ schema: "current", hold: null, upgrading: false });
    });
  });
});

describe("the three-attempt hold", () => {
  // A Store whose second file's step was lost three times, its first applied.
  async function lostThrice(
    phase: "apply" | "verify",
  ): Promise<{ store: StoreStub; runs: ReturnType<typeof counter> }> {
    const { store } = await stepStore();
    const migrations = phase === "apply" ? NEXT : [...MIGRATIONS, FILE_A];
    expect(await invoke(store, migrations)).toMatchObject({ ok: true, step: null });
    expect(await invoke(store, migrations)).toMatchObject({ ok: true, step: FILE_A.name });
    const runs = counter(phase);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await lose(store, migrations, phase, { inject: runs.inject });
    }
    expect(runs.n).toBe(3);
    return { store, runs };
  }

  it.each([
    ["apply", "upgrade-failed", NEXT],
    ["verify", "verify-failed", [...MIGRATIONS, FILE_A]],
  ] as const)(
    "holds a step lost three times by its %s phase, and runs it no more (C8)",
    async (phase, reason, migrations) => {
      const { store, runs } = await lostThrice(phase);
      const writes = await recordStoreAlarms(again(store));
      await inside(store, async (state) => {
        const name = readMarker(state.storage.sql)?.step?.name;
        expect(name).toBe(phase === "apply" ? FILE_B.name : referencing(state.storage.sql)[0]);
        const result = await testKernel(state, migrations, { inject: runs.inject }).upgrade();
        expect(result).toEqual({
          ok: false,
          bookmark: expect.any(String),
          reason,
          detail: `${name} did not finish in 3 attempts (CPU limit?)`,
        });
        expect(runs.n).toBe(3);
        expect(await state.storage.getAlarm()).toBeNull();
      });
      expect(writes).toEqual(["delete"]);
      // Held: the next invocation runs nothing either.
      expect(await invoke(store, migrations, { inject: runs.inject })).toMatchObject({ ok: false, detail: "held" });
      expect(runs.n).toBe(3);
    },
  );

  it("restarts the count after a retry, and for another build (C10)", async () => {
    for (const how of ["retry", "build"] as const) {
      const { store, runs } = await lostThrice("apply");
      expect(await invoke(store, NEXT)).toMatchObject({ ok: false, reason: "upgrade-failed" });
      if (how === "retry") {
        expect(await inside(store, (state) => testKernel(state, NEXT).retryUpgrade(BUILD))).toEqual({
          ok: true,
          done: false,
        });
      }
      const build = how === "retry" ? BUILD : "other-build";
      expect(await invoke(store, NEXT, { build, inject: runs.inject })).toMatchObject({ ok: true, step: FILE_B.name });
      expect(runs.n).toBe(4);
    }
  });

  it("counts a loss only once the reservation is durable, even before the isolate resumes from its flush (C9)", async () => {
    const reserved = await stepStore();
    expect(await invoke(reserved.store, NEXT)).toMatchObject({ ok: true, step: null });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await lose(reserved.store, NEXT, "reserved");
    }
    const logs: Record<string, unknown>[] = [];
    expect(await invoke(reserved.store, NEXT, { log: (e) => void logs.push(e) })).toMatchObject({
      ok: true,
      step: FILE_A.name,
    });
    expect(stepLogs(logs)).toEqual([expect.objectContaining({ step: FILE_A.name, attempt: 1 })]);
    expect(await inside(reserved.store, (state) => readMarker(state.storage.sql)?.step)).toBeNull();

    // The flush commits, and the object is lost before the step runs.
    const flushed = await stepStore();
    expect(await invoke(flushed.store, NEXT)).toMatchObject({ ok: true, step: null });
    const runs = counter("apply");
    await expect(
      inside(flushed.store, (state) => {
        const sync = async () => {
          await state.storage.sync();
          state.abort(LOST);
        };
        return testKernel(overriding(state, { sync }), NEXT, { inject: runs.inject }).upgrade();
      }),
    ).rejects.toThrow(LOST);
    expect(runs.n).toBe(0);
    expect(await inside(flushed.store, (state) => readMarker(state.storage.sql)?.step)).toMatchObject({
      name: FILE_A.name,
      attempts: 1,
    });

    const applied = await stepStore();
    expect(await invoke(applied.store, NEXT)).toMatchObject({ ok: true, step: null });
    await lose(applied.store, NEXT, "apply");
    expect(await inside(applied.store, (state) => readMarker(state.storage.sql)?.step)).toMatchObject({
      name: FILE_A.name,
      attempts: 1,
    });
  });
});

describe("the plan", () => {
  // A parent and a child the Store gets outside its migrations, the child holding `rows` rows no parent holds.
  async function seedChild(state: DurableObjectState, rows: number): Promise<void> {
    state.storage.sql.exec(
      "CREATE TABLE aaa_plan_parent (k TEXT PRIMARY KEY); CREATE TABLE aab_plan_child (k TEXT REFERENCES aaa_plan_parent (k))",
    );
    await orphans(state, "aab_plan_child", rows);
  }
  const PLAN_A: Migration = { name: "9997_plan_a", sql: "ALTER TABLE instance_settings ADD COLUMN plan_a INTEGER;" };
  const PLAN_B: Migration = { name: "9998_plan_b", sql: "ALTER TABLE instance_settings ADD COLUMN plan_b INTEGER;" };

  it("checks every table when another build wrote the plan (C11a)", async () => {
    const { store } = await stepStore();
    await inside(store, (state) => seedChild(state, 1));
    const older = [...MIGRATIONS, declared(PLAN_A), declared(PLAN_B)];
    expect(await invoke(store, older, { build: "build-a" })).toMatchObject({ ok: true, step: null });
    expect(await invoke(store, older, { build: "build-a" })).toMatchObject({ ok: true, step: PLAN_A.name });
    await lose(store, older, "reserved", { build: "build-a" });
    const newer = [...MIGRATIONS, PLAN_A, declared(PLAN_B)];
    expect(await inside(store, (state) => upgradeAll(testKernel(state, newer, { build: "build-b" })))).toMatchObject({
      ok: false,
      reason: "verify-failed",
      detail: "foreign_key_check(aab_plan_child) reported 1 violation(s)",
    });
  });

  it("checks every table when the plan names another last file than the ledger, for the same build (C11)", async () => {
    const { store } = await stepStore();
    await inside(store, (state) => seedChild(state, 1));
    const files = [...MIGRATIONS, declared(PLAN_A), declared(PLAN_B)];
    expect(await invoke(store, files)).toMatchObject({ ok: true, step: null });
    await inside(store, (state) => {
      const sql = state.storage.sql;
      const marker = readMarker(sql)!;
      expect(marker.plan).toMatchObject({ build: BUILD, scoped: true, ledger: MIGRATIONS.at(-1)!.name });
      const moved = { ...marker, plan: { ...marker.plan!, ledger: MIGRATIONS.at(-2)!.name } };
      sql.exec("UPDATE kopje_state SET value = ? WHERE name = 'upgrade'", JSON.stringify(moved));
    });
    expect(await inside(store, (state) => upgradeAll(testKernel(state, files)))).toMatchObject({
      ok: false,
      reason: "verify-failed",
      detail: "foreign_key_check(aab_plan_child) reported 1 violation(s)",
    });
  });

  it("checks every table after a retry cleared a hold (C11b)", async () => {
    const { store } = await stepStore();
    const files = [...MIGRATIONS, declared(PLAN_A), declared(PLAN_B)];
    await inside(store, async (state) => {
      let applies = 0;
      const failing = testKernel(state, files, {
        inject: (at) => {
          if (at === "apply" && ++applies === 2) {
            throw new Error("injected apply failure");
          }
        },
      });
      expect(await upgradeAll(failing)).toMatchObject({ ok: false, reason: "upgrade-failed" });
      await seedChild(state, 1);
      expect(await testKernel(state, files).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await upgradeAll(testKernel(state, files))).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: "foreign_key_check(aab_plan_child) reported 1 violation(s)",
      });
    });
  });

  it("checks from the first table again when another build finds no file pending (C11c)", async () => {
    const { store } = await stepStore();
    const files = [...MIGRATIONS, PLAN_A];
    await inside(store, async (state) => {
      const sql = state.storage.sql;
      sql.exec(
        "CREATE TABLE aaa_plan_parent (k TEXT); CREATE UNIQUE INDEX aaa_plan_parent_k ON aaa_plan_parent (k);" +
          "CREATE TABLE aab_plan_child (k TEXT REFERENCES aaa_plan_parent (k))",
      );
      const k = testKernel(state, files, { build: "build-a" });
      // Build A checks past the child's table, and then stops.
      for (let call = 0; call < 400; call += 1) {
        expect(await k.upgrade()).toMatchObject({ ok: true, done: false });
        const checked = readMarker(sql)?.plan?.checked;
        if (checked !== null && checked !== undefined && checked > "aab_plan_child") {
          break;
        }
      }
      expect(readMarker(sql)?.plan?.checked).toBeTruthy();
      sql.exec("DROP INDEX aaa_plan_parent_k");
      const result = await upgradeAll(testKernel(state, files, { build: "build-b" }));
      expect(result).toMatchObject({ ok: false, reason: "verify-failed" });
      expect(!result.ok && result.detail).toMatch(/^foreign_key_check\(aab_plan_child\): foreign key mismatch/);
    });
  });

  it("finishes in the last file's transaction when every file is declared and the plan holds (C13)", async () => {
    const { store, writes } = await stepStore();
    const files = [...MIGRATIONS, declared(FILE_A), declared(FILE_B)];
    const logs: Record<string, unknown>[] = [];
    const log = (e: Record<string, unknown>) => void logs.push(e);
    expect(await invoke(store, files, { log })).toMatchObject({ ok: true, done: false, step: null });
    expect(await invoke(store, files, { log })).toMatchObject({ ok: true, done: false, step: FILE_A.name });
    const from = writes.length;
    expect(await invoke(store, files, { log })).toMatchObject({ ok: true, done: true, step: FILE_B.name });
    expect(writes.slice(from).map((w) => (w === "delete" ? w : "set"))).toEqual(["set", "delete"]);
    await inside(store, async (state) => {
      expect(readMarker(state.storage.sql)).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(stepLogs(logs).filter((e) => e.phase === "verify")).toEqual([]);
    expect(logs).toContainEqual(expect.objectContaining({ event: "kopje.store.upgrade.done" }));
  });

  it("loses the last file and the finish together when its invocation is lost (C13)", async () => {
    const { store } = await stepStore();
    const files = [...MIGRATIONS, declared(FILE_A), declared(FILE_B)];
    expect(await invoke(store, files)).toMatchObject({ ok: true, done: false, step: null });
    expect(await invoke(store, files)).toMatchObject({ ok: true, done: false, step: FILE_A.name });
    // Lost once the last file's step has run, before its invocation ends.
    await lose(store, files, "step-end");
    await inside(store, (state) => {
      const sql = state.storage.sql;
      expect(ledger(sql)).not.toContain(FILE_B.name);
      expect(readMarker(sql)).toMatchObject({ step: { name: FILE_B.name, attempts: 1 } });
    });
    expect(await invoke(store, files)).toMatchObject({ ok: true, done: true, step: FILE_B.name });
  });
});

describe("dumps and imports during an upgrade", () => {
  it("runs no step and counts nothing while a dump holds its lease, and resumes when it ends (C12)", async () => {
    const { store, writes } = await partlyUpgraded(2);
    await inside(store, async (state) => {
      const failing = testKernel(state, MIGRATIONS, {
        inject: (at) => {
          if (at === "apply") {
            throw new Error("injected apply failure");
          }
        },
      });
      expect(await upgradeAll(failing)).toMatchObject({ ok: false, reason: "upgrade-failed" });
    });
    const dump = await again(store).dumpStart(BUILD);
    if (!dump.ok) {
      throw new Error(dump.message);
    }
    const leaseUntil = (await again(store).health(BUILD)).dump!.leaseUntil;
    expect(await again(store).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
    await inside(store, async (state) => {
      const step = readMarker(state.storage.sql)?.step;
      expect(await state.storage.getAlarm()).toBe(leaseUntil + 1000);
      expect(await testKernel(state, MIGRATIONS).upgrade()).toMatchObject({ ok: false, reason: "dump-in-progress" });
      expect(readMarker(state.storage.sql)?.step).toEqual(step);
      expect(await state.storage.getAlarm()).toBe(leaseUntil + 1000);
    });
    expect(await again(store).dumpFinish(BUILD, dump.cursor, true)).toMatchObject({ ok: true });
    expect(await inside(store, (state) => state.storage.getAlarm())).toBeLessThanOrEqual(Date.now());
    await driveAlarms(store, writes);
    expect(await again(store).health(BUILD)).toMatchObject({ schema: { status: "current" }, upgrading: false });
  });

  it("refuses a dump while steps run, and starts a rescue dump of a held Store (C14a, C14e)", async () => {
    const { store } = await stepStore();
    const files = [...MIGRATIONS, FILE_A];
    const adminOf = (state: DurableObjectState) =>
      new StoreAdmin(state, testKernel(state, files), { source: { build: BUILD, version: "t" }, log: () => {} });
    for (const step of [null, FILE_A.name]) {
      // Between file steps, then between check steps.
      expect(await invoke(store, files)).toMatchObject({ ok: true, step });
      await inside(store, async (state) => {
        expect(await adminOf(state).dumpStart()).toMatchObject({ ok: false, code: "upgrade-in-progress" });
        expect(await adminOf(state).dumpStart(60, "steps-manual-1")).toMatchObject({
          ok: false,
          code: "upgrade-in-progress",
        });
      });
    }
    await inside(store, async (state) => {
      const failing = testKernel(state, files, {
        inject: (at) => {
          if (at === "verify") {
            throw new Error("injected verify failure");
          }
        },
      });
      expect(await upgradeAll(failing)).toMatchObject({ ok: false, reason: "verify-failed" });
      const admin = adminOf(state);
      const { text } = await collectDump({
        start: () => admin.dumpStart(60, "steps-rescue-1"),
        next: (cursor) => admin.dumpNext(cursor),
        finish: (cursor) => admin.dumpFinish(cursor),
      });
      expect(text.length).toBeGreaterThan(0);
    });
  });
});

describe("kopje-admin upgrade retry", () => {
  it("clears a hold and schedules the upgrade, answering from the state it leaves (C15)", async () => {
    // Held between files: answered as unfinished, the isolate forgets the hold, and the chain runs.
    const held = await stepStore();
    await inside(held.store, async (state) => {
      const k = testKernel(state, NEXT, {
        inject: (at) => {
          if (at === "apply") {
            throw new Error("injected apply failure");
          }
        },
      });
      expect(await upgradeAll(k)).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(await k.health(BUILD)).toMatchObject({ hold: "upgrade-failed" });
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await k.retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await k.health(BUILD)).toMatchObject({ hold: null });
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
      expect(readMarker(state.storage.sql)).toMatchObject({ plan: null, step: null });
      expect(await upgradeAll(testKernel(state, NEXT))).toMatchObject({ ok: true, done: true });
    });

    // No hold, mid-check: a repeated call writes nothing, and keeps the checks done and the count.
    const checking = await stepStore();
    await inside(checking.store, async (state) => {
      const files = [...MIGRATIONS, FILE_A];
      const k = testKernel(state, files);
      for (let call = 0; call < 3; call += 1) {
        expect(await k.upgrade()).toMatchObject({ ok: true, done: false });
      }
      // A reservation a lost invocation left.
      const marker = readMarker(state.storage.sql)!;
      const counted = { ...marker, step: { build: BUILD, phase: "verify", name: "zzzz", attempts: 2 } };
      state.storage.sql.exec("UPDATE kopje_state SET value = ? WHERE name = 'upgrade'", JSON.stringify(counted));
      expect(counted.plan?.checked).toEqual(expect.any(String));
      for (let call = 0; call < 2; call += 1) {
        expect(await k.retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
        expect(readMarker(state.storage.sql)).toEqual(counted);
      }
    });

    // A hold recorded once verification had committed: nothing is left to run, and nothing is scheduled.
    const recorded = await stepStore();
    await inside(recorded.store, async (state) => {
      const hold = { reason: "verify-failed", build: BUILD, detail: "seeded", at: 0 };
      state.storage.sql.exec("INSERT INTO kopje_state (name, value) VALUES ('hold', ?)", JSON.stringify(hold));
      expect(await testKernel(state).retryUpgrade(BUILD)).toEqual({ ok: true, done: true });
      expect(readHold(state.storage.sql)).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
      // Current with nothing held: the same answer.
      expect(await testKernel(state).retryUpgrade(BUILD)).toEqual({ ok: true, done: true });
      // Diverged.
      expect(await testKernel(state, MIGRATIONS.slice(0, -1)).retryUpgrade(BUILD)).toMatchObject({
        ok: false,
        reason: "schema-diverged",
      });
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // A dump holds its lease: scheduled for its end.
    const dumping = await stepStore();
    await inside(dumping.store, async (state) => {
      const k = testKernel(state, NEXT);
      const admin = new StoreAdmin(state, k, { source: { build: BUILD, version: "t" }, log: () => {} });
      expect(await admin.dumpStart(60)).toMatchObject({ ok: true });
      const leaseUntil = (await k.health(BUILD)).dump!.leaseUntil;
      expect(await k.retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await state.storage.getAlarm()).toBe(leaseUntil + 1000);
    });
  });
});

describe("the wake-ups that are not steps", () => {
  it("re-arms on a request only over an empty or overdue slot, never for a held Store, and at a dump's lease end (C16)", async () => {
    const { store, writes } = await stepStore();
    await inside(store, async (state) => {
      let clock = Date.now();
      const logs: Record<string, unknown>[] = [];
      const options = { now: () => clock, log: (e: Record<string, unknown>) => void logs.push(e) };
      const k = testKernel(state, NEXT, options);
      expect(await k.upgrade()).toMatchObject({ ok: true, step: null });
      expect(await state.storage.getAlarm()).toBe(clock + 1);

      // A fresh successor is left alone, by a warm isolate's health and a cold one's first request.
      writes.length = 0;
      await k.health(BUILD);
      await testKernel(state, NEXT, options).health(BUILD);
      expect(writes).toEqual([]);
      // Overdue by UPGRADE_RECOVERY_MS: the chain was dropped, and a request schedules it again.
      clock += UPGRADE_RECOVERY_MS + 1000;
      await k.health(BUILD);
      expect(writes).toEqual([{ set: clock }]);
      expect(logs).toContainEqual({ event: "kopje.store.upgrade.rearm", entry: "request" });
      // An empty slot too.
      await state.storage.deleteAlarm();
      writes.length = 0;
      await k.health(BUILD);
      expect(writes).toEqual([{ set: clock }]);
    });
  });

  it("schedules a live dump's lease end on a request and when a lease ends (C16c)", async () => {
    const { store, writes } = await stepStore();
    await inside(store, async (state) => {
      const k = testKernel(state, NEXT);
      // Pending, before the bookmark: no step runs, so a manual dump may start.
      expect(await k.health(BUILD)).toMatchObject({ schema: { status: "pending" }, upgrading: false });
      const admin = new StoreAdmin(state, k, { source: { build: BUILD, version: "t" }, log: () => {} });
      expect(await admin.dumpStart(60)).toMatchObject({ ok: true });
      const leaseUntil = (await k.health(BUILD)).dump!.leaseUntil;
      await state.storage.deleteAlarm();
      writes.length = 0;
      await k.health(BUILD);
      expect(writes).toEqual([{ set: leaseUntil + 1000 }]);
      expect(await k.wakeAfterLease()).toBe(leaseUntil + 1000);
      expect(writes).toEqual([{ set: leaseUntil + 1000 }, { set: leaseUntil + 1000 }]);
    });
  });

  it("schedules nothing for a held Store, on a request or when a rescue dump ends (C16b, C16d)", async () => {
    const { store, writes } = await stepStore();
    await inside(store, async (state) => {
      const k = testKernel(state, NEXT, {
        inject: (at) => {
          if (at === "apply") {
            throw new Error("injected apply failure");
          }
        },
      });
      expect(await upgradeAll(k)).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(writes.at(-1)).toBe("delete");
      writes.length = 0;
      const fresh = testKernel(state, NEXT);
      await fresh.health(BUILD);
      await k.health(BUILD);
      expect(await fresh.wakeAfterLease()).toBeNull();
      const admin = new StoreAdmin(state, fresh, { source: { build: BUILD, version: "t" }, log: () => {} });
      const { text } = await collectDump({
        start: () => admin.dumpStart(60, "steps-held-dump-1"),
        next: (cursor) => admin.dumpNext(cursor),
        finish: (cursor) => admin.dumpFinish(cursor),
      });
      expect(text.length).toBeGreaterThan(0);
      expect(writes).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});

describe("a step that throws", () => {
  it("keeps the outcome of a step whose commit is durable before it throws, and holds (C18, post-commit)", async () => {
    const { store } = await stepStore();
    expect(await invoke(store, NEXT)).toMatchObject({ ok: true, step: null });
    await inside(store, async (state) => {
      // The successor's write fails once the step's transaction is flushed.
      let failed = false;
      const setAlarm = async (at: number) => {
        await state.storage.setAlarm(at);
        if (!failed && at < Date.now() + UPGRADE_RECOVERY_MS / 2) {
          failed = true;
          await state.storage.sync();
          throw new Error("alarm write failed after the flush");
        }
      };
      expect(await testKernel(overriding(state, { setAlarm }), NEXT).upgrade()).toMatchObject({
        ok: false,
        reason: "upgrade-failed",
        detail: `${FILE_A.name} (recorded: true): alarm write failed after the flush`,
      });
    });
    await inside(store, async (state) => {
      expect(ledger(state.storage.sql)).toContain(FILE_A.name);
      expect(await testKernel(state, NEXT).health(BUILD)).toMatchObject({ hold: "upgrade-failed", upgrading: true });
    });
  });

  it("rethrows when no hold could be stored, leaves the slot, and the same isolate's next delivery runs the step again (C18)", async () => {
    const { store, writes } = await stepStore();
    expect(await invoke(store, NEXT)).toMatchObject({ ok: true, step: null });
    await inside(store, async (state) => {
      const runs = counter("apply");
      let fail = true;
      const logs: Record<string, unknown>[] = [];
      const k = testKernel(state, NEXT, {
        log: (e) => void logs.push(e),
        inject: (at) => {
          runs.inject(at);
          if (fail && (at === "apply" || at === "hold")) {
            throw new Error(`injected ${at} failure`);
          }
        },
      });
      writes.length = 0;
      await expect(k.upgrade()).rejects.toThrow("injected apply failure");
      // The reservation's recovery wake-up is the only write: the failure neither moved nor deleted it.
      expect(writes).toEqual([{ set: expect.any(Number) }]);
      expect(await state.storage.getAlarm()).toBe((writes[0] as { set: number }).set);
      expect(readHold(state.storage.sql)).toBeNull();
      fail = false;
      expect(await k.upgrade()).toMatchObject({ ok: true, step: FILE_A.name });
      expect(runs.n).toBe(2);
      expect(stepLogs(logs).map((e) => e.attempt)).toEqual([1, 2]);
    });
  });

  it("answers a held Store after a hold whose read-back failed, in the same isolate (C18)", async () => {
    const { store } = await stepStore();
    await inside(store, async (state) => {
      let armed = false;
      const sql = new Proxy(state.storage.sql, {
        get: (target, key) =>
          key !== "exec"
            ? member(target, key)
            : (query: string, ...bindings: SqlStorageValue[]) => {
                if (armed && query.startsWith("SELECT value FROM kopje_state")) {
                  armed = false;
                  throw new Error("storage unavailable");
                }
                return target.exec(query, ...bindings);
              },
      });
      const k = testKernel(overriding(state, { sql }), NEXT, {
        inject: (at) => {
          armed ||= at === "hold";
          if (at === "apply") {
            throw new Error("injected apply failure");
          }
        },
      });
      await expect(upgradeAll(k)).rejects.toThrow("injected apply failure");
      const slot = await state.storage.getAlarm();
      expect(slot).not.toBeNull();
      expect(await k.upgrade()).toMatchObject({ ok: false, reason: "upgrade-failed", detail: "held" });
      // The delivery that finds the hold drops the recovery wake-up left behind.
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it.each([
    ["the last file's step", [declared(FILE_A)]],
    ["the last table's check", [FILE_A]],
  ] as const)(
    "answers done for a finish %s made durable before its error and its failed hold, and leaves nothing to run (C18)",
    async (_, added) => {
      const { store } = await stepStore();
      const files = [...MIGRATIONS, ...added];
      const tables = await inside(store, (state) => referencing(state.storage.sql));
      // The bookmark's step, the file's, then a table's check each: the last one finishes the upgrade.
      const steps = 2 + (added[0].foreignKeys === "unchanged" ? 0 : tables.length);
      await inside(store, async (state) => {
        // On the last step, the alarm's deletion fails once the step's transaction is flushed, and so does the hold.
        let last = false;
        const deleteAlarm = async () => {
          await state.storage.deleteAlarm();
          if (last) {
            last = false;
            await state.storage.sync();
            throw new Error("alarm deletion failed after the flush");
          }
        };
        const k = testKernel(overriding(state, { deleteAlarm }), files, {
          inject: (at) => {
            if (at === "hold" && !last) {
              throw new Error("injected hold failure");
            }
          },
        });
        for (let call = 1; call < steps; call += 1) {
          expect(await k.upgrade()).toMatchObject({ ok: true, done: false });
          await state.storage.sync();
        }
        last = true;
        expect(await k.upgrade()).toMatchObject({ ok: true, done: true, step: null });
        expect(last).toBe(false);
        await state.storage.sync();
        expect(readHold(state.storage.sql)).toBeNull();
        expect(await state.storage.getAlarm()).toBeNull();
      });
      // A new isolate, after the flush, finds the finish durable and nothing to run.
      const logs: Record<string, unknown>[] = [];
      expect(await invoke(store, files, { log: (e) => void logs.push(e) })).toEqual({
        ok: true,
        done: true,
        bookmark: null,
        applied: [],
        step: null,
      });
      expect(stepLogs(logs)).toEqual([]);
      await inside(store, async (state) => {
        expect(readMarker(state.storage.sql)).toBeNull();
        expect(await state.storage.getAlarm()).toBeNull();
      });
    },
  );

  it("keeps a wake-up in an empty slot when a step fails with work left and no hold could be stored (C18)", async () => {
    const { store } = await stepStore();
    await inside(store, async (state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      const k = testKernel(state, NEXT, {
        inject: (at) => {
          if (at === "bookmark" || at === "hold") {
            throw new Error(`injected ${at} failure`);
          }
        },
      });
      await expect(k.upgrade()).rejects.toThrow("injected bookmark failure");
      await state.storage.sync();
    });
    await inside(store, async (state) => {
      expect(readHold(state.storage.sql)).toBeNull();
      expect(readMarker(state.storage.sql)).toBeNull();
      const slot = await state.storage.getAlarm();
      expect(slot).not.toBeNull();
      expect(slot).toBeGreaterThan(Date.now());
      expect(slot).toBeLessThanOrEqual(Date.now() + UPGRADE_RECOVERY_MS);
    });
  });

  it("judges what is stored, not the isolate's cached state (C18)", async () => {
    const { store } = await stepStore();
    await inside(store, async (state) => {
      let fail = true;
      const k = testKernel(state, NEXT, {
        inject: (at) => {
          if (fail && at === "bookmark") {
            fail = false;
            throw new Error("injected bookmark failure");
          }
        },
      });
      expect(await k.upgrade()).toMatchObject({ ok: false, reason: "bookmark-failed" });
      // k caches the hold; another isolate's retry clears it.
      expect(await k.health(BUILD)).toMatchObject({ hold: "bookmark-failed" });
      expect(await testKernel(state, NEXT).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await k.health(BUILD)).toMatchObject({ hold: "bookmark-failed" });
      // The alarm reads the stored state, not the hold this isolate still caches: it records the bookmark.
      expect(await k.upgrade()).toMatchObject({ ok: true, step: null });
    });
  });
});

describe("the operator's per-table check", () => {
  it("runs through the read-only SQL endpoint", async () => {
    const store = await migratedStore();
    expect(await store.query(BUILD, "SELECT count(*) AS n FROM pragma_foreign_key_check('statuses')")).toMatchObject({
      ok: true,
      rows: [[0]],
    });
  });
});

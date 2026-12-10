import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import type { StoreStub } from "../src/platform/store-client";
import { MAINTENANCE_REASONS } from "../src/platform/store-errors";
import type {
  KernelOptions,
  Migration,
  StoreKernel,
  UpgradeInjection,
  UpgradePhase,
} from "../src/platform/store-kernel";
import { BUILD, migratedStore, testKernel, upgradeAll } from "./helpers";
import {
  alarmRecorder,
  EXAMPLES,
  type Key,
  keyOf,
  member,
  observe,
  overriding,
  ruled,
  type Status,
} from "./upgrade-observe";

// What the Store admits in each state its health reports, held to test/fixtures/upgrade-phases.json (docs/upgrade.md;
// test-node/upgrade-phases.test.ts compares them): every combination the kernel's types allow, then each example
// built through the upgrade's steps.

// Two files after the shipped ones, so that a step can begin between them.
const FIRST: Migration = { name: "9998_phase_first", sql: "CREATE TABLE phase_first (a);" };
const SECOND: Migration = { name: "9999_phase_second", sql: "CREATE TABLE phase_second (a);" };
const NEXT = [...MIGRATIONS, FIRST, SECOND];

function kernel(state: DurableObjectState, migrations: readonly Migration[], options: Partial<KernelOptions> = {}) {
  return testKernel(alarmRecorder(state).state, migrations, options);
}

function failAt(phase: UpgradePhase, nth: number): NonNullable<KernelOptions["inject"]> {
  let reached = 0;
  return (at) => {
    if (at === phase && ++reached === nth) {
      throw new Error(`injected ${at} failure`);
    }
  };
}

const LOST = "upgrade step lost";

// The Store's stub after an abort: the earlier stub stays broken.
const again = (store: StoreStub): StoreStub => env.STORE.get(store.id);

// The object is aborted at the nth time the upgrade reaches `at`: that invocation's step is lost, earlier ones stay.
async function lose(store: StoreStub, at: UpgradeInjection, nth: number): Promise<void> {
  await expect(
    runInDurableObject(again(store), async (_instance, state) => {
      let reached = 0;
      const k = kernel(state, NEXT, {
        inject: (point) => {
          if (point === at && ++reached === nth) {
            state.abort(LOST);
          }
        },
      });
      for (let call = 0; call < 50; call += 1) {
        const result = await k.upgrade();
        if (!result.ok || result.done) {
          throw new Error(`the upgrade ended before it was lost: ${JSON.stringify(result)}`);
        }
        // The invocation ends: what it wrote commits (the platform commits when the handler returns).
        await state.storage.sync();
      }
    }),
  ).rejects.toThrow(LOST);
}

// The build of the code before the upgrade, deployed again by a rollback: it ships none of the new files.
const OLDER_BUILD = "older-build";

function newFiles(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM kopje_migrations WHERE name >= ? ORDER BY name", FIRST.name)
    .toArray()
    .map((m) => m.name);
}

const marked = (sql: SqlStorage) =>
  sql.exec<{ n: number }>("SELECT count(*) AS n FROM kopje_state WHERE name = 'upgrade'").one().n === 1;

function timesOutAfter(state: DurableObjectState, committed: (sql: SqlStorage) => boolean) {
  let thrown = false;
  return <T>(fn: () => T): T => {
    const value = state.storage.transactionSync(fn);
    if (!thrown && committed(state.storage.sql)) {
      thrown = true;
      throw new Error("Durable Object storage operation exceeded timeout");
    }
    return value;
  };
}

async function upgradeFailing(
  state: DurableObjectState,
  options: Partial<KernelOptions>,
  result: object,
  recorded: string[],
): Promise<StoreKernel> {
  const k = kernel(state, NEXT, options);
  expect(await upgradeAll(k)).toMatchObject(result);
  expect(newFiles(state.storage.sql)).toEqual(recorded);
  return k;
}

async function stepUntil(k: StoreKernel, sql: SqlStorage, stop: (sql: SqlStorage) => boolean): Promise<void> {
  for (let call = 0; call < 50 && !stop(sql); call += 1) {
    expect(await k.upgrade()).toMatchObject({ ok: true, done: false });
  }
  expect(stop(sql)).toBe(true);
}

// The fourth start finds the reservation holding the Store.
async function heldAfterThree(store: StoreStub, at: "apply" | "verify", reached: (sql: SqlStorage) => boolean) {
  await runInDurableObject(again(store), (_instance, state) =>
    stepUntil(kernel(state, NEXT), state.storage.sql, reached),
  );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await lose(store, at, 1);
  }
}

type Builder = {
  lose?: (store: StoreStub) => Promise<void>;
  build: (state: DurableObjectState) => StoreKernel[] | Promise<StoreKernel[]>;
};

const fresh = (state: DurableObjectState) => [kernel(state, NEXT)];

const BUILDERS: Record<string, Builder> = {
  // A new deployment's first call: the new files are pending, and the upgrade has not recorded its bookmark.
  pending: {
    build: (state) => {
      expect(newFiles(state.storage.sql)).toEqual([]);
      return fresh(state);
    },
  },
  "between-file-steps": {
    build: async (state) => {
      const k = kernel(state, NEXT);
      await stepUntil(k, state.storage.sql, (sql) => newFiles(sql).length === 1);
      return [k, kernel(state, NEXT)];
    },
  },
  // The invocation of the second file's step is lost once its reservation is written: the first file stays.
  "stopped-applying": {
    lose: (store) => lose(store, "reserved", 2),
    build: (state) => {
      expect(newFiles(state.storage.sql)).toEqual([FIRST.name]);
      return fresh(state);
    },
  },
  "between-check-steps": {
    build: async (state) => {
      const k = kernel(state, NEXT);
      await stepUntil(k, state.storage.sql, (sql) => newFiles(sql).length === 2);
      expect(await k.upgrade()).toMatchObject({ ok: true, done: false, step: expect.any(String), applied: [] });
      return [k, kernel(state, NEXT)];
    },
  },
  // The invocation of the first table's check is lost: every file stays.
  "stopped-verifying": {
    lose: (store) => lose(store, "verify", 1),
    build: (state) => {
      expect(newFiles(state.storage.sql)).toEqual([FIRST.name, SECOND.name]);
      expect(marked(state.storage.sql)).toBe(true);
      return fresh(state);
    },
  },
  "bookmark-failed": {
    build: async (state) => {
      const failed = { ok: false, reason: "bookmark-failed" };
      const k = await upgradeFailing(state, { inject: failAt("bookmark", 1) }, failed, []);
      expect(marked(state.storage.sql)).toBe(false);
      return [k, kernel(state, NEXT)];
    },
  },
  // The transaction that records the upgrade (its marker and bookmark) commits, and then reports a timeout.
  "bookmark-failed-recorded": {
    build: async (state) => {
      const failed = { ok: false, reason: "bookmark-failed" };
      const k = await upgradeFailing(state, { transaction: timesOutAfter(state, marked) }, failed, []);
      expect(marked(state.storage.sql)).toBe(true);
      return [k, kernel(state, NEXT)];
    },
  },
  "upgrade-failed-unapplied": {
    build: async (state) => {
      const failed = { ok: false, reason: "upgrade-failed" };
      return [await upgradeFailing(state, { inject: failAt("apply", 2) }, failed, [FIRST.name]), kernel(state, NEXT)];
    },
  },
  // The last file's transaction is durable, but reports an error (a timeout after the commit).
  "upgrade-failed-applied": {
    build: async (state) => {
      const transaction = timesOutAfter(state, (sql) => newFiles(sql).includes(SECOND.name));
      const failed = { ok: false, reason: "upgrade-failed" };
      return [await upgradeFailing(state, { transaction }, failed, [FIRST.name, SECOND.name]), kernel(state, NEXT)];
    },
  },
  // The hold is written, then reading the state back fails once: the step's error is thrown and the slot left as it
  // was, so that the platform delivers the alarm again; the isolate forgets its state and reads what is stored.
  "upgrade-failed-unread": {
    build: async (state) => {
      const recorder = alarmRecorder(state);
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
      const inject = (at: UpgradeInjection) => {
        armed ||= at === "hold";
        failAt("apply", 1)(at);
      };
      const k = testKernel(overriding(recorder.state, { sql }), NEXT, { inject });
      await expect(upgradeAll(k)).rejects.toThrow("injected apply failure");
      expect(armed).toBe(false);
      expect(newFiles(state.storage.sql)).toEqual([]);
      expect(recorder.writes.at(-1)).toEqual({ set: expect.any(Number) });
      expect(await recorder.state.storage.getAlarm()).toBe((recorder.writes.at(-1) as { set: number }).set);
      return [k, kernel(state, NEXT)];
    },
  },
  "held-file-attempts": {
    lose: (store) => heldAfterThree(store, "apply", (sql) => newFiles(sql).length === 1),
    build: async (state) => {
      const k = kernel(state, NEXT);
      expect(await k.upgrade()).toMatchObject({
        ok: false,
        reason: "upgrade-failed",
        detail: `${SECOND.name} did not finish in 3 attempts (CPU limit?)`,
      });
      return [k, kernel(state, NEXT)];
    },
  },
  "verify-failed": {
    build: async (state) => {
      const failed = { ok: false, reason: "verify-failed" };
      const k = await upgradeFailing(state, { inject: failAt("verify", 1) }, failed, [FIRST.name, SECOND.name]);
      expect(marked(state.storage.sql)).toBe(true);
      return [k, kernel(state, NEXT)];
    },
  },
  // The transaction of the last check, which finishes the upgrade, commits, and then reports a timeout.
  "verify-failed-recorded": {
    build: async (state) => {
      const transaction = timesOutAfter(state, (sql) => newFiles(sql).includes(SECOND.name) && !marked(sql));
      const failed = { ok: false, reason: "verify-failed" };
      const k = await upgradeFailing(state, { transaction }, failed, [FIRST.name, SECOND.name]);
      expect(marked(state.storage.sql)).toBe(false);
      return [k, kernel(state, NEXT)];
    },
  },
  "held-check-attempts": {
    lose: (store) => heldAfterThree(store, "verify", (sql) => newFiles(sql).length === 2),
    build: async (state) => {
      const k = kernel(state, NEXT);
      expect(await k.upgrade()).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(/^\S+ did not finish in 3 attempts \(CPU limit\?\)$/),
      });
      return [k, kernel(state, NEXT)];
    },
  },
  // The code rolled back across a finished upgrade: the Store has files the older build does not ship.
  diverged: {
    build: async (state) => {
      await upgradeFailing(state, {}, { ok: true }, [FIRST.name, SECOND.name]);
      return rolledBack(state);
    },
  },
  // The code rolled back across an upgrade whose invocation was lost after the first file committed: the marker stays.
  "diverged-unfinished": {
    lose: (store) => lose(store, "reserved", 2),
    build: (state) => {
      expect(newFiles(state.storage.sql)).toEqual([FIRST.name]);
      expect(marked(state.storage.sql)).toBe(true);
      return rolledBack(state);
    },
  },
  upgraded: {
    build: async (state) => [
      await upgradeFailing(state, {}, { ok: true }, [FIRST.name, SECOND.name]),
      kernel(state, NEXT),
    ],
  },
};

async function rolledBack(state: DurableObjectState): Promise<StoreKernel[]> {
  const older = kernel(state, MIGRATIONS, { build: OLDER_BUILD });
  expect(await older.upgrade()).toMatchObject({ ok: false, reason: "schema-diverged" });
  return [older, kernel(state, MIGRATIONS, { build: OLDER_BUILD })];
}

// A migrated Store whose alarm is set an hour ahead: a kernel that finds the upgrade unfinished schedules one only
// when none is due, so no alarm upgrades the Store while a test holds it in a phase. Cleared after the test.
const created: StoreStub[] = [];
async function phaseStore(): Promise<StoreStub> {
  const store = await migratedStore();
  created.push(store);
  await runInDurableObject(store, (_instance, state) => state.storage.setAlarm(Date.now() + 3_600_000));
  return store;
}
afterEach(async () => {
  for (const store of created.splice(0)) {
    await runInDurableObject(again(store), (_instance, state) => state.storage.deleteAlarm());
  }
});

const EXPECTING: Record<Status, readonly Migration[]> = {
  current: MIGRATIONS,
  pending: NEXT,
  diverged: MIGRATIONS.slice(0, -1),
};

describe("what the Store admits in every state its health can report", () => {
  it("matches each combination of schema status, hold and marker to one rule, and admits what it says", async () => {
    const store = await phaseStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      const seen: Key[] = [];
      for (const schema of Object.keys(EXPECTING) as Status[]) {
        for (const hold of [null, ...MAINTENANCE_REASONS]) {
          for (const upgrading of [false, true]) {
            sql.exec("DELETE FROM kopje_state WHERE name IN ('hold', 'upgrade')");
            if (hold !== null) {
              const value = JSON.stringify({ reason: hold, build: BUILD, detail: "seeded", at: 0 });
              sql.exec("INSERT INTO kopje_state (name, value) VALUES ('hold', ?)", value);
            }
            if (upgrading) {
              const value = JSON.stringify({ build: BUILD, bookmark: "seeded", at: 0 });
              sql.exec("INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)", value);
            }
            const key = { schema, hold, upgrading };
            const observed = await observe(kernel(state, EXPECTING[schema]), sql);
            expect(observed.key).toEqual(key);
            expect(observed.admits, JSON.stringify(key)).toEqual(ruled(key));
            seen.push(key);
          }
        }
      }
      expect(seen).toHaveLength(3 * (MAINTENANCE_REASONS.length + 1) * 2);
    });
  });
});

describe("how a Store reaches each example", () => {
  it("builds every example of the fixture", () => {
    expect(Object.keys(BUILDERS)).toEqual(EXAMPLES.map((e) => e.id));
  });

  it.each(EXAMPLES.map((e) => [e.id, e] as const))("%s", async (id, expected) => {
    const store = await phaseStore();
    const builder = BUILDERS[id]!;
    await builder.lose?.(store);
    await runInDurableObject(again(store), async (_instance, state) => {
      const views = await builder.build(state);
      for (const view of views) {
        const observed = await observe(view, state.storage.sql);
        expect(observed.key).toEqual(keyOf(expected));
        expect(observed.admits).toEqual(ruled(observed.key));
      }
    });
  });
});

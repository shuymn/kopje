import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import type { Db } from "../src/db/sql";
import {
  mediaDeleteOperation,
  mediaRebuildOperation,
  readOperation,
  sessionOperation,
  writeOperation,
} from "../src/domain/operation";
import type { StoreStub } from "../src/platform/store-client";
import { type MaintenanceReason, toStoreUnavailable } from "../src/platform/store-errors";
import type { OperationKind, SchemaState, StoreKernel, StoreOperation } from "../src/platform/store-kernel";
import fixture from "./fixtures/upgrade-phases.json";

// What the Store admits in each state its health reports, as test/fixtures/upgrade-phases.json states it (docs/upgrade.md,
// "What the Store serves in each state"), and how a test observes a kernel against it: test/upgrade-phases.test.ts and
// test/upgrade-steps.test.ts.

export type Status = SchemaState["status"];
export type Key = { schema: Status; hold: MaintenanceReason | null; upgrading: boolean };
export type Refusals = Record<OperationKind, MaintenanceReason | null>;
type Rule = {
  schema: Status;
  hold: "any" | "set" | null;
  upgrading: "any" | boolean;
  refusals: Record<OperationKind, MaintenanceReason | "hold" | null>;
  readonly: boolean;
};
export type Example = Key & { id: string; label: string };

export const { rules: RULES, examples: EXAMPLES } = fixture as unknown as {
  rules: readonly Rule[];
  examples: readonly Example[];
};

export function example(id: string): Example {
  const found = EXAMPLES.find((e) => e.id === id);
  if (found === undefined) {
    throw new Error(`no example ${id} in the fixture`);
  }
  return found;
}

export const keyOf = ({ schema, hold, upgrading }: Key): Key => ({ schema, hold, upgrading });

// What the one rule a state matches says the Store admits in it.
export function ruled(key: Key): { refusals: Refusals; readonly: boolean } {
  const matched = RULES.filter(
    (r) =>
      r.schema === key.schema &&
      (r.hold === "any" || (r.hold === "set" ? key.hold !== null : key.hold === null)) &&
      (r.upgrading === "any" || r.upgrading === key.upgrading),
  );
  expect(matched, `the rows for ${JSON.stringify(key)}`).toHaveLength(1);
  const rule = matched[0]!;
  const refusals = {} as Refusals;
  for (const kind of KINDS) {
    const refused = rule.refusals[kind];
    refusals[kind] = refused === "hold" ? key.hold : refused;
  }
  return { refusals, readonly: rule.readonly };
}

let written = 0;
const insert = (db: Db) => {
  db.run("INSERT INTO instance_settings (name, value) VALUES (?, 'x')", `phase-${++written}`);
};
const countSettings = (db: Db) => db.first<{ n: number }>("SELECT count(*) AS n FROM instance_settings")?.n ?? 0;

// One operation of each kind. Only the kind matters to the kernel; each but the read writes a row of its own.
const OPERATIONS: Record<OperationKind, StoreOperation<void, unknown>> = {
  read: readOperation<void, number>(countSettings),
  session: sessionOperation<void, void>(insert),
  write: writeOperation<void, void>(insert),
  "media-delete": mediaDeleteOperation<void, void>(insert),
  "media-rebuild": mediaRebuildOperation<void, void>(insert),
};
export const KINDS = Object.keys(OPERATIONS) as OperationKind[];

// The reason the kernel refuses an operation of this kind from a caller of its own build, or null once the operation
// ran: the read answered the count, and a write left its row. A refused operation leaves none.
async function admission(k: StoreKernel, sql: SqlStorage, kind: OperationKind): Promise<MaintenanceReason | null> {
  const before = sql.exec<{ n: number }>("SELECT count(*) AS n FROM instance_settings").one().n;
  const after = () => sql.exec<{ n: number }>("SELECT count(*) AS n FROM instance_settings").one().n;
  try {
    const output = await k.execute(k.build, OPERATIONS[kind], undefined);
    expect(output).toBe(kind === "read" ? before : undefined);
    expect(after()).toBe(kind === "read" ? before : before + 1);
    return null;
  } catch (error) {
    const refused = toStoreUnavailable(error);
    if (refused === undefined) {
      throw error;
    }
    expect(after()).toBe(before);
    return refused.reason;
  }
}

// What a kernel reports in health, and what it admits.
export async function observe(
  k: StoreKernel,
  sql: SqlStorage,
): Promise<{ key: Key; admits: { refusals: Refusals; readonly: boolean } }> {
  const reported = await k.health(k.build);
  const refusals = {} as Refusals;
  for (const kind of KINDS) {
    refusals[kind] = await admission(k, sql, kind);
  }
  return {
    key: { schema: reported.schema.status, hold: reported.hold, upgrading: reported.upgrading },
    admits: { refusals, readonly: reported.readonly },
  };
}

// A stand-in for the Store's state whose storage has the members `overrides` gives, and the platform's otherwise.
export function overriding(state: DurableObjectState, overrides: Record<string, unknown>): DurableObjectState {
  const storage = new Proxy(state.storage, {
    get: (target, key) => (typeof key === "string" && key in overrides ? overrides[key] : member(target, key)),
  });
  return new Proxy(state, { get: (target, key) => (key === "storage" ? storage : member(target, key)) });
}

// The member `key` of `target`, a method bound to it, so that a proxy can stand in for a platform object.
export function member(target: object, key: string | symbol): unknown {
  const value: unknown = Reflect.get(target, key, target);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}

// How far ahead of the time the kernel asks for the alarm is really set (alarmRecorder): workerd fires an alarm that is
// due on its own, and the Store's own kernel would then run a step of its shipped migrations beside a test's kernel.
// runDurableObjectAlarm runs a set alarm whatever its time.
export const ALARM_SHIFT_MS = 3_600_000;

export type AlarmWrite = { set: number } | "delete";

// A stand-in for the Store's state that records every alarm write the kernel makes (the time it asks for, or a
// deletion) and sets the real slot ALARM_SHIFT_MS later; reading the slot gives the time asked for.
export function alarmRecorder(state: DurableObjectState): { state: DurableObjectState; writes: AlarmWrite[] } {
  const writes: AlarmWrite[] = [];
  const storage = state.storage;
  return {
    writes,
    state: overriding(state, {
      setAlarm: (at: number) => {
        writes.push({ set: at });
        return storage.setAlarm(at + ALARM_SHIFT_MS);
      },
      deleteAlarm: () => {
        writes.push("delete");
        return storage.deleteAlarm();
      },
      getAlarm: async () => {
        const at = await storage.getAlarm();
        return at === null ? null : at - ALARM_SHIFT_MS;
      },
    }),
  };
}

// Records the alarm writes of the Store object itself (its own kernel's, the alarm handler's, and those of every kernel a
// test makes over its state) as alarmRecorder does, until the object restarts.
export async function recordStoreAlarms(store: StoreStub): Promise<AlarmWrite[]> {
  const writes: AlarmWrite[] = [];
  await runInDurableObject(store, (_instance, state) => {
    const storage = state.storage;
    const set = storage.setAlarm.bind(storage);
    const remove = storage.deleteAlarm.bind(storage);
    const get = storage.getAlarm.bind(storage);
    Object.assign(storage, {
      setAlarm: (at: number) => {
        writes.push({ set: at });
        return set(at + ALARM_SHIFT_MS);
      },
      deleteAlarm: () => {
        writes.push("delete");
        return remove();
      },
      getAlarm: async () => {
        const at = await get();
        return at === null ? null : at - ALARM_SHIFT_MS;
      },
    });
  });
  return writes;
}

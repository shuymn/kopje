import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";

import { type AppDeps, createApp } from "../src/app/app";
import { instanceActorKey } from "../src/federation/federation";
import type { InboxDeps } from "../src/federation/inbox";
import type { QueueDeps } from "../src/jobs/queue";
import { readConfig, userKek } from "../src/platform/config";
import type { StoreStub } from "../src/platform/store-client";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD, migratedStore } from "./helpers";
import { QueueSim } from "./queue-sim";

export const NOW = Date.parse("2026-10-12T00:00:00.000Z");

// A persisted readonly hold of this build, as a failed upgrade leaves it; setup completed.
export async function heldStore(): Promise<StoreStub> {
  const store = await migratedStore();
  await runInDurableObject(store, (_instance, state) => {
    const hold = { reason: "upgrade-failed", build: BUILD, detail: "test", at: NOW };
    state.storage.sql.exec("INSERT INTO kopje_state (name, value) VALUES ('hold', ?)", JSON.stringify(hold));
    state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
  });
  return store;
}

export const offline: Required<NonNullable<AppDeps["federation"]>> = {
  keygen: fixtureKeyGen,
  loader: { fetch: () => Promise.reject(new Error("no network in tests")), checkHost: () => Promise.resolve() },
};

// Requests go to `host`, the stored domain once setup has fixed one (WEB-6).
export function harness(
  store: StoreStub,
  overrides: Record<string, unknown> = {},
  build = BUILD,
  federation: AppDeps["federation"] = offline,
  now: () => number = () => NOW,
  host = "kopje.test",
  seams: Pick<AppDeps, "signAsAuthor"> = {},
) {
  const queue = new QueueSim();
  const send = queue.send;
  const testEnv = { ...env, QUEUE: queue.queue, ...overrides };
  const app = createApp({ build: () => build, now, store: () => store, federation, ...seams });
  const request = async (path: string, init?: RequestInit) => {
    const ctx = createExecutionContext();
    const response = await app.fetch(new Request(`https://${host}${path}`, init), testEnv, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  };
  return { app, request, send, queue, env: testEnv };
}

export function inboxDeps(store: () => StoreStub, loader: InboxDeps["loader"] = offline.loader) {
  return {
    build: () => BUILD,
    store: () => store(),
    now: () => NOW,
    keygen: fixtureKeyGen,
    loader,
    delivery: { now: () => NOW, fetch: loader.fetch, resolveHost: () => Promise.resolve({ kind: "public" } as const) },
  } satisfies InboxDeps & QueueDeps;
}

export type StoreCall = { name: string; args: unknown[]; settled: boolean; answer?: unknown; error?: unknown };

// Stored as its first use leaves it, so a count of Store calls leaves out that one-time write.
export async function seedInstanceKey(store: StoreStub): Promise<void> {
  const config = readConfig(env);
  await instanceActorKey((call) => call(store), BUILD, config.ok ? userKek(config.config) : "", fixtureKeyGen);
}

export function countingStore(store: StoreStub, answered: (name: string) => void = () => {}) {
  const calls: string[] = [];
  const records: StoreCall[] = [];
  const stub = new Proxy(store, {
    get: (target, name) => {
      const value = Reflect.get(target, name) as unknown;
      return typeof value === "function"
        ? async (...args: unknown[]) => {
            // Cloned as called: a caller may change an argument (prefetched) after the call.
            const record: StoreCall = { name: String(name), args: structuredClone(args), settled: false };
            calls.push(record.name);
            records.push(record);
            const call = (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[String(name)]!;
            try {
              record.answer = await call(...args);
            } catch (error) {
              record.error = error;
              throw error;
            } finally {
              record.settled = true;
            }
            answered(record.name);
            return record.answer;
          }
        : value;
    },
  });
  return { stub, calls, records };
}

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import type { Claim, ClaimedDelivery, DeliveryOutcome } from "../src/domain/deliveries";
import { STORE_JOB_FAMILIES } from "../src/jobs/queue";
import { restoreMarkerKey } from "../src/platform/media-files";
import type { StoreStub } from "../src/platform/store-client";
import { type KernelOptions, type Migration, StoreKernel, type UpgradeResult } from "../src/platform/store-kernel";

// The Workers version id that both the Worker and the Store see.
export const BUILD = env.CF_VERSION_METADATA.id;

export const MIGRATION_NAMES = MIGRATIONS.map((m) => m.name);
export const LATEST_MIGRATION = MIGRATION_NAMES.at(-1);

// Fakes Date only, so vi.waitFor's timers still run; the test restores real timers itself (afterEach).
export function storeClock(at: number): void {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date"] });
  }
  vi.setSystemTime(at);
}

// docs/engineering.md, "Tests".
export function deferred<T = void>(): PromiseWithResolvers<T> {
  return Promise.withResolvers<T>();
}

export function freshStore(): StoreStub {
  return env.STORE.getByName(crypto.randomUUID());
}

export function testKernel(
  state: DurableObjectState,
  migrations: readonly Migration[] = MIGRATIONS,
  extra: Partial<KernelOptions> = {},
): StoreKernel {
  return new StoreKernel(state, { build: BUILD, migrations, log: () => {}, ...extra });
}

// A successful step runs a file or a table once, and at most three calls run no counted step, so a step that repeats or
// a fourth such call fails the helper rather than loop.
export async function upgradeAll(
  kernel: StoreKernel,
  upgrade: () => Promise<UpgradeResult> = () => kernel.upgrade(),
): Promise<
  { ok: true; done: true; bookmark: string | null; applied: string[] } | Extract<UpgradeResult, { ok: false }>
> {
  const applied: string[] = [];
  const seen = new Set<string>();
  let bookmark: string | null = null;
  let uncounted = 0;
  for (;;) {
    const result = await upgrade();
    if (!result.ok) {
      return result;
    }
    bookmark = result.bookmark ?? bookmark;
    applied.push(...result.applied);
    if (result.step === null) {
      uncounted += 1;
    } else if (seen.has(result.step)) {
      throw new Error(`upgradeAll: the step ${result.step} ran twice`);
    } else {
      seen.add(result.step);
    }
    if (result.done) {
      return { ok: true, done: true, bookmark, applied };
    }
    if (uncounted > 3) {
      throw new Error("upgradeAll: more than three calls ran no step");
    }
  }
}

// The upgrade runs once in a template Store per worker and each Store replays its schema and rows
// (test/migrated-store.test.ts compares the two); the image may outlive a suite (vitest.config.ts). Suites of the
// upgrade itself start from freshStore().
export async function migratedStore(): Promise<StoreStub> {
  const image = await (migratedImage ??= takeMigratedImage());
  const store = freshStore();
  await runInDurableObject(store, async (_instance, state) => {
    const bookmark = await state.storage.getCurrentBookmark();
    const now = Date.now();
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      // Rows before indexes and triggers, so that no trigger fires on a row the upgrade already left.
      for (const statement of image.tables) {
        sql.exec(statement);
      }
      for (const { insert, values } of image.rows) {
        for (const row of values) {
          sql.exec(insert, ...row);
        }
      }
      for (const statement of image.others) {
        sql.exec(statement);
      }
      sql.exec("UPDATE kopje_migrations SET applied_at = ?", now);
      sql.exec("INSERT OR REPLACE INTO kopje_state (name, value) VALUES ('upgrade_bookmark', ?)", bookmark);
    });
  });
  return store;
}

// workerd's own tables (_cf_*) and SQLite's (sqlite_*), with the indexes SQLite makes for constraints, come with the
// Store or its statements.
type MigratedImage = {
  tables: string[];
  others: string[];
  rows: { insert: string; values: SqlStorageValue[][] }[];
};

let migratedImage: Promise<MigratedImage> | undefined;

async function takeMigratedImage(): Promise<MigratedImage> {
  const template = freshStore();
  const result = await runInDurableObject(template, (_instance, state) => upgradeAll(testKernel(state)));
  if (!result.ok) {
    throw new Error(`the template Store's upgrade failed: ${result.reason}: ${result.detail}`);
  }
  return runInDurableObject(template, (_instance, state) => {
    const sql = state.storage.sql;
    const objects = sql
      .exec<{ type: string; name: string; sql: string }>(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY rowid",
      )
      .toArray();
    const tables = objects.filter((o) => o.type === "table");
    const rows: MigratedImage["rows"] = [];
    for (const { name } of tables) {
      const cursor = sql.exec(`SELECT * FROM "${name}"`);
      const values = [...cursor.raw()];
      if (values.length > 0) {
        const columns = cursor.columnNames.map((c) => `"${c}"`).join(", ");
        const params = cursor.columnNames.map(() => "?").join(", ");
        rows.push({ insert: `INSERT INTO "${name}" (${columns}) VALUES (${params})`, values });
      }
    }
    return {
      tables: tables.map((o) => o.sql),
      others: objects.filter((o) => o.type !== "table").map((o) => o.sql),
      rows,
    };
  });
}

// Without the round's error boundaries.
export async function runStoreJobs(
  store: StoreStub,
  build: string,
  input: { now: number },
): Promise<{ pending: boolean; delivers: boolean }> {
  let pending = false;
  let delivers = false;
  for (const { run } of STORE_JOB_FAMILIES) {
    const result = await run(store, build, input);
    pending = pending || result.pending;
    delivers = delivers || result.delivers;
  }
  return { pending, delivers };
}

export async function completeSetup(store: StoreStub): Promise<void> {
  await runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
  });
}

// Handing an RPC promise straight to expect().rejects leaves the pipelined promise unhandled in the pool.
export async function rejectionOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (error: unknown) => error,
  );
}

export function tableNames(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map((row) => row.name);
}

export type SentClaim = Omit<Claim, "deliveries"> & { deliveries: (ClaimedDelivery & { body: string })[] };

// Every claimed row must still be sendable.
export async function claimSent(
  store: StoreStub,
  input: { now: number; leaseToken: string; limit?: number },
): Promise<SentClaim> {
  const claim = await store.claimDeliveries(BUILD, input);
  const deliveries: SentClaim["deliveries"] = [];
  for (const delivery of claim.deliveries) {
    const confirmation = await store.confirmDelivery(BUILD, {
      id: delivery.id,
      leaseToken: input.leaseToken,
      now: input.now,
    });
    if (confirmation.status !== "send") {
      throw new Error(`delivery ${delivery.id} claimed, then ${confirmation.status} at confirmation`);
    }
    deliveries.push({ ...delivery, body: confirmation.body });
  }
  return { ...claim, deliveries };
}

export async function claimAndSettle(
  store: StoreStub,
  input: { now: number; leaseToken: string; outcome: DeliveryOutcome | null },
): Promise<{ claim: Claim; sent: { inbox: string; body: string }[] }> {
  const { now, leaseToken, outcome } = input;
  const claim = await store.claimDeliveries(BUILD, { now, leaseToken });
  const sent: { inbox: string; body: string }[] = [];
  for (const delivery of claim.deliveries) {
    const confirmation = await store.confirmDelivery(BUILD, { id: delivery.id, leaseToken, now });
    if (confirmation.status === "send") {
      sent.push({ inbox: delivery.inbox, body: confirmation.body });
      if (outcome !== null) {
        await store.completeDelivery(BUILD, { id: delivery.id, leaseToken, now, outcome });
      }
    }
  }
  return { claim, sent };
}

export type SentRow = { inbox: string; body: string };

// Throws past `rounds` rounds, the bound the caller's test holds the drain to.
export async function drainDeliveries<T>(
  store: StoreStub,
  map: (row: SentRow) => T,
  options: { now: number; until: "due" | "all" | (() => Promise<boolean>); rounds: number; strict?: boolean },
): Promise<T[]> {
  const { now, until } = options;
  const lease = `drain-${crypto.randomUUID()}`;
  const sent: T[] = [];
  for (let round = 0; round < options.rounds; round++) {
    const { claim, sent: rows } = await claimAndSettle(store, {
      now,
      leaseToken: `${lease}-${round}`,
      outcome: { kind: "delivered", status: 202 },
    });
    if (options.strict === true && rows.length !== claim.deliveries.length) {
      throw new Error(`${claim.deliveries.length - rows.length} deliveries claimed, then not sent at confirmation`);
    }
    sent.push(...rows.map(map));
    const idle =
      until === "due"
        ? claim.nextDueAt === null || claim.nextDueAt > now
        : until === "all"
          ? claim.nextDueAt === null
          : await until();
    if (claim.deliveries.length === 0 && idle) {
      return sent;
    }
  }
  throw new Error("the deliveries did not drain");
}

// AUTH-9: three letters JavaScript's case folding treats unlike SQLite's lower().
export const FOLDED_EMAIL = "kim.straße.i̇ris@example.com";
export const UNICODE_EMAIL_VARIANTS = [
  "Kim.straße.i̇ris@example.com",
  "kim.straẞe.i̇ris@example.com",
  "kim.straße.İris@example.com",
  ` ${FOLDED_EMAIL} `,
] as const;
export const ASCII_EMAIL_VARIANT = "KIM.straße.i̇ris@EXAMPLE.com";

// The wait runs in the Store's I/O context and polls a flag, since a promise of the test's settled inside the Store
// crosses I/O contexts.
export async function gateMarker(store: StoreStub) {
  const key = restoreMarkerKey(store.id.toString());
  let reads = 0;
  let opened = false;
  let real: Env | undefined;
  await runInDurableObject(store, (instance) => {
    const target = instance as unknown as { env: Env };
    real = target.env;
    const media = real.MEDIA;
    const get = async (name: string, options?: R2GetOptions) => {
      if (name === key) {
        reads++;
        while (!opened) {
          await scheduler.wait(5);
        }
      }
      return media.get(name, options);
    };
    const MEDIA = new Proxy(media, {
      get: (bucket, name: keyof R2Bucket) => {
        const value = name === "get" ? get : bucket[name];
        return typeof value === "function" && name !== "get" ? value.bind(bucket) : value;
      },
    });
    target.env = { ...real, MEDIA };
  });
  return {
    reads: () => reads,
    reached: async () => {
      while (reads === 0) {
        await scheduler.wait(5);
      }
    },
    open: () => {
      opened = true;
    },
    close: async () => {
      opened = true;
      await runInDurableObject(store, (instance) => {
        (instance as unknown as { env: Env }).env = real!;
      });
    },
  };
}

export async function holdingMarker<T>(
  store: StoreStub,
  run: () => Promise<T>,
): Promise<{ answer: T | "held"; reads: number }> {
  const gate = await gateMarker(store);
  let polling = true;
  const reached = async (): Promise<"held"> => {
    while (polling && gate.reads() === 0) {
      await scheduler.wait(5);
    }
    return "held";
  };
  try {
    return { answer: await Promise.race([run(), reached()]), reads: gate.reads() };
  } finally {
    polling = false;
    await gate.close();
  }
}

// The kept bench Store's object (#1761, `worker.ts` serves it, `run.mjs` drives it): the real StoreKernel over a
// Durable Object's storage, run only from the alarm and only under a latch the driver writes, so that every invocation
// that does kernel work is counted and named in the Tail before the kernel runs.
//
// The latch `{run, path, count}` lives in the synchronous KV (`_cf_KV`, which the kernel's table enumeration leaves
// out) with the run's ordinal counter `inv:<run>`, the slot the run last set (`slot`) and the seed's progress and
// identity. A PITR restore brings KV, the alarm and the tables back together, so an old chain's later deliveries find
// no latch, or a slot that is not theirs.
//
// An alarm invocation:
//   1. no latch: logs bench.unarmed, deletes the alarm, returns;
//   2. a scheduled time that is not the slot the run last set (a delivery of an older chain, or of a slot replaced
//      since): counts itself in `stale:<run>`, logs bench.stale and returns, the current slot left as it is;
//   3. counts itself in `inv:<run>` and flushes the count, then logs bench.alarm with the run, its ordinal and the
//      platform's retry fields; a platform retry stops there (`rejected:<run>`), before any kernel work;
//   4. otherwise `kernel.upgrade()`, as the Store's own alarm does (src/store.ts), and nothing more.
// Every alarm write of the kernel or of the harness goes through `#storage`, which records it as the slot.
//
// Arming takes a one-time permit (`permit`, then `start` with the same run): a recovery revokes it or restores to a
// bookmark taken before it, so a `start` still in flight from a runner that died cannot arm the Store afterwards. A
// bookmark writes a mark after itself (`mark`), so that a restore to it is seen to have happened: the mark is gone.

import { MIGRATIONS } from "../../src/db/migrations";
import {
  type KernelOptions,
  type Migration,
  REFERENCING_TABLES_SQL,
  sha256,
  StoreKernel,
} from "../../src/platform/store-kernel";
import { planSeed, runSeedPlan, schemaProbe } from "../../test/bench/seed";
import { syntheticMigration } from "./synthetic";
import type { TraceRow } from "./trace";

export type UpgradePath = "normal" | "marker";
// The run's id (random per arm), the path it runs and how many of the build's migrations its kernel carries.
export type Latch = { run: string; path: UpgradePath; count: number };
// The alarm time the run last asked for, and the clock when it asked: a time already past is delivered at once, with
// the scheduled time the runtime then gives it.
type Slot = { at: number; setAt: number };
// The seed's identity: random per seed (a reseed changes it), with the tag and the plan it was seeded at.
export type SeedIdentity = { id: string; tag: string; scale: number; plan: string; rowsWritten: number };
type SeedPlanRecord = { scale: number; at: number; last: number; digest: string; total: number };

// How late after the request a delivery of a slot asked for in the past may be scheduled.
export const PAST_SLOT_SLACK_MS = 60_000;
const RUN = /^[0-9a-f]{32}$/;

export type HarnessOptions = {
  build: string;
  migrations?: readonly Migration[];
  syntheticSql?: string | undefined;
  // Qualification only (Q3b): the first delivery of each run throws before its ordinal is committed.
  fault?: "prefault" | undefined;
  // Local self-check only: a stand-in for PITR, which workerd does not offer locally (rebuild from the seed).
  fakePitr?: boolean;
  // Local self-check only: where each alarm invocation's trace goes, in place of the Tail.
  localTrace?: ((row: TraceRow) => Promise<void>) | undefined;
  log?: (entry: Record<string, unknown>) => void;
  // Tests only: the kernel's fault-injection seam (KernelOptions.inject).
  inject?: KernelOptions["inject"];
};

// Whether a delivery scheduled at `scheduled` is of the slot the run last set.
export function isCurrentSlot(slot: Slot | undefined, scheduled: number): boolean {
  if (slot === undefined) {
    return false;
  }
  if (scheduled === slot.at) {
    return true;
  }
  return slot.at <= slot.setAt && scheduled >= slot.at && scheduled <= slot.setAt + PAST_SLOT_SLACK_MS;
}

// Faults already raised by this isolate (Q3b): one per run, even if the KV write of the first is lost with the throw.
const faulted = new Set<string>();

export class Harness {
  readonly #ctx: DurableObjectState;
  readonly #storage: DurableObjectStorage;
  readonly #wrapped: DurableObjectState;
  readonly #build: string;
  readonly #migrations: readonly Migration[];
  readonly #fault: "prefault" | undefined;
  readonly #fakePitr: boolean;
  readonly #log: (entry: Record<string, unknown>) => void;
  readonly #inject: KernelOptions["inject"];
  readonly #localTrace: ((row: TraceRow) => Promise<void>) | undefined;
  readonly #entries: Record<string, unknown>[] = [];
  readonly #kernels = new Map<number, StoreKernel>();

  constructor(ctx: DurableObjectState, options: HarnessOptions) {
    this.#ctx = ctx;
    this.#storage = ctx.storage;
    this.#build = options.build;
    const base = options.migrations ?? MIGRATIONS;
    this.#migrations = options.syntheticSql === undefined ? base : [...base, syntheticMigration(options.syntheticSql)];
    this.#fault = options.fault;
    this.#fakePitr = options.fakePitr ?? false;
    const log = options.log ?? ((entry) => console.log(entry));
    this.#localTrace = options.localTrace;
    this.#log = (entry) => {
      if (this.#localTrace !== undefined) {
        this.#entries.push(entry);
      }
      log(entry);
    };
    this.#inject = options.inject;
    const storage = ctx.storage;
    const kv = storage.kv;
    // The kernel's storage: every alarm write is recorded as the run's slot, in the same output as the write.
    const recording = new Proxy(storage, {
      get: (target, key) => {
        if (key === "setAlarm") {
          return (at: number | Date) => {
            const time = typeof at === "number" ? at : at.getTime();
            kv.put("slot", { at: time, setAt: Date.now() } satisfies Slot);
            return target.setAlarm(time);
          };
        }
        if (key === "deleteAlarm") {
          return () => {
            kv.delete("slot");
            return target.deleteAlarm();
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    this.#wrapped = new Proxy(ctx, {
      get: (target, key) => {
        if (key === "storage") {
          return recording;
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  get #kv(): SyncKvStorage {
    return this.#storage.kv;
  }

  get #sql(): SqlStorage {
    return this.#storage.sql;
  }

  // The kernel over the build's first `count` migrations, one per count for the life of the object (the first step of
  // each pays the catalog hash, as a deployed Store's first does).
  #kernel(count: number): StoreKernel {
    let kernel = this.#kernels.get(count);
    if (kernel === undefined) {
      kernel = new StoreKernel(this.#wrapped, {
        build: this.#build,
        migrations: this.#migrations.slice(0, count),
        log: (entry) => this.#log(entry),
        ...(this.#inject === undefined ? {} : { inject: this.#inject }),
      });
      this.#kernels.set(count, kernel);
    }
    return kernel;
  }

  async alarm(info: AlarmInvocationInfo | undefined): Promise<void> {
    const trace = this.#localTrace;
    if (trace === undefined) {
      return this.#alarm(info);
    }
    // The local self-check's stand-in for the Tail (which `wrangler dev` does not deliver): the invocation's own
    // entries, with no CPU or wall time.
    const from = this.#entries.length;
    const eventTimestamp = Date.now();
    let outcome = "ok";
    try {
      await this.#alarm(info);
    } catch (error) {
      outcome = "exception";
      throw error;
    } finally {
      const logs = this.#entries.splice(from);
      await trace({
        eventTimestamp,
        scheduledTime: info?.scheduledTime ?? null,
        cpuTime: null,
        wallTime: null,
        outcome,
        truncated: false,
        scriptVersionId: null,
        durableObjectId: null,
        logs,
      });
    }
  }

  async #alarm(info: AlarmInvocationInfo | undefined): Promise<void> {
    const isRetry = info?.isRetry ?? false;
    const retryCount = info?.retryCount ?? 0;
    const scheduledTime = info?.scheduledTime ?? null;
    const latch = this.#kv.get<Latch>("latch");
    if (latch === undefined) {
      this.#log({ event: "bench.unarmed", isRetry, retryCount, scheduledTime });
      await this.#wrapped.storage.deleteAlarm();
      return;
    }
    const slot = this.#kv.get<Slot>("slot");
    if (scheduledTime === null || !isCurrentSlot(slot, scheduledTime)) {
      this.#kv.put(`stale:${latch.run}`, (this.#kv.get<number>(`stale:${latch.run}`) ?? 0) + 1);
      this.#log({ event: "bench.stale", run: latch.run, isRetry, retryCount, scheduledTime, slot: slot ?? null });
      return;
    }
    if (this.#fault === "prefault" && !faulted.has(latch.run) && this.#kv.get(`faulted:${latch.run}`) === undefined) {
      faulted.add(latch.run);
      this.#kv.put(`faulted:${latch.run}`, 1);
      throw new Error("bench: the qualification fault before the ordinal commit");
    }
    const n = (this.#kv.get<number>(`inv:${latch.run}`) ?? 0) + 1;
    this.#kv.put(`inv:${latch.run}`, n);
    await this.#storage.sync();
    this.#log({ event: "bench.alarm", run: latch.run, path: latch.path, n, isRetry, retryCount, scheduledTime });
    if (isRetry || retryCount > 0) {
      this.#kv.put(`rejected:${latch.run}`, n);
      return;
    }
    await this.#kernel(latch.count).upgrade();
  }

  // The build's catalog: each migration's name, checksum (as the kernel computes it) and declaration.
  async catalog(): Promise<{ name: string; checksum: string; declared: boolean }[]> {
    return Promise.all(
      this.#migrations.map(async (m) => ({
        name: m.name,
        checksum: await sha256(m.sql),
        declared: m.foreignKeys === "unchanged",
      })),
    );
  }

  // The Store's own tables: not workerd's (_cf_*), SQLite's (sqlite_*) or Miniflare's (__miniflare_*, which local
  // `wrangler dev` adds to every object).
  #tables(): string[] {
    return this.#sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND lower(substr(name, 1, 4)) <> '_cf_' " +
          "AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 12) <> '__miniflare_' ORDER BY name",
      )
      .toArray()
      .map((row) => row.name);
  }

  #ledger(): { name: string; checksum: string }[] {
    if (!this.#tables().includes("kopje_migrations")) {
      return [];
    }
    return this.#sql
      .exec<{ name: string; checksum: string }>("SELECT name, checksum FROM kopje_migrations ORDER BY name")
      .toArray();
  }

  #stateRow(name: string): string | null {
    if (!this.#tables().includes("kopje_state")) {
      return null;
    }
    return (
      this.#sql.exec<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", name).toArray()[0]?.value ??
      null
    );
  }

  // The empty Store brought to the build's first `count` migrations through the kernel, which must leave exactly the
  // ledger `checksums` names (the seed tag's catalog, from git). Only on a Store with no table of its own.
  async prepare(count: number, checksums: { name: string; checksum: string }[]): Promise<{ steps: number }> {
    if (this.#tables().length > 0 || [...this.#kv.list({ limit: 1 })].length > 0) {
      throw new Error("prepare: the Store is not empty");
    }
    const kernel = this.#kernel(count);
    let steps = 0;
    for (;;) {
      const result = await kernel.upgrade();
      steps += 1;
      if (!result.ok) {
        throw new Error(`prepare: the upgrade failed: ${result.reason} ${result.detail}`);
      }
      if (result.done) {
        break;
      }
      if (steps > 4 * count + 2048) {
        throw new Error("prepare: the upgrade did not finish");
      }
    }
    await this.#wrapped.storage.deleteAlarm();
    const ledger = this.#ledger();
    if (JSON.stringify(ledger) !== JSON.stringify(checksums.map(({ name, checksum }) => ({ name, checksum })))) {
      throw new Error("prepare: the ledger differs from the catalog asked for");
    }
    return { steps };
  }

  #plan(record: Pick<SeedPlanRecord, "scale" | "at" | "last">) {
    return planSeed({ ...record, withdrawnQuotes: 1, sharedHandles: 0, has: schemaProbe(this.#sql) });
  }

  // Pins the seed's plan for the Store as it is now (the statements of test/bench/seed.ts at `scale`, from the ledger's
  // length on): its digest and statement count. A plan pinned already is answered as it is, and a different one refused.
  async seedPlan(scale: number): Promise<SeedPlanRecord> {
    const at = this.#ledger().length;
    const last = this.#migrations.length - 1;
    const plan = this.#plan({ scale, at, last });
    const digest = await sha256(JSON.stringify(plan.statements));
    const record: SeedPlanRecord = { scale, at, last, digest, total: plan.statements.length };
    const pinned = this.#kv.get<SeedPlanRecord>("seedplan");
    if (pinned !== undefined) {
      if (JSON.stringify(pinned) !== JSON.stringify(record)) {
        throw new Error(`seedPlan: a different plan is pinned (${pinned.digest})`);
      }
      return pinned;
    }
    if (this.#kv.get("seed") !== undefined) {
      throw new Error("seedPlan: the Store is seeded already");
    }
    this.#kv.put("seedplan", record);
    this.#kv.put("seed:next", 0);
    this.#kv.put("seed:rows", 0);
    return record;
  }

  // Seed statement `i` of the pinned plan, with the progress index, in one transaction: a statement run already is
  // skipped, one out of order refused.
  async seed(i: number, digest: string): Promise<{ next: number; rowsWritten: number; skipped: boolean }> {
    const pinned = this.#kv.get<SeedPlanRecord>("seedplan");
    if (pinned === undefined || pinned.digest !== digest) {
      throw new Error("seed: no such plan is pinned");
    }
    const next = this.#kv.get<number>("seed:next") ?? 0;
    if (i < next) {
      return { next, rowsWritten: 0, skipped: true };
    }
    if (i !== next) {
      throw new Error(`seed: statement ${i} asked for, ${next} is next`);
    }
    const plan = this.#plan(pinned);
    if ((await sha256(JSON.stringify(plan.statements))) !== digest) {
      throw new Error("seed: the plan no longer matches its digest");
    }
    const statement = plan.statements[i];
    if (statement === undefined) {
      throw new Error(`seed: the plan has no statement ${i}`);
    }
    const rowsWritten = this.#storage.transactionSync(() => {
      const rows = runSeedPlan(this.#storage, { ...plan, statements: [statement] });
      this.#kv.put("seed:next", i + 1);
      this.#kv.put("seed:rows", (this.#kv.get<number>("seed:rows") ?? 0) + rows);
      return rows;
    });
    return { next: i + 1, rowsWritten, skipped: false };
  }

  // After the last statement: the seed's identity.
  seedFinish(id: string, tag: string): SeedIdentity {
    const pinned = this.#kv.get<SeedPlanRecord>("seedplan");
    if (pinned === undefined || this.#kv.get<number>("seed:next") !== pinned.total) {
      throw new Error("seedFinish: the seed is not complete");
    }
    const existing = this.#kv.get<SeedIdentity>("seed");
    if (existing !== undefined) {
      if (existing.id !== id) {
        throw new Error("seedFinish: the Store carries another seed");
      }
      return existing;
    }
    const identity: SeedIdentity = {
      id,
      tag,
      scale: pinned.scale,
      plan: pinned.digest,
      rowsWritten: this.#kv.get<number>("seed:rows") ?? 0,
    };
    this.#kv.put("seed", identity);
    return identity;
  }

  // The one-time permit the next `start` of `run` takes.
  permit(run: string): { run: string } {
    if (!RUN.test(run)) {
      throw new Error("permit: bad run");
    }
    this.#kv.put("permit", run);
    return { run };
  }

  // Revokes an unused permit, and answers the Store's state as it is after: a `start` that arrives later is refused.
  async revoke(): Promise<StoreState> {
    this.#kv.delete("permit");
    return this.state(null);
  }

  // Arms a path: only with the run's permit, on a Store with no latch, marker, hold or alarm. The marker path writes a
  // marker without a plan (as a retry that cleared a hold leaves it), so the kernel checks every referencing table.
  async start(run: string, path: UpgradePath, count: number): Promise<{ armedAt: number }> {
    if (this.#kv.get("permit") !== run) {
      throw new Error("start: no permit for this run (revoked, restored away or never given)");
    }
    this.#kv.delete("permit");
    const blockers = [
      this.#kv.get("latch") === undefined ? null : "a latch",
      this.#stateRow("upgrade") === null ? null : "a marker",
      this.#stateRow("hold") === null ? null : "a hold",
      (await this.#storage.getAlarm()) === null ? null : "an alarm",
    ].filter((b) => b !== null);
    if (blockers.length > 0) {
      throw new Error(`start: the Store has ${blockers.join(", ")}`);
    }
    if (!RUN.test(run) || count < 1 || count > this.#migrations.length) {
      throw new Error("start: bad run or count");
    }
    this.#kv.put("latch", { run, path, count } satisfies Latch);
    if (path === "marker") {
      const bookmark = await this.#storage.getCurrentBookmark();
      this.#sql.exec(
        "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
        JSON.stringify({ build: this.#build, bookmark, at: 0, plan: null, step: null }),
      );
    }
    const armedAt = Date.now();
    await this.#wrapped.storage.setAlarm(armedAt);
    return { armedAt };
  }

  // Ends the arm: the latch goes, and the alarm too while no marker is left.
  async disarm(): Promise<{ latch: Latch | null }> {
    const latch = this.#kv.get<Latch>("latch") ?? null;
    this.#kv.delete("latch");
    if (this.#stateRow("upgrade") === null) {
      await this.#wrapped.storage.deleteAlarm();
    }
    return { latch };
  }

  // What the driver polls: about ten rows.
  async state(run: string | null): Promise<StoreState> {
    const ledger = this.#tables().includes("kopje_migrations")
      ? this.#sql
          .exec<{ n: number; name: string | null; checksum: string | null }>(
            "SELECT count(*) AS n, max(name) AS name, (SELECT checksum FROM kopje_migrations ORDER BY name DESC LIMIT 1) AS checksum FROM kopje_migrations",
          )
          .one()
      : { n: 0, name: null, checksum: null };
    return {
      ledgerCount: ledger.n,
      last: ledger.name === null ? null : { name: ledger.name, checksum: ledger.checksum ?? "" },
      marker: this.#stateRow("upgrade"),
      hold: this.#stateRow("hold"),
      alarm: await this.#storage.getAlarm(),
      latch: this.#kv.get<Latch>("latch") ?? null,
      n: run === null ? null : (this.#kv.get<number>(`inv:${run}`) ?? 0),
      rejected: run === null ? null : (this.#kv.get<number>(`rejected:${run}`) ?? null),
      stale: run === null ? null : (this.#kv.get<number>(`stale:${run}`) ?? 0),
    };
  }

  // The Store as a measure starts from it, and the tables a range names: the ledger, the seed, the referencing tables
  // in the kernel's order, and per named table that exists, its rows and indexes.
  async probe(tables: string[]): Promise<Probe> {
    const existing = new Map(this.#tables().map((name) => [name.toLowerCase(), name]));
    const named: Probe["tables"] = {};
    for (const wanted of new Set(tables.map((t) => t.toLowerCase()))) {
      const name = existing.get(wanted);
      if (name === undefined) {
        continue;
      }
      const quoted = `"${name.replaceAll('"', '""')}"`;
      named[name] = {
        rows: this.#sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${quoted}`).one().n,
        indexes: this.#sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'index' AND tbl_name = ?", name)
          .one().n,
      };
    }
    return {
      ledger: this.#ledger(),
      catalog: await this.catalog(),
      seed: this.#kv.get<SeedIdentity>("seed") ?? null,
      seedPlan: this.#kv.get<SeedPlanRecord>("seedplan") ?? null,
      seedNext: this.#kv.get<number>("seed:next") ?? null,
      referencing: this.#sql
        .exec<{ name: string }>(REFERENCING_TABLES_SQL)
        .toArray()
        .map((row) => row.name),
      tables: named,
      empty: existing.size === 0,
      objectId: this.#ctx.id.toString(),
      mark: this.#kv.get<string>("mark") ?? null,
      ...(await this.state(null)),
    };
  }

  // The bookmark, then a mark written after it: a restore to the bookmark removes the mark.
  async bookmark(): Promise<{ bookmark: string; at: number; mark: string }> {
    const taken = this.#fakePitr
      ? await this.#fakeBookmark()
      : { bookmark: await this.#storage.getCurrentBookmark(), at: Date.now() };
    const mark = crypto.randomUUID();
    this.#kv.put("mark", mark);
    await this.#storage.sync();
    return { ...taken, mark };
  }

  async bookmarkAt(time: number): Promise<{ bookmark: string }> {
    return { bookmark: await this.#storage.getBookmarkForTime(time) };
  }

  // Restores the Store to `bookmark` when the object next starts, and ends this one: the call is answered with an error.
  // With `guard` (a promote's rollback, A1), the restore is refused, and the state answered, when the Store holds or its
  // ledger is no longer `guard.ledgerCount` long: the decision and the restore in one turn of the object.
  async restore(bookmark: string, guard?: { ledgerCount: number }): Promise<{ refused: true; state: StoreState }> {
    if (guard !== undefined) {
      const now = await this.state(null);
      if (now.hold !== null || now.ledgerCount !== guard.ledgerCount) {
        return { refused: true, state: now };
      }
    }
    if (this.#fakePitr) {
      if (this.#kv.get(`fakepitr:${bookmark}`) === undefined) {
        throw new Error("restore: no such bookmark");
      }
      this.#kv.put("fakepitr:pending", bookmark);
      await this.#storage.sync();
    } else {
      await this.#storage.onNextSessionRestoreBookmark(bookmark);
    }
    this.#ctx.abort("bench: restored");
    throw new Error("bench: restored");
  }

  // Run by the object's constructor before anything else (blockConcurrencyWhile): a pending local restore.
  async startup(): Promise<void> {
    const pending = this.#fakePitr ? this.#kv.get<string>("fakepitr:pending") : undefined;
    if (pending !== undefined) {
      await this.#fakeRebuild(pending);
    }
  }

  // The local stand-in for PITR, which workerd does not offer locally: a bookmark records the ledger and the KV, and
  // the restore, on the object's next start as a real one, rebuilds the Store from them (the kernel to that ledger,
  // then the pinned seed again, which is deterministic) with no alarm. Only the self-check's config sets FAKE_PITR.
  async #fakeBookmark(): Promise<{ bookmark: string; at: number }> {
    const id = `fake-${crypto.randomUUID()}`;
    const kv = [...this.#kv.list()].filter(([key]) => !key.startsWith("fakepitr:"));
    const record = { ledger: this.#ledger(), kv, alarm: await this.#storage.getAlarm() };
    this.#kv.put(`fakepitr:${id}`, record);
    return { bookmark: id, at: Date.now() };
  }

  async #fakeRebuild(bookmark: string): Promise<void> {
    type Saved = { ledger: { name: string; checksum: string }[]; kv: [string, unknown][]; alarm: number | null };
    const record = this.#kv.get<Saved>(`fakepitr:${bookmark}`);
    if (record === undefined || record.alarm !== null) {
      throw new Error("fake restore: no such bookmark, or one taken with an alarm set");
    }
    const saved = [...this.#kv.list()].filter(([key]) => key.startsWith("fakepitr:") && key !== "fakepitr:pending");
    await this.#storage.deleteAlarm();
    await this.#storage.deleteAll();
    await this.#storage.deleteAlarm();
    this.#kernels.clear();
    await this.prepare(record.ledger.length, record.ledger);
    const seedPlan = record.kv.find(([key]) => key === "seedplan")?.[1] as SeedPlanRecord | undefined;
    if (seedPlan !== undefined) {
      runSeedPlan(this.#storage, this.#plan(seedPlan));
    }
    for (const [key, value] of [...saved, ...record.kv]) {
      this.#kv.put(key, value);
    }
    await this.#storage.deleteAlarm();
    this.#kernels.clear();
  }
}

export type StoreState = {
  ledgerCount: number;
  last: { name: string; checksum: string } | null;
  marker: string | null;
  hold: string | null;
  alarm: number | null;
  latch: Latch | null;
  n: number | null;
  rejected: number | null;
  stale: number | null;
};

export type Probe = StoreState & {
  ledger: { name: string; checksum: string }[];
  catalog: { name: string; checksum: string; declared: boolean }[];
  seed: SeedIdentity | null;
  seedPlan: SeedPlanRecord | null;
  seedNext: number | null;
  referencing: string[];
  tables: Record<string, { rows: number; indexes: number }>;
  empty: boolean;
  objectId: string;
  mark: string | null;
};

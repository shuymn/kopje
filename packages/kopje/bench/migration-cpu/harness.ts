// The kept bench Store's object (#1761, `worker.ts` serves it, `run.mjs` drives it): the real StoreKernel over a
// Durable Object's storage, run only from the alarm and only under a latch the driver writes, so that every invocation
// that does kernel work is counted and named in the Tail before the kernel runs.
//
// The latch `{run, path, count}` lives in the synchronous KV (`_cf_KV`, which the kernel's table enumeration leaves
// out) with the run's ordinal counter `inv:<run>`, the scheduled times of its deliveries admitted so far
// (`admitted:<run>`), the slot the run last set (`slot`) and the seed's progress and identity. A PITR restore brings KV, the alarm and the tables back together, so an old chain's later deliveries find
// no latch, or a slot that is not theirs.
//
// An alarm invocation:
//   1. no latch: logs bench.unarmed, deletes the alarm, returns;
//   2. a platform retry (isRetry, or a retry count) of a delivery the run admitted: counts itself in `inv:<run>`,
//      logs bench.alarm with the run, its ordinal and the retry fields, records `rejected:<run>`, deletes the alarm
//      (the kernel's recovery one) and returns, before any kernel work. The retry carries the failed delivery's time,
//      which the kernel's recovery reservation has replaced as the slot by then (#1761, Q3);
//   3. a delivery of a run already rejected, a retry of a time the run never admitted (another run's), or a first
//      delivery whose time is not the slot the run last set (an older chain's, or a slot replaced since): counts
//      itself in `stale:<run>`, logs bench.stale and returns, the current slot left as it is;
//   4. records its time in `admitted:<run>` and flushes it, then counts itself in `inv:<run>` and flushes the count,
//      then logs bench.alarm with the run, its ordinal and the platform's retry fields;
//   5. `kernel.upgrade()`, as the Store's own alarm does (src/store.ts), and nothing more.
// Every alarm write of the kernel or of the harness goes through `#storage`, which records it as the slot.
//
// Fencing (A8): the object keeps the current operation's id (`op`, ordered by its generation prefix); every call that
// writes carries the caller's id and is refused unless it is the current one, and `fence` moves the current id forward
// only. A recovery fences first, so no call still in flight from a runner that died (a start, a bookmark, a restore)
// can act afterwards. A bookmark records itself after it is taken (`after:<op>`): a restore to it is proven when that
// record, the operation's own, is gone. The driver fences a new id right after the bookmark, and nothing else runs
// under the bookmark's id: the id a restore brings back accepts no start, disarm or restore.

import { MIGRATIONS } from "../../src/db/migrations";
import {
  type KernelOptions,
  type Migration,
  REFERENCING_TABLES_SQL,
  sha256,
  StoreKernel,
} from "../../src/platform/store-kernel";
import { planSeed, runSeedPlan, runSeedStatement, schemaProbe } from "../../test/bench/seed";
import { syntheticMigration } from "./synthetic";
import type { TraceRow } from "./trace";

export type UpgradePath = "normal" | "marker";
// The run's id (random per arm), the path it runs and how many of the build's migrations its kernel carries.
export type Latch = { run: string; path: UpgradePath; count: number };
// The alarm time the run last asked for, and the clock when it asked. Every slot is in the future (the kernel's
// successors are a millisecond ahead, and an arm asks for the next millisecond), so a delivery of it carries exactly
// that time.
type Slot = { at: number; setAt: number };
// The seed's identity: random per seed (a reseed changes it), with the tag and the plan it was seeded at.
export type SeedIdentity = { id: string; tag: string; scale: number; plan: string; rowsWritten: number };
type SeedPlanRecord = { scale: number; at: number; last: number; digest: string; total: number };

const RUN = /^[0-9a-f]{32}$/;
// An operation id: the state directory's generation (15 digits, only growing), then a random part.
const OP = /^\d{15}-[0-9a-f]{32}$/;

export type HarnessOptions = {
  build: string;
  // The deployed version the object runs (CF_VERSION_METADATA), which `probe` reports: an object that kept running an
  // older version across a deploy sends its traces under that version's id.
  version?: string | null;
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

// How long after `start` the chain's first alarm is set for.
export const ARM_DELAY_MS = 1_000;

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
  readonly #version: string | null;
  readonly #log: (entry: Record<string, unknown>) => void;
  readonly #inject: KernelOptions["inject"];
  readonly #localTrace: ((row: TraceRow) => Promise<void>) | undefined;
  readonly #entries: Record<string, unknown>[] = [];
  readonly #kernels = new Map<number, StoreKernel>();
  // The alarm invocation whose kernel runs now: stamped on the kernel's entries, so that one the platform attributes to
  // another event still names its invocation. Alarm invocations of one object do not overlap.
  #invocation: { run: string; n: number } | null = null;

  constructor(ctx: DurableObjectState, options: HarnessOptions) {
    this.#ctx = ctx;
    this.#storage = ctx.storage;
    this.#build = options.build;
    const base = options.migrations ?? MIGRATIONS;
    this.#migrations = options.syntheticSql === undefined ? base : [...base, syntheticMigration(options.syntheticSql)];
    this.#fault = options.fault;
    this.#fakePitr = options.fakePitr ?? false;
    this.#version = options.version ?? null;
    const log = options.log ?? ((entry) => console.log(entry));
    this.#localTrace = options.localTrace;
    this.#log = (logged) => {
      const entry = this.#invocation === null ? logged : { ...logged, invocation: this.#invocation };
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

  // Notes a call that enters the object inside the run's window (`window:<run>` open), under the run (`overlap:<run>`,
  // a count and the first methods). The window opens when `start` arms the chain and closes when the kernel ends it,
  // inside the last alarm (or where the chain fails: a rejected platform retry), before a local trace is sent, or at
  // `disarm`. Every call whose handler runs in it is recorded, a late `start` too (only the `start` that opens it runs
  // before the latch exists), whatever order the platform delivered it and an alarm in: workerd charges an object's
  // resource use to its newest unfinished request from the request's delivery, so a call delivered during the chain may
  // take an alarm's CPU even when its handler runs before the alarm's first line. The driver sends nothing in the
  // window; it reads the record with the run's counters and fails the path on any entry.
  // Stated limit: a call delivered before the arm that passed this note then (no latch yet) and runs on only later, into
  // the chain, is not recorded. It needs a dead operation's delayed call, which the single runner, the lock and the
  // operation fence make unlikely, and its share would be the first alarm's first turn. No Worker-level gate is added.
  noteRequest(method: string): void {
    const latch = this.#kv.get<Latch>("latch");
    if (latch === undefined || this.#kv.get(`window:${latch.run}`) !== "open") {
      return;
    }
    const key = `overlap:${latch.run}`;
    const seen = this.#kv.get<Overlaps>(key) ?? { count: 0, methods: [] };
    this.#kv.put(key, {
      count: seen.count + 1,
      methods: seen.methods.length < 5 ? [...seen.methods, method] : seen.methods,
    } satisfies Overlaps);
  }

  // Closes the run's window (noteRequest): the chain has ended.
  #closeWindow(run: string): void {
    this.#kv.put(`window:${run}`, "closed");
  }

  async alarm(info: AlarmInvocationInfo | undefined): Promise<void> {
    await this.#tracedAlarm(info);
  }

  async #tracedAlarm(info: AlarmInvocationInfo | undefined): Promise<void> {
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

  // The run's next ordinal, committed before anything of the invocation runs.
  async #commitOrdinal(run: string): Promise<number> {
    const n = (this.#kv.get<number>(`inv:${run}`) ?? 0) + 1;
    this.#kv.put(`inv:${run}`, n);
    await this.#storage.sync();
    return n;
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
    const admitted = this.#kv.get<number[]>(`admitted:${latch.run}`) ?? [];
    const rejected = this.#kv.get<number>(`rejected:${latch.run}`) !== undefined;
    // A platform retry of a delivery this run admitted carries that delivery's time, which the kernel's recovery
    // reservation has replaced as the slot by then (#1761, Q3). It is rejected as a retry (A2) before the slot check,
    // and the recovery alarm goes with it, so the chain ends here and the driver's wait with it.
    if (!rejected && (isRetry || retryCount > 0) && scheduledTime !== null && admitted.includes(scheduledTime)) {
      const n = await this.#commitOrdinal(latch.run);
      this.#log({ event: "bench.alarm", run: latch.run, path: latch.path, n, isRetry, retryCount, scheduledTime });
      this.#kv.put(`rejected:${latch.run}`, n);
      await this.#wrapped.storage.deleteAlarm();
      // The chain fails here: the window closes at the failure.
      this.#closeWindow(latch.run);
      return;
    }
    // A delivery is of the slot the run last set only at its exact time, a first one, and while the run stands.
    const slot = this.#kv.get<Slot>("slot");
    if (rejected || isRetry || retryCount > 0 || scheduledTime === null || scheduledTime !== slot?.at) {
      this.#kv.put(`stale:${latch.run}`, (this.#kv.get<number>(`stale:${latch.run}`) ?? 0) + 1);
      this.#log({ event: "bench.stale", run: latch.run, isRetry, retryCount, scheduledTime, slot: slot ?? null });
      return;
    }
    // Admitted before any work or fault: a platform retry of this delivery is then known as this run's.
    this.#kv.put(`admitted:${latch.run}`, [...admitted, scheduledTime]);
    await this.#storage.sync();
    if (this.#fault === "prefault" && !faulted.has(latch.run) && this.#kv.get(`faulted:${latch.run}`) === undefined) {
      faulted.add(latch.run);
      this.#kv.put(`faulted:${latch.run}`, 1);
      throw new Error("bench: the qualification fault before the ordinal commit");
    }
    const n = await this.#commitOrdinal(latch.run);
    this.#log({ event: "bench.alarm", run: latch.run, path: latch.path, n, isRetry, retryCount, scheduledTime });
    this.#invocation = { run: latch.run, n };
    try {
      await this.#kernel(latch.count).upgrade();
    } finally {
      this.#invocation = null;
    }
    // The kernel ended the chain (no marker left) or held it: the window closes in this alarm, before any local trace
    // is sent.
    if (this.#stateRow("upgrade") === null || this.#stateRow("hold") !== null) {
      this.#closeWindow(latch.run);
    }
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
    if (!schemaProbe(this.#sql)("kopje_migrations")) {
      return [];
    }
    return this.#sql
      .exec<{ name: string; checksum: string }>("SELECT name, checksum FROM kopje_migrations ORDER BY name")
      .toArray();
  }

  #stateRow(name: string): string | null {
    if (!schemaProbe(this.#sql)("kopje_state")) {
      return null;
    }
    return (
      this.#sql.exec<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", name).toArray()[0]?.value ??
      null
    );
  }

  // The empty Store brought to the build's first `count` migrations through the kernel, which must leave exactly the
  // ledger `checksums` names (the seed tag's catalog, from git). Only on a Store with no table of its own.
  async prepare(
    op: string,
    count: number,
    checksums: { name: string; checksum: string }[],
  ): Promise<{ steps: number }> {
    this.#fenced(op);
    return this.#prepare(count, checksums);
  }

  async #prepare(count: number, checksums: { name: string; checksum: string }[]): Promise<{ steps: number }> {
    // Empty but for the current operation's id, which the caller fenced in first.
    if (this.#tables().length > 0 || [...this.#kv.list()].some(([key]) => key !== "op")) {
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
  async seedPlan(op: string, scale: number): Promise<SeedPlanRecord> {
    this.#fenced(op);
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
  async seed(op: string, i: number, digest: string): Promise<{ next: number; rowsWritten: number; skipped: boolean }> {
    this.#fenced(op);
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
      const rows = runSeedStatement(this.#storage, statement);
      this.#kv.put("seed:next", i + 1);
      this.#kv.put("seed:rows", (this.#kv.get<number>("seed:rows") ?? 0) + rows);
      return rows;
    });
    return { next: i + 1, rowsWritten, skipped: false };
  }

  // After the last statement: the seed's identity.
  seedFinish(op: string, id: string, tag: string): SeedIdentity {
    this.#fenced(op);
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

  // Makes `op` the current operation: refused for an id older than the current one (a late call of an operation a
  // recovery has fenced out). The same id again is accepted (a restore brings back the id of its bookmark's time).
  fence(op: string): { op: string } {
    if (!OP.test(op)) {
      throw new Error("fence: bad operation id");
    }
    const current = this.#kv.get<string>("op");
    if (current !== undefined && op < current) {
      throw new Error(`fence: ${op} is older than the current operation ${current}`);
    }
    this.#kv.put("op", op);
    return { op };
  }

  #fenced(op: string): void {
    const current = this.#kv.get<string>("op");
    if (current === undefined || op !== current) {
      throw new Error(`fenced: operation ${op} is not the current one (${String(current)})`);
    }
  }

  // Arms a path: only on a Store with no latch, marker, hold or alarm. The marker path writes a marker without a plan
  // (as a retry that cleared a hold leaves it), so the kernel checks every referencing table. The first slot is the
  // next millisecond, a time in the future like every other. With `version`, the deployment the driver measures, it
  // refuses a Store object that runs any other version (or none it knows).
  async start(
    op: string,
    run: string,
    path: UpgradePath,
    count: number,
    version: string | null = null,
  ): Promise<{ armedAt: number }> {
    this.#fenced(op);
    if (version !== null && version !== this.#version) {
      throw new Error(`start: the Store runs version ${String(this.#version)}, not ${version}`);
    }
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
    this.#kv.put(`window:${run}`, "open");
    if (path === "marker") {
      const bookmark = await this.#storage.getCurrentBookmark();
      this.#sql.exec(
        "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
        JSON.stringify({ build: this.#build, bookmark, at: 0, plan: null, step: null }),
      );
    }
    // The first alarm comes a while after `start` has answered, so that `start` itself stays out of the window.
    const armedAt = Date.now() + ARM_DELAY_MS;
    await this.#wrapped.storage.setAlarm(armedAt);
    return { armedAt };
  }

  // Ends the arm: the latch goes, and the alarm too while no marker is left.
  async disarm(op: string): Promise<{ latch: Latch | null }> {
    this.#fenced(op);
    const latch = this.#kv.get<Latch>("latch") ?? null;
    if (latch !== null) {
      this.#closeWindow(latch.run);
    }
    this.#kv.delete("latch");
    if (this.#stateRow("upgrade") === null) {
      await this.#wrapped.storage.deleteAlarm();
    }
    return { latch };
  }

  // What the driver polls: about ten rows.
  async state(run: string | null): Promise<StoreState> {
    const ledger = schemaProbe(this.#sql)("kopje_migrations")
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
      overlaps: run === null ? null : (this.#kv.get<Overlaps>(`overlap:${run}`) ?? null),
    };
  }

  // The Store as a measure starts from it, and the tables a range names: the ledger, the seed, the referencing tables
  // in the kernel's order, and per named table that exists, its rows and indexes.
  async probe(tables: string[], bookmarkedBy: string | null = null): Promise<Probe> {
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
      version: this.#version,
      // Whether the record operation `bookmarkedBy` wrote after its bookmark is here (a restore to it removes it).
      afterBookmark: bookmarkedBy === null ? null : this.#kv.get(`after:${bookmarkedBy}`) !== undefined,
      ...(await this.state(null)),
    };
  }

  // The bookmark, then the operation's own record after it (`after:<op>`): a restore to the bookmark removes it.
  async bookmark(op: string): Promise<{ bookmark: string; at: number }> {
    this.#fenced(op);
    const taken = this.#fakePitr
      ? await this.#fakeBookmark()
      : { bookmark: await this.#storage.getCurrentBookmark(), at: Date.now() };
    this.#kv.put(`after:${op}`, taken.bookmark);
    await this.#storage.sync();
    return taken;
  }

  async bookmarkAt(time: number): Promise<{ bookmark: string }> {
    return { bookmark: await this.#storage.getBookmarkForTime(time) };
  }

  // Restores the Store to `bookmark` when the object next starts, and ends this one: the call is answered with an error.
  // With `guard` (a promote's rollback, A1), the restore is refused, and the state answered, when the Store holds or its
  // ledger is no longer `guard.ledgerCount` long: the decision and the restore in one turn of the object.
  async restore(
    op: string,
    bookmark: string,
    guard?: { ledgerCount: number },
  ): Promise<{ refused: true; state: StoreState }> {
    this.#fenced(op);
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
    await this.#prepare(record.ledger.length, record.ledger);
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
  // The calls that entered the object while one of the run's alarms ran (noteRequest).
  overlaps: Overlaps | null;
};

type Overlaps = { count: number; methods: string[] };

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
  // The version the object runs (null when not known).
  version: string | null;
  afterBookmark: boolean | null;
};

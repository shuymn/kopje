import { quoteIdentifier } from "./dump-literals";
import { errorFields, errorMessage } from "./error-message";
import { toHex } from "./hex";
import { consoleSink, type LogSink } from "./log";
import { type MaintenanceReason, storeMaintenanceError } from "./store-errors";
import {
  activeDump,
  admitFlags,
  flagRefusal,
  PITR_RESTORING,
  readFlags,
  readGate,
  rebuildLeaseLive,
} from "./store-flags";

export type Migration = {
  readonly name: string;
  readonly sql: string;
  // 'unchanged': a reviewed claim that the file leaves every reference and every referenced key of the Store as it was,
  // so the whole-Store check after it can be skipped. The Store enforces foreign keys immediately (no migration may
  // defer them or turn them off: no PRAGMA, no DEFERRABLE), so each statement that writes rows is checked as it runs
  // and cannot leave a violation behind. That holds because every reference's column has its parent key's declared
  // type (test/migration-lint.test.ts, "the references of the schema a declared file runs on"): with different
  // types, an INSERT OR REPLACE can delete a parent that a child still matches by affinity, and only the whole-Store
  // check finds the orphan. What the check would still find is a reference that went stale without a row
  // being written: a table created, dropped, rebuilt or renamed under existing references, a reference added over
  // existing rows, or a key a reference names removed or replaced. A declared file does none of those, except work
  // tables: a table it creates with no REFERENCES, that no migration names after REFERENCES (so no row refers to it,
  // and dropping it, which deletes its rows, cascades nothing), and that it drops before it ends, so the schema after
  // the file holds no trace of it; and an index that is not UNIQUE (no reference can name it) dropped and created again
  // exactly as it was. test/migration-lint.test.ts holds a declared file to these statements, in a narrow dialect (a
  // guard against an author's mistake, not a proof against a hostile file: migrations are written and reviewed here),
  // and applies it to a populated Store, comparing the schema before and after it: no reference names a work table,
  // none is left, and every index is as it was. Not checksummed. Without it, the upgrade checks every reference in the
  // Store.
  readonly foreignKeys?: "unchanged";
};

// What an operation does, so the Store can apply the maintenance table itself:
//   read    : reads only
//   session : login and Web Push registration writes, which readonly still lets through
//   write   : any other write
//   media-delete : a write that dooms or deletes media or picks R2 objects to delete (delete_media, the sweep and
//             reconciliation, an upload's cleanup): a write that is also refused while the media rebuild's lease is live
//   media-rebuild : the writes of the media rebuild only (domain/media-rebuild.ts): the instance's transformation
//             counter and the meta of the rows it rebuilds. The operator gate (store-flags.ts admitFlags) lets them
//             through in readonly maintenance and while a verified import is unpublished; nothing else does
export type OperationKind = "read" | "session" | "write" | "media-delete" | "media-rebuild";

// What a held or upgrading Store whose schema is current admits: reads and sessions, and no write, the media rebuild
// included. A schema that is not current admits nothing (refusalOf; docs/upgrade.md, "What the Store serves in each
// state").
const READONLY_ADMITS: Record<OperationKind, boolean> = {
  read: true,
  session: true,
  write: false,
  "media-delete": false,
  "media-rebuild": false,
};

// One domain operation = one RPC = one transactionSync. It runs synchronously over the Store's SQLite and must not
// do external I/O. Timestamps come from the caller (Date.now() does not advance inside one DO request), except the
// Store's own time (clock); local IDs are minted in the Store, inside the operation (domain/ids.ts allocateLocalId).
// savepoint is a nested transactionSync of the same storage (a named savepoint inside the operation's transaction),
// absent where the caller has none.
export type StoreOperation<I, O> = {
  readonly kind: OperationKind;
  // The input field that takes the Store's own time (TimedOperation), absent when the caller's time is enough.
  readonly clock?: StoreClock;
  run(sql: SqlStorage, input: I, savepoint?: <T>(fn: () => T) => T): O;
};

// The input fields an operation may take the Store's own time in.
export type StoreClock = "now" | "storeNow";

// An operation that takes the Store's own time in its input's `clock` field (domain/operation.ts atStoreTime), for
// state the Store both writes and judges by its age, or a lease and the fences that read it: the kernel fills the field
// with the time the transaction admitted the operation by, whatever the caller sends in it.
export type TimedOperation<I, O, C extends StoreClock> = StoreOperation<I, O> & { readonly clock: C };

// The input less the field the Store's clock fills; undefined when nothing else is left.
type WithoutClock<I, C extends StoreClock> = I extends unknown
  ? [Exclude<keyof I, C>] extends [never]
    ? undefined
    : Omit<I, C>
  : never;

// What a caller passes to run an operation: its input, less the field the Store's clock fills.
export type OperationInput<T> =
  T extends TimedOperation<infer I, unknown, infer C>
    ? WithoutClock<I, C>
    : T extends StoreOperation<infer I, unknown>
      ? I
      : never;

export type SchemaState =
  | { status: "current" }
  | { status: "pending"; pending: string[] }
  | { status: "diverged"; detail: string };

// A persisted readonly flag. Cleared when a different build of the code starts (a new deployment).
type Hold = { reason: MaintenanceReason; build: string; detail: string; at: number };

// What the upgrade's steps have done: the build that wrote it, the last file applied when it was written (null for
// none), whether every file applied under it declares foreignKeys: 'unchanged' (scoped: the checks are skipped), and
// the last table whose references were checked (null for none). Valid only for its build and while its ledger is the
// last file applied (validPlan); otherwise the next step checks every table.
type UpgradePlan = { build: string; ledger: string | null; scoped: boolean; checked: string | null };

// The counted step started last, written durably before it runs: a lost invocation leaves it, and the next start of the
// same step by the same build counts one more attempt (UPGRADE_STEP_ATTEMPTS). Cleared by the step's own transaction.
type StepRecord = { build: string; phase: "apply" | "verify"; name: string; attempts: number };

// Persisted by the bookmark step and cleared only by the finish. Any isolate that finds it refuses every operation
// while files remain unapplied and is readonly once they are applied (refusalOf). A marker written by an earlier release
// has neither plan nor step: the next step checks every table.
type UpgradeMarker = {
  build: string;
  bookmark: string;
  at: number;
  plan?: UpgradePlan | null;
  step?: StepRecord | null;
};

type KernelState = { schema: SchemaState; hold: Hold | null; upgrading: UpgradeMarker | null };

// Upgrade phases, in order. A failure in each is reported with its own reason.
export type UpgradePhase = "bookmark" | "apply" | "verify";

// Where a test may inject a fault into an upgrade step: inside a phase's transaction ("bookmark" before the bookmark
// is asked for), after a reservation's transaction and its recovery wake-up ("reserved"), after a step's transaction and
// its successor or deletion of the alarm ("step-end"), and before a hold is recorded ("hold").
export type UpgradeInjection = UpgradePhase | "reserved" | "step-end" | "hold";

const PHASE_REASON: Record<UpgradePhase, MaintenanceReason> = {
  bookmark: "bookmark-failed",
  apply: "upgrade-failed",
  verify: "verify-failed",
};

// The starts of one counted step (a file, or one table's foreign-key check) by one build before the Store holds
// instead of starting it again: a step that cannot finish within the invocation's limits (limits.cpu_ms) is lost each
// time (docs/upgrade.md).
const UPGRADE_STEP_ATTEMPTS = 3;

// When a reservation's recovery wake-up is due: after the platform's first retry of a failed alarm (2 s), so that a
// retry comes first when there is one. A step that commits replaces it with its own successor.
export const UPGRADE_RECOVERY_MS = 10_000;

// How far after the clock a step's successor is set. workerd sets a time in the past to its clock, keeps a write equal
// to the stored slot as no change (SqliteMetadata::setAlarm) and tells its scheduler nothing of it: a successor at the
// time being delivered, which the handler's clock reads when the delivery is on time, would end with that delivery.
const UPGRADE_SUCCESSOR_MS = 1;

// One step of the upgrade (upgrade()): done once the marker is gone; applied holds the file this step applied, and step
// names the counted step it ran (a file or a table), or null.
export type UpgradeResult =
  | { ok: true; done: boolean; bookmark: string | null; applied: string[]; step: string | null }
  | { ok: false; bookmark: string | null; reason: MaintenanceReason; detail: string };

// What retryUpgrade answers: done when nothing is left to run, otherwise the upgrade continues in the alarm.
export type RetryResult = { ok: true; done: boolean } | { ok: false; reason: "schema-diverged"; detail: string };

// Who writes the alarm slot through #wake: a request that loads the state cold (or health), the end of a dump's lease or
// an import, and kopje-admin upgrade retry.
type WakeEntry = "request" | "lease" | "retry";

export type StoreHealth = {
  build: string;
  callerBuild: string;
  versionMatch: boolean;
  schema: SchemaState & { applied: string[]; expected: string[] };
  readonly: boolean;
  hold: MaintenanceReason | null;
  upgrading: boolean;
  lastBookmark: string | null;
  databaseSize: number;
  // Operator state (store-flags.ts).
  maintenance: boolean;
  dump: { id: string; leaseUntil: number } | null;
  import: { id: string; state: string; lastSeq: number } | null;
};

export type KernelOptions = {
  build: string;
  migrations: readonly Migration[];
  now?: () => number;
  // Seams for fault injection in tests. transaction defaults to ctx.storage.transactionSync. inject is called at each
  // UpgradeInjection point; throwing there simulates a failure of that step, and aborting the object there its loss.
  transaction?: <T>(fn: () => T) => T;
  inject?: (at: UpgradeInjection) => void;
  log?: LogSink;
  // Called after an operation that is not a read has committed (the streaming API's turns start here).
  afterCommit?: (operation: StoreOperation<never, unknown>) => void;
};

// A response body kept for the rescue path: the last good actor document, WebFinger or NodeInfo payload. Stored in
// kopje_state under SNAPSHOT_STATE_PREFIX + key.
export type Snapshot = { contentType: string; body: string };

export const SNAPSHOT_STATE_PREFIX = "snapshot:";

// The row: the snapshot, the time it was rendered and the instance domain it was rendered on (null before setup), or
// only the time once an oversized replacement emptied it. A row saved before the domain was recorded has none.
export type StoredSnapshot = (Snapshot & { renderedAt: number; domain: string | null }) | { renderedAt: number };

// What the rescue path gets: the snapshot and the domain it was rendered on, null when the row records none (WEB-6:
// the rescue then serves nothing).
export type RescuedSnapshot = Snapshot & { domain: string | null };

// Caps that keep the snapshots bounded whatever a request asks for: keys have one of two shapes and a bounded length,
// and a body over the size cap is never stored (the rescue path then answers 503, as without a snapshot).
const SNAPSHOT_MAX_KEY_LENGTH = 512;
export const SNAPSHOT_MAX_BODY_BYTES = 64 * 1024;

export function isSnapshotKey(key: string): boolean {
  return key.length <= SNAPSHOT_MAX_KEY_LENGTH && /^(path|webfinger):\S+$/.test(key);
}

// What a log may say about a snapshot key: its shape, never the request-derived rest (DATA-5).
export function snapshotKind(key: string): "webfinger" | "path" {
  return key.startsWith("webfinger:") ? "webfinger" : "path";
}

export function isStorableSnapshot(key: string, body: string): boolean {
  return isSnapshotKey(key) && new TextEncoder().encode(body).byteLength <= SNAPSHOT_MAX_BODY_BYTES;
}

type ExpectedMigration = Migration & { checksum: string };
type AppliedMigration = { name: string; checksum: string };

const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+$/;

// Everything the Store does that depends on Durable Object features: schema bookkeeping, the readonly flag,
// upgrades in the alarm, PITR bookmarks, and gating of domain operations. The constructor does no I/O.
export class StoreKernel {
  readonly build: string;
  readonly #ctx: DurableObjectState;
  readonly #sql: SqlStorage;
  readonly #migrations: readonly Migration[];
  readonly #now: () => number;
  readonly #transaction: <T>(fn: () => T) => T;
  readonly #inject: (at: UpgradeInjection) => void;
  readonly #log: LogSink;
  readonly #afterCommit: (operation: StoreOperation<never, unknown>) => void;
  #expected: Promise<ExpectedMigration[]> | undefined;
  #expectedList: ExpectedMigration[] | undefined;
  #state: KernelState | undefined;

  constructor(ctx: DurableObjectState, options: KernelOptions) {
    this.build = options.build;
    this.#ctx = ctx;
    this.#sql = ctx.storage.sql;
    this.#migrations = options.migrations;
    // Read at each call, so a clock a test fakes after the Store is built is the one the Store keeps.
    this.#now = options.now ?? (() => Date.now());
    this.#transaction = options.transaction ?? ((fn) => ctx.storage.transactionSync(fn));
    this.#inject = options.inject ?? (() => {});
    this.#log = options.log ?? consoleSink;
    this.#afterCommit = options.afterCommit ?? (() => {});
  }

  // Runs a domain operation if this Store can serve its kind: same build as the caller, schema current, and the
  // readonly table for a held or upgrading Store. Otherwise throws a maintenance error that the Worker maps to spool
  // or 503. The state is checked inside the same transaction that runs the operation, and a TimedOperation's clock
  // field is filled from the time it is admitted by.
  async execute<I, O, C extends StoreClock>(
    callerBuild: string,
    operation: TimedOperation<I, O, C>,
    input: WithoutClock<I, C>,
  ): Promise<O>;
  async execute<I, O>(callerBuild: string, operation: StoreOperation<I, O>, input: I): Promise<O>;
  async execute<I, O>(callerBuild: string, operation: StoreOperation<I, O>, input: unknown): Promise<O> {
    return (await this.#run(callerBuild, operation, () => input, null)).output;
  }

  // Runs an operation as execute does, and reports from the same transaction whether one of kind `probe` would be
  // admitted now (null) or the reason it would be refused. Advisory: the probed operation is admitted again when it
  // runs. One refusal table serves both (refusalOf, flagRefusal).
  async executeProbing<I, O>(
    callerBuild: string,
    operation: StoreOperation<I, O>,
    input: I,
    probe: OperationKind,
  ): Promise<{ output: O; refused: MaintenanceReason | null }> {
    return this.#run(callerBuild, operation, () => input, probe);
  }

  // Runs an operation as execute does, with the reason an operation of kind `probe` would be refused now (or null) in
  // its input as `refused`, decided in the same transaction before the operation reads anything, so that it can leave
  // unread what a refused request must not be handed (a signing key, OPS-8). Advisory as executeProbing's answer.
  async executeDeciding<I, O>(
    callerBuild: string,
    operation: StoreOperation<I & { refused: MaintenanceReason | null }, O>,
    input: I,
    probe: OperationKind,
  ): Promise<O> {
    return (await this.#run(callerBuild, operation, (refused) => ({ ...input, refused }), probe)).output;
  }

  async #run<I, O>(
    callerBuild: string,
    operation: StoreOperation<I, O>,
    inputOf: (refused: MaintenanceReason | null) => unknown,
    probe: OperationKind | null,
  ): Promise<{ output: O; refused: MaintenanceReason | null }> {
    if (callerBuild !== this.build) {
      throw storeMaintenanceError("version-mismatch");
    }
    const loaded = await this.#currentState();
    const result = this.#transaction(() => {
      const state = this.#state ?? loaded;
      admit(state, operation.kind);
      const flags = readGate(this.#sql);
      const now = this.#now();
      admitFlags(flags, operation.kind, now);
      const refused = probe === null ? null : (refusalOf(state, probe) ?? flagRefusal(flags, probe, now));
      const given = inputOf(refused);
      const input = (
        operation.clock === undefined ? given : { ...(given as object | undefined), [operation.clock]: now }
      ) as I;
      return { output: operation.run(this.#sql, input, this.#transaction), refused };
    });
    if (operation.kind !== "read") {
      this.#afterCommit(operation);
    }
    return result;
  }

  // Rescue RPC: available in every state and for any caller build.
  async health(callerBuild: string): Promise<StoreHealth> {
    const expected = await this.#expectedMigrations();
    const { schema, hold, upgrading } = await this.#currentState();
    // Every health call is a request that may find the upgrade's wake-up lost, even in an isolate that has its state.
    await this.#wake("request");
    const now = this.#now();
    const gate = readGate(this.#sql);
    const frozen = activeDump(gate, now) !== null;
    // The records themselves only while a dump holds its lease or an import runs, so a completed dump's receipt is
    // not read.
    const records = frozen || gate.import ? readFlags(this.#sql) : null;
    const dump = frozen ? (records?.dump ?? null) : null;
    const running = records?.import ?? null;
    return {
      build: this.build,
      callerBuild,
      versionMatch: callerBuild === this.build,
      schema: { ...schema, applied: this.#readApplied().map((m) => m.name), expected: expected.map((m) => m.name) },
      readonly:
        schema.status !== "current" || hold !== null || upgrading !== null || gate.maintenance || frozen || gate.import,
      hold: hold?.reason ?? null,
      upgrading: upgrading !== null,
      lastBookmark: this.#readState("upgrade_bookmark"),
      databaseSize: this.#sql.databaseSize,
      maintenance: gate.maintenance,
      dump: dump === null ? null : { id: dump.id, leaseUntil: dump.leaseUntil },
      import: running === null ? null : { id: running.id, state: running.state, lastSeq: running.lastSeq },
    };
  }

  // Rescue RPC: the code's build and the newest expected and applied schema files.
  async version(): Promise<{ build: string; expected: string | null; applied: string | null }> {
    const expected = await this.#expectedMigrations();
    this.#ensureBookkeeping();
    return {
      build: this.build,
      expected: expected.at(-1)?.name ?? null,
      applied: this.#readApplied().at(-1)?.name ?? null,
    };
  }

  // The applied migrations with their checksums, in order.
  appliedMigrations(): { name: string; checksum: string }[] {
    this.#ensureBookkeeping();
    return this.#readApplied();
  }

  async state(): Promise<{ schema: SchemaState; held: boolean; upgrading: boolean }> {
    const { schema, hold, upgrading } = await this.#currentState();
    return { schema, held: hold !== null, upgrading: upgrading !== null };
  }

  // Read inside the caller's transaction, after state() (dumpStart, docs/upgrade.md "Dumps during an upgrade"): whether
  // upgrade steps run now (a marker, no hold, the schema not diverged), whether the upgrade is finished (the schema
  // current and no marker), and whether the Store is held or diverged.
  upgradeStanding(): { running: boolean; settled: boolean; stuck: boolean } {
    if (this.#expectedList === undefined) {
      throw new Error("upgradeStanding before the expected migrations are known");
    }
    const { schema, hold, upgrading } = this.#readDurableState(this.#expectedList);
    const stuck = hold !== null || schema.status === "diverged";
    return {
      running: upgrading !== null && !stuck,
      settled: schema.status === "current" && upgrading === null,
      stuck,
    };
  }

  // A dump's lease or an import ended: schedules a deferred upgrade (#wake, "lease"). Returns the time written.
  async wakeAfterLease(): Promise<number | null> {
    await this.#currentState();
    return this.#wake("lease");
  }

  // Admin action (kopje-admin upgrade retry): clears a hold this build recorded, with the upgrade's plan (the next
  // steps check every table) and its count of attempts, and schedules the upgrade, which goes on in the alarm. It runs
  // no step. Without a hold it writes nothing, so a repeated call does not reset progress; it still schedules an
  // unfinished upgrade whatever the slot holds (the runbook's step after a point-in-time restore).
  async retryUpgrade(callerBuild: string): Promise<RetryResult> {
    if (callerBuild !== this.build) {
      throw storeMaintenanceError("version-mismatch");
    }
    await this.#expectedMigrations();
    this.#ensureBookkeeping();
    const cleared = this.#transaction(() => {
      const value = this.#readState("hold");
      const hold = value === null ? null : (JSON.parse(value) as Hold);
      if (hold === null || hold.build !== this.build) {
        return null;
      }
      this.#writeState("hold", null);
      const marker = this.#readState("upgrade");
      if (marker !== null) {
        this.#writeState(
          "upgrade",
          JSON.stringify({ ...(JSON.parse(marker) as UpgradeMarker), plan: null, step: null }),
        );
      }
      return hold.reason;
    });
    this.#log({ event: "kopje.store.upgrade.retry", hold: cleared });
    this.#state = undefined;
    const { schema, upgrading } = await this.#loadState();
    await this.#wake("retry");
    if (schema.status === "diverged") {
      return { ok: false, reason: "schema-diverged", detail: schema.detail };
    }
    return { ok: true, done: schema.status === "current" && upgrading === null };
  }

  // Rescue RPC: the last good document saved under this key (domain/snapshot.ts), or null. It reads kopje_state
  // directly, which exists whatever the schema state, so it works for any caller build and while the Store refuses
  // domain operations.
  readSnapshot(key: string): RescuedSnapshot | null {
    if (!isSnapshotKey(key)) {
      return null;
    }
    try {
      const value = this.#readState(`${SNAPSHOT_STATE_PREFIX}${key}`);
      const stored = value === null ? null : (JSON.parse(value) as Partial<Snapshot> & { domain?: unknown });
      return stored?.contentType === undefined || stored.body === undefined
        ? null
        : {
            contentType: stored.contentType,
            body: stored.body,
            domain: typeof stored.domain === "string" ? stored.domain : null,
          };
    } catch (error) {
      // The key's kind, not the key: it is derived from the request (DATA-5).
      this.#log({ event: "kopje.store.snapshot.unreadable", kind: snapshotKind(key), ...errorFields(error) }, "error");
      return null;
    }
  }

  // Rescue RPC: restores the database to a bookmark on the next start and restarts the object now, so the
  // caller sees this call fail once the restart happens. Keep MAINTENANCE=full set while doing this. It mutates, so
  // unlike the other rescue RPCs it requires the caller's build to match. It is refused while a media rebuild holds
  // its lease, and marks the restore as being prepared (PITR_RESTORING) so no rebuild takes the lease meanwhile;
  // `prepare` runs before the restore is scheduled (the Store records outside its database that a restore happened).
  async restoreBookmark(callerBuild: string, bookmark: string, prepare?: () => Promise<void>): Promise<void> {
    if (callerBuild !== this.build) {
      throw storeMaintenanceError("version-mismatch");
    }
    this.#transaction(() => {
      if (rebuildLeaseLive(readGate(this.#sql), this.#now())) {
        throw storeMaintenanceError("rebuild-in-progress");
      }
      this.#writeState(PITR_RESTORING, JSON.stringify({ at: this.#now() }));
    });
    try {
      await prepare?.();
      this.#log({ event: "kopje.store.pitr", bookmark });
      await this.#ctx.storage.onNextSessionRestoreBookmark(bookmark);
    } catch (error) {
      this.#transaction(() => this.#writeState(PITR_RESTORING, null));
      throw error;
    }
    this.#ctx.abort("restoring PITR bookmark");
  }

  // Runs one step of the upgrade, in an alarm invocation of its own (docs/upgrade.md, "What happens on deploy"): the
  // bookmark; one pending file; one table's foreign-key check; or the finish, which deletes the marker. Only the alarm
  // calls it, and the platform runs one alarm handler at a time per object, so two steps never run at once. A step's
  // writes, its progress in the marker and the next wake-up commit together (its transaction, then the alarm write with
  // no yield between), so a lost invocation loses all of them or none, and the next one runs the lost step again. A
  // counted step (a file or a table) is first reserved in the marker and the reservation flushed, with a recovery
  // wake-up; the step lost UPGRADE_STEP_ATTEMPTS times holds the Store. A failure in a step holds the Store; when the hold
  // cannot be read back the error is thrown, so that the platform delivers the alarm again. The state is read from
  // storage, never from this isolate's cache, so a delivery after a failure judges what is stored.
  async upgrade(): Promise<UpgradeResult> {
    const expected = await this.#expectedMigrations();
    this.#state = undefined;
    const state = await this.#loadState();
    const { schema, hold } = state;
    if (hold !== null) {
      // Held until a new deployment or a retry; a recovery wake-up left behind is dropped.
      await this.#ctx.storage.deleteAlarm();
      return { ok: false, bookmark: null, reason: hold.reason, detail: "held" };
    }
    if (schema.status === "diverged") {
      return { ok: false, bookmark: null, reason: "schema-diverged", detail: schema.detail };
    }
    const marker = state.upgrading;
    if (schema.status === "current" && marker === null) {
      return { ok: true, done: true, bookmark: null, applied: [], step: null };
    }
    const blocked = this.#upgradeBlocker();
    if (blocked !== null) {
      return this.#defer(blocked);
    }
    if (marker === null) {
      return this.#bookmarkStep(expected, state);
    }
    const last = this.#lastApplied();
    // A plan another build wrote, or one written before the last file applied, vouches for nothing: every table is
    // checked (docs/upgrade.md).
    const plan: UpgradePlan = validPlan(marker.plan, this.build, last)
      ? marker.plan
      : { build: this.build, ledger: last, scoped: false, checked: null };
    const next = pendingOf(schema)[0];
    const file = expected.find((m) => m.name === next);
    if (file !== undefined) {
      return this.#countedStep(expected, marker, "apply", file.name, () =>
        this.#applyFile(expected, marker, plan, file),
      );
    }
    const table = plan.scoped ? null : this.#nextReferencing(plan.checked);
    if (table === null) {
      return this.#finishStep(expected, marker);
    }
    return this.#countedStep(expected, marker, "verify", table, () => this.#checkTable(expected, marker, plan, table));
  }

  // The first step: the bookmark to restore before the upgrade, and the marker, with a plan that skips the checks while
  // every file applied under it is declared (Migration.foreignKeys).
  async #bookmarkStep(expected: ExpectedMigration[], state: KernelState): Promise<UpgradeResult> {
    let failure: unknown;
    try {
      this.#inject("bookmark");
      const bookmark = await this.#ctx.storage.getCurrentBookmark();
      const now = this.#now();
      const ledger = this.#lastApplied();
      const started: UpgradeMarker = {
        build: this.build,
        bookmark,
        at: now,
        plan: { build: this.build, ledger, scoped: true, checked: null },
        step: null,
      };
      // A dump may have taken its lease while the bookmark was awaited: check again in the transaction that records
      // the upgrade, so the check and the write are atomic.
      this.#transaction(() => {
        this.#assertNotFrozen();
        this.#writeState("upgrade_bookmark", bookmark);
        this.#writeState("upgrade", JSON.stringify(started));
      });
      const woken = this.#ctx.storage.setAlarm(now + UPGRADE_SUCCESSOR_MS);
      this.#state = { ...state, upgrading: started };
      const pending = pendingOf(state.schema);
      const declared = expected.filter((m) => pending.includes(m.name)).every((m) => m.foreignKeys === "unchanged");
      this.#log({
        event: "kopje.store.upgrade.start",
        bookmark,
        pending,
        foreignKeyCheck: declared ? "skipped" : "store",
      });
      this.#inject("step-end");
      await woken;
      return { ok: true, done: false, bookmark, applied: [], step: null };
    } catch (error) {
      if (error instanceof UpgradeBlocked) {
        return this.#defer(error);
      }
      failure = error;
    }
    return this.#fail(expected, null, "bookmark", errorMessage(failure), failure);
  }

  // A file or one table's check. The reservation counts the attempt and is flushed before the step runs, with a recovery
  // wake-up in case the invocation is lost; the step's own transaction clears it.
  async #countedStep(
    expected: ExpectedMigration[],
    marker: UpgradeMarker,
    phase: "apply" | "verify",
    name: string,
    body: () => StepOutcome,
  ): Promise<UpgradeResult> {
    let failure: unknown;
    let problem: string | null = null;
    try {
      const previous = marker.step;
      const repeated =
        previous !== null &&
        previous !== undefined &&
        previous.build === this.build &&
        previous.phase === phase &&
        previous.name === name;
      if (repeated && previous.attempts >= UPGRADE_STEP_ATTEMPTS) {
        return await this.#holdUnfinished(expected, marker, phase, name);
      }
      const step: StepRecord = { build: this.build, phase, name, attempts: repeated ? previous.attempts + 1 : 1 };
      this.#transaction(() => this.#writeState("upgrade", JSON.stringify({ ...marker, step })));
      const recovery = this.#ctx.storage.setAlarm(this.#now() + UPGRADE_RECOVERY_MS);
      this.#inject("reserved");
      await recovery;
      await this.#ctx.storage.sync();
      this.#log({ event: "kopje.store.upgrade.step", step: name, phase, attempt: step.attempts });

      const outcome = this.#transaction(body);
      if (outcome.problem !== null) {
        problem = outcome.problem;
      } else {
        const done = outcome.marker === null;
        const next = done
          ? this.#ctx.storage.deleteAlarm()
          : this.#ctx.storage.setAlarm(this.#now() + UPGRADE_SUCCESSOR_MS);
        this.#state = { schema: outcome.schema, hold: null, upgrading: outcome.marker };
        this.#inject("step-end");
        await next;
        if (done) {
          this.#log({ event: "kopje.store.upgrade.done", bookmark: marker.bookmark });
        }
        return { ok: true, done, bookmark: marker.bookmark, applied: phase === "apply" ? [name] : [], step: name };
      }
    } catch (error) {
      if (error instanceof UpgradeBlocked) {
        return this.#defer(error);
      }
      failure = error;
    }
    if (problem !== null) {
      return this.#fail(expected, marker.bookmark, phase, problem, undefined);
    }
    // An error does not prove a rollback: a timed-out transaction can still be durable. Report what is recorded.
    const detail =
      phase === "apply"
        ? `${name} (recorded: ${this.#readAppliedSafe().some((m) => m.name === name)}): ${errorMessage(failure)}`
        : `${name}: ${errorMessage(failure)}`;
    return this.#fail(expected, marker.bookmark, phase, detail, failure);
  }

  // Inside the file's transaction: the file, its ledger row and the plan; the finish too when it is the last file and
  // every file applied under the plan is declared.
  #applyFile(
    expected: ExpectedMigration[],
    marker: UpgradeMarker,
    plan: UpgradePlan,
    file: ExpectedMigration,
  ): StepOutcome {
    this.#assertNotFrozen();
    this.#sql.exec(file.sql);
    this.#sql.exec(
      "INSERT INTO kopje_migrations (name, checksum, applied_at) VALUES (?, ?, ?)",
      file.name,
      file.checksum,
      this.#now(),
    );
    const next: UpgradePlan = {
      build: this.build,
      ledger: file.name,
      scoped: plan.scoped && file.foreignKeys === "unchanged",
      checked: null,
    };
    const schema = this.#compare(expected, this.#readApplied());
    const after = schema.status === "current" && next.scoped ? null : { ...marker, plan: next, step: null };
    this.#writeState("upgrade", after === null ? null : JSON.stringify(after));
    this.#inject("apply");
    return { schema, marker: after, problem: null };
  }

  // Inside the check's transaction: the references of one table, and the plan; the finish too when no table with
  // references sorts after it. A reported row, or a reference whose parent key lost its unique index (SQLite throws
  // "foreign key mismatch"), is a failed check, and nothing is written.
  #checkTable(expected: ExpectedMigration[], marker: UpgradeMarker, plan: UpgradePlan, table: string): StepOutcome {
    this.#assertNotFrozen();
    const schema = this.#compare(expected, this.#readApplied());
    const problem = this.#checkReferences(table);
    let after: UpgradeMarker | null = marker;
    if (problem === null) {
      const finished = this.#nextReferencing(table) === null && schema.status === "current";
      after = finished ? null : { ...marker, plan: { ...plan, checked: table }, step: null };
      this.#writeState("upgrade", after === null ? null : JSON.stringify(after));
    }
    this.#inject("verify");
    return { schema, marker: after, problem };
  }

  // The last step when no file or check is left to ride it (a valid plan whose files are all declared, or nothing left
  // to check after a new build): the bookkeeping compared, and the marker and the alarm deleted.
  async #finishStep(expected: ExpectedMigration[], marker: UpgradeMarker): Promise<UpgradeResult> {
    let failure: unknown;
    let problem: string | null = null;
    try {
      const schema = this.#transaction(() => {
        this.#inject("verify");
        const compared = this.#compare(expected, this.#readApplied());
        if (compared.status === "current") {
          this.#writeState("upgrade", null);
        }
        return compared;
      });
      if (schema.status === "current") {
        const cleared = this.#ctx.storage.deleteAlarm();
        this.#state = { schema, hold: null, upgrading: null };
        this.#inject("step-end");
        await cleared;
        this.#log({ event: "kopje.store.upgrade.done", bookmark: marker.bookmark });
        return { ok: true, done: true, bookmark: marker.bookmark, applied: [], step: null };
      }
      problem = `bookkeeping is ${schema.status} after upgrade`;
    } catch (error) {
      if (error instanceof UpgradeBlocked) {
        return this.#defer(error);
      }
      failure = error;
    }
    return this.#fail(expected, marker.bookmark, "verify", problem ?? errorMessage(failure), failure);
  }

  // The reservation that would start a step the UPGRADE_STEP_ATTEMPTS-th time over holds the Store instead, naming the
  // step, and schedules nothing: a step that cannot finish within the invocation's limits is not started forever.
  async #holdUnfinished(
    expected: ExpectedMigration[],
    marker: UpgradeMarker,
    phase: "apply" | "verify",
    name: string,
  ): Promise<UpgradeResult> {
    const reason = PHASE_REASON[phase];
    const detail = `${name} did not finish in ${UPGRADE_STEP_ATTEMPTS} attempts (CPU limit?)`;
    const held: Hold = { reason, build: this.build, detail, at: this.#now() };
    const state = this.#transaction(() => {
      this.#writeState("hold", JSON.stringify(held));
      return { schema: this.#compare(expected, this.#readApplied()), hold: held, upgrading: marker };
    });
    const cleared = this.#ctx.storage.deleteAlarm();
    this.#state = state;
    this.#log({ event: "kopje.store.upgrade.failed", bookmark: marker.bookmark, reason, detail }, "error");
    await cleared;
    return { ok: false, bookmark: marker.bookmark, reason, detail };
  }

  // A dump reads across many RPCs and must see one schema: try again once its lease ends (finishing the dump
  // schedules it sooner). An import must land in the schema its header names: the upgrade waits until the import is
  // verified or reset, which schedule it.
  async #defer(blocked: UpgradeBlocked): Promise<UpgradeResult> {
    if (blocked.leaseUntil !== null) {
      await this.#ctx.storage.setAlarm(blocked.leaseUntil + 1000);
    }
    const what = blocked.reason === "dump-in-progress" ? "dump" : "import";
    return { ok: false, bookmark: null, reason: blocked.reason, detail: `deferred until the ${what} ends` };
  }

  #upgradeBlocker(): UpgradeBlocked | null {
    const flags = readGate(this.#sql);
    if (flags.import) {
      return new UpgradeBlocked("import-in-progress", null);
    }
    const dump = activeDump(flags, this.#now());
    return dump === null ? null : new UpgradeBlocked("dump-in-progress", dump.leaseUntil);
  }

  // Called inside the transactions that record or apply the upgrade, so the check and the write are atomic.
  #assertNotFrozen(): void {
    const blocked = this.#upgradeBlocker();
    if (blocked !== null) {
      throw blocked;
    }
  }

  // Records the hold of a failed step (OPS-3), then reads the state back. A hold read back is answered and schedules
  // nothing more (the alarm is deleted). A finish the step committed before its error is answered as done. Otherwise
  // this isolate forgets its state, keeps a wake-up in the slot (the recovery one when the slot is empty), and throws,
  // so that the platform delivers the alarm again and that delivery judges what is stored: the hold, or the step to
  // run again.
  async #fail(
    expected: ExpectedMigration[],
    bookmark: string | null,
    phase: UpgradePhase,
    detail: string,
    error: unknown,
  ): Promise<UpgradeResult> {
    const reason = PHASE_REASON[phase];
    const hold: Hold = { reason, build: this.build, detail, at: this.#now() };
    this.#log({ event: "kopje.store.upgrade.failed", bookmark, reason, detail }, "error");
    try {
      this.#inject("hold");
      this.#writeState("hold", JSON.stringify(hold));
    } catch (persistError) {
      this.#log({ event: "kopje.store.hold.persist-failed", ...errorFields(persistError) }, "error");
    }
    let durable: KernelState | null;
    try {
      durable = this.#readDurableState(expected);
    } catch {
      durable = null;
    }
    if (durable?.hold?.build === this.build && durable.hold.reason === reason && durable.hold.at === hold.at) {
      const cleared = this.#ctx.storage.deleteAlarm();
      this.#state = durable;
      await cleared;
      return { ok: false, bookmark, reason, detail };
    }
    if (
      durable !== null &&
      durable.hold === null &&
      durable.schema.status === "current" &&
      durable.upgrading === null
    ) {
      // The step committed the finish before its error: the upgrade is done, and nothing is left to wake.
      const cleared = this.#ctx.storage.deleteAlarm();
      this.#state = durable;
      await cleared;
      this.#log({ event: "kopje.store.upgrade.done", bookmark });
      return { ok: true, done: true, bookmark, applied: [], step: null };
    }
    // Work remains: a step may have deleted the slot before it failed, and a lost delivery is run again only by a slot.
    try {
      if ((await this.#ctx.storage.getAlarm()) === null) {
        await this.#ctx.storage.setAlarm(this.#now() + UPGRADE_RECOVERY_MS);
      }
    } catch (rearmError) {
      this.#log({ event: "kopje.store.upgrade.rearm.failed", ...errorFields(rearmError) }, "error");
    }
    this.#state = undefined;
    throw error instanceof Error ? error : new Error(detail, { cause: error });
  }

  // The references of one table, as PRAGMA foreign_key_check reports them for it: null when there is no violation.
  #checkReferences(table: string): string | null {
    try {
      // Counted row by row, without an array of every violation.
      const rows = this.#sql.exec(`PRAGMA main.foreign_key_check(${quoteIdentifier(table)})`);
      let found = 0;
      while (!rows.next().done) {
        found += 1;
      }
      return found === 0 ? null : `foreign_key_check(${table}) reported ${found} violation(s)`;
    } catch (error) {
      const message = errorMessage(error);
      if (/foreign key mismatch/i.test(message)) {
        return `foreign_key_check(${table}): ${message}`;
      }
      throw error;
    }
  }

  // The first table after `after` (by name; the first of all for null) that declares a reference: the next one to
  // check.
  #nextReferencing(after: string | null): string | null {
    const found =
      after === null
        ? this.#sql.exec<{ name: string }>(FIRST_REFERENCING_SQL)
        : this.#sql.exec<{ name: string }>(NEXT_REFERENCING_SQL, after);
    return found.toArray()[0]?.name ?? null;
  }

  // The state requests are admitted by: this isolate's, or loaded from storage when it has none, and then an unfinished
  // upgrade whose wake-up was lost is scheduled again (#wake, "request").
  async #currentState(): Promise<KernelState> {
    if (this.#state !== undefined) {
      return this.#state;
    }
    const state = await this.#loadState();
    await this.#wake("request");
    return this.#state ?? state;
  }

  // Loads the state from storage without scheduling anything (the alarm and retryUpgrade), unless this isolate already
  // has one. A hold of another build is cleared: this build gets its own attempt.
  async #loadState(): Promise<KernelState> {
    const expected = await this.#expectedMigrations();
    this.#ensureBookkeeping();
    let state = this.#readDurableState(expected);
    if (state.hold !== null && state.hold.build !== this.build) {
      this.#writeState("hold", null);
      state = { ...state, hold: null };
    }
    this.#state ??= state;
    return this.#state;
  }

  // Schedules the upgrade's alarm for everything but the steps themselves, from one read of what is stored: no time
  // when a hold exists, the schema diverged, an import runs or nothing is unfinished; the end of a dump's lease (and a
  // second) while one holds it; otherwise now. A request schedules only over an empty slot or one overdue by
  // UPGRADE_RECOVERY_MS, so it never moves a step's successor or a pending recovery wake-up. Returns the time written.
  async #wake(entry: WakeEntry): Promise<number | null> {
    const expected = await this.#expectedMigrations();
    const slot = await this.#ctx.storage.getAlarm();
    const time = this.#transaction(() => {
      const { schema, hold, upgrading } = this.#readDurableState(expected);
      if (hold !== null || schema.status === "diverged" || (schema.status === "current" && upgrading === null)) {
        return null;
      }
      const now = this.#now();
      const gate = readGate(this.#sql);
      if (gate.import || (entry === "request" && slot !== null && slot > now - UPGRADE_RECOVERY_MS)) {
        return null;
      }
      const dump = activeDump(gate, now);
      return dump === null ? now : dump.leaseUntil + 1000;
    });
    if (time === null) {
      return null;
    }
    const written = this.#ctx.storage.setAlarm(time);
    this.#log({ event: "kopje.store.upgrade.rearm", entry });
    await written;
    return time;
  }

  #readDurableState(expected: ExpectedMigration[]): KernelState {
    const hold = this.#readState("hold");
    const upgrading = this.#readState("upgrade");
    return {
      schema: this.#compare(expected, this.#readApplied()),
      hold: hold === null ? null : (JSON.parse(hold) as Hold),
      upgrading: upgrading === null ? null : (JSON.parse(upgrading) as UpgradeMarker),
    };
  }

  #compare(expected: ExpectedMigration[], applied: AppliedMigration[]): SchemaState {
    for (const [i, row] of applied.entries()) {
      const want = expected[i];
      if (want === undefined) {
        return { status: "diverged", detail: `${row.name} is applied but unknown to this build` };
      }
      if (want.name !== row.name || want.checksum !== row.checksum) {
        return { status: "diverged", detail: `${row.name} does not match ${want.name} of this build` };
      }
    }
    const pending = expected.slice(applied.length).map((m) => m.name);
    return pending.length === 0 ? { status: "current" } : { status: "pending", pending };
  }

  #expectedMigrations(): Promise<ExpectedMigration[]> {
    this.#expected ??= Promise.all(
      this.#migrations.map(async (m, i) => {
        const previous = this.#migrations[i - 1];
        if (!MIGRATION_NAME.test(m.name) || (previous !== undefined && previous.name >= m.name)) {
          throw new Error(`invalid migration list at ${m.name}`);
        }
        return { ...m, checksum: await sha256(m.sql) };
      }),
    ).then((list) => (this.#expectedList = list));
    return this.#expected;
  }

  // kopje_state holds the hold, the upgrade marker and bookmark, last_local_id (domain/ids.ts), and the rescue
  // snapshots (domain/snapshot.ts).
  #ensureBookkeeping(): void {
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS kopje_migrations (name TEXT NOT NULL PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL) WITHOUT ROWID;" +
        "CREATE TABLE IF NOT EXISTS kopje_state (name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
    );
  }

  #readApplied(): AppliedMigration[] {
    return this.#sql.exec<AppliedMigration>("SELECT name, checksum FROM kopje_migrations ORDER BY name").toArray();
  }

  // The name #readApplied() lists last.
  #lastApplied(): string | null {
    return (
      this.#sql.exec<{ name: string }>("SELECT name FROM kopje_migrations ORDER BY name DESC LIMIT 1").toArray()[0]
        ?.name ?? null
    );
  }

  #readAppliedSafe(): AppliedMigration[] {
    try {
      return this.#readApplied();
    } catch {
      return [];
    }
  }

  #readState(name: string): string | null {
    const row = this.#sql.exec<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", name).toArray()[0];
    return row?.value ?? null;
  }

  #writeState(name: string, value: string | null): void {
    if (value === null) {
      this.#sql.exec("DELETE FROM kopje_state WHERE name = ?", name);
    } else {
      this.#sql.exec("INSERT OR REPLACE INTO kopje_state (name, value) VALUES (?, ?)", name, value);
    }
  }
}

// What a counted step's transaction leaves: the schema after it, the marker it wrote (null once it finished the upgrade),
// and a failed check's problem (nothing written).
type StepOutcome = { schema: SchemaState; marker: UpgradeMarker | null; problem: string | null };

// The tables to check, in the order the upgrade checks them (REFERENCING_TABLES_SQL): every table that declares a
// reference, by name, workerd's tables (_cf_*, refused by its pragmas) and SQLite's own left out. The next one is the
// first (FIRST_REFERENCING_SQL: '' names a table too, so no name is a bound below every table) or the first after ?1.
const referencingSql = (bound: string) =>
  "SELECT s.name FROM main.sqlite_schema AS s WHERE s.type = 'table' AND lower(substr(s.name, 1, 4)) <> '_cf_' " +
  `AND substr(s.name, 1, 7) <> 'sqlite_' ${bound}` +
  "AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(s.name)) ORDER BY s.name";
export const REFERENCING_TABLES_SQL = referencingSql("");
const FIRST_REFERENCING_SQL = `${referencingSql("")} LIMIT 1`;
const NEXT_REFERENCING_SQL = `${referencingSql("AND s.name > ?1 ")} LIMIT 1`;

// A plan is valid only for the build that wrote it and while the last file applied is the one it names (null for none,
// never an absent field).
function validPlan(plan: UpgradePlan | null | undefined, build: string, ledger: string | null): plan is UpgradePlan {
  return (
    plan !== null &&
    plan !== undefined &&
    plan.build === build &&
    plan.ledger === ledger &&
    typeof plan.scoped === "boolean" &&
    (plan.checked === null || typeof plan.checked === "string")
  );
}

class UpgradeBlocked extends Error {
  constructor(
    readonly reason: "dump-in-progress" | "import-in-progress",
    readonly leaseUntil: number | null,
  ) {
    super(reason);
  }
}

// The maintenance table for one operation kind. A schema that is not current serves nothing; a held or upgrading
// Store is readonly.
function admit(state: KernelState, kind: OperationKind): void {
  const refused = refusalOf(state, kind);
  if (refused !== null) {
    throw storeMaintenanceError(refused);
  }
}

// The reason admit refuses an operation of this kind, or null when it admits it.
function refusalOf({ schema, hold, upgrading }: KernelState, kind: OperationKind): MaintenanceReason | null {
  if (schema.status !== "current") {
    return schema.status === "pending" ? "schema-pending" : "schema-diverged";
  }
  if ((hold !== null || upgrading !== null) && !READONLY_ADMITS[kind]) {
    return hold?.reason ?? "upgrade-in-progress";
  }
  return null;
}

function pendingOf(schema: SchemaState): string[] {
  return schema.status === "pending" ? schema.pending : [];
}

export async function sha256(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

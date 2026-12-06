import { DurableObject } from "cloudflare:workers";

import { MIGRATIONS } from "./db/migrations";
import { Db, registerStoreSql } from "./db/sql";
import { announceConvertedProfiles } from "./domain/actor-update";
import { checkCredential, type Credential, type Judged } from "./domain/auth";
import { HANDSHAKE_REPLAYS_PER_ROUND, handshakeReplaysDue, handshakeReplayStep } from "./domain/handshake-replays";
import * as inbox from "./domain/inbox";
import * as instanceActivity from "./domain/instance-activity";
import * as media from "./domain/media";
import * as mediaProcessing from "./domain/media-processing";
import * as mediaRebuild from "./domain/media-rebuild";
import { pendingMoveCheck } from "./domain/pending-move-check";
import * as remoteActors from "./domain/remote-actors";
import * as remoteMedia from "./domain/remote-media";
import * as remoteStills from "./domain/remote-media-stills";
import * as scheduled from "./domain/scheduled-statuses";
import * as statuses from "./domain/statuses";
import { UNLOCK_ACCEPTS_PER_ROUND, unlockAcceptStep } from "./domain/unlock-accepts";
import {
  captureMedia,
  claimBackup,
  type MediaCopyRecord,
  mediaCoverage,
  mediaPage,
  readBackupState,
  recordMedia,
  saveBackup,
} from "./platform/backup-state";
import { errorFields } from "./platform/error-message";
import { restoreMarkerKey } from "./platform/media-files";
import { type Marker, readRestore, type Restore, withMarker } from "./platform/restore-marker";
import { type ImportAuthority, StoreAdmin } from "./platform/store-admin";
import { type MaintenanceReason, toStoreUnavailable, WRITE_REFUSALS } from "./platform/store-errors";
import { readFlags } from "./platform/store-flags";
import {
  type OperationInput,
  type StoreClock,
  type StoreOperation,
  StoreKernel,
  type TimedOperation,
} from "./platform/store-kernel";
import { defineRpc, STORE_RPC, type StoreRpc } from "./store-rpc";
import { StreamHub } from "./stream-hub";
import { buildOf, PACKAGE_VERSION } from "./version";

type MarkedInput<Op> = Omit<OperationInput<Op>, "restoredAt">;

// Reads the restore marker only where K3 changes the answer or the write; an unknown marker refuses the call there as
// transient (503).
export function markedRun<I extends { restoredAt: Marker }, O, C extends StoreClock>(
  kernel: StoreKernel,
  callerBuild: string,
  operation: TimedOperation<I, O, C>,
  input: MarkedInput<TimedOperation<I, O, C>>,
  readMarker: () => Promise<Restore>,
): Promise<O> {
  // The input with the marker is the operation's own (OperationInput), which TypeScript does not reduce here.
  return withMarker(
    (restoredAt) => kernel.execute(callerBuild, operation, { ...input, restoredAt } as never),
    readMarker,
  );
}

// K1: answered `maintenance`, and the caller repeats later.
const AV_MAINTENANCE: ReadonlySet<MaintenanceReason> = new Set<MaintenanceReason>([
  ...WRITE_REFUSALS,
  "import-in-progress",
  "rebuild-in-progress",
]);

type AvMaintenance = { status: "maintenance" };

async function avRefusal<T>(run: () => Promise<T>): Promise<T | AvMaintenance> {
  try {
    return await run();
  } catch (error) {
    const reason = toStoreUnavailable(error)?.reason;
    if (reason !== undefined && AV_MAINTENANCE.has(reason)) {
      return { status: "maintenance" };
    }
    throw error;
  }
}

// Declaration merging on purpose: every member comes from StoreRpc, the methods STORE_RPC defines (store-rpc.ts).
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging, typescript/no-empty-object-type -- see above
export interface Store extends StoreRpc {}

// The single source of truth of an instance: one SQLite-backed Durable Object, every RPC taking the caller's build
// (version.ts). Rescue RPCs work in every Store state; those that only read (health(), version(), inspection, dumps)
// accept any caller build, and those that mutate require it to match. docs/engineering.md, "How a request talks to
// the Store".
export class Store extends DurableObject<Env> {
  readonly #kernel: StoreKernel;
  readonly #admin: StoreAdmin;
  readonly #streams: StreamHub;

  static {
    defineRpc(Store.prototype, STORE_RPC, (store, operation, callerBuild, input) =>
      store.#kernel.execute(callerBuild, operation, input as never),
    );
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The Store's own SQLite alone decides the instance's domain (db/sql.ts storeDomainRow).
    registerStoreSql(ctx.storage.sql);
    const build = buildOf(env);
    this.#kernel = new StoreKernel(ctx, {
      build,
      migrations: MIGRATIONS,
      afterCommit: (operation) => this.#streams.written(operation),
    });
    this.#admin = new StoreAdmin(ctx, this.#kernel, {
      source: { build, version: PACKAGE_VERSION },
      onPublish: (sql, now) => announceConvertedProfiles(new Db(sql, (fn) => ctx.storage.transactionSync(fn)), now),
      rowCheck: pendingMoveCheck,
    });
    this.#streams = new StreamHub(ctx, this.#kernel, (headers) =>
      env.STORE.get(ctx.id).fetch("https://store.internal/stream/turn", { method: "POST", headers }),
    );
  }

  override fetch(request: Request): Promise<Response> {
    return this.#streams.fetch(request);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#streams.message(ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.#streams.closed(ws, code);
  }

  override webSocketError(ws: WebSocket): Promise<void> {
    return this.#streams.closed(ws, 1011);
  }

  streamTick(_callerBuild: string) {
    this.#streams.tick();
  }

  streamDrained(_callerBuild: string) {
    return this.#streams.drained();
  }

  health(callerBuild: string) {
    return this.#kernel.health(callerBuild);
  }

  async version(_callerBuild: string) {
    return { ...(await this.#kernel.version()), version: PACKAGE_VERSION };
  }

  // Recorded in R2 first: a restore rewinds the database, so a media rebuild counts its settle period from this record.
  pitrToBookmark(callerBuild: string, bookmark: string) {
    return this.#kernel.restoreBookmark(callerBuild, bookmark, async () => {
      await this.env.MEDIA.put(restoreMarkerKey(this.ctx.id.toString()), JSON.stringify({ at: Date.now() }));
    });
  }

  // ---- operations tooling (platform/store-admin.ts)

  capacity(_callerBuild: string) {
    return this.#admin.capacity();
  }

  spool(_callerBuild: string) {
    return this.#admin.spool();
  }

  adminGate(_callerBuild: string) {
    return this.#admin.gate();
  }

  query(_callerBuild: string, sql: string, limit?: number) {
    return this.#admin.query(sql, limit);
  }

  pitrBookmark(_callerBuild: string, at?: number) {
    return this.#admin.bookmark(at);
  }

  setMaintenance(callerBuild: string, on: boolean) {
    return this.#admin.setMaintenance(callerBuild, on);
  }

  retryUpgrade(callerBuild: string) {
    return this.#kernel.retryUpgrade(callerBuild);
  }

  dumpStart(_callerBuild: string, leaseSeconds?: number, opId?: string) {
    return this.#admin.dumpStart(leaseSeconds, opId);
  }

  dumpNext(_callerBuild: string, cursor: unknown, maxBytes?: number) {
    return this.#admin.dumpNext(cursor, maxBytes);
  }

  dumpFinish(_callerBuild: string, cursor: unknown, abort?: boolean) {
    return this.#admin.dumpFinish(cursor, abort);
  }

  dumpAbort(_callerBuild: string, opId: string) {
    return this.#admin.dumpAbort(opId);
  }

  catalog(_callerBuild: string) {
    return this.#admin.catalog();
  }

  // Bookkeeping, not data: any caller build and any Store state.
  async backupState(_callerBuild: string) {
    await this.#kernel.state();
    return readBackupState(this.ctx.storage.sql);
  }

  // Refused while a verified import is unpublished, in the transaction that takes the runner lease.
  async backupClaim(_callerBuild: string, runner: string, now: number, leaseMs: number) {
    await this.#kernel.state();
    return this.#backupTx((sql) =>
      readFlags(sql).unpublished !== null
        ? ({ ok: false, code: "unpublished" } as const)
        : claimBackup(sql, runner, now, leaseMs),
    );
  }

  async backupSave(
    _callerBuild: string,
    runner: string,
    now: number,
    leaseMs: number,
    state: unknown,
    release: boolean,
    pruneTo: string | null,
  ) {
    await this.#kernel.state();
    return this.#backupTx((sql) => saveBackup(sql, runner, now, leaseMs, state, release, pruneTo));
  }

  async backupFinishDump(
    _callerBuild: string,
    runner: string,
    now: number,
    run: string,
    destination: string,
    opId: string,
    cursor: unknown,
  ) {
    let required = 0;
    const finished = await this.#admin.dumpFinish(cursor, false, {
      opId,
      within: (sql) => {
        const captured = captureMedia(sql, runner, now, run, destination);
        if (!captured.ok) {
          return { ok: false, code: captured.code, message: `backup ${captured.code}` };
        }
        required = captured.required;
        return null;
      },
    });
    return finished.ok ? { ...finished, required } : finished;
  }

  async backupMedia(_callerBuild: string, run: string, after: string | null, limit: number, pendingOnly: boolean) {
    await this.#kernel.state();
    return mediaPage(this.ctx.storage.sql, run, after, limit, pendingOnly);
  }

  async backupRecord(_callerBuild: string, runner: string, now: number, source: string, record: MediaCopyRecord) {
    await this.#kernel.state();
    return this.#backupTx((sql) => recordMedia(sql, runner, now, source, record));
  }

  async backupCoverage(_callerBuild: string, run: string) {
    await this.#kernel.state();
    return mediaCoverage(this.ctx.storage.sql, run);
  }

  #backupTx<T>(fn: (sql: SqlStorage) => T): T {
    return this.ctx.storage.transactionSync(() => fn(this.ctx.storage.sql));
  }

  // An import replaces the data the streams were judged by: every socket closes (1012).
  async importBegin(callerBuild: string, authority: ImportAuthority, header: unknown) {
    const result = await this.#admin.importBegin(callerBuild, authority, header);
    if (result.ok) {
      this.#streams.closeAll(1012, "service restart");
    }
    return result;
  }

  importChunk(callerBuild: string, authority: ImportAuthority, id: string, seq: number, bytes: Uint8Array) {
    return this.#admin.importChunk(callerBuild, authority, id, seq, bytes);
  }

  importFinish(callerBuild: string, authority: ImportAuthority, id: string, trailer: unknown) {
    return this.#admin.importFinish(callerBuild, authority, id, trailer);
  }

  importVerify(callerBuild: string, authority: ImportAuthority, id: string) {
    return this.#admin.importVerify(callerBuild, authority, id);
  }

  importProgress(_callerBuild: string, authority: ImportAuthority, id?: string) {
    return this.#admin.importProgress(authority, id);
  }

  importReset(callerBuild: string, authority: ImportAuthority, id?: string, abandonStale?: boolean) {
    return this.#admin.importReset(callerBuild, authority, id, abandonStale);
  }

  config(_callerBuild: string) {
    return this.#admin.config();
  }

  cutoverStatus(callerBuild: string) {
    return this.#admin.cutoverStatus(callerBuild);
  }

  publish(callerBuild: string, authority: ImportAuthority) {
    return this.#admin.publish(callerBuild, authority);
  }

  journalSpool(
    callerBuild: string,
    entry: { digest: string; spooledAt: number; record: Uint8Array },
    limits?: { entries?: number | undefined; bytes?: number | undefined },
  ) {
    return this.#admin.journalSpool(callerBuild, entry, limits);
  }

  handedOff(callerBuild: string, digest: string) {
    return this.#admin.handedOff(callerBuild, digest);
  }

  closeRollback(callerBuild: string, authority: ImportAuthority) {
    return this.#admin.closeRollback(callerBuild, authority);
  }

  drainLease(callerBuild: string, authority: ImportAuthority, request: { holder: string; release?: boolean }) {
    return this.#admin.drainLease(callerBuild, authority, request);
  }

  journalNext(callerBuild: string, authority: ImportAuthority, holder: string, skip?: string[]) {
    return this.#admin.journalNext(callerBuild, authority, holder, skip);
  }

  journalMark(
    callerBuild: string,
    authority: ImportAuthority,
    holder: string,
    id: string,
    state: "sending" | "done" | "unverified" | "no-recipient",
  ) {
    return this.#admin.journalMark(callerBuild, authority, holder, id, state);
  }

  journalFullStop(callerBuild: string, authority: ImportAuthority, holder: string, action: "record" | "check") {
    return this.#admin.journalFullStop(callerBuild, authority, holder, action);
  }

  journalDiscardKept(callerBuild: string, authority: ImportAuthority) {
    return this.#admin.journalDiscardKept(callerBuild, authority);
  }

  cutoverReset(callerBuild: string, authority: ImportAuthority) {
    return this.#admin.cutoverReset(callerBuild, authority);
  }

  setConfig(callerBuild: string, authority: ImportAuthority, values: unknown) {
    return this.#admin.setConfig(callerBuild, authority, values);
  }

  async receiveActivity(callerBuild: string, input: inbox.ReceiveInput): Promise<inbox.ReceiveAnswer> {
    try {
      return await this.#kernel.execute(callerBuild, inbox.receiveActivity, input);
    } catch (error) {
      // Rolled back: a retryable refusal changes nothing.
      if (error instanceof remoteActors.RetryLater) {
        return inbox.retryResult(error);
      }
      throw error;
    }
  }

  async runHandshakeReplays(callerBuild: string, input: OperationInput<typeof handshakeReplayStep>) {
    let delivers = false;
    for (let step = 0; step < HANDSHAKE_REPLAYS_PER_ROUND; step++) {
      const result = await this.#kernel.execute(callerBuild, handshakeReplayStep, input);
      delivers = delivers || result.delivers;
      if (result.done) {
        return { pending: false, delivers };
      }
    }
    return { pending: await this.#kernel.execute(callerBuild, handshakeReplaysDue, input), delivers };
  }

  async runUnlockAccepts(callerBuild: string, input: OperationInput<typeof unlockAcceptStep>) {
    let delivers = false;
    for (let step = 0; step < UNLOCK_ACCEPTS_PER_ROUND; step++) {
      const result = await this.#kernel.execute(callerBuild, unlockAcceptStep, input);
      delivers = delivers || result.delivers;
      if (result.done) {
        return { pending: false, delivers };
      }
    }
    return { pending: true, delivers };
  }

  // At the Store's own time, so every safety window is measured on its clock.
  maintainRemoteMedia(callerBuild: string, input: { cap: number; retentionDays: number }) {
    return this.#marked((restoredAt) =>
      this.#kernel.execute(callerBuild, remoteMedia.maintainRemoteMedia, { ...input, restoredAt }),
    );
  }

  // Applied only for the batch of the restore the marker records.
  recordRemoteMediaValidation(callerBuild: string, input: MarkedInput<typeof remoteMedia.recordRemoteMediaValidation>) {
    return markedRun(this.#kernel, callerBuild, remoteMedia.recordRemoteMediaValidation, input, () =>
      this.#restoredAt(),
    );
  }

  claimRemoteStill(callerBuild: string, input: MarkedInput<typeof remoteStills.claimRemoteStill>) {
    return markedRun(this.#kernel, callerBuild, remoteStills.claimRemoteStill, input, () => this.#restoredAt());
  }

  admitRemoteStill(callerBuild: string, input: MarkedInput<typeof remoteStills.admitRemoteStill>) {
    return markedRun(this.#kernel, callerBuild, remoteStills.admitRemoteStill, input, () => this.#restoredAt());
  }

  recordRemoteStill(callerBuild: string, input: MarkedInput<typeof remoteStills.recordRemoteStill>) {
    return markedRun(this.#kernel, callerBuild, remoteStills.recordRemoteStill, input, () => this.#restoredAt());
  }

  failRemoteStill(callerBuild: string, input: MarkedInput<typeof remoteStills.failRemoteStill>) {
    return markedRun(this.#kernel, callerBuild, remoteStills.failRemoteStill, input, () => this.#restoredAt());
  }

  // Advisory: receiveActivity decides again. While writes are refused it hands over no fetch preparation (OPS-8).
  async inboxGate(callerBuild: string, input: OperationInput<typeof inbox.inboxGate>) {
    const { output, refused } = await this.#kernel.executeProbing(callerBuild, inbox.inboxGate, input, "write");
    return { ...output, prefetch: refused === null ? output.prefetch : null, refused };
  }

  rescueSnapshot(_callerBuild: string, key: string) {
    return this.#kernel.readSnapshot(key);
  }

  instanceActivity(
    callerBuild: string,
    input: { now: number; credential: Credential | null },
  ): Promise<Judged<string | null>> {
    return instanceActivity.answerInstanceActivity(this.#kernel, callerBuild, input);
  }

  // Each due status in its own transaction: one that fails is rolled back and its attempt recorded, so it never holds
  // back the others. A refusal of the first call ends the round.
  async publishScheduled(callerBuild: string, input: { now: number; objectIds: string[] }) {
    const due = await this.#kernel.execute(callerBuild, scheduled.dueScheduled, {
      now: input.now,
      limit: input.objectIds.length,
    });
    const counts = { published: 0, dropped: 0, failed: 0, gone: 0 };
    for (const [i, id] of due.entries()) {
      try {
        const result = await this.#kernel.execute(callerBuild, scheduled.publishScheduled, {
          id,
          now: input.now,
          objectId: input.objectIds[i] ?? crypto.randomUUID(),
        });
        counts[result.status === "published" ? "published" : result.status === "dropped" ? "dropped" : "gone"]++;
      } catch (error) {
        counts.failed++;
        try {
          const failure = await this.#kernel.execute(callerBuild, scheduled.recordPublishFailure, {
            id,
            now: input.now,
          });
          console.error({ event: "kopje.scheduled.status.failed", id, recorded: true, failure, ...errorFields(error) });
        } catch (recordError) {
          console.error({ event: "kopje.scheduled.status.failed", id, recorded: false, ...errorFields(recordError) });
        }
      }
    }
    return counts;
  }

  mediaRebuildLease(callerBuild: string, input: Omit<OperationInput<typeof mediaRebuild.rebuildLease>, "restoredAt">) {
    return this.#marked((restoredAt) =>
      this.#kernel.execute(callerBuild, mediaRebuild.rebuildLease, { ...input, restoredAt }),
    );
  }

  reserveMedia(callerBuild: string, input: MarkedInput<typeof media.reserveMedia>) {
    return markedRun(this.#kernel, callerBuild, media.reserveMedia, input, () => this.#restoredAt());
  }

  startTransforms(callerBuild: string, input: MarkedInput<typeof media.startTransforms>) {
    return markedRun(this.#kernel, callerBuild, media.startTransforms, input, () => this.#restoredAt());
  }

  // The media processor's upload operations (S1-S13, spec/media-upload): K3 fences every reservation made at or before
  // the last restore, and a refused write answers `maintenance` (K1).
  takeAvSlot(callerBuild: string, input: MarkedInput<typeof mediaProcessing.takeAvSlot>) {
    return this.#avWrite(callerBuild, mediaProcessing.takeAvSlot, input);
  }

  releaseStaging(callerBuild: string, input: MarkedInput<typeof mediaProcessing.releaseStaging>) {
    return this.#avWrite(callerBuild, mediaProcessing.releaseStaging, input);
  }

  queueNormalize(callerBuild: string, input: MarkedInput<typeof mediaProcessing.queueNormalize>) {
    return this.#avWrite(callerBuild, mediaProcessing.queueNormalize, input);
  }

  startNormalize(callerBuild: string, input: MarkedInput<typeof mediaProcessing.startNormalize>) {
    return this.#avWrite(callerBuild, mediaProcessing.startNormalize, input);
  }

  confirmAvWrite(callerBuild: string, input: MarkedInput<typeof mediaProcessing.confirmAvWrite>) {
    return this.#avWrite(callerBuild, mediaProcessing.confirmAvWrite, input);
  }

  chargeAvPoster(callerBuild: string, input: MarkedInput<typeof mediaProcessing.chargeAvPoster>) {
    return this.#avWrite(callerBuild, mediaProcessing.chargeAvPoster, input);
  }

  completeAvUpload(callerBuild: string, input: MarkedInput<typeof mediaProcessing.completeAvUpload>) {
    return this.#avWrite(callerBuild, mediaProcessing.completeAvUpload, input);
  }

  failNormalize(callerBuild: string, input: MarkedInput<typeof mediaProcessing.failNormalize>) {
    return this.#avWrite(callerBuild, mediaProcessing.failNormalize, input);
  }

  releaseAvSlot(callerBuild: string, input: MarkedInput<typeof mediaProcessing.releaseAvSlot>) {
    return this.#avWrite(callerBuild, mediaProcessing.releaseAvSlot, input);
  }

  v1Outcome(callerBuild: string, input: MarkedInput<typeof mediaProcessing.v1Outcome>) {
    return this.#marked((restoredAt) =>
      this.#kernel.execute(callerBuild, mediaProcessing.v1Outcome, { ...input, restoredAt }),
    );
  }

  // S10: while the Store refuses writes but admits reads, a read answers 200 for a completed upload, dooming nothing.
  async v1Final(callerBuild: string, input: MarkedInput<typeof mediaProcessing.v1Final>) {
    const decided = await this.#avWrite(callerBuild, mediaProcessing.v1Final, input);
    if (decided.status !== "maintenance") {
      return decided;
    }
    // The read takes no marker: its one answer besides `maintenance` is a completed upload, which K3 cannot change.
    return avRefusal(() => this.#kernel.execute(callerBuild, mediaProcessing.v1FinalRead, input));
  }

  // S11: another account's upload is answered before the marker.
  deleteAvUpload(callerBuild: string, input: MarkedInput<typeof mediaProcessing.deleteAvUpload>) {
    return this.#avWrite(callerBuild, mediaProcessing.deleteAvUpload, input);
  }

  // Keep these method names: a Worker of the other build met during a deploy is then refused as version-mismatch (503),
  // not by a missing method.
  getMedia(callerBuild: string, input: MarkedInput<typeof mediaProcessing.ownerMedia>) {
    return markedRun(this.#kernel, callerBuild, mediaProcessing.ownerMedia, input, () => this.#restoredAt());
  }

  updateMedia(callerBuild: string, input: MarkedInput<typeof mediaProcessing.updateOwnerMedia>) {
    return markedRun(this.#kernel, callerBuild, mediaProcessing.updateOwnerMedia, input, () => this.#restoredAt());
  }

  mediaUpdateTarget(callerBuild: string, input: MarkedInput<typeof mediaProcessing.mediaUpdateTarget>) {
    return markedRun(this.#kernel, callerBuild, mediaProcessing.mediaUpdateTarget, input, () => this.#restoredAt());
  }

  deleteMedia(callerBuild: string, input: MarkedInput<typeof mediaProcessing.deleteOwnerMedia>) {
    return markedRun(this.#kernel, callerBuild, mediaProcessing.deleteOwnerMedia, input, () => this.#restoredAt());
  }

  mediaDispatchRound(callerBuild: string) {
    return this.#avWrite(callerBuild, mediaProcessing.mediaDispatchRound, {});
  }

  incomingSweepClaim(callerBuild: string) {
    return avRefusal(() => this.#kernel.execute(callerBuild, mediaProcessing.incomingSweepClaim, undefined));
  }

  incomingClassify(callerBuild: string, input: MarkedInput<typeof mediaProcessing.incomingClassify>) {
    return this.#avWrite(callerBuild, mediaProcessing.incomingClassify, input);
  }

  incomingSwept(callerBuild: string, input: MarkedInput<typeof mediaProcessing.incomingSwept>) {
    return this.#avWrite(callerBuild, mediaProcessing.incomingSwept, input);
  }

  #restoredAt(): Promise<Restore> {
    return readRestore(this.env.MEDIA, restoreMarkerKey(this.ctx.id.toString()));
  }

  #marked<T>(run: (restoredAt: Marker) => Promise<T>): Promise<T> {
    return withMarker(run, () => this.#restoredAt());
  }

  // K1.
  #avWrite<O>(callerBuild: string, operation: StoreOperation<never, O>, input: unknown): Promise<O | AvMaintenance> {
    return avRefusal(() =>
      this.#marked((restoredAt) =>
        this.#kernel.execute(callerBuild, operation as StoreOperation<unknown, O>, {
          ...(input as object | undefined),
          restoredAt,
        }),
      ),
    );
  }

  // Before any network work (WEB-6): the credential, then whether writes are refused, after which nothing is read
  // (OPS-8).
  resolutionGate(callerBuild: string, input: Omit<OperationInput<typeof inbox.resolutionGate>, "refused">) {
    return this.#kernel.executeDeciding(callerBuild, inbox.resolutionGate, input, "write");
  }

  // Whether writes are refused, after which nothing is read (OPS-8), then the credential.
  postMentionGate(callerBuild: string, input: Omit<OperationInput<typeof scheduled.postMentionGate>, "refused">) {
    return this.#kernel.executeDeciding(callerBuild, scheduled.postMentionGate, input, "write");
  }

  editMentionGate(callerBuild: string, input: Omit<OperationInput<typeof statuses.editMentionGate>, "refused">) {
    return this.#kernel.executeDeciding(callerBuild, statuses.editMentionGate, input, "write");
  }

  // The look-up's step before it fetches: checkCredential, and whether a write would be admitted now (refused: null,
  // or the maintenance reason), so a Store that refuses writes is answered before any network work (engineering.md).
  // Advisory: resolveInteraction is admitted and authorized again in its own transaction.
  async checkWritableCredential(callerBuild: string, input: Credential) {
    const { output, refused } = await this.#kernel.executeProbing(callerBuild, checkCredential, input, "write");
    return { auth: output, refused };
  }

  override async alarm(): Promise<void> {
    await this.#kernel.upgrade();
  }
}

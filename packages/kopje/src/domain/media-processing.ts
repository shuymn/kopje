import { selectSql } from "../db/columns";
import { MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { type AudioFacts, isEdge, isFrameRate, type VideoFacts } from "../platform/av-bytes";
import { iso } from "../platform/iso-time";
import { mediaUrl } from "../platform/media-files";
import { type Marker, restoreTime } from "../platform/restore-marker";
import { storedBlurhash, storedMediaDescription, storedMediaMeta } from "../platform/stored-bounds";
import { userMediaDeleteOperation, userReadOperation } from "./auth";
import { instanceOrigin } from "./instance-domain";
import { readState, writeState } from "./kopje-state";
import {
  AV_CANDIDATE_TYPE,
  AV_WRITE_WINDOW_MS,
  chargePosterTransforms,
  chargeUploadJob,
  deleteOwnMedia,
  fenced,
  DETACHED_GRACE_MS,
  describeMedia,
  type MediaChanges,
  type MediaDeleted,
  liveMediaSql,
  thumbnailLinkSql,
  type MonthlyTransforms,
  setUp,
  uploadJobFits,
  ownerUri,
  stillJobsSpent,
  uploadJobsSpent,
  WRITE_WINDOW_MS,
} from "./media";
import { DOOMED_AT, gcAtSet, SWEPT_AT } from "./media-gc";
import { NORMALIZE_PROFILE, probePassed, probeState, type ProbeState, STILL_PROFILE } from "./media-probes";
import { THUMBNAIL_KEEP_MS } from "./media-thumbnails";
import { mediaDeleteOperation, readOperation, writeOperation } from "./operation";
import {
  isPlayable,
  type MediaAttachment,
  type MediaRow,
  presentMedia,
  presentMediaOf,
  processingMedia,
  type ThumbnailFacts,
  thumbnailOverlay,
} from "./status-presenter";
import { MEDIA_COLUMN_MAP } from "./status-rows";

// The Store's side of a video or audio upload: its media_processing row and its media_av_slots capacity. The operations
// are spec/media-upload/MediaUploadStore.tla's S1-S13, each under the precedence K1, K3, K4, then its own rule (K2
// included); K3 and K4 are effects, never answers. docs/media-processor.md has the time allocation and its figures.
// Only durations cross a clock boundary, each counted by the caller from its own reading taken before the call.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const T_DISPATCH = 2 * SECOND;
const T_START = 3 * SECOND;
const INPUT_BYTES_PER_SECOND = 16 * 1024 * 1024;
const T_INPUT_MIN = SECOND;
const T_PROBE = SECOND;
export const T_STILL = SECOND;
const T_PREVIEW = 3 * SECOND;
const T_COMMIT = 13 * SECOND;
const T_FINISH = 4 * SECOND;
export const T_PREVIEW_MIN = T_PREVIEW - 2 * SECOND;

export function transferCut(allocation: Pick<Allocation, "deadline">): number {
  return allocation.deadline - T_FINISH;
}

export function previewCut(allocation: Pick<Allocation, "deadline">, start: number): number {
  return Math.min(start + T_PREVIEW, transferCut(allocation));
}
export const T_REPLY = 2 * SECOND;
export const T_MIN_ENCODE = 5 * SECOND;
export const AV_GRANT_MS = 2 * SECOND;
export const V2_PROCESS_MS = 8 * MINUTE;
export const V1_TIME_MS = 8 * MINUTE;
export const V1_POLL_MS = 2 * SECOND;
export const AV_UPLOAD_LIMIT = 94_371_840;
export const SNIFF_BYTES = 64 * 1024;
export const PART_BYTES = 8 * 1024 * 1024;
export const STAGING_MS = 10 * MINUTE;
export const R2_CALL_MS = 30 * SECOND;
export const STORE_CALL_MS = 30 * SECOND;
export const DISPATCH_MS = 2 * MINUTE;
export const MAX_AV_INFLIGHT = 2;
export const DISPATCH_BATCH = 50;
export const HARD_HOLD_MS = 24 * HOUR;
const INCOMING_SWEEP_MS = HOUR;
export const INCOMING_ORPHAN_AGE_MS = 24 * HOUR;
const INCOMING_PAGE_KEYS = 1000;

// As migration 0121's CHECK lists them.
const PROCESSOR_FAILURES = ["refused", "envelope", "verifier", "unavailable", "timeout"] as const;
export type ProcessorFailure = (typeof PROCESSOR_FAILURES)[number];
export type Failure = ProcessorFailure | "deadline" | "restored";

export type Endpoint = "v1" | "v2";
const STAGES = ["dispatch", "start", "input", "probe", "encode", "still", "preview", "commit"] as const;
export type Stage = (typeof STAGES)[number];

export function inputMs(inputBytes: number): number {
  return Math.max(T_INPUT_MIN, Math.ceil((inputBytes / INPUT_BYTES_PER_SECOND) * SECOND));
}

function fixedOf(stage: Stage, inputBytes: number): number {
  switch (stage) {
    case "dispatch":
      return T_DISPATCH;
    case "start":
      return T_START;
    case "input":
      return inputMs(inputBytes);
    case "probe":
      return T_PROBE;
    case "encode":
      return 0;
    case "still":
      return T_STILL;
    case "preview":
      return T_PREVIEW;
    case "commit":
      return T_COMMIT;
  }
}

export type Allocation = {
  endpoint: Endpoint;
  inputBytes: number;
  deadline: number;
  fixedMs: number;
  // A stage that begins later than planned takes from the encode, never from a later stage (encodeLeft).
  cuts: Record<Stage, number>;
  encodeMs: number;
};

export function allocate(endpoint: Endpoint, from: number, until: number, inputBytes: number): Allocation {
  const deadline = until - (endpoint === "v1" ? T_REPLY : 0);
  let after = 0;
  const cuts = {} as Record<Stage, number>;
  for (const stage of STAGES.toReversed()) {
    cuts[stage] = deadline - after;
    after += fixedOf(stage, inputBytes);
  }
  const fixedMs = after + (endpoint === "v1" ? T_REPLY : 0);
  const allocation = { endpoint, inputBytes, deadline, fixedMs, cuts, encodeMs: 0 };
  return { ...allocation, encodeMs: encodeLeft(allocation, from, "dispatch") };
}

export function encodeLeft(allocation: Omit<Allocation, "encodeMs">, at: number, stage: Stage): number {
  const index = STAGES.indexOf(stage);
  const encode = STAGES.indexOf("encode");
  let before = 0;
  for (const s of STAGES.slice(index, Math.max(index, encode))) {
    before += fixedOf(s, allocation.inputBytes);
  }
  return allocation.cuts.encode - at - before;
}

export function remainingOf(readBefore: number, ms: number, now: number): number {
  return readBefore + ms - now;
}

type Attachment = {
  id: string;
  account_id: string;
  file_token: string | null;
  processed: number;
  url: string;
  type: string;
  created_at: string;
  gc_at: string | null;
  scheduled_status_id: string | null;
};

type RowBase = { staged_at: number; staged_until: number; reply_by: number | null };
type ProcessingRow =
  | (RowBase & {
      state: "staging";
      deadline_at: null;
      input_bytes: null;
      start_id: null;
      started_by: null;
      failure: null;
    })
  | (RowBase & {
      state: "pending";
      deadline_at: number;
      input_bytes: number;
      start_id: null;
      started_by: null;
      failure: null;
    })
  | (RowBase & {
      state: "running";
      deadline_at: number;
      input_bytes: number;
      start_id: string;
      started_by: string;
      failure: null;
    })
  | (RowBase & {
      state: "failed";
      deadline_at: number;
      input_bytes: number;
      start_id: string | null;
      started_by: string | null;
      failure: Failure;
    });

type Slot = {
  phase: "staging" | "processing";
  teardown_id: string | null;
  granted_at: number | null;
};

type UploadRecord = { att: Attachment | null; row: ProcessingRow | null; slot: Slot | null };

function load(db: Db, id: string): UploadRecord {
  const att =
    db.first<Attachment>(
      `SELECT id, account_id, file_token, processed, url, type, created_at, gc_at, scheduled_status_id
		FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id = ?`,
      id,
    ) ?? null;
  const row =
    db.first<ProcessingRow>(
      `SELECT state, staged_at, staged_until, deadline_at, reply_by, start_id, started_by, input_bytes, failure
			FROM media_processing WHERE media_id = ?`,
      id,
    ) ?? null;
  const slot =
    db.first<Slot>("SELECT phase, teardown_id, granted_at FROM media_av_slots WHERE media_id = ?", id) ?? null;
  return { att, row, slot };
}

//   none    no row, or another reservation's
//   res     reserved, unfinished (processed = 0)
//   done    completed (processed = 1 with its URL)
//   doomed  deleted or doomed (gc_at DOOMED_AT), or abandoned (processed = 1 without a URL)
type AttachmentState = "none" | "res" | "done" | "doomed";

function attachmentState(att: Attachment | null, token?: string): AttachmentState {
  if (att === null || att.file_token === null || (token !== undefined && att.file_token !== token)) {
    return "none";
  }
  if (att.gc_at === DOOMED_AT || (att.processed === 1 && att.url === "")) {
    return "doomed";
  }
  return att.processed === 1 ? "done" : "res";
}

function candidate(att: Attachment): boolean {
  return att.type === AV_CANDIDATE_TYPE;
}

function onAvPath(att: Attachment): boolean {
  return att.type === "video" || att.type === "audio";
}

function avReservation(att: Attachment): boolean {
  return candidate(att) || onAvPath(att);
}

// One the image path took (startTransforms set image) is not S4's, S7's, S9's or S10's: they never answer for it.
function avAttachment(att: Attachment | null): Attachment | null {
  return att !== null && avReservation(att) ? att : null;
}

function deleteRow(db: Db, id: string): void {
  db.run("DELETE FROM media_processing WHERE media_id = ?", id);
}

function deleteSlot(db: Db, id: string): void {
  db.run("DELETE FROM media_av_slots WHERE media_id = ?", id);
}

function fail(db: Db, id: string, cause: Failure): void {
  db.run(
    "UPDATE media_processing SET state = 'failed', failure = ?, dispatched_at = NULL WHERE media_id = ?",
    cause,
    id,
  );
}

function doom(db: Db, id: string): void {
  deleteRow(db, id);
  db.run(`UPDATE media_attachments SET ${gcAtSet("DOOMED")} WHERE id = ?1 AND status_id IS NULL`, id);
}

// At most one applies, since K3 leaves no row pending or running for K4.
type Effect = "k3-staging" | "k3-restored" | "k4-doom" | "k4-deadline";

function effectOf(record: UploadRecord, now: number, restoredAt: Marker): Effect | null {
  const { att, row } = record;
  if (row === null || row.state === "failed") {
    return null;
  }
  if (fenced(att, restoredAt)) {
    if (row.state === "staging") {
      return "k3-staging";
    }
    if (row.state === "pending" || row.state === "running") {
      return "k3-restored";
    }
  }
  if ((row.state === "pending" || row.state === "running") && now >= row.deadline_at) {
    return row.reply_by !== null ? "k4-doom" : "k4-deadline";
  }
  return null;
}

function apply(db: Db, id: string, record: UploadRecord, effect: Effect | null): UploadRecord {
  if (effect === null) {
    return record;
  }
  if (effect === "k3-staging") {
    deleteRow(db, id);
    if (record.slot?.phase === "staging") {
      deleteSlot(db, id);
    }
  } else if (effect === "k3-restored") {
    fail(db, id, "restored");
  } else if (effect === "k4-doom") {
    doom(db, id);
  } else {
    fail(db, id, "deadline");
  }
  return load(db, id);
}

function normalize(db: Db, id: string, now: number, restoredAt: Marker): UploadRecord {
  const record = load(db, id);
  return apply(db, id, record, effectOf(record, now, restoredAt));
}

function normalizedState(record: UploadRecord, now: number, restoredAt: Marker): ProcessingRow["state"] | null {
  const effect = effectOf(record, now, restoredAt);
  if (record.row === null || effect === null) {
    return record.row?.state ?? null;
  }
  return effect === "k3-staging" || effect === "k4-doom" ? null : "failed";
}

export type ActivationInput = { binding: boolean; budget: number; build: string };

export function isActive(db: Db, activation: ActivationInput, now: number): boolean {
  return (
    activation.binding &&
    Number.isSafeInteger(activation.budget) &&
    activation.budget > 0 &&
    probePassed(db, NORMALIZE_PROFILE, activation.build, now)
  );
}

function countingSlots(db: Db, now: number): number {
  return (
    db.first<{ n: number }>(
      `SELECT (SELECT count(*) FROM (SELECT 1 FROM media_av_slots INDEXED BY media_av_slots_held
				WHERE granted_at IS NULL AND held_until > ?1 LIMIT ?3))
			+ (SELECT count(*) FROM (SELECT 1 FROM media_av_slots INDEXED BY media_av_slots_granted
				WHERE granted_at IS NOT NULL AND granted_at > ?2 LIMIT ?3)) AS n`,
      now,
      now - HARD_HOLD_MS,
      MAX_AV_INFLIGHT + 1,
    )?.n ?? 0
  );
}

export type AvActivation = {
  active: boolean;
  binding: boolean;
  budget: number;
  spent: number;
  slots: number;
  probe: ProbeState;
  stills: { spent: number; probe: ProbeState };
};

export const avActivation = readOperation.atStoreTime("now")<ActivationInput & { now: number }, AvActivation>(
  (db, { now, ...activation }) => ({
    active: isActive(db, activation, now),
    binding: activation.binding,
    budget: activation.budget,
    spent: uploadJobsSpent(db, now),
    slots: countingSlots(db, now),
    probe: probeState(db, NORMALIZE_PROFILE, now),
    stills: { spent: stillJobsSpent(db, now), probe: probeState(db, STILL_PROFILE, now) },
  }),
);

type Fence = { now: number; restoredAt: Marker };

const ID_BYTES = 64;
const IDENTITY = /^[\x21-\x7e]{1,64}$/;

function checkId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length === 0 || id.length > ID_BYTES) {
    throw new Error("not a media id");
  }
}

function identity(value: unknown): value is string {
  return typeof value === "string" && IDENTITY.test(value);
}

export type AvKind = "video" | "audio";

export type TakeAvSlot =
  | { status: "taken"; stagedAt: number; stagingMs: number }
  | { status: "gone" }
  | { status: "time" }
  | { status: "inactive" }
  | { status: "busy" }
  | { status: "spent" };

// S1, at the sniff. The staged mark: a reservation is staged once at most.
export const takeAvSlot = writeOperation.atStoreTime("now")<
  { id: string; token: string; kind: AvKind; v1Left: number | null; activation: ActivationInput } & Fence,
  TakeAvSlot
>((db, { id, token, kind, v1Left, activation, now, restoredAt }) => {
  checkId(id);
  if (kind !== "video" && kind !== "audio") {
    throw new Error("not a video or audio kind");
  }
  const record = normalize(db, id, now, restoredAt);
  const { att, row } = record;
  if (att === null || attachmentState(att, token) !== "res") {
    return { status: "gone" };
  }
  if (row?.state === "staging") {
    return { status: "taken", stagedAt: row.staged_at, stagingMs: row.staged_until - now };
  }
  if (!candidate(att) || fenced(att, restoredAt)) {
    return { status: "gone" };
  }
  const left = v1Left === null ? null : Number.isSafeInteger(v1Left) ? v1Left : 0;
  if ((left !== null && left <= T_REPLY) || now >= Date.parse(att.created_at) + WRITE_WINDOW_MS) {
    return { status: "time" };
  }
  if (!isActive(db, activation, now)) {
    return { status: "inactive" };
  }
  if (countingSlots(db, now) >= MAX_AV_INFLIGHT) {
    return { status: "busy" };
  }
  if (!uploadJobFits(db, activation.budget, now)) {
    return { status: "spent" };
  }
  const replyBy = left === null ? null : now + left;
  const until = replyBy === null ? now + STAGING_MS : Math.min(now + STAGING_MS, replyBy - T_REPLY);
  db.run(
    "INSERT INTO media_processing (media_id, state, staged_at, staged_until, reply_by) VALUES (?, 'staging', ?, ?, ?)",
    id,
    now,
    until,
    replyBy,
  );
  db.run("INSERT INTO media_av_slots (media_id, phase, held_until) VALUES (?, 'staging', ?)", id, until);
  db.run("UPDATE media_attachments SET type = ? WHERE id = ?", kind, id);
  return { status: "taken", stagedAt: now, stagingMs: until - now };
});

// S2, every staging exit of the route.
export const releaseStaging = writeOperation.atStoreTime("now")<
  { id: string; token: string; stagedAt: number } & Fence,
  { status: "released" } | { status: "not_staging" }
>((db, { id, token, stagedAt, now, restoredAt }) => {
  checkId(id);
  const { att, row } = normalize(db, id, now, restoredAt);
  if (attachmentState(att, token) !== "none" && row?.state === "staging" && row.staged_at === stagedAt) {
    deleteRow(db, id);
    deleteSlot(db, id);
    return { status: "released" };
  }
  return { status: "not_staging" };
});

export type QueueRefusal = "restored" | "staging_deadline" | "inactive" | "spent" | "time" | "thumbnail";

export type QueueNormalize =
  | { status: "queued"; teardownId: string; thumbnail: ThumbnailFacts | null }
  | { status: "settled"; outcome: "running" | "completed" | { failed: Failure }; thumbnail: ThumbnailFacts | null }
  | { status: "refused_cleanup_yours"; reason: QueueRefusal }
  | { status: "gone" };

export type UploadText = { description: string; focus: { x: number; y: number } | undefined };

// S3, before any 2xx. The thumbnail is linked in the same transaction, so a committed S3 has it whatever becomes of
// the reply.
export const queueNormalize = writeOperation.atStoreTime("now")<
  {
    id: string;
    token: string;
    stagedAt: number;
    bytes: number;
    text: UploadText;
    activation: ActivationInput;
    thumbnail?: { id: string; token: string } | undefined;
  } & Fence,
  QueueNormalize
>((db, { id, token, stagedAt, bytes, text, activation, thumbnail, now, restoredAt }) => {
  checkId(id);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > AV_UPLOAD_LIMIT) {
    throw new Error("input bytes out of bounds");
  }
  const before = load(db, id);
  const mine = attachmentState(before.att, token) !== "none";
  const restoredStaging =
    mine && before.row?.state === "staging" && before.row.staged_at === stagedAt && fenced(before.att, restoredAt);
  const { att, row, slot } = apply(db, id, before, effectOf(before, now, restoredAt));
  if (restoredStaging) {
    return { status: "refused_cleanup_yours", reason: "restored" };
  }
  if (!mine || att === null) {
    return { status: "gone" };
  }
  if (row?.state === "staging" && row.staged_at === stagedAt) {
    const refused = (reason: QueueRefusal): QueueNormalize => {
      deleteRow(db, id);
      deleteSlot(db, id);
      return { status: "refused_cleanup_yours", reason };
    };
    if (now >= row.staged_until) {
      return refused("staging_deadline");
    }
    if (!isActive(db, activation, now)) {
      return refused("inactive");
    }
    if (!uploadJobFits(db, activation.budget, now)) {
      return refused("spent");
    }
    const endpoint: Endpoint = row.reply_by !== null ? "v1" : "v2";
    // The spec's QueueDeadline.
    const cap = Date.parse(att.created_at) + AV_WRITE_WINDOW_MS;
    const until = Math.min(row.reply_by ?? now + V2_PROCESS_MS, cap + (endpoint === "v1" ? T_REPLY : 0));
    const allocation = allocate(endpoint, now, until, bytes);
    if (allocation.encodeMs < T_MIN_ENCODE) {
      return refused("time");
    }
    if (thumbnail !== undefined && !linkThumbnail(db, id, thumbnail, now)) {
      return refused("thumbnail");
    }
    chargeUploadJob(db, activation.budget, now);
    db.run(
      `UPDATE media_processing SET state = 'pending', queued_at = ?, dispatched_at = ?, deadline_at = ?, input_bytes = ?
			WHERE media_id = ?`,
      now,
      now,
      allocation.deadline,
      bytes,
      id,
    );
    const teardownId = crypto.randomUUID();
    db.run(
      `INSERT OR REPLACE INTO media_av_slots (media_id, phase, held_until, teardown_id, granted_at)
			VALUES (?, 'processing', ?, ?, NULL)`,
      id,
      allocation.deadline,
      teardownId,
    );
    db.run(
      "UPDATE media_attachments SET description = ?, focus_x = ?, focus_y = ?, focus_given = ? WHERE id = ?",
      storedMediaDescription(text.description),
      text.focus?.x ?? 0,
      text.focus?.y ?? 0,
      text.focus === undefined ? 0 : 1,
      id,
    );
    return { status: "queued", teardownId, thumbnail: thumbnailOf(db, id) };
  }
  if (row?.state === "pending") {
    return slot?.teardown_id
      ? { status: "queued", teardownId: slot.teardown_id, thumbnail: thumbnailOf(db, id) }
      : { status: "gone" };
  }
  if (row?.state === "running") {
    return { status: "settled", outcome: "running", thumbnail: thumbnailOf(db, id) };
  }
  if (row?.state === "failed") {
    return { status: "settled", outcome: { failed: row.failure }, thumbnail: thumbnailOf(db, id) };
  }
  if (row === null && attachmentState(att, token) === "done" && onAvPath(att)) {
    return { status: "settled", outcome: "completed", thumbnail: thumbnailOf(db, id) };
  }
  return { status: "gone" };
});

function linkThumbnail(db: Db, parent: string, child: { id: string; token: string }, now: number): boolean {
  if (typeof child.id !== "string" || typeof child.token !== "string") {
    throw new Error("not a thumbnail");
  }
  const linkable = db.first(
    `SELECT 1 AS linkable FROM media_attachments c INDEXED BY ${MEDIA_ID_INDEX}
			CROSS JOIN media_attachments p INDEXED BY ${MEDIA_ID_INDEX} ON p.id = ?1
			WHERE c.id = ?2 AND c.file_token = ?3 AND ${thumbnailLinkSql("c", "p", "?4")}`,
    parent,
    child.id,
    child.token,
    iso(now),
  );
  if (linkable === undefined) {
    return false;
  }
  retireThumbnail(db, parent, now);
  db.run(`UPDATE media_attachments SET thumbnail_of = ?1, ${gcAtSet("NULL")} WHERE id = ?2`, parent, child.id);
  return true;
}

function retireThumbnail(db: Db, parent: string, now: number): void {
  db.run(
    `UPDATE media_attachments INDEXED BY media_attachments_thumbnail SET ${gcAtSet("?1")}, url = ''
			WHERE thumbnail_of = ?2 AND gc_at IS NULL`,
    iso(now + THUMBNAIL_KEEP_MS),
    parent,
  );
}

function thumbnailOf(db: Db, id: string): ThumbnailFacts | null {
  const row = db.first<Parameters<typeof thumbnailOverlay>[0]>(
    `SELECT m.type, m.url, ${MEDIA_COLUMN_MAP.thumbnail_preview} AS thumbnail_preview,
				${MEDIA_COLUMN_MAP.thumbnail_meta} AS thumbnail_meta, ${MEDIA_COLUMN_MAP.thumbnail_blurhash} AS thumbnail_blurhash
			FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} WHERE m.id = ?`,
    id,
  );
  return row === undefined ? null : thumbnailOverlay(row);
}

export type StartNormalize =
  | { status: "started"; startId: string; msLeft: number; inputBytes: number; endpoint: Endpoint }
  | { status: "settled"; state: "running" | "completed" | { failed: Failure } }
  | { status: "gone" };

// S4, the start rule. The start is the slot's grant, stored whatever becomes of the reply.
export const startNormalize = writeOperation.atStoreTime("now")<
  { id: string; token: string; invocation: string } & Fence,
  StartNormalize
>((db, { id, token, invocation, now, restoredAt }) => {
  checkId(id);
  if (!identity(invocation)) {
    throw new Error("not an invocation id");
  }
  const { att: loaded, row, slot } = normalize(db, id, now, restoredAt);
  const att = avAttachment(loaded);
  const mine = attachmentState(att, token) !== "none";
  if (mine && row?.state === "pending") {
    const endpoint: Endpoint = row.reply_by !== null ? "v1" : "v2";
    const allocation = allocate(endpoint, now, row.deadline_at + (endpoint === "v1" ? T_REPLY : 0), row.input_bytes);
    if (encodeLeft(allocation, now, "start") < T_MIN_ENCODE) {
      fail(db, id, "timeout");
      return { status: "settled", state: { failed: "timeout" } };
    }
    const startId = crypto.randomUUID();
    db.run(
      "UPDATE media_processing SET state = 'running', start_id = ?, started_by = ?, dispatched_at = NULL WHERE media_id = ?",
      startId,
      invocation,
      id,
    );
    if (slot?.phase === "processing" && slot.granted_at === null) {
      db.run("UPDATE media_av_slots SET granted_at = ? WHERE media_id = ?", now, id);
    }
    return { status: "started", startId, msLeft: row.deadline_at - now, inputBytes: row.input_bytes, endpoint };
  }
  if (mine && row?.state === "running" && row.started_by === invocation) {
    return {
      status: "started",
      startId: row.start_id,
      msLeft: row.deadline_at - now,
      inputBytes: row.input_bytes,
      endpoint: row.reply_by !== null ? "v1" : "v2",
    };
  }
  return settledOf(att, row, token);
});

function settledOf(att: Attachment | null, row: ProcessingRow | null, token: string): StartNormalize {
  if (attachmentState(att, token) === "none") {
    return { status: "gone" };
  }
  if (row?.state === "running") {
    return { status: "settled", state: "running" };
  }
  if (row?.state === "failed") {
    return { status: "settled", state: { failed: row.failure } };
  }
  if (row === null && attachmentState(att, token) === "done") {
    return { status: "settled", state: "completed" };
  }
  return { status: "gone" };
}

export type AvWrite = "original" | "full" | "small";

// S5, before each final write: one write a grant.
export const confirmAvWrite = writeOperation.atStoreTime("now")<
  { id: string; startId: string; write: AvWrite } & Fence,
  { status: "grant"; ms: number } | { status: "refused" }
>((db, { id, startId, write, now, restoredAt }) => {
  checkId(id);
  if (write !== "original" && write !== "full" && write !== "small") {
    throw new Error("not a write");
  }
  // An upload the sweep selected (SWEPT_AT) is not running: under a Store clock that never goes back, K4 has ended it.
  const { att, row } = normalize(db, id, now, restoredAt);
  if (row?.state === "running" && row.start_id === startId && att?.gc_at !== SWEPT_AT) {
    return { status: "grant", ms: Math.min(AV_GRANT_MS, row.deadline_at - now) };
  }
  return { status: "refused" };
});

// Not a step of the specification: a budget read and write under the start.
export const chargeAvPoster = writeOperation.atStoreTime("now")<
  { id: string; startId: string; monthlyTransforms: MonthlyTransforms } & Fence,
  { status: "charged" | "spent" | "refused" }
>((db, { id, startId, monthlyTransforms, now, restoredAt }) => {
  checkId(id);
  const { att, row } = normalize(db, id, now, restoredAt);
  if (row?.state !== "running" || row.start_id !== startId || att === null) {
    return { status: "refused" };
  }
  return { status: chargePosterTransforms(db, att.account_id, monthlyTransforms, now) ? "charged" : "spent" };
});

export type AvFacts = (
  | ({ contentType: "video/mp4" } & Pick<
      VideoFacts,
      "kind" | "width" | "height" | "frameRate" | "duration" | "bitrate" | "bytes"
    >)
  | ({ contentType: "audio/mpeg" } & Pick<AudioFacts, "kind" | "duration" | "bitrate" | "bytes">)
) & { preview: { width: number; height: number; blurhash: string | null } | null };

function avMeta(facts: AvFacts): string | null {
  const { kind, contentType, bytes, duration, bitrate, preview } = facts;
  const typed = (kind === "video" && contentType === "video/mp4") || (kind === "audio" && contentType === "audio/mpeg");
  if (
    !typed ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !Number.isSafeInteger(bitrate) ||
    bitrate < 0
  ) {
    throw new Error("not verified facts");
  }
  if (facts.kind === "audio") {
    if (preview !== null) {
      throw new Error("an audio upload has no preview");
    }
    return storedMediaMeta(JSON.stringify({ original: { duration, bitrate } }));
  }
  const { width, height, frameRate } = facts;
  if (!isEdge(width) || !isEdge(height) || !isFrameRate(frameRate)) {
    throw new Error("not verified video facts");
  }
  if (preview !== null && (!isEdge(preview.width) || !isEdge(preview.height))) {
    throw new Error("not a preview's geometry");
  }
  const original = { width, height, frame_rate: frameRate, duration, bitrate };
  return storedMediaMeta(
    JSON.stringify(
      preview === null ? { original } : { original, small: { width: preview.width, height: preview.height } },
    ),
  );
}

// S6. It never revives a doomed row (a doomed upload has no processing row), and refuses one the sweep selected.
export const completeAvUpload = writeOperation.atStoreTime("now")<
  { id: string; token: string; startId: string; facts: AvFacts } & Fence,
  { status: "done" } | { status: "refused" }
>((db, { id, token, startId, facts, now, restoredAt }) => {
  checkId(id);
  const meta = avMeta(facts);
  const { att, row } = normalize(db, id, now, restoredAt);
  const mine = attachmentState(att, token);
  if (mine === "res" && row?.state === "running" && row.start_id === startId && att?.gc_at !== SWEPT_AT) {
    const uri = ownerUri(db, id);
    if (uri === undefined) {
      return { status: "refused" };
    }
    const origin = new URL(uri).origin;
    db.run(
      `UPDATE media_attachments SET type = ?1, content_type = ?2, url = ?3, preview_url = ?4, meta = ?5, blurhash = ?6,
				processed = 1, ${gcAtSet("?7")}
			WHERE id = ?8 AND processed = 0 AND gc_at IS NOT ?9`,
      facts.kind,
      facts.contentType,
      mediaUrl(origin, token, "full", facts.contentType),
      facts.preview === null ? null : mediaUrl(origin, token, "small", "image/webp"),
      meta,
      facts.preview === null ? null : storedBlurhash(facts.preview.blurhash),
      iso(now + DETACHED_GRACE_MS),
      id,
      DOOMED_AT,
    );
    deleteRow(db, id);
    return { status: "done" };
  }
  return mine === "done" && row === null && att !== null && onAvPath(att) ? { status: "done" } : { status: "refused" };
});

// S7.
export const failNormalize = writeOperation.atStoreTime("now")<
  { id: string; startId: string; cause: ProcessorFailure } & Fence,
  { status: "recorded"; cause: Failure } | { status: "settled"; state: "completed" } | { status: "gone" }
>((db, { id, startId, cause, now, restoredAt }) => {
  checkId(id);
  if (!PROCESSOR_FAILURES.includes(cause)) {
    throw new Error("not a processor failure");
  }
  const { att, row } = normalize(db, id, now, restoredAt);
  if (row?.state === "running" && row.start_id === startId) {
    fail(db, id, cause);
    return { status: "recorded", cause };
  }
  if (row?.state === "failed") {
    return { status: "recorded", cause: row.failure };
  }
  if (row === null && attachmentState(avAttachment(att)) === "done") {
    return { status: "settled", state: "completed" };
  }
  return { status: "gone" };
});

// S8: the processor calls it only once its container is confirmed stopped.
export const releaseAvSlot = writeOperation.atStoreTime("now")<
  { id: string; teardownId: string } & Fence,
  { status: "released" } | { status: "held" }
>((db, { id, teardownId, now, restoredAt }) => {
  checkId(id);
  const { row, slot } = normalize(db, id, now, restoredAt);
  if (slot?.phase !== "processing" || slot.teardown_id === null || slot.teardown_id !== teardownId) {
    return { status: "released" };
  }
  if (row?.state === "pending") {
    return { status: "held" };
  }
  deleteSlot(db, id);
  return { status: "released" };
});

// S9, the v1 route's poll: a read.
export const v1Outcome = readOperation.atStoreTime("now")<
  { id: string; token: string } & Fence,
  { status: "done" | "processing" | "ended" }
>((db, { id, token, now, restoredAt }) => {
  checkId(id);
  const record = load(db, id);
  const kind = attachmentState(avAttachment(record.att), token);
  if (kind === "done") {
    return { status: "done" };
  }
  const before = record.row;
  if (
    kind === "none" ||
    before === null ||
    before.state === "failed" ||
    (before.state !== "staging" && now >= before.deadline_at)
  ) {
    return { status: "ended" };
  }
  const state = normalizedState(record, now, restoredAt);
  return state === "staging" || state === "pending" || state === "running"
    ? { status: "processing" }
    : { status: "ended" };
});

export type V1Final = { status: 200; media: MediaAttachment } | { status: 422 | 500 | 503 } | { status: "maintenance" };

function httpOf(cause: Failure): 422 | 500 | 503 {
  if (cause === "refused" || cause === "envelope") {
    return 422;
  }
  return cause === "verifier" || cause === "unavailable" || cause === "timeout" ? 500 : 503;
}

function presentRow(db: Db, row: MediaRow): MediaAttachment {
  return presentMedia(row, isPlayable(row.type) ? instanceOrigin(db) : null);
}

function liveDone(db: Db, att: Attachment | null, token: string, now: number): MediaAttachment | null {
  if (att === null || attachmentState(att, token) !== "done" || (att.gc_at !== null && att.gc_at <= iso(now))) {
    return null;
  }
  const row = db.first<MediaRow>(
    `SELECT ${selectSql(MEDIA_COLUMN_MAP)} FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} WHERE m.id = ?`,
    att.id,
  );
  return row === undefined ? null : presentRow(db, row);
}

// S10, the v1 decision, made at the route's own cut or once S9 shows an outcome.
export const v1Final = writeOperation.atStoreTime("now")<{ id: string; token: string } & Fence, V1Final>((
  db,
  { id, token, now, restoredAt },
) => {
  checkId(id);
  const record = load(db, id);
  if (
    attachmentState(avAttachment(record.att), token) === "res" &&
    (record.row?.state === "pending" || record.row?.state === "running")
  ) {
    doom(db, id);
    return { status: 503 };
  }
  const { att: loaded, row } = apply(db, id, record, effectOf(record, now, restoredAt));
  const att = avAttachment(loaded);
  const media = liveDone(db, att, token, now);
  if (media !== null) {
    return { status: 200, media };
  }
  const kind = attachmentState(att, token);
  if (kind === "done") {
    return { status: 503 };
  }
  if (kind === "res" && row?.state === "failed" && httpOf(row.failure) !== 503) {
    return { status: httpOf(row.failure) };
  }
  if (kind === "res") {
    doom(db, id);
  }
  return { status: 503 };
});

// S10 while the Store refuses writes: a read, which dooms nothing (K4 does at the deadline once maintenance ends).
export const v1FinalRead = readOperation.atStoreTime("now")<
  { id: string; token: string; now: number },
  { status: 200; media: MediaAttachment } | { status: "maintenance" }
>((db, { id, token, now }) => {
  checkId(id);
  const { att } = load(db, id);
  const media = liveDone(db, avAttachment(att), token, now);
  return media === null ? { status: "maintenance" } : { status: 200, media };
});

// S11, the owner's DELETE (the spec's S11 after Norm). Ownership is read first, so another account's record is never
// normalized.
export const deleteAvUpload = userMediaDeleteOperation.atStoreTime("now")<
  { id: string; now: number; restoredAt: Marker },
  MediaDeleted
>((db, { id, now, restoredAt }, { accountId }) => {
  checkId(id);
  return deleteUpload(db, accountId, id, now, restoredAt);
});

function deleteUpload(db: Db, accountId: string, id: string, now: number, restoredAt: Marker): MediaDeleted {
  const own = ownerFacts(db, accountId, id, now);
  if (own === undefined) {
    return "not_found";
  }
  const reservation =
    own.own === 0 && own.used === 0 && (own.type === AV_CANDIDATE_TYPE || own.type === "video" || own.type === "audio");
  if (own.processing === null && !reservation) {
    return deleteOwnMedia(db, accountId, id, now, own);
  }
  const record = load(db, id);
  const doomable = (att: Attachment | null): att is Attachment =>
    att !== null && attachmentState(att) === "res" && att.scheduled_status_id === null && avReservation(att);
  const before = record.row;
  if (
    doomable(record.att) &&
    (before?.state === "pending" || before?.state === "running") &&
    (before.reply_by === null || now < before.deadline_at)
  ) {
    doom(db, id);
    return "deleted";
  }
  const { att, row } = apply(db, id, record, effectOf(record, now, restoredAt));
  if (row?.state === "staging") {
    return "not_found";
  }
  if (doomable(att)) {
    doom(db, id);
    return "deleted";
  }
  return deleteOwnMedia(db, accountId, id, now);
}

type OwnerLookup = { processing: ProcessingRow["state"] | null; own: number };
type OwnerFacts = OwnerLookup & { type: string; used: number; kept: number };
type OwnerRow = MediaRow & OwnerLookup;

const OWNER_SQL = {
  state: `(SELECT p.state FROM media_processing p WHERE p.media_id = m.id) AS processing,
				m.status_id IS NULL AND ${liveMediaSql("m", "?3")} AS own`,
  from: `FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} WHERE m.id = ?1 AND m.account_id = ?2`,
};

function ownerRow(db: Db, accountId: string, id: string, now: number): OwnerRow | undefined {
  return db.first<OwnerRow>(
    `SELECT ${selectSql(MEDIA_COLUMN_MAP)}, ${OWNER_SQL.state} ${OWNER_SQL.from}`,
    id,
    accountId,
    iso(now),
  );
}

function ownerFacts(db: Db, accountId: string, id: string, now: number): OwnerFacts | undefined {
  return db.first<OwnerFacts>(
    `SELECT m.type AS type, ${OWNER_SQL.state},
				m.status_id IS NOT NULL OR m.scheduled_status_id IS NOT NULL AS used, m.gc_at IS NULL AS kept
			${OWNER_SQL.from}`,
    id,
    accountId,
    iso(now),
  );
}

// Mastodon's MediaController: `processing` answers 206, masked (status-presenter.ts processingMedia).
export type OwnerMedia =
  | { status: "ok"; media: MediaAttachment }
  | { status: "processing"; media: MediaAttachment }
  | { status: "failed" }
  | { status: "not_found" };

type OwnerState = "finished" | "processing" | "failed" | "not_found";

function ownerState(db: Db, own: OwnerRow | undefined, now: number, restoredAt: Marker): OwnerState {
  if (own === undefined || own.processing === "staging") {
    return "not_found";
  }
  if (own.processing === null) {
    return own.own === 1 ? "finished" : "not_found";
  }
  const record = load(db, own.id);
  const before = record.row;
  if (
    attachmentState(record.att) === "res" &&
    (before?.state === "pending" || before?.state === "running") &&
    before.reply_by === null &&
    now >= before.deadline_at
  ) {
    return "failed";
  }
  const state = normalizedState(record, now, restoredAt);
  if (state === null || attachmentState(record.att) !== "res") {
    return "not_found";
  }
  return state === "failed" ? "failed" : "processing";
}

function shownOwn(db: Db, own: OwnerRow | undefined, state: "processing" | "finished"): OwnerMedia {
  if (own === undefined || (state === "finished" && own.own !== 1)) {
    return { status: "not_found" };
  }
  const shown = presentMediaOf(own, isPlayable(own.type) ? instanceOrigin(db) : null);
  return state === "processing"
    ? { status: "processing", media: processingMedia(shown.media, shown) }
    : { status: "ok", media: shown.media };
}

export const ownerMedia = userReadOperation.atStoreTime("now")<
  { id: string; now: number; restoredAt: Marker },
  OwnerMedia
>((db, { id, now, restoredAt }, { accountId }) => {
  const own = ownerRow(db, accountId, id, now);
  const state = ownerState(db, own, now, restoredAt);
  return state === "processing" || state === "finished" ? shownOwn(db, own, state) : { status: state };
});

// `blank`: Mastodon's "Thumbnail must be blank" for an upload that is not video or audio.
export type UpdatedMedia = OwnerMedia | { status: "blank" } | { status: "gone" };

// A thumbnail's retirement leaves served files for the sweep to delete, so this is a media-delete operation (MEDIA-2).
export const updateOwnerMedia = userMediaDeleteOperation.atStoreTime("now")<
  {
    id: string;
    changes: MediaChanges;
    thumbnail?: { id: string; token: string } | null | undefined;
    now: number;
    restoredAt: Marker;
  },
  UpdatedMedia
>((db, { id, changes, thumbnail, now, restoredAt }, { accountId }) => {
  const own = ownerRow(db, accountId, id, now);
  const state = ownerState(db, own, now, restoredAt);
  if (state !== "processing" && state !== "finished") {
    return { status: state };
  }
  const playable = own?.type === "video" || own?.type === "audio";
  if (thumbnail !== undefined && thumbnail !== null) {
    if (!playable) {
      return { status: "blank" };
    }
    // W-T5: a description or focus written since the link committed stays.
    if (currentThumbnail(db, id, thumbnail)) {
      return shownOwn(db, own, state);
    }
    if (!linkThumbnail(db, id, thumbnail, now)) {
      return { status: "gone" };
    }
  } else if (thumbnail === null && playable) {
    retireThumbnail(db, id, now);
  }
  describeMedia(db, id, changes);
  return shownOwn(db, ownerRow(db, accountId, id, now), state);
});

function currentThumbnail(db: Db, parent: string, child: { id: string; token: string }): boolean {
  return (
    db.first(
      `SELECT 1 AS current FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX}
			WHERE id = ? AND file_token = ? AND thumbnail_of = ? AND gc_at IS NULL`,
      child.id,
      child.token,
      parent,
    ) !== undefined
  );
}

export type MediaTarget = { status: "not_found" } | { status: "found"; type: string; failed: boolean };

export const mediaUpdateTarget = userReadOperation.atStoreTime("now")<
  { id: string; now: number; restoredAt: Marker },
  MediaTarget
>((db, { id, now, restoredAt }, { accountId }) => {
  const own = ownerRow(db, accountId, id, now);
  const state = ownerState(db, own, now, restoredAt);
  return own === undefined || state === "not_found"
    ? { status: "not_found" }
    : { status: "found", type: own.type, failed: state === "failed" };
});

export const deleteOwnerMedia = userMediaDeleteOperation.atStoreTime("now")<
  { id: string; now: number; restoredAt: Marker },
  MediaDeleted
>((db, { id, now, restoredAt }, { accountId }) => deleteUpload(db, accountId, id, now, restoredAt));

type DispatchRun = { id: string; token: string; teardownId: string };

export type DispatchRound = {
  runs: DispatchRun[];
  counts: { restored: number; deadline: number; abandoned: number; slots: number };
  more: boolean;
};

// S12 with S13, the cron's round. A pending row is dispatched again only after K3 and K4 on it, so a row their seeks
// did not reach is failed rather than dispatched.
export const mediaDispatchRound = writeOperation.atStoreTime("now")<Fence, DispatchRound>((db, { now, restoredAt }) => {
  const counts = { restored: 0, deadline: 0, abandoned: 0, slots: 0 };
  let more = false;
  const seek = <T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): T[] => {
    const rows = db.all<T>(query, ...params, DISPATCH_BATCH);
    more ||= rows.length >= DISPATCH_BATCH;
    return rows;
  };
  const guarded = (id: string): UploadRecord => {
    const record = load(db, id);
    const effect = effectOf(record, now, restoredAt);
    if (effect === "k3-staging" || effect === "k3-restored") {
      counts.restored++;
    } else if (effect !== null) {
      counts.deadline++;
    }
    return apply(db, id, record, effect);
  };
  const restored = restoreTime(restoredAt);
  if (restored !== null) {
    for (const { id } of seek<{ id: string }>(
      `SELECT media_id AS id FROM media_processing INDEXED BY media_processing_restore
			WHERE state <> 'failed' AND staged_at <= ? ORDER BY staged_at LIMIT ?`,
      restored,
    )) {
      guarded(id);
    }
  }
  for (const { id } of seek<{ id: string }>(
    `SELECT media_id AS id FROM media_processing INDEXED BY media_processing_deadline
		WHERE state IN ('pending', 'running') AND deadline_at <= ? ORDER BY deadline_at LIMIT ?`,
    now,
  )) {
    guarded(id);
  }
  for (const { id } of seek<{ id: string }>(
    `SELECT media_id AS id FROM media_processing INDEXED BY media_processing_staging
		WHERE state = 'staging' AND staged_until <= ? ORDER BY staged_until LIMIT ?`,
    now,
  )) {
    const { row } = guarded(id);
    if (row?.state === "staging") {
      deleteRow(db, id);
      deleteSlot(db, id);
      counts.abandoned++;
    }
  }
  const expired = [
    ...seek<{ id: string }>(
      `SELECT media_id AS id FROM media_av_slots INDEXED BY media_av_slots_held
			WHERE granted_at IS NULL AND held_until <= ? ORDER BY held_until LIMIT ?`,
      now,
    ),
    ...seek<{ id: string }>(
      `SELECT media_id AS id FROM media_av_slots INDEXED BY media_av_slots_granted
			WHERE granted_at IS NOT NULL AND granted_at <= ? ORDER BY granted_at LIMIT ?`,
      now - HARD_HOLD_MS,
    ),
  ];
  for (const { id } of expired) {
    deleteSlot(db, id);
    counts.slots++;
  }
  const runs: DispatchRun[] = [];
  for (const due of seek<{ id: string }>(
    `SELECT media_id AS id FROM media_processing INDEXED BY media_processing_dispatch
		WHERE state = 'pending' AND dispatched_at <= ? ORDER BY dispatched_at LIMIT ?`,
    now - DISPATCH_MS,
  )) {
    const { att, row, slot } = guarded(due.id);
    if (row?.state !== "pending" || att?.file_token == null || slot?.teardown_id == null) {
      continue;
    }
    db.run("UPDATE media_processing SET dispatched_at = ? WHERE media_id = ?", now, due.id);
    runs.push({ id: due.id, token: att.file_token, teardownId: slot.teardown_id });
  }
  return { runs, counts, more };
});

// The incoming/ orphan pass, as maintainRemoteMedia's orphan sweep with its checkpoint fenced by a claim. A restore
// between classification and incomingSwept can bring back a row holding a key the page classified (W4): K3 fences it.
const INCOMING_SWEEP = "media_incoming_sweep";
const INCOMING_CURSOR_BYTES = 1024;

type SweepState = { at: number; cursor: string; claim: number | null };

function sweepState(db: Db): SweepState {
  let value: unknown = null;
  try {
    value = readState<unknown>(db, INCOMING_SWEEP);
  } catch {
    value = null;
  }
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return {
    at: Number.isSafeInteger(v.at) ? (v.at as number) : 0,
    cursor: typeof v.cursor === "string" && v.cursor.length <= INCOMING_CURSOR_BYTES ? v.cursor : "",
    claim: Number.isSafeInteger(v.claim) ? (v.claim as number) : null,
  };
}

function claimLive(sweep: SweepState, claim: number, restoredAt: Marker): boolean {
  if (sweep.claim === null || sweep.claim !== claim) {
    return false;
  }
  const at = restoreTime(restoredAt);
  return at === null || claim > at;
}

export const incomingSweepClaim = mediaDeleteOperation.atStoreTime("now")<
  { now: number },
  { status: "claimed"; claim: number; cursor: string } | { status: "not_due" }
>((db, { now }) => {
  const sweep = sweepState(db);
  if (!setUp(db) || (sweep.at > 0 && now - sweep.at < INCOMING_SWEEP_MS)) {
    return { status: "not_due" };
  }
  writeState(db, INCOMING_SWEEP, { at: now, cursor: sweep.cursor, claim: now });
  return { status: "claimed", claim: now, cursor: sweep.cursor };
});

const INCOMING_ID = /^incoming\/(\d{18})$/;
const INCOMING_PROBE = /^incoming\/probe-[0-9a-f]{32}$/;

export const incomingClassify = mediaDeleteOperation.atStoreTime("now")<
  { claim: number; keys: readonly { key: string; uploaded: number }[] } & Fence,
  { status: "ok"; orphans: string[] } | { status: "stale" }
>((db, { claim, keys, now, restoredAt }) => {
  if (!setUp(db) || !claimLive(sweepState(db), claim, restoredAt)) {
    return { status: "stale" };
  }
  const orphans: string[] = [];
  const page: readonly unknown[] = Array.isArray(keys) ? keys : [];
  for (const item of page.slice(0, INCOMING_PAGE_KEYS)) {
    const entry = (typeof item === "object" && item !== null ? item : {}) as { key?: unknown; uploaded?: unknown };
    const key = typeof entry.key === "string" ? entry.key : "";
    const uploaded = Number.isSafeInteger(entry.uploaded) ? (entry.uploaded as number) : null;
    if (uploaded === null || uploaded >= now - INCOMING_ORPHAN_AGE_MS) {
      continue;
    }
    const id = INCOMING_ID.exec(key)?.[1];
    if (id !== undefined) {
      if (
        db.first(`SELECT 1 AS held FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id = ?`, id) === undefined
      ) {
        orphans.push(key);
      }
    } else if (INCOMING_PROBE.test(key)) {
      orphans.push(key);
    }
  }
  return { status: "ok", orphans };
});

export const incomingSwept = mediaDeleteOperation<
  { claim: number; cursor: string | null; restoredAt: Marker },
  { status: "swept" } | { status: "stale" }
>((db, { claim, cursor, restoredAt }) => {
  const sweep = sweepState(db);
  if (!setUp(db) || !claimLive(sweep, claim, restoredAt)) {
    return { status: "stale" };
  }
  const next = typeof cursor === "string" && cursor.length <= INCOMING_CURSOR_BYTES ? cursor : "";
  writeState(db, INCOMING_SWEEP, { at: sweep.at, cursor: next, claim: null });
  return { status: "swept" };
});

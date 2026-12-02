import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import type { ImageRole } from "../platform/images";
import { iso } from "../platform/iso-time";
import { mediaUrl } from "../platform/media-files";
import { type Marker, restoreTime } from "../platform/restore-marker";
import {
  staticUrlPastBoundSql,
  storedBlurhash,
  storedMediaDescription,
  storedMediaMeta,
} from "../platform/stored-bounds";
import { type CredentialAccount, credentialAccount, presentFor, type PresentInput } from "./accounts";
import { actorSnapshot, recordActorUpdate } from "./actor-update";
import { userMediaDeleteOperation, userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { setState, state } from "./kopje-state";
import { BACKUP_HOLD_SQL, claimSql, DOOMED_AT, gcAtSet, SWEPT_AT } from "./media-gc";
import { NORMALIZE_PROFILE, probePassed } from "./media-probes";
import { BACKUP_HOLD_RECHECK_MS, thumbnailChildSql } from "./media-thumbnails";
import { mediaDeleteOperation } from "./operation";
import { type MediaAttachment, type MediaRow, presentMedia } from "./status-presenter";
import { MEDIA_COLUMN_MAP } from "./status-rows";

// Local media attachments. An upload takes four Store calls, because re-encoding and R2 are external I/O the
// Store does not do:
//   1. reserveMedia: authorizes, counts the attempt, checks the Images budgets, and creates the row (processed = 0)
//      with its id and file token, so the R2 keys exist in the Store before anything is written to R2;
//   2. startTransforms, right before Images is called: revalidates the reservation with fresh time and charges the
//      transformations to the budgets of the month they run in;
//   3. the Worker re-encodes the image and writes the original and the served files to R2;
//   4. completeMedia records type, URLs, dimensions and the preview's blurhash; abandonMedia marks a failed upload for
//      deletion.
//
// The uploading request has a deadline, WRITE_WINDOW_MS after the reservation. startTransforms and completeMedia refuse
// after it, each judging the time the Worker took right before the call, in the transaction that would change the row;
// the Worker starts no R2 write after it either. What this does not guarantee: a write started before the deadline may
// still land after the sweep deleted the reservation (an HTTP Worker has no fixed wall-time limit). So the sweep leaves
// a tombstone (media_orphans) for every upload that never completed, and reconciliation deletes its keys again once the
// tombstone falls due, ORPHAN_GRACE_MS after the deadline. A write that lands later still is an orphan until an
// operator removes it. Reconciliation deletes only recorded tombstones, never an object because no row names it: an
// empty, reset, importing or restored Store must not delete the media it does not (yet) know.
//
// processed = 0 means the uploading request may still be at work; completion and abandonment both set it to 1.
// Completion is idempotent, so a request whose completion answer was lost can ask again, and abandonment never dooms a
// completed upload.
//
// Lifecycle: an unattached upload carries gc_at. It is attachable only while gc_at is in the future. Media an edit
// drops stays attached, no longer shown (shown 0), as long as the status: its earlier versions still show it, and
// only a later edit of the same status may show it again. Deleting the status detaches all of its media with a new
// grace period, so a redraft can attach it again; delete_media and deleting an unattached upload (deleteMedia) doom
// it at once. The sweep (expiredMedia, then R2 deletes, then purgeMedia) removes doomed rows and their R2 objects in
// bounded batches, objects first.
//
// A profile image (avatar or header, set by update_credentials or the settings page) is a completed upload that the
// account's avatar_url or header_url names, kept with neither status_id nor gc_at: it is never swept, and never
// attached, read or updated through the API. Replacing or removing it dooms it.
//
// Only the uploader reads, updates or attaches an upload, and only while it is unattached (MEDIA-1); Mastodon's
// MediaController finds `current_account.media_attachments.where(status_id: nil)`.

const HOUR = 60 * 60 * 1000;

// Media a status no longer uses may be attached again for a day (Mastodon vacuums unattached media after a day).
export const DETACHED_GRACE_MS = 24 * HOUR;

// The uploading request's deadline. A reservation that never completes (the Worker failed mid-upload) is swept after
// RESERVATION_MS.
export const WRITE_WINDOW_MS = 15 * 60 * 1000;
const RESERVATION_MS = HOUR;

// The write deadline of a video or audio upload (#1828 design 4.7): the processor writes its files up to this long
// after the reservation, within RESERVATION_MS. A reservation becomes one (its type video or audio) when its request
// takes a processing slot (domain/media-processing.ts takeAvSlot); completion and the tombstone use it.
export const AV_WRITE_WINDOW_MS = 30 * 60 * 1000;

// The write deadline of a reservation made at `created` (its ISO time) of `type`.
function writeDeadline(type: string, created: string): number {
  return Date.parse(created) + (type === "video" || type === "audio" ? AV_WRITE_WINDOW_MS : WRITE_WINDOW_MS);
}

// A tombstone of an upload that never completed falls due this long after its writer's deadline.
export const ORPHAN_GRACE_MS = 24 * HOUR;

// Mastodon's rate limit for media uploads: 30 per 30 minutes per account (RES-6). Attempts are counted, not rows: a
// deleted or failed upload still counts, so upload-and-delete cannot loop.
export const UPLOAD_BUDGET = { count: 30, windowMs: 30 * 60 * 1000 };

// Images outputs an upload starts (the full image, the preview and the preview's RGBA, which Images may bill as one
// with the preview, so the count is a ceiling; platform/images.ts), charged to the instance budget and the account's
// share; a profile image is an upload, and the media rebuild charges a rebuilt upload's row the same to the instance
// budget.
export const TRANSFORMS_PER_UPLOAD = 3;
// Images outputs a custom emoji's image starts (the full image and the preview; no blurhash), charged to the instance
// budget (local-emojis.ts, and the media rebuild for an emoji's row).
export const TRANSFORMS_PER_EMOJI = 2;
// Images outputs a video upload's still starts (the preview WebP and its RGBA), charged as an upload's to the instance
// budget and the account's share, once, right before the preview (#1828 PR4 plan, decision "The upload still is charged
// as an image upload is").
export const TRANSFORMS_PER_POSTER = 2;

// The attempt and transformation counters live in kopje_state, outside the dumped tables: each account's attempt times
// in the window (at most UPLOAD_BUDGET.count), and the transformations spent per UTC month, for the instance and for
// each account. Transformations are charged when they start, to the month they run in, so the monthly ceiling holds
// across midnight. Months before the previous one are pruned; the current and later months are never removed, so a
// request that reaches the Store late cannot reset newer counters.
const ATTEMPTS = "media_attempts:";
const TRANSFORMS = "images_transforms:";
const ACCOUNT_TRANSFORMS = "images_account_transforms:";

// At most this many uploads are swept per run; each is three R2 keys.
export const SWEEP_BATCH = 100;

// The condition for an unattached upload that may still be used: completed (processed, with its URL: an abandoned
// reservation has none), not doomed, not the uploader's avatar or header, not a custom emoji's image, and not a video
// or audio upload's thumbnail (media-thumbnails.ts), current or retired (MEDIA-1, MEDIA-5). `now` is a parameter
// expression, the Store's time (#1828 plan section 3, "One media clock").
export function liveMediaSql(m: string, now: string): string {
  const usable = `(${m}.processed = 1 AND ${m}.url <> '' AND (${m}.gc_at IS NULL OR ${m}.gc_at > ${now})
		AND NOT EXISTS (SELECT 1 FROM accounts ${m}_pa WHERE ${m}_pa.id = ${m}.account_id
			AND ${m}.url IN (${m}_pa.avatar_url, ${m}_pa.header_url))
		AND ${notEmojiSql(m)})`;
  return `(${m}.thumbnail_of IS NULL AND ${usable})`;
}

// The link predicate (#1828 PR6, media-thumbnails.ts): the image upload `c` may become the thumbnail of the upload `p`.
// `c` is the owner's live unattached upload, linked to nothing, a completed image of `p`'s account, and `p` a local
// video or audio upload. The caller names `c` by its id and its file token, the reservation it made. S3 and the
// owner's PUT link through it (media-processing.ts queueNormalize, updateOwnerMedia).
export function thumbnailLinkSql(c: string, p: string, now: string): string {
  return `${c}.status_id IS NULL AND ${c}.scheduled_status_id IS NULL AND ${liveMediaSql(c, now)}
		AND ${thumbnailChildSql(c, p)}`;
}

// K3's fence: the upload `row` was reserved at or before the last restore. Asked only where K3 decides the answer or the
// write, so the marker is read (and an unknown one refuses) only there (restoreTime).
export function fenced(row: { created_at: string } | null, restoredAt: Marker): boolean {
  if (row === null) {
    return false;
  }
  const at = restoreTime(restoredAt);
  return at !== null && Date.parse(row.created_at) <= at;
}

// MEDIA-5: a custom emoji's image (migration 0055_local_custom_emojis) is kept for good, disabled or not, imported
// rows included. Every selection that may delete, doom, attach, read or update media excludes it: liveMediaSql, the
// sweep (expiredMedia, purgeMedia) and applyProfileImage's release. A primary-key probe of custom_emojis.
function notEmojiSql(m: string): string {
  return `NOT EXISTS (SELECT 1 FROM custom_emojis ${m}_e WHERE ${m}_e.id = ${m}.id)`;
}

function ownUpload(db: Db, accountId: string, id: string, now: number): MediaRow | undefined {
  return db.first<MediaRow>(
    `SELECT ${selectSql(MEDIA_COLUMN_MAP)} FROM media_attachments m
		WHERE m.id = ?1 AND m.account_id = ?2 AND m.status_id IS NULL AND ${liveMediaSql("m", "?3")}`,
    id,
    accountId,
    iso(now),
  );
}

export type Reserved =
  // imagesRefusal: on the active path (avCandidate), the Images budget an image would be refused for, account first,
  // or null; absent otherwise.
  | { status: "ok"; id: string; deadline: number; imagesRefusal?: "account" | "instance" | null }
  | { status: "rate_limited" }
  | { status: "budget_exhausted"; scope: "account" | "instance" }
  // The Worker's token is taken: nothing is counted or reserved, and the request may be sent again.
  | { status: "retry" }
  // thumbnailFor names no upload staging under that identity (or a restore fenced it): nothing is counted or reserved.
  | { status: "staging_gone" };

// The video or audio upload a thumbnail reservation is made for during its upload request (#1828 PR6, POST): its id,
// file token and staging identity (media-processing.ts takeAvSlot's stagedAt).
export type ThumbnailFor = { id: string; token: string; stagedAt: number };

export type MonthlyTransforms = { instance: number; account: number };

// Step 1. `token` is the file token the Worker generated (32 random bytes). `monthlyTransforms` holds the instance's
// Images budget and each account's share of it (IMAGES_MONTHLY_TRANSFORMS, IMAGES_ACCOUNT_MONTHLY_TRANSFORMS), so one
// account (R4) cannot use up the instance's budget for everyone. The attempt is counted here and the budgets checked,
// so an over-budget request reads no body; startTransforms checks them again and charges them, in its transaction, so
// concurrent uploads cannot overshoot them and nothing reaches Images past them (RES-6).
//
// The active path (#1828 plan Q1): `avCandidate` is passed by the media upload route alone, with the processor bound
// and a positive upload budget; with it and a passed probe of NORMALIZE_PROFILE for its build, the Images budgets do
// not refuse the reservation (a video or audio upload needs them only for its still): the attempt is counted, the row
// reserved, and the answer names the budget an image would be refused for (imagesRefusal). Otherwise the reservation
// is the one above. A reservation with `avCandidate` has type AV_CANDIDATE_TYPE and exactly one path, chosen by the
// first of startTransforms (the image path) and S1 (media-processing.ts takeAvSlot, the AV path); the probe is judged
// at the Store's time.
//
// Every reservation is stamped at the Store's time (`storeNow`), and every comparison with a time stored on
// media_attachments is made at the Store's time (#1828 plan section 3, "One media clock"). The attempts and the budgets
// are kept at the request's `now`, and so is the answer's deadline: the Worker counts the write window from its own
// reading, taken before the call.
//
// A thumbnail made during a video or audio upload's request (`thumbnailFor`, #1828 PR6 fork h) is part of the upload
// its parent's attempt admitted: it counts no attempt, and is admitted only for that parent of the same account, with
// that file token, staging under that identity before its staged_until at the Store's time, and not reserved at or
// before the last restore (K3, media-processing.ts). Only that branch reads the restore marker (`restoredAt`, which the
// Store's method passes through withMarker; an unknown one refuses as transient), and only once the rest holds. Failing
// any condition answers `staging_gone`, with nothing counted or written. The budgets and the token are then judged as
// for any image reservation, and the reservation is an image's.
export const reserveMedia = userWriteOperation.atStoreTime("storeNow")<
  {
    token: string;
    monthlyTransforms: MonthlyTransforms;
    avCandidate?: { build: string } | undefined;
    thumbnailFor?: ThumbnailFor | undefined;
    now: number;
    storeNow: number;
    restoredAt: Marker;
  },
  Reserved
>((db, { token, monthlyTransforms, avCandidate, thumbnailFor, now, storeNow, restoredAt }, { accountId }) => {
  if (thumbnailFor !== undefined) {
    return reserveThumbnail(db, accountId, { token, monthlyTransforms, thumbnailFor, now, storeNow, restoredAt });
  }
  const attemptsName = `${ATTEMPTS}${accountId}`;
  const since = now - UPLOAD_BUDGET.windowMs;
  const attempts = (JSON.parse(state(db, attemptsName) ?? "[]") as number[]).filter((at) => at > since);
  if (attempts.length >= UPLOAD_BUDGET.count) {
    return { status: "rate_limited" };
  }
  const active = avCandidate !== undefined && probePassed(db, NORMALIZE_PROFILE, avCandidate.build, storeNow);
  const refused = budgetRefusal(db, accountId, monthlyTransforms, now);
  if (refused !== null && !active) {
    return refused;
  }
  if (mediaTokenTaken(db, token)) {
    return { status: "retry" };
  }
  setState(db, attemptsName, JSON.stringify([...attempts, now]));
  const reserved = insertReservation(
    db,
    accountId,
    token,
    storeNow,
    // A candidate only when uploads are active: otherwise the reservation is an ordinary image's (PR4-4 r1 M4).
    active ? AV_CANDIDATE_TYPE : "image",
  );
  if ("retry" in reserved) {
    return { status: "retry" };
  }
  const ok = { status: "ok", id: reserved.ok, deadline: now + WRITE_WINDOW_MS } as const;
  return active ? { ...ok, imagesRefusal: refused?.scope ?? null } : ok;
});

// reserveMedia's thumbnailFor branch: the parent's staging row, by the keys of the attachment and media_processing.
function reserveThumbnail(
  db: Db,
  accountId: string,
  input: {
    token: string;
    monthlyTransforms: MonthlyTransforms;
    thumbnailFor: ThumbnailFor;
    now: number;
    storeNow: number;
    restoredAt: Marker;
  },
): Reserved {
  const { thumbnailFor: parent, storeNow } = input;
  const staging = db.first<{ created_at: string }>(
    `SELECT m.created_at FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
			CROSS JOIN media_processing p ON p.media_id = m.id
			WHERE m.id = ?1 AND m.account_id = ?2 AND m.file_token = ?3 AND p.state = 'staging' AND p.staged_at = ?4
				AND p.staged_until > ?5`,
    parent.id,
    accountId,
    parent.token,
    parent.stagedAt,
    storeNow,
  );
  if (staging === undefined || fenced(staging, input.restoredAt)) {
    return { status: "staging_gone" };
  }
  const refused = budgetRefusal(db, accountId, input.monthlyTransforms, input.now);
  if (refused !== null) {
    return refused;
  }
  const reserved = insertReservation(db, accountId, input.token, storeNow);
  return "retry" in reserved
    ? { status: "retry" }
    : { status: "ok", id: reserved.ok, deadline: input.now + WRITE_WINDOW_MS };
}

// A file token is unique across every owner of an R2 key under files/<token>/: uploads and emoji, finished or reserved
// (media_attachments.file_token, UNIQUE), stored card images (card_images.token, a UNIQUE index) and tombstones, a card
// image claim's included (media_orphans.file_token, its key). The SQL condition that ?1 is free.
export const MEDIA_TOKEN_FREE_SQL = `NOT EXISTS (SELECT 1 FROM media_attachments WHERE file_token = ?1)
	AND NOT EXISTS (SELECT 1 FROM card_images WHERE token = ?1)
	AND NOT EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?1)`;

// Whether `token` is held by any owner (MEDIA_TOKEN_FREE_SQL): three key seeks.
export function mediaTokenTaken(db: Db, token: string): boolean {
  return db.first(`SELECT 1 AS free WHERE ${MEDIA_TOKEN_FREE_SQL}`, token) === undefined;
}

// The type of a reservation made as an AV candidate (reserveMedia's avCandidate) until its path is chosen: Mastodon's
// 'unknown', never presented, since neither a reservation nor an abandoned one is live (liveMediaSql).
export const AV_CANDIDATE_TYPE = "unknown";

// Whether a processing row (media-processing.ts) holds the upload: the image path then does not abandon it, since its
// keys are the processor's.
function processorHolds(db: Db, id: string): boolean {
  return db.first("SELECT 1 AS held FROM media_processing WHERE media_id = ?", id) !== undefined;
}

// The URI of the account that owns the attachment `id` (one seek of each primary key), or undefined when there is none.
export function ownerUri(db: Db, id: string): string | undefined {
  return db.first<{ uri: string }>(
    `SELECT a.uri FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id WHERE m.id = ?`,
    id,
  )?.uri;
}

// The meta of a custom emoji's reservation (local-emojis.ts reserveEmoji, MEDIA-2, MEDIA-5), compared by its exact
// text: the one stored value that tells it from an ordinary image reservation of the same account, which otherwise has
// the same shape. 23 bytes, within MEDIA_META_BYTES and json_valid; completion overwrites it.
export const EMOJI_RESERVATION_META = '{"reservation":"emoji"}';

// The shape of a reservation row `m` (insertReservation's, an image's): no URL yet, not a thumbnail and not an emoji's
// image. Only such a row carries a reservation's kind: the emoji operations act only on one marked
// EMOJI_RESERVATION_META, and the upload operations refuse or keep a marked one. A primary-key probe of custom_emojis.
export function reservationShapeSql(m: string): string {
  return `(${m}.url = '' AND ${m}.thumbnail_of IS NULL AND ${m}.type = 'image' AND ${notEmojiSql(m)})`;
}

// Whether `m` is an emoji's reservation (reservationShapeSql, marked), ?`param` binding EMOJI_RESERVATION_META.
export function emojiReservationSql(m: string, param: string): string {
  return `(${reservationShapeSql(m)} AND ${m}.meta IS ${param})`;
}

// The row of a new reservation (step 1, and a custom emoji's, local-emojis.ts, `emoji`: an image's marked
// EMOJI_RESERVATION_META): processed = 0 with the Worker's token, swept after RESERVATION_MS unless completed. Its id, or
// retry when the token is taken (inserted only while MEDIA_TOKEN_FREE_SQL holds, so the database enforces the
// uniqueness, whatever the caller checked).
export function insertReservation(
  db: Db,
  accountId: string,
  token: string,
  now: number,
  kind: "image" | typeof AV_CANDIDATE_TYPE | "emoji" = "image",
): { ok: string } | { retry: true } {
  const id = allocateLocalId(db, now);
  const inserted = db.run(
    `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at, meta)
		SELECT ?2, ?3, ?6, '', ?1, 0, ?4, ?5, ?7 WHERE ${MEDIA_TOKEN_FREE_SQL}`,
    token,
    id,
    accountId,
    iso(now + RESERVATION_MS),
    iso(now),
    kind === "emoji" ? "image" : kind,
    kind === "emoji" ? EMOJI_RESERVATION_META : null,
  );
  return inserted > 0 ? { ok: id } : { retry: true };
}

// YYYY-MM of the month before the one `now` is in (UTC).
function previousMonth(now: number): string {
  const date = new Date(now);
  return iso(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).slice(0, 7);
}

function budgetNames(accountId: string, now: number): { instance: string; account: string } {
  const month = iso(now).slice(0, 7);
  return { instance: `${TRANSFORMS}${month}`, account: `${ACCOUNT_TRANSFORMS}${month}:${accountId}` };
}

// Whether one more upload's transformations fit the budgets of the month `now` is in.
function budgetRefusal(
  db: Db,
  accountId: string,
  monthlyTransforms: MonthlyTransforms,
  now: number,
): { status: "budget_exhausted"; scope: "account" | "instance" } | null {
  const names = budgetNames(accountId, now);
  if (Number(state(db, names.account) ?? "0") + TRANSFORMS_PER_UPLOAD > monthlyTransforms.account) {
    return { status: "budget_exhausted", scope: "account" };
  }
  if (Number(state(db, names.instance) ?? "0") + TRANSFORMS_PER_UPLOAD > monthlyTransforms.instance) {
    return { status: "budget_exhausted", scope: "instance" };
  }
  return null;
}

// Removes the transformation counters of months before the previous one (at most ten local accounts, so this stays
// small), as a charge to the month `now` is in does.
function pruneTransformMonths(db: Db, now: number): void {
  db.run(
    `DELETE FROM kopje_state WHERE (substr(name, 1, ?1) = ?2 AND substr(name, ?1 + 1, 7) < ?5)
			OR (substr(name, 1, ?3) = ?4 AND substr(name, ?3 + 1, 7) < ?5)`,
    TRANSFORMS.length,
    TRANSFORMS,
    ACCOUNT_TRANSFORMS.length,
    ACCOUNT_TRANSFORMS,
    previousMonth(now),
  );
}

// Charges TRANSFORMS_PER_POSTER to the instance budget and `accountId`'s share of the month `now` is in, as an
// upload's transformations are (pruning months before the previous one); false, and nothing charged, when either has no
// room.
export function chargePosterTransforms(
  db: Db,
  accountId: string,
  monthlyTransforms: MonthlyTransforms,
  now: number,
): boolean {
  const names = budgetNames(accountId, now);
  const fits = (name: string, limit: number) => Number(state(db, name) ?? "0") + TRANSFORMS_PER_POSTER <= limit;
  if (!fits(names.account, monthlyTransforms.account) || !fits(names.instance, monthlyTransforms.instance)) {
    return false;
  }
  pruneTransformMonths(db, now);
  for (const name of [names.instance, names.account]) {
    setState(db, name, String(Number(state(db, name) ?? "0") + TRANSFORMS_PER_POSTER));
  }
  return true;
}

// Charges `count` transformations that are not an upload's (the /setup Images check) to the instance budget of the
// month `now` is in. False, and nothing charged, when they do not fit (RES-6).
export function chargeInstanceTransforms(db: Db, count: number, limit: number, now: number): boolean {
  const name = budgetNames("", now).instance;
  const used = Number(state(db, name) ?? "0");
  if (used + count > limit) {
    return false;
  }
  setState(db, name, String(used + count));
  return true;
}

// The media processor's units spent per UTC month (#1828 design 4.12), one counter a kind: `upload`
// (MEDIA_UPLOAD_MONTHLY_JOBS), one per container job that budget pays for: an upload's processing
// (domain/media-processing.ts queueNormalize) and the media rebuild's stills (domain/media-rebuild.ts); `still`
// (MEDIA_STILL_MONTHLY_JOBS), one per claim of a remote video's still (domain/remote-media-stills.ts), covering its
// container and its at most two Images transformations and one metadata call. Kept and pruned as the transformation
// counters are.
const JOB_COUNTERS = { upload: "media_upload_jobs:", still: "media_still_jobs:" } as const;
type JobKind = keyof typeof JOB_COUNTERS;

function jobsName(kind: JobKind, now: number): string {
  return `${JOB_COUNTERS[kind]}${iso(now).slice(0, 7)}`;
}

// The units of `kind` spent in the month `now` is in.
function jobsSpent(db: Db, kind: JobKind, now: number): number {
  return Number(state(db, jobsName(kind, now)) ?? "0");
}

// Whether one more unit of `kind` fits `limit` in the month `now` is in (0 admits nothing).
export function jobFits(db: Db, kind: JobKind, limit: number, now: number): boolean {
  return jobsSpent(db, kind, now) + 1 <= limit;
}

// Charges one unit of `kind` to the month `now` is in, pruning that kind's months before the previous one. False, and
// nothing charged, when it does not fit `limit`.
export function chargeJob(db: Db, kind: JobKind, limit: number, now: number): boolean {
  const name = jobsName(kind, now);
  const used = Number(state(db, name) ?? "0");
  if (used + 1 > limit) {
    return false;
  }
  // A range of the primary key: every counter name is the prefix and a YYYY-MM, which sort as their months do.
  const prefix = JOB_COUNTERS[kind];
  db.run("DELETE FROM kopje_state WHERE name > ?1 AND name < ?2", prefix, `${prefix}${previousMonth(now)}`);
  setState(db, name, String(used + 1));
  return true;
}

export function uploadJobsSpent(db: Db, now: number): number {
  return jobsSpent(db, "upload", now);
}

export function stillJobsSpent(db: Db, now: number): number {
  return jobsSpent(db, "still", now);
}

export function uploadJobFits(db: Db, limit: number, now: number): boolean {
  return jobFits(db, "upload", limit, now);
}

export function chargeUploadJob(db: Db, limit: number, now: number): boolean {
  return chargeJob(db, "upload", limit, now);
}

export type Started =
  | { status: "ok" }
  | { status: "expired" }
  | { status: "budget_exhausted"; scope: "account" | "instance" };

// Step 2, right before Images is called: the image path's start. The reservation must still be open at the Store's
// time (not completed, abandoned, doomed, selected by the sweep or past its deadline, nor an emoji's reservation) and
// on the image path or none yet: a candidate becomes an image here, and one S1 took (video or audio) is refused, so a
// reservation is written by one path only. The transformations are charged to the budgets of the month `now` is in.
// `restoredAt`: the restore marker, as the AV operations' (K3), asked for only for a candidate (platform/restore-marker.ts
// restoreTime, withMarker): an ordinary image's start never reads it, and a candidate's start runs again with it, so
// the row is judged afresh where the path is chosen. A candidate whose marker is unknown is refused as transient. A
// candidate reserved at or before the last restore is refused, as S1 refuses it:
// the restore may have rewound S1, and the AV path's late writes (W1) may still land on its keys. completeMedia needs
// no fence of its own: a start the restore rewound left the row a candidate, which it refuses, and a start the restore
// kept committed before the bookmark, so no S1 took the reservation in either history. A plain image reservation,
// never a candidate, is not fenced.
export const startTransforms = userWriteOperation.atStoreTime("storeNow")<
  { id: string; monthlyTransforms: MonthlyTransforms; now: number; storeNow: number; restoredAt: Marker },
  Started
>((db, { id, monthlyTransforms, now, storeNow, restoredAt }, { accountId }) => {
  const open = db.first<{ type: string; created_at: string }>(
    `SELECT m.type, m.created_at FROM media_attachments m WHERE m.id = ?1 AND m.account_id = ?2 AND m.processed = 0
			AND m.gc_at <> ?3 AND m.gc_at <> ?4 AND m.type IN ('image', ?5) AND m.created_at > ?6
			AND NOT ${emojiReservationSql("m", "?7")}`,
    id,
    accountId,
    DOOMED_AT,
    SWEPT_AT,
    AV_CANDIDATE_TYPE,
    iso(storeNow - WRITE_WINDOW_MS),
    EMOJI_RESERVATION_META,
  );
  if (open === undefined) {
    return { status: "expired" };
  }
  if (open.type === AV_CANDIDATE_TYPE && fenced(open, restoredAt)) {
    return { status: "expired" };
  }
  const refused = budgetRefusal(db, accountId, monthlyTransforms, now);
  if (refused !== null) {
    return refused;
  }
  pruneTransformMonths(db, now);
  const names = budgetNames(accountId, now);
  for (const name of [names.instance, names.account]) {
    setState(db, name, String(Number(state(db, name) ?? "0") + TRANSFORMS_PER_UPLOAD));
  }
  if (open.type === AV_CANDIDATE_TYPE) {
    db.run("UPDATE media_attachments SET type = 'image' WHERE id = ?", id);
  }
  return { status: "ok" };
});

type Size = { width: number; height: number };

// The meta of a local upload's row: its served sizes, and `"animated": true` when its served file is animated
// (platform/images.ts isAnimated), which makes its still preview the account's static image (profileAssignSql).
// presentMedia ignores the flag. About 100 bytes, within MEDIA_META_BYTES.
export function uploadMediaMeta(original: Size, small: Size, animated: boolean): string | null {
  return storedMediaMeta(JSON.stringify({ original, small, ...(animated ? { animated: true } : {}) }));
}

export type CompleteMediaInput = {
  id: string;
  contentType: string;
  original: Size;
  small: Size;
  animated: boolean;
  // The preview's blurhash (platform/images.ts processImage), or null; stored as storedBlurhash keeps it.
  blurhash: string | null;
  description: string;
  // The focus sent, or none (stored as 0,0 with focus_given 0: Mastodon's meta then has no focus).
  focus: { x: number; y: number } | undefined;
  // The Store's time (filled by the kernel).
  now: number;
};

// Step 3. The URLs are made here, on the instance origin of the uploader's actor URI (as status URIs are), from the
// row's own token. Completing an upload that is already complete answers with it (the first answer may have been lost).
// Null when the reservation is gone, doomed, not on the image path, or past its writer deadline at the Store's time:
// the Worker then abandons it.
export const completeMedia = userWriteOperation.atStoreTime("now")<CompleteMediaInput, MediaAttachment | null>((
  db,
  input,
  { accountId },
) => {
  const row = db.first<{
    token: string | null;
    uri: string;
    processed: number;
    type: string;
    gc_at: string | null;
    created_at: string;
    emoji: number;
  }>(
    `SELECT m.file_token AS token, a.uri, m.processed, m.type, m.gc_at, m.created_at,
				${emojiReservationSql("m", "?3")} AS emoji
			FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id
			WHERE m.id = ?1 AND m.account_id = ?2`,
    input.id,
    accountId,
    EMOJI_RESERVATION_META,
  );
  // A reservation the sweep selected (SWEPT_AT, media-gc.ts) is refused as a doomed one: its files are being deleted.
  if (
    row === undefined ||
    row.token === null ||
    row.type !== "image" ||
    row.gc_at === DOOMED_AT ||
    row.gc_at === SWEPT_AT
  ) {
    return null;
  }
  if (row.processed === 1) {
    const done = ownUpload(db, accountId, input.id, input.now);
    return done === undefined ? null : presentMedia(done);
  }
  // An emoji's reservation is completeEmoji's (MEDIA-5): refused here, as an unfinished row only, so a completed row's
  // repeat keeps its answer whatever its meta.
  if (row.emoji === 1 || !(writeDeadline(row.type, row.created_at) > input.now)) {
    return null;
  }
  const origin = new URL(row.uri).origin;
  db.run(
    `UPDATE media_attachments SET url = ?1, preview_url = ?2, content_type = ?3, meta = ?4, blurhash = ?5,
				description = ?6, focus_x = ?7, focus_y = ?8, focus_given = ?9, processed = 1, ${gcAtSet("?10")}
			WHERE id = ?11`,
    mediaUrl(origin, row.token, "full", input.contentType),
    mediaUrl(origin, row.token, "small", input.contentType),
    input.contentType,
    uploadMediaMeta(input.original, input.small, input.animated),
    storedBlurhash(input.blurhash),
    storedMediaDescription(input.description),
    input.focus?.x ?? 0,
    input.focus?.y ?? 0,
    input.focus === undefined ? 0 : 1,
    iso(input.now + DETACHED_GRACE_MS),
    input.id,
  );
  const done = ownUpload(db, accountId, input.id, input.now);
  return done === undefined ? null : presentMedia(done);
});

// abandoned: the reservation is doomed (or already was) and its objects may go; kept: the upload completed, so its
// objects stay; gone: there is no such row, so nothing refers to its objects.
export type Abandoned = "abandoned" | "kept" | "gone";

// A failed upload, released from its writer: an image-path one is due at once at the Store's time, so the sweep takes
// it right away; a candidate (no path chosen) or an AV-path one (after S2 or S3 refused its input) is doomed
// (DOOMED_AT, which nothing revives), and so is one already doomed: a doom is never overwritten. One the sweep claimed
// keeps its claim (media-gc.ts). A completed upload is never doomed here.
export const abandonMedia = userMediaDeleteOperation.atStoreTime("now")<{ id: string; now: number }, Abandoned>((
  db,
  { id, now },
  { accountId },
) => {
  const row = db.first<{
    processed: number;
    url: string;
    type: string;
    gc_at: string | null;
    child: number;
    emoji: number;
  }>(
    `SELECT processed, url, type, gc_at, thumbnail_of IS NOT NULL AS child, ${emojiReservationSql("m", "?3")} AS emoji
			FROM media_attachments m WHERE id = ?1 AND account_id = ?2`,
    id,
    accountId,
    EMOJI_RESERVATION_META,
  );
  if (row === undefined) {
    return "gone";
  }
  // A completed upload, one the media processor holds (its keys are the processor's), and a linked thumbnail, current
  // or retired (its own gc_at keeps its original, media-thumbnails.ts), are kept.
  if ((row.processed === 1 && row.url !== "") || row.child === 1 || processorHolds(db, id)) {
    return "kept";
  }
  // An emoji's reservation is abandonEmoji's (MEDIA-5): its files are the emoji upload's.
  if (row.emoji === 1) {
    return "kept";
  }
  db.run(
    `UPDATE media_attachments SET processed = 1, ${gcAtSet("?1")} WHERE id = ?2 AND status_id IS NULL`,
    row.type === "image" && row.gc_at !== DOOMED_AT ? iso(now) : DOOMED_AT,
    id,
  );
  return "abandoned";
});

export type ProfileImage = ImageRole;

// In the order a request applies them.
export const PROFILE_IMAGES: readonly ProfileImage[] = ["avatar", "header"];

const PROFILE_COLUMNS: Record<ProfileImage, { own: string; still: string; other: string }> = {
  avatar: { own: "avatar_url", still: "avatar_static_url", other: "header_url" },
  header: { own: "header_url", still: "header_static_url", other: "avatar_url" },
};

// Whether `id` may become a profile image of the viewer: the viewer's own live, completed, unattached upload, not held
// by a scheduled status (scheduled-statuses.ts).
export function profileUploadReady(db: Db, accountId: string, id: string, now: number): boolean {
  const upload = ownUpload(db, accountId, id, now);
  const held = db.first("SELECT 1 AS held FROM media_attachments WHERE id = ? AND scheduled_status_id IS NOT NULL", id);
  return upload !== undefined && held === undefined;
}

// The release of the upload behind the account's `kind` image (?1 the account, ?2 the doom time): applyProfileImage.
export function profileReleaseSql(kind: ProfileImage): string {
  const { own, other } = PROFILE_COLUMNS[kind];
  return `UPDATE media_attachments INDEXED BY media_attachments_account SET ${gcAtSet("?2")}
		WHERE account_id = ?1 AND status_id IS NULL AND gc_at IS NULL
			AND url = (SELECT ${own} FROM accounts WHERE id = ?1)
			AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = ?1 AND a.${other} = media_attachments.url)
			AND ${notEmojiSql("media_attachments")}`;
}

// A profile image's static (migration 0061_account_static_images) as an expression: the still preview `url` when the
// upload of `meta` has an animated served file (meta's "animated", completeMedia, recordRebuild), else NULL (the image
// itself). A URL 0061's trigger would refuse is not used (staticUrlPastBoundSql), so the account shows its image.
// meta's json_valid CHECK (0000_initial) keeps json_extract from failing.
export function profileStaticSql(meta: string, url: string): string {
  return `CASE WHEN json_extract(${meta}, '$.animated') IS 1 AND NOT (${staticUrlPastBoundSql(url)}) THEN ${url} END`;
}

// The assignment of upload ?1 as the account ?2's `kind` image, in one UPDATE: the image is the upload's URL, and its
// static its preview URL (profileStaticSql), both copied within SQL, byte for byte. The upload is read by its key.
export function profileAssignSql(kind: ProfileImage): string {
  const { own, still } = PROFILE_COLUMNS[kind];
  return `UPDATE accounts SET (${own}, ${still}) = (
		SELECT m.url, ${profileStaticSql("m.meta", "m.preview_url")}
		FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} WHERE m.id = ?1)
	WHERE id = ?2`;
}

// Sets (an upload id) or clears (null) the account's avatar or header, with its static. Before the account changes,
// the upload behind the image it replaces is doomed, so the sweep deletes it and its files, unless the account's
// other image still names it; the static is that upload's own preview, so it goes with it. The old and new URLs are
// compared and copied within SQL (RES-2): read into the Worker and bound again, an imported URL of malformed UTF-8
// would come back changed and match nothing. The release reads the account's own media through
// media_attachments_account and probes the account row by key (test/profile-images.test.ts shows the plan).
export function applyProfileImage(db: Db, accountId: string, kind: ProfileImage, id: string | null): void {
  const { own, still } = PROFILE_COLUMNS[kind];
  db.run(profileReleaseSql(kind), accountId, DOOMED_AT);
  if (id === null) {
    db.run(`UPDATE accounts SET ${own} = NULL, ${still} = NULL WHERE id = ?`, accountId);
    return;
  }
  db.run(profileAssignSql(kind), id, accountId);
  db.run(`UPDATE media_attachments SET ${gcAtSet("NULL")} WHERE id = ?1`, id);
}

// DELETE /api/v1/profile/avatar and /api/v1/profile/header (Mastodon's Profile::AvatarsController and
// HeadersController#destroy): the account shows the default image again, the upload behind the removed one is doomed
// as a replaced one is, and other servers receive the Update a profile edit sends. Answers the CredentialAccount.
export const removeProfileImage = userMediaDeleteOperation<
  { kind: ProfileImage; present: PresentInput; now: number },
  CredentialAccount | null
>((db, { kind, present, now }, { accountId }) => {
  const before = actorSnapshot(db, accountId);
  applyProfileImage(db, accountId, kind, null);
  recordActorUpdate(db, accountId, before, now);
  return credentialAccount(db, accountId, presentFor(present, accountId));
});

export type MediaChanges = { description?: string | undefined; focus?: { x: number; y: number } | undefined };

// The description and focus a PUT sends, written on the upload `id` (media-processing.ts updateOwnerMedia, the owner's
// PUT /api/v1/media/:id, for a finished upload and one still processing alike).
export function describeMedia(db: Db, id: string, changes: MediaChanges): void {
  db.run(
    `UPDATE media_attachments SET description = COALESCE(?, description), focus_x = COALESCE(?, focus_x),
				focus_y = COALESCE(?, focus_y), focus_given = COALESCE(?, focus_given)
			WHERE id = ?`,
    changes.description === undefined ? null : storedMediaDescription(changes.description),
    changes.focus?.x ?? null,
    changes.focus?.y ?? null,
    changes.focus === undefined ? null : 1,
    id,
  );
}

export type MediaDeleted = "deleted" | "in_use" | "not_found";

// DELETE /api/v1/media/:id (Mastodon's MediaController#destroy): the uploader's own media only. Media a status uses
// is refused, and so is media a scheduled status holds (scheduled-statuses.ts); a live unattached upload is doomed at
// once, as delete_media dooms a status's media, and the sweep deletes it and its R2 objects. A profile image, a
// reservation still being written and an upload already doomed are not found, as they are for GET and PUT.
//
// Media an edit dropped is attached (shown 0), so it is in use. An unattached row with no gc_at that is not a profile
// image is one the cutover kept for good (cli/lib/cutover/convert.js) and could not link to a status: an image legacy
// kept unattached, or one that earlier versions of no single status name (migration 0015_media_shown links the
// others). No other Kopje write leaves such a row (a current custom thumbnail is one, and liveMediaSql never finds it),
// so it is refused as in use too.
//
// The rules for one row of `accountId`, at `now` (media-processing.ts deleteOwnerMedia, S11's for a finished upload,
// passes the row's `used` and `kept` as it read them).
export function deleteOwnMedia(
  db: Db,
  accountId: string,
  id: string,
  now: number,
  read?: { used: number; kept: number },
): MediaDeleted {
  const row =
    read ??
    db.first<{ used: number; kept: number }>(
      `SELECT status_id IS NOT NULL OR scheduled_status_id IS NOT NULL AS used, gc_at IS NULL AS kept
			FROM media_attachments WHERE id = ? AND account_id = ?`,
      id,
      accountId,
    );
  if (row === undefined) {
    return "not_found";
  }
  if (row.used === 1) {
    return "in_use";
  }
  if (ownUpload(db, accountId, id, now) === undefined) {
    return "not_found";
  }
  if (row.kept === 1) {
    return "in_use";
  }
  db.run(`UPDATE media_attachments SET ${gcAtSet("DOOMED")} WHERE id = ?1`, id);
  return "deleted";
}

// token is null for rows with no R2 files (migrated media), which are only deleted.
export type ExpiredMedia = { id: string; token: string | null };

// Background work that deletes R2 objects runs only in a set-up Store: it is a write operation, so the kernel refuses
// it during maintenance, a dump or an import, and a Store without its domain (fresh, reset, or being bootstrapped)
// answers with nothing to do.
export function setUp(db: Db): boolean {
  return db.first("SELECT 1 AS found FROM instance_settings WHERE name = 'domain'") !== undefined;
}

// The backup run whose copy stage may still copy an original it holds pending (platform/backup-state.ts, jobs/backup.ts:
// a run in its dump or media stage), as a scalar subquery of its id, NULL without one. One key seek of kopje_state.
const COPYING_RUN_SQL = `(SELECT CASE WHEN json_valid(value) AND json_extract(value, '$.run.stage') IN ('dump', 'media')
		THEN json_extract(value, '$.run.id') END FROM kopje_state WHERE name = 'backup')`;

// Doomed uploads, oldest first. They cannot be attached or read any more (liveMediaSql), so the R2 objects can go
// before the rows.
//
// The backup hold (#1828 PR6, W-T7): a thumbnail (media-thumbnails.ts) whose original the copying run holds pending in
// its membership (backup_media, by its key) is left out, and its gc_at moved BACKUP_HOLD_RECHECK_MS past the Store's
// time in the same transaction, so the run copies it before it goes, and held rows leave the front of the queue for the
// rows behind them. A backup's capture indexes only current thumbnails (backup-state.ts captureMedia), and a row this
// selects has its gc_at set, so the Store orders every capture against every selection before any R2 delete. The hold
// is a residual outside the first SWEEP_BATCH due rows, so a call examines at most that many.
//
// The claim (MEDIA-2, media-gc.ts): every row returned is set to SWEPT_AT in the same transaction, a doomed one kept
// DOOMED_AT, by at most SWEEP_BATCH key seeks, and only when the list is not empty. From then until the purge no write
// moves it off a sentinel, and every reference, completion and start refuses it at any Store time, so a post whose
// transaction reads an earlier time than the selection's cannot attach an upload whose files are being deleted. A
// selection whose reply, R2 delete or purge failed leaves the claim, and a later sweep selects the row again (both
// sentinels sort first).
//
// The handler is named: the suites' gc_at audit (test/gc-at-audit.ts) admits the backup hold's statement only from it.
export const expiredMedia = mediaDeleteOperation.atStoreTime("now")<{ now: number; limit: number }, ExpiredMedia[]>(
  function sweepSelection(db, { now, limit }) {
    if (!setUp(db)) {
      return [];
    }
    const due = db.all<ExpiredMedia & { held: number }>(
      `SELECT d.id, d.token, CASE WHEN d.child THEN EXISTS (SELECT 1 FROM backup_media b
				WHERE b.source = 'originals/' || d.id AND b.state = 'pending' AND b.required_run = ${COPYING_RUN_SQL})
				ELSE 0 END AS held
			FROM (SELECT id, file_token AS token, thumbnail_of IS NOT NULL AS child FROM media_attachments
				WHERE status_id IS NULL AND gc_at IS NOT NULL AND gc_at <= ? AND ${notEmojiSql("media_attachments")}
				ORDER BY gc_at LIMIT ?) d`,
      iso(now),
      Math.min(limit, SWEEP_BATCH),
    );
    const held = due.filter((row) => row.held === 1).map((row) => row.id);
    if (held.length > 0) {
      db.run(BACKUP_HOLD_SQL, iso(now + BACKUP_HOLD_RECHECK_MS), JSON.stringify(held));
    }
    const swept = due.filter((row) => row.held !== 1).map(({ id, token }) => ({ id, token }));
    if (swept.length > 0) {
      db.run(claimSql(), JSON.stringify(swept.map((row) => row.id)));
    }
    return swept;
  },
);

// Deletes swept rows whose R2 objects are gone; a row attached again meanwhile cannot match (it has no gc_at). A row
// that never completed leaves a tombstone: its writer may still put an object after this, and reconciliation deletes
// the keys again once the tombstone falls due, ORPHAN_GRACE_MS after the later of the purge's Store time and the
// writer's deadline. A thumbnail (thumbnail_of set) leaves none: it completed, and only a retirement or a doom cleared
// its url. Deleting an upload dooms its current thumbnail (the trigger media_attachments_thumbnail_delete), which a
// later batch takes.
export const purgeMedia = mediaDeleteOperation.atStoreTime("now")<{ ids: string[]; now: number }, number>((
  db,
  { ids, now },
) => {
  const swept = db.all<{
    id: string;
    token: string | null;
    url: string;
    type: string;
    created_at: string;
    child: number;
  }>(
    `SELECT id, file_token AS token, url, type, created_at, thumbnail_of IS NOT NULL AS child FROM media_attachments
		WHERE id IN (SELECT value FROM json_each(?)) AND status_id IS NULL AND gc_at IS NOT NULL AND gc_at <= ?
			AND ${notEmojiSql("media_attachments")}`,
    JSON.stringify(ids.slice(0, SWEEP_BATCH)),
    iso(now),
  );
  for (const row of swept) {
    if (row.token !== null && row.url === "" && row.child === 0) {
      const deadline = writeDeadline(row.type, row.created_at);
      db.run(
        "INSERT OR REPLACE INTO media_orphans (file_token, media_id, delete_after) VALUES (?, ?, ?)",
        row.token,
        row.id,
        iso(Math.max(now, deadline) + ORPHAN_GRACE_MS),
      );
    }
    db.run("DELETE FROM media_attachments WHERE id = ?", row.id);
  }
  return swept.length;
});

export type ReleasedThumbnail = { id: string; token: string };

// The release (media-thumbnails.ts): retired thumbnails whose served files are still to be deleted, at most
// SWEEP_BATCH in id order, through media_attachments_thumbnail_release. The sweep deletes their files/<token>/full and
// small (never the original), then forgetThumbnailFiles marks them released.
export const releasedThumbnails = mediaDeleteOperation<Record<string, never>, ReleasedThumbnail[]>((db) =>
  setUp(db)
    ? db.all<ReleasedThumbnail>(
        `SELECT id, file_token AS token FROM media_attachments INDEXED BY media_attachments_thumbnail_release
				WHERE thumbnail_of IS NOT NULL AND url = '' AND preview_url IS NOT NULL ORDER BY id LIMIT ?`,
        SWEEP_BATCH,
      )
    : [],
);

// Marks released the thumbnails `ids` whose files the sweep deleted, each only while it is still retired (url ''): a
// row a restore made current again keeps its preview, which the restore's media rebuild remakes.
export const forgetThumbnailFiles = mediaDeleteOperation<{ ids: string[] }, number>((db, { ids }) =>
  db.run(
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX} SET preview_url = NULL
			WHERE id IN (SELECT value FROM json_each(?))
			AND thumbnail_of IS NOT NULL AND url = '' AND preview_url IS NOT NULL`,
    JSON.stringify(ids.slice(0, SWEEP_BATCH)),
  ),
);

// At most this many tombstones are handled per reconciliation run.
export const RECONCILE_BATCH = 100;

export type Orphan = { id: string; token: string };

// Reconciliation (the cron, mastodon/media.ts): tombstones that fell due. Nothing else is ever deleted by it; an R2
// object no row names but no tombstone records stays.
export const dueOrphans = mediaDeleteOperation.atStoreTime("now")<{ now: number }, Orphan[]>((db, { now }) =>
  setUp(db)
    ? db.all<Orphan>(
        `SELECT media_id AS id, file_token AS token FROM media_orphans WHERE delete_after <= ?
				ORDER BY delete_after LIMIT ?`,
        iso(now),
        RECONCILE_BATCH,
      )
    : [],
);

export const forgetOrphans = mediaDeleteOperation<{ tokens: string[] }, number>((db, { tokens }) =>
  db.run(
    "DELETE FROM media_orphans WHERE file_token IN (SELECT value FROM json_each(?))",
    JSON.stringify(tokens.slice(0, RECONCILE_BATCH)),
  ),
);

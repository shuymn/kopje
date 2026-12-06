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

// Local media attachments (MEDIA-1, MEDIA-2, MEDIA-5). An upload takes several Store calls because re-encoding and R2
// are external I/O: reserveMedia, startTransforms, the Worker's R2 writes, then completeMedia or abandonMedia.
// An HTTP Worker has no fixed wall-time limit, so a write started before WRITE_WINDOW_MS may land after the sweep: the
// sweep leaves a tombstone (media_orphans), and reconciliation deletes only recorded tombstones, never an object no row
// names, since an empty, reset, importing or restored Store must not delete media it does not know.
// Mastodon's MediaController finds `current_account.media_attachments.where(status_id: nil)` (MEDIA-1).

const HOUR = 60 * 60 * 1000;

// Mastodon vacuums unattached media after a day.
export const DETACHED_GRACE_MS = 24 * HOUR;

export const WRITE_WINDOW_MS = 15 * 60 * 1000;
const RESERVATION_MS = HOUR;

export const AV_WRITE_WINDOW_MS = 30 * 60 * 1000;

function writeDeadline(type: string, created: string): number {
  return Date.parse(created) + (type === "video" || type === "audio" ? AV_WRITE_WINDOW_MS : WRITE_WINDOW_MS);
}

export const ORPHAN_GRACE_MS = 24 * HOUR;

// Mastodon's rate limit for media uploads (RES-6). Attempts are counted, not rows, so upload-and-delete cannot loop.
export const UPLOAD_BUDGET = { count: 30, windowMs: 30 * 60 * 1000 };

// A ceiling: Images may bill the preview's RGBA as one with the preview (platform/images.ts).
export const TRANSFORMS_PER_UPLOAD = 3;
export const TRANSFORMS_PER_EMOJI = 2;
// Charged as an image upload's, once, right before the preview (#1828 PR4 plan, decision "The upload still is
// charged as an image upload is").
export const TRANSFORMS_PER_POSTER = 2;

// Kept in kopje_state, outside the dumped tables. Charged when they start, to the month they run in; the current and
// later months are never pruned, so a request that reaches the Store late cannot reset newer counters.
const ATTEMPTS = "media_attempts:";
const TRANSFORMS = "images_transforms:";
const ACCOUNT_TRANSFORMS = "images_account_transforms:";

export const SWEEP_BATCH = 100;

// MEDIA-1, MEDIA-5
export function liveMediaSql(m: string, now: string): string {
  const usable = `(${m}.processed = 1 AND ${m}.url <> '' AND (${m}.gc_at IS NULL OR ${m}.gc_at > ${now})
		AND NOT EXISTS (SELECT 1 FROM accounts ${m}_pa WHERE ${m}_pa.id = ${m}.account_id
			AND ${m}.url IN (${m}_pa.avatar_url, ${m}_pa.header_url))
		AND ${notEmojiSql(m)})`;
  return `(${m}.thumbnail_of IS NULL AND ${usable})`;
}

export function thumbnailLinkSql(c: string, p: string, now: string): string {
  return `${c}.status_id IS NULL AND ${c}.scheduled_status_id IS NULL AND ${liveMediaSql(c, now)}
		AND ${thumbnailChildSql(c, p)}`;
}

// K3's fence. The marker is read (and an unknown one refuses) only where K3 decides.
export function fenced(row: { created_at: string } | null, restoredAt: Marker): boolean {
  if (row === null) {
    return false;
  }
  const at = restoreTime(restoredAt);
  return at !== null && Date.parse(row.created_at) <= at;
}

// MEDIA-5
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
  | { status: "ok"; id: string; deadline: number; imagesRefusal?: "account" | "instance" | null }
  | { status: "rate_limited" }
  | { status: "budget_exhausted"; scope: "account" | "instance" }
  | { status: "retry" }
  | { status: "staging_gone" };

export type ThumbnailFor = { id: string; token: string; stagedAt: number };

export type MonthlyTransforms = { instance: number; account: number };

// RES-6, R4. The budgets are checked here so an over-budget request reads no body, and again in startTransforms'
// transaction so concurrent uploads cannot overshoot them. Stored times are compared at the Store's time; the attempts,
// budgets and deadline use the request's `now`, from which the Worker counts its write window. A thumbnail made during
// a video or audio upload's request (`thumbnailFor`) is fenced by K3.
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
  const reserved = insertReservation(db, accountId, token, storeNow, active ? AV_CANDIDATE_TYPE : "image");
  if ("retry" in reserved) {
    return { status: "retry" };
  }
  const ok = { status: "ok", id: reserved.ok, deadline: now + WRITE_WINDOW_MS } as const;
  return active ? { ...ok, imagesRefusal: refused?.scope ?? null } : ok;
});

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

// media_attachments.file_token and card_images.token are UNIQUE and media_orphans.file_token is a key, so the
// database enforces a token's uniqueness across every owner of an R2 key under files/<token>/.
export const MEDIA_TOKEN_FREE_SQL = `NOT EXISTS (SELECT 1 FROM media_attachments WHERE file_token = ?1)
	AND NOT EXISTS (SELECT 1 FROM card_images WHERE token = ?1)
	AND NOT EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?1)`;

export function mediaTokenTaken(db: Db, token: string): boolean {
  return db.first(`SELECT 1 AS free WHERE ${MEDIA_TOKEN_FREE_SQL}`, token) === undefined;
}

// Mastodon's 'unknown'
export const AV_CANDIDATE_TYPE = "unknown";

function processorHolds(db: Db, id: string): boolean {
  return db.first("SELECT 1 AS held FROM media_processing WHERE media_id = ?", id) !== undefined;
}

export function ownerUri(db: Db, id: string): string | undefined {
  return db.first<{ uri: string }>(
    `SELECT a.uri FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id WHERE m.id = ?`,
    id,
  )?.uri;
}

// MEDIA-2, MEDIA-5. The one stored value that tells an emoji's reservation from an image's; within MEDIA_META_BYTES.
export const EMOJI_RESERVATION_META = '{"reservation":"emoji"}';

function reservationShapeSql(m: string): string {
  return `(${m}.url = '' AND ${m}.thumbnail_of IS NULL AND ${m}.type = 'image' AND ${notEmojiSql(m)})`;
}

export function emojiReservationSql(m: string, param: string): string {
  return `(${reservationShapeSql(m)} AND ${m}.meta IS ${param})`;
}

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

function previousMonth(now: number): string {
  const date = new Date(now);
  return iso(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).slice(0, 7);
}

function budgetNames(accountId: string, now: number): { instance: string; account: string } {
  const month = iso(now).slice(0, 7);
  return { instance: `${TRANSFORMS}${month}`, account: `${ACCOUNT_TRANSFORMS}${month}:${accountId}` };
}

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

// RES-6
export function chargeInstanceTransforms(db: Db, count: number, limit: number, now: number): boolean {
  const name = budgetNames("", now).instance;
  const used = Number(state(db, name) ?? "0");
  if (used + count > limit) {
    return false;
  }
  setState(db, name, String(used + count));
  return true;
}

const JOB_COUNTERS = { upload: "media_upload_jobs:", still: "media_still_jobs:" } as const;
type JobKind = keyof typeof JOB_COUNTERS;

function jobsName(kind: JobKind, now: number): string {
  return `${JOB_COUNTERS[kind]}${iso(now).slice(0, 7)}`;
}

function jobsSpent(db: Db, kind: JobKind, now: number): number {
  return Number(state(db, jobsName(kind, now)) ?? "0");
}

export function jobFits(db: Db, kind: JobKind, limit: number, now: number): boolean {
  return jobsSpent(db, kind, now) + 1 <= limit;
}

export function chargeJob(db: Db, kind: JobKind, limit: number, now: number): boolean {
  const name = jobsName(kind, now);
  const used = Number(state(db, name) ?? "0");
  if (used + 1 > limit) {
    return false;
  }
  // Every counter name is the prefix and a YYYY-MM, which sort as their months do.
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

// K3: a candidate reserved at or before the last restore is refused, as S1 refuses it, since the restore may have
// rewound S1 and the AV path's late writes (W1) may still land on its keys. A plain image reservation is not fenced.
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

export function uploadMediaMeta(original: Size, small: Size, animated: boolean): string | null {
  return storedMediaMeta(JSON.stringify({ original, small, ...(animated ? { animated: true } : {}) }));
}

export type CompleteMediaInput = {
  id: string;
  contentType: string;
  original: Size;
  small: Size;
  animated: boolean;
  blurhash: string | null;
  description: string;
  // Stored as 0,0 with focus_given 0: Mastodon's meta then has no focus.
  focus: { x: number; y: number } | undefined;
  now: number;
};

// Completing an upload that is already complete answers with it (the first answer may have been lost).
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
  // MEDIA-5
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

export type Abandoned = "abandoned" | "kept" | "gone";

export const abandonMedia = userMediaDeleteOperation.atStoreTime("now")<{ id: string; now: number }, Abandoned>((
  db,
  { id, now },
  { accountId },
) => {
  const row = db.first<{
    processed: number;
    url: string;
    type: string;
    child: number;
    emoji: number;
  }>(
    `SELECT processed, url, type, thumbnail_of IS NOT NULL AS child, ${emojiReservationSql("m", "?3")} AS emoji
			FROM media_attachments m WHERE id = ?1 AND account_id = ?2`,
    id,
    accountId,
    EMOJI_RESERVATION_META,
  );
  if (row === undefined) {
    return "gone";
  }
  if ((row.processed === 1 && row.url !== "") || row.child === 1 || processorHolds(db, id)) {
    return "kept";
  }
  // MEDIA-5
  if (row.emoji === 1) {
    return "kept";
  }
  db.run(
    `UPDATE media_attachments SET processed = 1, ${gcAtSet("?1")} WHERE id = ?2 AND status_id IS NULL`,
    row.type === "image" ? iso(now) : DOOMED_AT,
    id,
  );
  return "abandoned";
});

export type ProfileImage = ImageRole;

export const PROFILE_IMAGES: readonly ProfileImage[] = ["avatar", "header"];

const PROFILE_COLUMNS: Record<ProfileImage, { own: string; still: string; other: string }> = {
  avatar: { own: "avatar_url", still: "avatar_static_url", other: "header_url" },
  header: { own: "header_url", still: "header_static_url", other: "avatar_url" },
};

export function profileUploadReady(db: Db, accountId: string, id: string, now: number): boolean {
  const upload = ownUpload(db, accountId, id, now);
  const held = db.first("SELECT 1 AS held FROM media_attachments WHERE id = ? AND scheduled_status_id IS NOT NULL", id);
  return upload !== undefined && held === undefined;
}

export function profileReleaseSql(kind: ProfileImage): string {
  const { own, other } = PROFILE_COLUMNS[kind];
  return `UPDATE media_attachments INDEXED BY media_attachments_account SET ${gcAtSet("?2")}
		WHERE account_id = ?1 AND status_id IS NULL AND gc_at IS NULL
			AND url = (SELECT ${own} FROM accounts WHERE id = ?1)
			AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = ?1 AND a.${other} = media_attachments.url)
			AND ${notEmojiSql("media_attachments")}`;
}

// A URL 0061's trigger would refuse is not used; meta's json_valid CHECK keeps json_extract from failing.
export function profileStaticSql(meta: string, url: string): string {
  return `CASE WHEN json_extract(${meta}, '$.animated') IS 1 AND NOT (${staticUrlPastBoundSql(url)}) THEN ${url} END`;
}

// RES-2: copied within SQL, byte for byte.
export function profileAssignSql(kind: ProfileImage): string {
  const { own, still } = PROFILE_COLUMNS[kind];
  return `UPDATE accounts SET (${own}, ${still}) = (
		SELECT m.url, ${profileStaticSql("m.meta", "m.preview_url")}
		FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} WHERE m.id = ?1)
	WHERE id = ?2`;
}

// RES-2: read into the Worker and bound again, an imported URL of malformed UTF-8 would come back changed and match
// nothing (test/profile-images.test.ts shows the plan).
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

// Mastodon's Profile::AvatarsController and HeadersController#destroy.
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

// Mastodon's MediaController#destroy. An unattached row with no gc_at that is not a profile image is one the cutover
// kept (cli/lib/cutover/convert.js), refused as in use.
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

export type ExpiredMedia = { id: string; token: string | null };

// A write operation, so the kernel refuses it during maintenance, a dump or an import.
export function setUp(db: Db): boolean {
  return db.first("SELECT 1 AS found FROM instance_settings WHERE name = 'domain'") !== undefined;
}

const COPYING_RUN_SQL = `(SELECT CASE WHEN json_valid(value) AND json_extract(value, '$.run.stage') IN ('dump', 'media')
		THEN json_extract(value, '$.run.id') END FROM kopje_state WHERE name = 'backup')`;

// MEDIA-2. The backup hold (W-T7) keeps a thumbnail whose original the copying run holds pending. Named: the suites'
// gc_at audit (test/gc-at-audit.ts) admits the backup hold's statement only from it.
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

export const releasedThumbnails = mediaDeleteOperation<Record<string, never>, ReleasedThumbnail[]>((db) =>
  setUp(db)
    ? db.all<ReleasedThumbnail>(
        `SELECT id, file_token AS token FROM media_attachments INDEXED BY media_attachments_thumbnail_release
				WHERE thumbnail_of IS NOT NULL AND url = '' AND preview_url IS NOT NULL ORDER BY id LIMIT ?`,
        SWEEP_BATCH,
      )
    : [],
);

// A row a restore made current again keeps its preview, which the restore's media rebuild remakes.
export const forgetThumbnailFiles = mediaDeleteOperation<{ ids: string[] }, number>((db, { ids }) =>
  db.run(
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX} SET preview_url = NULL
			WHERE id IN (SELECT value FROM json_each(?))
			AND thumbnail_of IS NOT NULL AND url = '' AND preview_url IS NOT NULL`,
    JSON.stringify(ids.slice(0, SWEEP_BATCH)),
  ),
);

export const RECONCILE_BATCH = 100;

export type Orphan = { id: string; token: string };

// An R2 object no row names but no tombstone records stays.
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

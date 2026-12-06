import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import type { ImageRole } from "../platform/images";
import { iso } from "../platform/iso-time";
import { mediaUrl } from "../platform/media-files";
import { type Marker, restoreTime } from "../platform/restore-marker";
import type { ImportAuthority } from "../platform/store-admin";
import { PITR_RESTORING, PITR_RESTORING_MS, REBUILD_LEASE } from "../platform/store-flags";
import { MEDIA_META_BYTES, storedBlurhash } from "../platform/stored-bounds";
import { accessAdminRefusal } from "./admin-authority";
import {
  chargeInstanceTransforms,
  chargeUploadJob,
  ownerUri,
  profileStaticSql,
  uploadJobFits,
  TRANSFORMS_PER_EMOJI,
  TRANSFORMS_PER_UPLOAD,
  uploadMediaMeta,
} from "./media";
import {
  claimProbeIn,
  probeDue,
  type ProbeProfile,
  type ProbeRecord,
  type ProbeResult,
  probeState,
  recordProbeResultIn,
} from "./media-probes";
import { mediaRebuildOperation, readOperation } from "./operation";

// The media rebuild (mastodon/media-rebuild.ts): local media whose served files are not in R2 (restored from a backup,
// or moved out of Cloudflare Images by the cutover) made again from their original. It runs only while nothing can
// delete media, under one lease (docs/threat-model.md, MEDIA-2); its writes are 'media-rebuild' operations, which the
// operator gate admits (platform/store-flags.ts).

export const REBUILD_PAGE = 50;
export const SCAN_WINDOW = 500;

// A JSON value of meta as json_extract returns it (an object or array comes back as its JSON text).
type StoredScalar = string | number | null;
export type RebuildAv = {
  kind: "video" | "audio";
  preview: boolean;
  metaBytes: number | null;
  small: { width: StoredScalar; height: StoredScalar } | null;
  blurhash: string | null;
};
// `header` also when the account names it as its avatar too, so nothing is cropped from the header.
export type RebuildRow = {
  id: string;
  token: string;
  contentType: string | null;
  emoji: boolean;
  role: ImageRole | null;
  av: RebuildAv | null;
  preview: { small: Size | null; blurhash: string | null };
};

const SMALLEST_SMALL = JSON.stringify({ width: 0, height: 0 });

export function avMetaFits(av: Pick<RebuildAv, "metaBytes">, small: Size): boolean {
  const digits = (n: number) => String(n).length - 1;
  return av.metaBytes !== null && av.metaBytes + digits(small.width) + digits(small.height) <= MEDIA_META_BYTES;
}

const AV_SQL = `COALESCE((type = 'video' AND content_type = 'video/mp4')
	OR (type = 'audio' AND content_type = 'audio/mpeg'), 0)`;

// The members of meta named `small` (json_each decodes escaped names, as JSON.parse does).
const SMALL_MEMBERS_SQL = `(SELECT count(*) FROM json_each(meta) WHERE key = 'small')`;

// SQLite's JSON functions take a duplicated name's first member and JSON.parse its last, so a duplicated `small`,
// `width` or `height` never agrees; json_type keeps a JSON `true`, which json_extract reads as 1, from being an edge.
const PREVIEW_COMPARABLE_SQL = `${SMALL_MEMBERS_SQL} = 1
	AND (SELECT count(*) = 2 AND count(DISTINCT key) = 2 FROM json_each(meta, '$.small')
		WHERE key IN ('width', 'height'))
	AND json_type(meta, '$.small.width') = 'integer' AND json_type(meta, '$.small.height') = 'integer'`;

export type RebuildPage = { rows: RebuildRow[]; next: string | null; done: boolean };

const ELIGIBLE = `file_token IS NOT NULL AND processed = 1 AND url <> '' AND (gc_at IS NULL OR gc_at > ?)`;

export const rebuildCandidates = readOperation.atStoreTime("now")<{ after: string | null; now: number }, RebuildPage>((
  db,
  { after, now },
) => {
  const scanned = db.all<{ id: string }>(
    "SELECT id FROM media_attachments WHERE id > ? ORDER BY id LIMIT ?",
    after ?? "",
    SCAN_WINDOW,
  );
  const last = scanned.at(-1)?.id;
  if (last === undefined) {
    return { rows: [], next: after, done: true };
  }
  type Listed = Omit<RebuildRow, "emoji" | "av" | "preview"> & {
    emoji: number;
    kind: "video" | "audio" | null;
    preview: number;
    metaBytes: number | null;
    smallWidth: SqlStorageValue;
    smallHeight: SqlStorageValue;
    hasSmall: number;
    blurhash: string | null;
    comparable: number | null;
  };
  const rows = db
    .all<Listed>(
      `SELECT id, file_token AS token, content_type AS contentType,
				EXISTS (SELECT 1 FROM custom_emojis e WHERE e.id = media_attachments.id) AS emoji,
				CASE WHEN ${AV_SQL} THEN type END AS kind, preview_url IS NOT NULL AS preview,
				json_type(meta, '$.small') IS NOT NULL AS hasSmall,
				CASE WHEN meta IS NULL OR json_type(meta) = 'object'
					THEN length(CAST(json_set(COALESCE(meta, '{}'), '$.small', json(?)) AS BLOB)) END AS metaBytes,
				json_extract(meta, '$.small.width') AS smallWidth, json_extract(meta, '$.small.height') AS smallHeight,
				blurhash, ${PREVIEW_COMPARABLE_SQL} AS comparable,
				(SELECT CASE WHEN pa.header_url = media_attachments.url THEN 'header'
						WHEN pa.avatar_url = media_attachments.url THEN 'avatar' END
					FROM accounts pa INDEXED BY ${ACCOUNTS_ID_INDEX}
					WHERE pa.id = media_attachments.account_id AND pa.domain IS NULL) AS role
			FROM media_attachments WHERE ${ELIGIBLE} AND id > ? AND id <= ? ORDER BY id LIMIT ?`,
      SMALLEST_SMALL,
      iso(now),
      after ?? "",
      last,
      REBUILD_PAGE,
    )
    .map(
      ({ emoji, kind, preview, metaBytes, smallWidth, smallHeight, hasSmall, blurhash, comparable, role, ...row }) => ({
        ...row,
        emoji: emoji === 1,
        role: emoji === 1 ? null : role,
        av:
          kind === null
            ? null
            : {
                kind,
                preview: preview === 1,
                metaBytes,
                small:
                  hasSmall === 1 ? { width: smallWidth as StoredScalar, height: smallHeight as StoredScalar } : null,
                blurhash,
              },
        preview: {
          small: comparable === 1 ? { width: smallWidth as number, height: smallHeight as number } : null,
          blurhash,
        },
      }),
    );
  if (rows.length === REBUILD_PAGE) {
    return { rows, next: rows.at(-1)?.id ?? last, done: false };
  }
  return { rows, next: last, done: scanned.length < SCAN_WINDOW };
});

export const rebuildRowLive = readOperation.atStoreTime("now")<{ id: string; token: string; now: number }, boolean>(
  (db, { id, token, now }) =>
    db.first(
      `SELECT 1 AS found FROM media_attachments WHERE id = ? AND file_token = ? AND ${ELIGIBLE}`,
      id,
      token,
      iso(now),
    ) !== undefined,
);

// IMPORT_TOKEN and import sessions never rebuild: the cutover runs this through Access, after the token is retired.
function adminRefused(db: Db, authority: ImportAuthority): string | null {
  return accessAdminRefusal(db, authority, "only an Access admin rebuilds media");
}

// Not dumped, imported or reset. Every rebuild operation runs at the Store's own time, so the lease and the fences of
// store-admin.ts read one clock.
export const REBUILD_LEASE_MS = 10 * 60 * 1000;

// Longer than any invocation that fetched a sweep or reconciliation batch before readonly began can still run (a cron
// invocation has at most 15 minutes of wall time; waitUntil, 30 seconds after its response).
export const REBUILD_SETTLE_MS = 20 * 60 * 1000;

// A lease stored without a generation is generation 0.
type Lease = { holder: string; until: number; generation: number };

function readLease(db: Db): Lease | null {
  const value = db.first<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", REBUILD_LEASE)?.value;
  if (value === undefined) {
    return null;
  }
  const lease = JSON.parse(value) as Partial<Lease> & { holder: string; until: number };
  return { ...lease, generation: Number.isSafeInteger(lease.generation) ? lease.generation! : 0 };
}

function writeLease(db: Db, lease: Lease): void {
  db.run("INSERT OR REPLACE INTO kopje_state (name, value) VALUES (?, ?)", REBUILD_LEASE, JSON.stringify(lease));
}

function holds(db: Db, holder: string, now: number): boolean {
  const lease = readLease(db);
  return lease !== null && lease.holder === holder && lease.until > now;
}

function flag<T>(db: Db, name: string): T | null {
  const value = db.first<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", name)?.value;
  return value === undefined ? null : (JSON.parse(value) as T);
}

// A PITR restore rewinds the flags, so both count only from the last restore (`restoredAt`, recorded outside the
// database).
function readiness(
  db: Db,
  now: number,
  marker: Marker,
): { status: "ok" } | { status: "needs-readonly" } | { status: "restoring" } | { status: "settling"; readyAt: number } {
  const restoring = flag<{ at: number }>(db, PITR_RESTORING);
  if (restoring !== null && restoring.at > now - PITR_RESTORING_MS) {
    return { status: "restoring" };
  }
  const unpublished = flag<{ at: number }>(db, "unpublished");
  const maintenance = flag<{ at: number }>(db, "maintenance");
  if (unpublished === null && maintenance === null) {
    return { status: "needs-readonly" };
  }
  const restoredAt = restoreTime(marker);
  if (unpublished !== null && (restoredAt === null || unpublished.at > restoredAt)) {
    return { status: "ok" };
  }
  if (maintenance === null) {
    return { status: "needs-readonly" };
  }
  const readyAt = Math.max(maintenance.at, restoredAt ?? 0) + REBUILD_SETTLE_MS;
  return now >= readyAt ? { status: "ok" } : { status: "settling", readyAt };
}

export type RebuildLeaseResult =
  | { status: "ok"; remainingMs: number; generation: number }
  | { status: "released" }
  | { status: "lost" }
  | { status: "needs-readonly" }
  | { status: "settling"; readyAt: number }
  | { status: "restoring" }
  | { status: "busy"; remainingMs: number }
  | { status: "denied"; reason: string };

export const rebuildLease = mediaRebuildOperation.atStoreTime("now")<
  {
    authority: ImportAuthority;
    holder: string;
    generation?: number;
    release?: boolean;
    restoredAt: Marker;
    now: number;
  },
  RebuildLeaseResult
>((db, { authority, holder, generation, release, restoredAt, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  const lease = readLease(db);
  const mine =
    lease !== null && lease.holder === holder && (generation === undefined || lease.generation === generation);
  if (release === true) {
    if (mine && lease.until > 0) {
      writeLease(db, { ...lease, until: 0 });
    }
    return { status: "released" };
  }
  const live = lease !== null && lease.until > now;
  if (generation !== undefined && !(mine && live)) {
    return { status: "lost" };
  }
  const ready = readiness(db, now, restoredAt);
  if (ready.status !== "ok") {
    return ready;
  }
  if (live && lease.holder !== holder) {
    return { status: "busy", remainingMs: lease.until - now };
  }
  const next = live ? lease.generation : (lease?.generation ?? 0) + 1;
  writeLease(db, { holder, until: now + REBUILD_LEASE_MS, generation: next });
  return { status: "ok", remainingMs: REBUILD_LEASE_MS, generation: next };
});

export type RebuildCharge =
  | { status: "ok" }
  | { status: "budget_exhausted" }
  | { status: "lease-lost" }
  | { status: "denied"; reason: string };

// RES-6: charged before Images is called, as its writer charged them; the kind is the Store's, not the caller's.
export const chargeRebuild = mediaRebuildOperation.atStoreTime("now")<
  { authority: ImportAuthority; holder: string; id: string; limit: number; uploads?: number; now: number },
  RebuildCharge
>((db, { authority, holder, id, limit, uploads, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const emoji = db.first("SELECT 1 AS found FROM custom_emojis WHERE id = ?", id) !== undefined;
  const count = emoji ? TRANSFORMS_PER_EMOJI : TRANSFORMS_PER_UPLOAD;
  if (uploads !== undefined && !uploadJobFits(db, uploads, now)) {
    return { status: "budget_exhausted" };
  }
  if (!chargeInstanceTransforms(db, count, limit, now)) {
    return { status: "budget_exhausted" };
  }
  if (uploads !== undefined) {
    chargeUploadJob(db, uploads, now);
  }
  return { status: "ok" };
});

type Size = { width: number; height: number };

export type RebuildRecord =
  | { status: "ok" }
  | { status: "gone" }
  | { status: "meta" }
  | { status: "lease-lost" }
  | { status: "denied"; reason: string };

export const recordRebuild = mediaRebuildOperation.atStoreTime("now")<
  {
    authority: ImportAuthority;
    holder: string;
    id: string;
    token: string;
    contentType: string;
    original: Size;
    small: Size;
    animated: boolean;
    blurhash: string | null;
    now: number;
  },
  RebuildRecord
>((db, { authority, holder, id, token, contentType, original, small, animated, blurhash, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const changed = db.run(
    `UPDATE media_attachments SET meta = ?, blurhash = COALESCE(?, blurhash)
		WHERE id = ? AND file_token = ? AND content_type = ? AND ${ELIGIBLE}`,
    uploadMediaMeta(original, small, animated),
    storedBlurhash(blurhash),
    id,
    token,
    contentType,
    iso(now),
  );
  return changed === 0 ? { status: "gone" } : { status: "ok" };
});

export const recordRebuildSmall = mediaRebuildOperation.atStoreTime("now")<
  {
    authority: ImportAuthority;
    holder: string;
    id: string;
    token: string;
    small: Size;
    blurhash: string | null;
    now: number;
  },
  RebuildRecord
>((db, { authority, holder, id, token, small, blurhash, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const meta = `json_set(COALESCE(meta, '{}'), '$.small', json(?1))`;
  const changed = db.run(
    `UPDATE media_attachments SET meta = ${meta}, blurhash = COALESCE(?2, blurhash)
		WHERE id = ?3 AND file_token = ?4 AND NOT ${AV_SQL}
			AND (meta IS NULL OR (json_type(meta) = 'object' AND ${SMALL_MEMBERS_SQL} <= 1))
			AND length(CAST(${meta} AS BLOB)) <= ?5
			AND ${ELIGIBLE.replace("?", "?6")}`,
    JSON.stringify({ width: small.width, height: small.height }),
    storedBlurhash(blurhash),
    id,
    token,
    MEDIA_META_BYTES,
    iso(now),
  );
  if (changed > 0) {
    return { status: "ok" };
  }
  const live = db.first(
    `SELECT 1 AS found FROM media_attachments WHERE id = ?1 AND file_token = ?2 AND NOT ${AV_SQL}
			AND ${ELIGIBLE.replace("?", "?3")}`,
    id,
    token,
    iso(now),
  );
  return live === undefined ? { status: "gone" } : { status: "meta" };
});

// Never the stored preview_url, which a conversion may have spelled with another origin; compared in SQL byte for
// byte (RES-2, DATA-6).
const FINISH_REBUILD_SQL = `UPDATE accounts SET (avatar_static_url, header_static_url) = (
		SELECT CASE WHEN accounts.avatar_url = m.url THEN still ELSE accounts.avatar_static_url END,
			CASE WHEN accounts.header_url = m.url THEN still ELSE accounts.header_static_url END
		FROM (SELECT url, ${profileStaticSql("meta", "?3")} AS still
			FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id = ?1) m)
	WHERE id = (SELECT account_id FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id = ?1 AND file_token = ?2)
		AND domain IS NULL AND NOT EXISTS (SELECT 1 FROM custom_emojis e WHERE e.id = ?1)`;

export type RebuildFinish =
  | { status: "ok" }
  | { status: "gone" }
  | { status: "lease-lost" }
  | { status: "denied"; reason: string };

export const finishRebuild = mediaRebuildOperation.atStoreTime("now")<
  { authority: ImportAuthority; holder: string; id: string; token: string; now: number },
  RebuildFinish
>((db, { authority, holder, id, token, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const live = db.first<{ contentType: string | null }>(
    `SELECT content_type AS contentType FROM media_attachments WHERE id = ? AND file_token = ? AND ${ELIGIBLE}`,
    id,
    token,
    iso(now),
  );
  if (live === undefined) {
    return { status: "gone" };
  }
  // Normalized by URL, so `https://host:443` and an IDN host give the origin an upload would be served at.
  const origin = URL.parse(ownerUri(db, id) ?? "")?.origin;
  const preview =
    origin === undefined || live.contentType === null ? null : mediaUrl(origin, token, "small", live.contentType);
  db.run(FINISH_REBUILD_SQL, id, token, preview);
  return { status: "ok" };
});

// ---- Video and audio rows (mastodon/media-rebuild-av.ts)

export const recordAvStill = mediaRebuildOperation.atStoreTime("now")<
  {
    authority: ImportAuthority;
    holder: string;
    id: string;
    token: string;
    small: Size;
    blurhash: string | null;
    publish: boolean;
    now: number;
  },
  RebuildRecord
>((db, { authority, holder, id, token, small, blurhash, publish, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const uri = ownerUri(db, id);
  if (uri === undefined) {
    return { status: "gone" };
  }
  const preview = publish ? mediaUrl(new URL(uri).origin, token, "small", "image/webp") : null;
  const meta = `json_set(COALESCE(meta, '{}'), '$.small', json(?1))`;
  const changed = db.run(
    `UPDATE media_attachments SET meta = ${meta}, blurhash = ?2, preview_url = COALESCE(?3, preview_url)
		WHERE id = ?4 AND file_token = ?5 AND type = 'video' AND content_type = 'video/mp4'
			AND (?3 IS NOT NULL OR preview_url IS NOT NULL)
			AND (meta IS NULL OR json_type(meta) = 'object')
			AND length(CAST(${meta} AS BLOB)) <= ?6
			AND ${ELIGIBLE.replace("?", "?7")}`,
    JSON.stringify({ width: small.width, height: small.height }),
    storedBlurhash(blurhash),
    preview,
    id,
    token,
    MEDIA_META_BYTES,
    iso(now),
  );
  if (changed > 0) {
    return { status: "ok" };
  }
  const live = db.first(
    `SELECT 1 AS found FROM media_attachments WHERE id = ?1 AND file_token = ?2 AND type = 'video'
			AND content_type = 'video/mp4' AND (?3 IS NOT NULL OR preview_url IS NOT NULL) AND ${ELIGIBLE.replace("?", "?4")}`,
    id,
    token,
    preview,
    iso(now),
  );
  return live === undefined ? { status: "gone" } : { status: "meta" };
});

export const fallbackAvRebuild = mediaRebuildOperation.atStoreTime("now")<
  { authority: ImportAuthority; holder: string; id: string; token: string; now: number },
  RebuildRecord
>((db, { authority, holder, id, token, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const changed = db.run(
    `UPDATE media_attachments SET preview_url = NULL, meta = json_remove(meta, '$.small'), blurhash = NULL
		WHERE id = ? AND file_token = ? AND type = 'video' AND content_type = 'video/mp4' AND ${ELIGIBLE}`,
    id,
    token,
    iso(now),
  );
  return changed === 0 ? { status: "gone" } : { status: "ok" };
});

// The generic probe's claim and cooldown (domain/media-probes.ts), so a rebuild and the probe round never both record.
const STILL_PROFILE: ProbeProfile = "still@standard-1";

export type RebuildProbeClaim =
  | { status: "denied"; reason: string }
  | { status: "lease-lost" }
  | { status: "passed" }
  | { status: "claimed"; claim: string }
  | { status: "cooldown"; record: ProbeRecord | null };

export const claimRebuildProbe = mediaRebuildOperation.atStoreTime("now")<
  { authority: ImportAuthority; holder: string; build: string; now: number },
  RebuildProbeClaim
>((db, { authority, holder, build, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  const state = probeState(db, STILL_PROFILE, now);
  if (!probeDue(state, build)) {
    return { status: "passed" };
  }
  const claimed = claimProbeIn(db, STILL_PROFILE, build, false, now, state);
  if (claimed.status === "claimed") {
    return claimed;
  }
  const { record, attempt } = state;
  const standing = record !== null && record.version === build && attempt !== null && record.at >= attempt.at;
  return { status: "cooldown", record: standing ? record : null };
});

export const recordRebuildProbe = mediaRebuildOperation.atStoreTime("now")<
  { authority: ImportAuthority; holder: string; result: Omit<ProbeResult, "profile">; now: number },
  { status: "recorded" } | { status: "stale" } | { status: "lease-lost" } | { status: "denied"; reason: string }
>((db, { authority, holder, result, now }) => {
  const refused = adminRefused(db, authority);
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (!holds(db, holder, now)) {
    return { status: "lease-lost" };
  }
  return recordProbeResultIn(db, { ...result, profile: STILL_PROFILE }, now);
});

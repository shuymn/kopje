import { fixedColumns, selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import {
  MEDIA_CACHE_RETENTION_DEFAULT_DAYS,
  MEDIA_CACHE_RETENTION_MAX_DAYS,
  REMOTE_MEDIA_CACHE_MIN_BYTES,
} from "../platform/config";
import { hostDomain } from "../platform/domain-name";
import { remoteMediaUrlRefusal } from "../platform/http-url";
import { FILE_TOKEN, REMOTE_VARIANT, remoteFileKey } from "../platform/media-files";
import { type RemoteCategory, type RemoteFileKind, remoteFileLimits } from "../platform/remote-media-bytes";
import { type Marker, restoreTime } from "../platform/restore-marker";
import {
  cardUrlPastSql,
  MAX_EMOJIS,
  mediaSlotOwnsSql,
  REMOTE_MEDIA_ACCOUNT_INDEX,
  REMOTE_MEDIA_DELETE_ATTEMPTS,
  REMOTE_MEDIA_DUE_INDEX,
  REMOTE_MEDIA_EMOJI_INDEX,
  REMOTE_MEDIA_EXPIRY_INDEX,
  REMOTE_MEDIA_HOSTS,
  REMOTE_MEDIA_MAX_ATTEMPTS,
  REMOTE_MEDIA_OWNER_INDEX,
  REMOTE_MEDIA_TYPES,
  REMOTE_OBJECTS_DUE_INDEX,
  REMOTE_OBJECTS_RESERVED_INDEX,
  REMOTE_OBJECTS_RETRY_INDEX,
  REMOTE_OBJECTS_SLOT_INDEX,
  REMOTE_OBJECTS_STORED_INDEX,
  REMOTE_OBJECTS_VALIDATION_INDEX,
  mediaCategorySql,
  remoteMediaCategory,
  SAFE_INTEGER_MAX,
  STILL_ATTEMPT,
  statusMediaWindowSql,
  storedBlurhash,
  storedLinkDomain,
  BLURHASH_BYTES,
} from "../platform/stored-bounds";
import {
  accountMediaRejectedSql,
  availableSql,
  domainMediaRejectedSql,
  hostCoveredSql,
  hostMediaRejectedSql,
  suspendedSql,
} from "./audience";
import { isIntegerKey } from "./ids";
import { hostCovered, hostMediaRejected } from "./instance-domain-blocks";
import { setState, state, writeState } from "./kopje-state";
import { probePassed } from "./media-probes";
import { writeOperation } from "./operation";

// The cache of remote media (MEDIA-7): the Store's part, the only writer of remote_media (slots), remote_media_objects
// (the R2 ledger) and remote_media_usage, which every transition changes in its own transaction, so it is exact by
// construction. Every token is recorded before any key exists (MEDIA-2). A doom whose object may still receive a put
// is due LATE_PUT_MS after the Store-recorded claim: a put cannot outlive its cron invocation (15 minutes).

// ---- Constants

// One round of lane 0 reservations, which lane 1 admission leaves free.
export const LANE1_HEADROOM = 96 * 1024 * 1024;
export const REMOTE_MEDIA_PENDING_LIMIT = 20_000;
export const REMOTE_MEDIA_HOLD_MS = 10 * 60 * 1000;
export const LATE_PUT_MS = 75 * 60 * 1000;
export const RETRY_DELAYS_MS = [10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000] as const;
export const DEFER_MS = 60 * 60 * 1000;
export const FAILED_RESET_MS = 24 * 60 * 60 * 1000;
export const EMOJI_UNSEEN_MS = 90 * 24 * 60 * 60 * 1000;
export const EMOJI_SEEN_STEP_MS = 24 * 60 * 60 * 1000;
export const EXPIRE_PENDING_MS = 7 * 24 * 60 * 60 * 1000;
const EXPIRE_BATCH = 500;
export const LANE0_CLAIMS = 24;
export const LANE1_CLAIMS = 6;
export const SLOT_RETIRE_CHANGES = 5;
export const RETENTION_BATCH = 200;
export const CLAIM_WALK = 64;
export const DELETE_BATCH = 500;
export const RETRY_BATCH = 250;
export const DELETE_SPLITS = 8;
export const DELETE_BACKOFF_MS = 5 * 60 * 1000;
export const DELETE_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const RESERVATION_EXPIRY_BATCH = 500;
export const VALIDITY_WALK = 500;
const SUSPENDED_ACCOUNTS = 200;
const SUSPENDED_SLOTS = 200;
const RECLAIM_VICTIMS = 200;
export const BACKFILL_BATCH = 200;
const BACKFILL_DELAY_MS = 60 * 60 * 1000;
export const AUDIT_CHUNK = 500;
export const REMOTE_SETTLE_MS = 20 * 60 * 1000;
const VALIDATION_HEADS = 100;
export const VALIDATION_FAILURES = 3;
const ORPHAN_SWEEP_MS = 60 * 60 * 1000;
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
// The backfill's coverage version: bumped when a release caches another kind.
const COVERAGE_VERSION = 3;

const RECLAIM_ORDER = ["attachment", "thumbnail", "header", "avatar", "emoji"] as const;

export const STATE = {
  walk: "remote_media_walk",
  suspended: "remote_media_suspended",
  backfill: "remote_media_backfill",
  validated: "remote_media_validated_at",
  validation: "remote_media_validation",
  sweep: "remote_media_sweep",
  audit: "remote_media_audit",
  retention: "remote_media_retention_days",
  stillLease: "remote_still_lease",
} as const;

const isTime = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function listOf<T>(value: readonly T[]): readonly T[] {
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

function json<T>(db: Db, name: string): Partial<T> {
  try {
    const value: unknown = JSON.parse(state(db, name) ?? "{}");
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

export function reservationOf(kind: RemoteFileKind, category: RemoteCategory): number | null {
  const limits = remoteFileLimits(kind, category);
  return limits === null ? null : limits.maxBytes + (limits.stillMaxBytes ?? 0);
}

// ---- Usage

function addUsage(db: Db, change: { bytes?: number; doomed?: number; pending?: number }): void {
  db.run(
    `UPDATE remote_media_usage SET bytes = bytes + ?1, doomed = doomed + ?2, pending = max(pending + ?3, 0)
		WHERE id = 1`,
    change.bytes ?? 0,
    change.doomed ?? 0,
    change.pending ?? 0,
  );
}

// While an audit pass runs, a change of an object it already counted is added to its sums, so it reports no drift.
function chargeObject(db: Db, token: string, change: { bytes?: number; doomed?: number; pending?: number }): void {
  addUsage(db, change);
  const saved = json<Audit>(db, STATE.audit);
  if (typeof saved.cursor === "string" && saved.cursor !== "" && token <= saved.cursor) {
    setState(
      db,
      STATE.audit,
      JSON.stringify({
        cursor: saved.cursor,
        bytes: (saved.bytes ?? 0) + (change.bytes ?? 0),
        doomed: (saved.doomed ?? 0) + (change.doomed ?? 0),
      }),
    );
  }
}

export type RemoteMediaUsage = { bytes: number; doomed: number; pending: number };

export function usage(db: Db): RemoteMediaUsage {
  return (
    db.first<RemoteMediaUsage>("SELECT bytes, doomed, pending FROM remote_media_usage WHERE id = 1") ?? {
      bytes: 0,
      doomed: 0,
      pending: 0,
    }
  );
}

// ---- Eligibility (one predicate: claim, record, the validity walk, and the presenter's owner and URL part)

// R1, R38 (audience.ts mediaRejectedSql), and no host of the slot or its fetch's redirects covered by a domain block.
export function slotEligibleSql(r: string): string {
  return `(${slotOwnsSql(r)}
		AND CASE
			WHEN ${r}.kind = 'emoji' THEN NOT ${hostCoveredSql(`${r}.domain`)} AND NOT ${hostMediaRejectedSql(`${r}.domain`)}
			ELSE ${availableSql(`${r}.account_id`)} AND NOT ${accountMediaRejectedSql(`${r}.account_id`)}
				AND (${r}.kind NOT IN ('attachment', 'thumbnail') OR ${statusKeptSql(r)}) END
		AND NOT ${hostCoveredSql(`${r}.host`)}
		AND NOT EXISTS (SELECT 1 FROM remote_media_objects eo INDEXED BY ${REMOTE_OBJECTS_SLOT_INDEX}
			CROSS JOIN json_each(CASE WHEN json_valid(eo.hosts) THEN eo.hosts ELSE '[]' END) eh
			WHERE eo.slot_id = ${r}.id AND ${hostCoveredSql("eh.value")}))`;
}

// No delete job: an earlier build's Delete hid its status in a later batch.
function statusKeptSql(r: string): string {
  return `EXISTS (SELECT 1 FROM media_attachments esm INDEXED BY ${MEDIA_ID_INDEX}
		CROSS JOIN statuses es INDEXED BY ${STATUSES_ID_INDEX} ON es.id = esm.status_id
		WHERE esm.id = ${r}.owner_id AND es.withdrawn = 0
			AND NOT EXISTS (SELECT 1 FROM inbound_jobs ej WHERE ej.kind = 'delete' AND ej.key = es.id))`;
}

function slotOwnsSql(r: string): string {
  return `((${r}.kind = 'emoji' AND ${r}.domain IS NOT NULL AND ${r}.owner_id IS NULL)
		OR (${r}.kind IN ('attachment', 'thumbnail') AND EXISTS (SELECT 1 FROM media_attachments em
			INDEXED BY ${MEDIA_ID_INDEX} WHERE em.id = ${r}.owner_id AND ${mediaSlotOwnsSql(r, "em")}))
		OR (${r}.kind IN ('avatar', 'header') AND EXISTS (SELECT 1 FROM accounts eac INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE eac.id = ${r}.owner_id AND eac.id = ${r}.account_id AND eac.domain IS NOT NULL
			AND CAST(CASE ${r}.kind WHEN 'avatar' THEN eac.avatar_url ELSE eac.header_url END AS BLOB) = CAST(${r}.url AS BLOB))))`;
}

// ---- Dooms and resets

// Due at once, or LATE_PUT_MS after the latest claim of it or its still, while a put may still land.
function doomObject(db: Db, token: string, now: number, immediate = false): void {
  const object = db.first<{ charge: number; state: string; claimed_at: number; still_claimed_at: number | null }>(
    `SELECT o.charge, o.state, o.claimed_at, st.claimed_at AS still_claimed_at FROM remote_media_objects o
		LEFT JOIN remote_media_stills st ON st.token = o.token WHERE o.token = ?1 AND o.state <> 'doomed'`,
    token,
  );
  if (object === undefined) {
    return;
  }
  const claimed = object.state === "reserved" ? object.claimed_at : object.still_claimed_at;
  const due = claimed !== null && !immediate ? Math.max(now, claimed + LATE_PUT_MS) : now;
  db.run("UPDATE remote_media_stills SET due_at = NULL WHERE token = ?1 AND due_at IS NOT NULL", token);
  db.run(
    "UPDATE remote_media_objects SET state = 'doomed', slot_id = NULL, due_at = ?2 WHERE token = ?1",
    token,
    Math.min(due, SAFE_INTEGER_MAX),
  );
  chargeObject(db, token, { doomed: object.charge });
}

function doomSlotObject(db: Db, id: string, now: number): void {
  const object = db.first<{ token: string }>(
    `SELECT token FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_SLOT_INDEX} WHERE slot_id = CAST(?1 AS INTEGER)`,
    id,
  );
  if (object !== undefined) {
    doomObject(db, object.token, now);
  }
}

function deleteSlot(db: Db, id: string, now: number): void {
  doomSlotObject(db, id, now);
  const pending = db.first<{ due: number }>(
    "DELETE FROM remote_media WHERE id = CAST(?1 AS INTEGER) RETURNING due_at IS NOT NULL AS due",
    id,
  );
  if (pending?.due === 1) {
    addUsage(db, { pending: -1 });
  }
}

function resetSlot(db: Db, id: string, url: string, host: string, now: number, category?: RemoteCategory): boolean {
  const slot = db.first<{ due: number }>(
    "SELECT due_at IS NOT NULL AS due FROM remote_media WHERE id = CAST(?1 AS INTEGER)",
    id,
  );
  if (slot === undefined) {
    return false;
  }
  if (slot.due !== 1 && usage(db).pending >= REMOTE_MEDIA_PENDING_LIMIT) {
    return false;
  }
  doomSlotObject(db, id, now);
  db.run(
    `UPDATE remote_media SET url = ?2, host = ?3, generation = min(generation + 1, ${SAFE_INTEGER_MAX}), attempts = 0,
			failed_at = NULL, enqueued_at = ?4, due_at = ?4, token = NULL, ext = NULL, still_ext = NULL, still_key = NULL,
			still_blurhash = NULL, stored_at = NULL, category = coalesce(?5, category)
		WHERE id = CAST(?1 AS INTEGER)`,
    id,
    url,
    host,
    now,
    category ?? null,
  );
  if (slot.due !== 1) {
    addUsage(db, { pending: 1 });
  }
  return true;
}

// ---- Enqueue

function instanceDomain(db: Db): string | null {
  const value = db.first<{ value: SqlStorageValue }>(
    "SELECT value FROM instance_settings WHERE name = 'domain'",
  )?.value;
  return typeof value === "string" ? value : null;
}

// The stored bound is judged by the trigger's own predicate, so the insert never fails on the trigger.
function slotUrl(db: Db, value: string | null, own: string): { url: string; host: string } | null {
  if (typeof value !== "string" || remoteMediaUrlRefusal(value, own) !== null) {
    return null;
  }
  const host = storedLinkDomain(hostDomain(value));
  if (host === null) {
    return null;
  }
  const stored = db.first<{ past: number }>(`SELECT ${cardUrlPastSql("?1", false)} AS past`, value);
  return stored?.past === 0 ? { url: value, host } : null;
}

type SlotRow = { id: string; url: string; failed_at: number | null };

function insertSlot(
  db: Db,
  slot: {
    kind: "avatar" | "header" | "attachment" | "thumbnail";
    owner: string;
    account: string;
    category: RemoteCategory;
  },
  target: { url: string; host: string },
  now: number,
  due: number,
): void {
  if (usage(db).pending >= REMOTE_MEDIA_PENDING_LIMIT) {
    return;
  }
  const inserted = db.run(
    `INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, due_at, enqueued_at)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9) ON CONFLICT DO NOTHING`,
    slot.kind,
    slot.owner,
    slot.account,
    target.url,
    target.host,
    slot.category,
    slot.kind === "attachment" ? 1 : 0,
    due,
    now,
  );
  if (inserted > 0) {
    addUsage(db, { pending: 1 });
  }
}

// Never for a local account (ID-3); the slots of an account whose media is rejected (R38) are removed.
export function syncProfileFiles(
  db: Db,
  accountId: string,
  urls: { avatar: string | null; header: string | null },
  now: number,
  due = now,
): void {
  const own = instanceDomain(db);
  if (own === null || !isTime(now)) {
    return;
  }
  const remote = db.first<{ rejected: number }>(
    `SELECT ${domainMediaRejectedSql("a")} AS rejected FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE a.id = ?1 AND a.domain IS NOT NULL`,
    accountId,
  );
  if (remote === undefined) {
    return;
  }
  for (const kind of ["avatar", "header"] as const) {
    const slot = db.first<SlotRow>(
      `SELECT CAST(id AS TEXT) AS id, url, failed_at FROM remote_media INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX}
			WHERE owner_id = ?1 AND kind = ?2`,
      accountId,
      kind,
    );
    const target = remote.rejected === 1 ? null : slotUrl(db, urls[kind], own);
    if (target === null || hostCovered(db, target.host)) {
      if (slot !== undefined) {
        deleteSlot(db, slot.id, now);
      }
      continue;
    }
    if (slot === undefined) {
      insertSlot(db, { kind, owner: accountId, account: accountId, category: "image" }, target, now, due);
    } else if (slot.url !== target.url || (slot.failed_at !== null && slot.failed_at < now - FAILED_RESET_MS)) {
      resetSlot(db, slot.id, target.url, target.host, now);
    }
  }
}

// As the last maintenance call recorded it (the writers have no configuration): 0 keeps attachments without limit.
function retentionDays(db: Db): number {
  const stored = Number(state(db, STATE.retention));
  return Number.isSafeInteger(stored) && stored >= 0 ? stored : MEDIA_CACHE_RETENTION_DEFAULT_DAYS;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function syncAttachmentFiles(db: Db, mediaId: string, now: number, due = now): void {
  if (!isTime(now)) {
    return;
  }
  const own = instanceDomain(db);
  const row = db.first<{
    account_id: string;
    url: string;
    preview_url: string | null;
    type: string;
    created_at: string;
    rejected: number;
  }>(
    `SELECT m.account_id, m.url, m.preview_url, m.type, m.created_at, ${domainMediaRejectedSql("a")} AS rejected
		FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id
		WHERE m.id = ?1 AND m.file_token IS NULL AND a.domain IS NOT NULL`,
    mediaId,
  );
  if (own === null || row === undefined) {
    return;
  }
  const days = retentionDays(db);
  const created = Date.parse(row.created_at);
  const retained = days === 0 || (Number.isFinite(created) && created >= now - days * DAY_MS);
  const category = remoteMediaCategory(row.type);
  for (const kind of ["attachment", "thumbnail"] as const) {
    const slot = db.first<SlotRow & { category: string }>(
      `SELECT CAST(id AS TEXT) AS id, url, failed_at, category FROM remote_media INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX}
			WHERE owner_id = ?1 AND kind = ?2`,
      mediaId,
      kind,
    );
    const slotCategory = kind === "attachment" ? category : "image";
    const target =
      slotCategory === null || row.rejected === 1
        ? null
        : slotUrl(db, kind === "attachment" ? row.url : row.preview_url, own);
    if (target === null || slotCategory === null || hostCovered(db, target.host)) {
      if (slot !== undefined) {
        deleteSlot(db, slot.id, now);
      }
      continue;
    }
    if (slot === undefined) {
      if (retained) {
        insertSlot(db, { kind, owner: mediaId, account: row.account_id, category: slotCategory }, target, now, due);
      }
    } else if (
      slot.url !== target.url ||
      slot.category !== slotCategory ||
      (slot.failed_at !== null && slot.failed_at < now - FAILED_RESET_MS)
    ) {
      resetSlot(db, slot.id, target.url, target.host, now, slotCategory);
    }
  }
}

export function dropAttachmentFiles(db: Db, mediaId: string, now: number): void {
  for (const { id } of db.all<{ id: string }>(
    `SELECT CAST(id AS TEXT) AS id FROM remote_media INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX} WHERE owner_id = ?1 AND kind IN ('attachment', 'thumbnail')`,
    mediaId,
  )) {
    deleteSlot(db, id, now);
  }
}

export function retireStatusMediaSlots(db: Db, statusId: string, budget: { left(): number }, now: number): void {
  const room = Math.floor(budget.left() / SLOT_RETIRE_CHANGES);
  if (room === 0) {
    return;
  }
  const local = db.first(
    `SELECT 1 AS x FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE s.id = ?1 AND a.domain IS NULL`,
    statusId,
  );
  if (local !== undefined) {
    return;
  }
  const slots = db.all<{ id: string }>(
    `SELECT CAST(r.id AS TEXT) AS id FROM (${statusMediaWindowSql("?1")}) w
		CROSS JOIN remote_media r INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX} ON r.owner_id = w.id
		WHERE w.file_token IS NULL AND r.kind IN ('attachment', 'thumbnail') LIMIT ?2`,
    statusId,
    room,
  );
  for (const { id } of slots) {
    deleteSlot(db, id, now);
  }
}

export function noteEmojiSnapshot(
  db: Db,
  snapshot: string | null,
  domain: string | null,
  now: number,
  options: { due?: number; from?: number } = {},
): number | null {
  if (snapshot === null || domain === null || !isTime(now)) {
    return null;
  }
  const own = instanceDomain(db);
  if (own === null || storedLinkDomain(domain) !== domain || hostCovered(db, domain) || hostMediaRejected(db, domain)) {
    return null;
  }
  let entries: unknown;
  try {
    entries = JSON.parse(snapshot);
  } catch {
    return null;
  }
  const list = (Array.isArray(entries) ? (entries as unknown[]) : []).slice(0, MAX_EMOJIS);
  for (let index = Math.max(options.from ?? 0, 0); index < list.length; index++) {
    const entry = list[index];
    const target = slotUrl(db, Array.isArray(entry) && typeof entry[1] === "string" ? entry[1] : null, own);
    if (target === null || hostCovered(db, target.host)) {
      continue;
    }
    const slot = db.first<{ id: string; failed_at: number | null; seen_at: number | null }>(
      `SELECT CAST(id AS TEXT) AS id, failed_at, seen_at FROM remote_media INDEXED BY ${REMOTE_MEDIA_EMOJI_INDEX}
			WHERE kind = 'emoji' AND domain = ?1 AND url = ?2`,
      domain,
      target.url,
    );
    if (slot === undefined) {
      if (usage(db).pending >= REMOTE_MEDIA_PENDING_LIMIT) {
        return index;
      }
      db.run(
        `INSERT INTO remote_media (kind, domain, url, host, category, lane, generation, due_at, enqueued_at, seen_at)
				VALUES ('emoji', ?1, ?2, ?3, 'image', 0, 0, ?4, ?5, ?5)`,
        domain,
        target.url,
        target.host,
        options.due ?? now,
        now,
      );
      addUsage(db, { pending: 1 });
      continue;
    }
    if (slot.seen_at === null || slot.seen_at < now - EMOJI_SEEN_STEP_MS) {
      db.run("UPDATE remote_media SET seen_at = ?2 WHERE id = CAST(?1 AS INTEGER)", slot.id, now);
    }
    if (slot.failed_at !== null && slot.failed_at < now - FAILED_RESET_MS) {
      resetSlot(db, slot.id, target.url, target.host, now);
    }
  }
  return null;
}

// Not for a boost, whose snapshot is never read.
export function noteStatusEmoji(db: Db, statusId: string, now: number): void {
  const row = db.first<{ emojis: string | null; domain: string | null }>(
    `SELECT s.emojis, au.domain FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX} ON au.id = s.account_id
		WHERE s.id = ?1 AND s.reblog_of_id IS NULL`,
    statusId,
  );
  if (row !== undefined) {
    noteEmojiSnapshot(db, row.emojis, row.domain, now);
  }
}

export function retireAccountSlots(
  db: Db,
  accountId: string,
  budget: { left(): number },
  now: number,
): "done" | "more" {
  for (;;) {
    const slot = db.first<{ id: string }>(
      `SELECT CAST(id AS TEXT) AS id FROM remote_media INDEXED BY ${REMOTE_MEDIA_ACCOUNT_INDEX} WHERE account_id = ?1 LIMIT 1`,
      accountId,
    );
    if (slot === undefined) {
      return "done";
    }
    if (budget.left() < SLOT_RETIRE_CHANGES) {
      return "more";
    }
    deleteSlot(db, slot.id, now);
  }
}

// ---- Claim

export type RemoteMediaClaim = {
  slot: string;
  claim: number;
  generation: number;
  token: string;
  kind: RemoteFileKind;
  category: RemoteCategory;
  url: string;
};

export type RemoteMediaClaims = {
  domain: string | null;
  claims: RemoteMediaClaim[];
  expired: number;
  dropped: number;
  deferred: number;
};

type Walked = {
  id: string;
  kind: string;
  category: string;
  url: string;
  claim: number;
  generation: number;
  attempts: number;
  eligible: number;
  beyond: number;
};

export const claimRemoteMedia = writeOperation.atStoreTime("now")<
  { now: number; tokens: readonly string[]; cap: number },
  RemoteMediaClaims
>((db, { now, tokens, cap }) => {
  const out: RemoteMediaClaims = { domain: null, claims: [], expired: 0, dropped: 0, deferred: 0 };
  const domain = instanceDomain(db);
  if (domain === null || !isTime(now) || now > SAFE_INTEGER_MAX - LATE_PUT_MS || !isTime(cap)) {
    return out;
  }
  out.domain = domain;
  const expired = db.all<{ id: string }>(
    `SELECT CAST(id AS TEXT) AS id FROM remote_media INDEXED BY ${REMOTE_MEDIA_EXPIRY_INDEX}
		WHERE due_at IS NOT NULL AND enqueued_at < ?1 ORDER BY enqueued_at LIMIT ${EXPIRE_BATCH}`,
    now - EXPIRE_PENDING_MS,
  );
  for (const { id } of expired) {
    const held = db.first(
      "SELECT 1 AS x FROM remote_media WHERE id = CAST(?1 AS INTEGER) AND attempts > 0 AND due_at > ?2",
      id,
      now,
    );
    if (held === undefined) {
      deleteSlot(db, id, now);
      out.expired++;
    }
  }
  let given = listOf(tokens)
    .filter((token): token is string => typeof token === "string" && FILE_TOKEN.test(token))
    .slice(0, LANE0_CLAIMS + LANE1_CLAIMS);
  // Caching off (0, or a cap the configuration refuses): nothing is claimed, nothing deferred.
  if (given.length === 0 || cap < REMOTE_MEDIA_CACHE_MIN_BYTES) {
    return out;
  }
  const days = retentionDays(db);
  const retainedSince = days === 0 ? "" : new Date(Math.max(now - days * DAY_MS, 0)).toISOString();
  let bytes = usage(db).bytes;
  for (const lane of [0, 1] as const) {
    const most = lane === 0 ? LANE0_CLAIMS : LANE1_CLAIMS;
    const limit = lane === 0 ? cap : cap - LANE1_HEADROOM;
    const tokensOfLane = given.slice(0, most);
    let claimed = 0;
    const walk = db.all<Walked>(
      `SELECT CAST(r.id AS TEXT) AS id, r.kind, r.category, r.url, r.claim, r.generation, r.attempts,
				r.id > ${SAFE_INTEGER_MAX} AS beyond,
				${slotEligibleSql("r")}
				AND (r.kind NOT IN ('attachment', 'thumbnail') OR coalesce((SELECT rm.created_at >= ?3
					FROM media_attachments rm INDEXED BY ${MEDIA_ID_INDEX} WHERE rm.id = r.owner_id), 0)) AS eligible
			FROM (SELECT id FROM remote_media INDEXED BY ${REMOTE_MEDIA_DUE_INDEX} WHERE lane = ?2 AND due_at <= ?1
				ORDER BY lane, due_at, id LIMIT ${CLAIM_WALK}) w
			CROSS JOIN remote_media r ON r.id = w.id
			ORDER BY r.due_at, r.id`,
      now,
      lane,
      retainedSince,
    );
    for (const row of walk) {
      const kind = row.kind as RemoteFileKind;
      const category = row.category as RemoteCategory;
      const reservation = reservationOf(kind, category);
      if (
        row.eligible !== 1 ||
        reservation === null ||
        row.attempts >= REMOTE_MEDIA_MAX_ATTEMPTS ||
        row.claim + 1 > SAFE_INTEGER_MAX ||
        row.beyond === 1
      ) {
        deleteSlot(db, row.id, now);
        out.dropped++;
        continue;
      }
      if (bytes + reservation > limit) {
        db.run("UPDATE remote_media SET due_at = ?2 WHERE id = CAST(?1 AS INTEGER)", row.id, now + DEFER_MS);
        out.deferred++;
        continue;
      }
      const token = tokensOfLane[claimed];
      if (token === undefined) {
        break;
      }
      // A token the ledger already holds is never reused; the slot stays due.
      if (db.first("SELECT 1 AS x FROM remote_media_objects WHERE token = ?1", token) !== undefined) {
        break;
      }
      doomSlotObject(db, row.id, now);
      db.run(
        `INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, claimed_at)
				VALUES (?1, CAST(?2 AS INTEGER), 'reserved', ?3, ?4, ?5)`,
        token,
        row.id,
        reservation,
        kind,
        now,
      );
      chargeObject(db, token, { bytes: reservation });
      bytes += reservation;
      db.run(
        "UPDATE remote_media SET claim = claim + 1, attempts = attempts + 1, due_at = ?2 WHERE id = CAST(?1 AS INTEGER)",
        row.id,
        now + REMOTE_MEDIA_HOLD_MS,
      );
      out.claims.push({
        slot: row.id,
        claim: row.claim + 1,
        generation: row.generation,
        token,
        kind,
        category,
        url: row.url,
      });
      claimed++;
      if (claimed >= tokensOfLane.length) {
        break;
      }
    }
    given = given.slice(claimed);
  }
  return out;
});

// ---- The fence, admission and record

export type RemoteMediaFence = { slot: string; claim: number; generation: number; token: string };

const FENCE = `SELECT 1 AS x FROM remote_media r
	CROSS JOIN remote_media_objects o ON o.token = ?4 AND o.slot_id = r.id AND o.state = 'reserved'
	WHERE r.id = CAST(?1 AS INTEGER) AND r.claim = ?2 AND r.generation = ?3 AND r.due_at IS NOT NULL AND ${slotEligibleSql("r")}`;

function fenced(db: Db, fence: RemoteMediaFence): boolean {
  const { slot, claim, generation, token } = fence;
  return (
    typeof slot === "string" &&
    isIntegerKey(slot) &&
    isTime(claim) &&
    isTime(generation) &&
    typeof token === "string" &&
    db.first(FENCE, slot, claim, generation, token) !== undefined
  );
}

function hostsAdmitted(db: Db, hosts: unknown): hosts is string[] {
  return (
    Array.isArray(hosts) &&
    hosts.length >= 1 &&
    hosts.length <= REMOTE_MEDIA_HOSTS &&
    hosts.every((host) => typeof host === "string" && storedLinkDomain(host) === host && !hostCovered(db, host))
  );
}

// A write, so the Store refuses it in any maintenance, a dump or an import.
export const admitRemoteMedia = writeOperation<RemoteMediaFence & { hosts: readonly string[] }, { held: boolean }>(
  (db, input) => ({ held: fenced(db, input) && hostsAdmitted(db, input.hosts) }),
);

export type RemoteMediaOutcome =
  | {
      kind: "stored";
      contentType: string;
      stillType: string | null;
      bytes: number;
      hosts: readonly string[];
      category: RemoteCategory;
    }
  // The full file was put but the still was not (failed, timed out or not admitted): never published.
  | { kind: "partial" }
  | { kind: "failed"; permanent: boolean }
  | { kind: "unattempted" };

const EXTENSIONS: Readonly<Record<string, string>> = REMOTE_MEDIA_TYPES;

function failSlot(db: Db, id: string, attempts: number, permanent: boolean, now: number): void {
  const delay = RETRY_DELAYS_MS[attempts - 1];
  if (permanent || delay === undefined || attempts >= REMOTE_MEDIA_MAX_ATTEMPTS) {
    db.run("UPDATE remote_media SET due_at = NULL, failed_at = ?2 WHERE id = CAST(?1 AS INTEGER)", id, now);
    addUsage(db, { pending: -1 });
    return;
  }
  db.run("UPDATE remote_media SET due_at = ?2 WHERE id = CAST(?1 AS INTEGER)", id, now + delay);
}

// Out of the fence, the token is doomed and nothing else changes.
export const recordRemoteMedia = writeOperation.atStoreTime("now")<
  RemoteMediaFence & { outcome: RemoteMediaOutcome; now: number; stills?: StillsActivation },
  { held: boolean }
>((db, input) => {
  const { slot, token, now } = input;
  const outcome: RemoteMediaOutcome =
    typeof input.outcome === "object" && input.outcome !== null ? input.outcome : { kind: "failed", permanent: true };
  if (!isTime(now) || typeof token !== "string") {
    return { held: false };
  }
  const row =
    typeof slot === "string" && isIntegerKey(slot)
      ? db.first<{ attempts: number; category: string }>(
          "SELECT attempts, category FROM remote_media WHERE id = CAST(?1 AS INTEGER)",
          slot,
        )
      : undefined;
  const stored =
    outcome.kind === "stored" &&
    row !== undefined &&
    outcome.category === row.category &&
    typeof outcome.contentType === "string" &&
    EXTENSIONS[outcome.contentType] !== undefined &&
    (outcome.stillType === null ||
      (typeof outcome.stillType === "string" && EXTENSIONS[outcome.stillType] !== undefined)) &&
    isTime(outcome.bytes) &&
    hostsAdmitted(db, outcome.hosts);
  if (row === undefined || !fenced(db, input) || (outcome.kind === "stored" && !stored)) {
    doomObject(db, token, now);
    return { held: false };
  }
  if (outcome.kind === "stored") {
    const object = db.first<{ charge: number }>("SELECT charge FROM remote_media_objects WHERE token = ?1", token)!;
    const actual = Math.min(outcome.bytes, object.charge);
    db.run(
      `UPDATE remote_media_objects SET state = 'stored', charge = ?2, content_type = ?3, still_type = ?4, hosts = ?5,
				stored_at = ?6 WHERE token = ?1`,
      token,
      actual,
      outcome.contentType,
      outcome.stillType,
      JSON.stringify(outcome.hosts),
      now,
    );
    chargeObject(db, token, { bytes: actual - object.charge, pending: -1 });
    db.run(
      `UPDATE remote_media SET token = ?2, ext = ?3, still_ext = ?4, still_key = NULL, still_blurhash = NULL,
				stored_at = ?5, due_at = NULL, failed_at = NULL, attempts = 0 WHERE id = CAST(?1 AS INTEGER)`,
      slot,
      token,
      EXTENSIONS[outcome.contentType] ?? null,
      outcome.stillType === null ? null : (EXTENSIONS[outcome.stillType] ?? null),
      now,
    );
    queueStill(db, slot, token, input.stills, now);
    return { held: true };
  }
  doomObject(db, token, now);
  if (outcome.kind === "unattempted") {
    db.run(
      "UPDATE remote_media SET attempts = max(attempts - 1, 0), due_at = ?2 WHERE id = CAST(?1 AS INTEGER)",
      slot,
      now,
    );
  } else {
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- unchecked RPC input
    failSlot(db, slot, row.attempts, outcome.kind === "failed" && outcome.permanent === true, now);
  }
  return { held: true };
});

// ---- Remote video stills: the parts the cache's own transitions apply (the operations: remote-media-stills.ts)

export function chargeStill(db: Db, token: string, delta: number): void {
  if (delta === 0) {
    return;
  }
  db.run("UPDATE remote_media_objects SET charge = charge + ?2 WHERE token = ?1 AND state = 'stored'", token, delta);
  chargeObject(db, token, { bytes: delta });
}

function namedStill(db: Db, token: string, attempt: string): { still_charge: number } | undefined {
  return db.first<{ still_charge: number }>(
    `SELECT st.still_charge FROM remote_media_stills st CROSS JOIN remote_media_objects o ON o.token = st.token
			WHERE st.token = ?1 AND st.state = 'stored' AND st.attempt = ?2 AND o.state = 'stored'`,
    token,
    attempt,
  );
}

// A restore is the operator's, so the still's claims go back to 0; a surviving key becomes one the sweep deletes.
function resetNamedStill(db: Db, token: string, charge: number, now: number): void {
  db.run(
    `UPDATE remote_media SET still_ext = NULL, still_key = NULL, still_blurhash = NULL
			WHERE id = (SELECT slot_id FROM remote_media_objects WHERE token = ?1)`,
    token,
  );
  chargeStill(db, token, -charge);
  db.run(
    `UPDATE remote_media_stills SET state = 'queued', due_at = ?2, claims = 0, claimed_at = NULL, attempt = NULL,
			outcome = NULL, still_charge = 0 WHERE token = ?1`,
    token,
    now,
  );
}

export type StillsActivation = { binding: boolean; budget: number; build: string };

// A record is refused from claimed_at + STILL_ROUND_MS, so no record names a key after it (stillKeyKept relies on it).
export const STILL_ROUND_MS = 180 * 1000;

export function stillsActive(db: Db, stills: StillsActivation | undefined, now: number): boolean {
  return (
    typeof stills === "object" &&
    stills !== null &&
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- unchecked RPC input
    stills.binding === true &&
    Number.isSafeInteger(stills.budget) &&
    stills.budget > 0 &&
    typeof stills.build === "string" &&
    probePassed(db, "still@standard-1", stills.build, now)
  );
}

function unfragmentedSql(value: string): string {
  return `CASE WHEN instr(CAST(${value} AS BLOB), x'23') > 0
		THEN substr(CAST(${value} AS BLOB), 1, instr(CAST(${value} AS BLOB), x'23') - 1) ELSE CAST(${value} AS BLOB) END`;
}

// status-presenter.ts playablePreview's rule.
export function stillQualifiesSql(r: string): string {
  return `(${r}.kind = 'attachment' AND ${r}.category = 'video' AND EXISTS (SELECT 1 FROM media_attachments qm
		INDEXED BY ${MEDIA_ID_INDEX} WHERE qm.id = ${r}.owner_id AND ${mediaCategorySql("qm.type")} = 'video'
			AND (qm.preview_url IS NULL OR qm.preview_url = '' OR ${unfragmentedSql("qm.preview_url")} = ${unfragmentedSql("qm.url")})))`;
}

// A video cached while stills were off gets none.
function queueStill(db: Db, slot: string, token: string, stills: StillsActivation | undefined, now: number): void {
  if (!stillsActive(db, stills, now)) {
    return;
  }
  const qualifies = db.first<{ qualifies: number }>(
    `SELECT CASE WHEN ${stillQualifiesSql("r")} THEN 1 ELSE 0 END AS qualifies FROM remote_media r
			WHERE r.id = CAST(?1 AS INTEGER)`,
    slot,
  );
  if (qualifies?.qualifies === 1) {
    db.run(
      "INSERT INTO remote_media_stills (token, state, claims, due_at, still_charge) VALUES (?1, 'queued', 0, ?2, 0)",
      token,
      now,
    );
  }
}

function stillKeyKept(db: Db, token: string, attempt: string, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM remote_media_stills WHERE token = ?1 AND attempt = ?2
				AND (state = 'stored' OR (state = 'queued' AND outcome IS NULL AND ?3 < claimed_at + ${STILL_ROUND_MS}))`,
      token,
      attempt,
      now,
    ) !== undefined
  );
}

// ---- Maintenance

export type RemoteMediaDeletion = { token: string; keys: string[] };

export type RemoteMediaMaintenance = {
  status: "settling" | "ready" | "unset";
  deletions: RemoteMediaDeletion[][];
  validation: RemoteMediaDeletion[];
  validationRestore: number | null;
  sweep: string | null;
  counts: {
    expired: number;
    walked: number;
    retired: number;
    aged: number;
    reclaimed: number;
    backfilled: number;
    restored: number;
  };
  drift: RemoteMediaUsage | null;
  usage: RemoteMediaUsage;
};

function keysOf(token: string): string[] {
  return [remoteFileKey(token, "full"), remoteFileKey(token, "still")];
}

// At most two keys an object, so a group of DELETE_BATCH stays within R2_DELETE_KEYS.
function deletionKeys(token: string, still: { state: string | null; attempt: string | null }): string[] {
  if (still.state === "stored" && still.attempt !== null) {
    return [remoteFileKey(token, "full"), remoteFileKey(token, `s${still.attempt}`)];
  }
  return still.state === null ? keysOf(token) : [remoteFileKey(token, "full")];
}

// A delete that keeps failing is tried again in ever smaller groups until it is alone; neither group hides the other.
function dueDeletions(db: Db, now: number): RemoteMediaDeletion[][] {
  type Due = { token: string; still_state: string | null; attempt: string | null };
  const retried = db.all<Due & { attempts: number }>(
    `SELECT o.token, o.delete_attempts AS attempts, st.state AS still_state, st.attempt
		FROM (SELECT token, delete_attempts, due_at FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_RETRY_INDEX}
			WHERE state = 'doomed' AND delete_attempts > 0 AND due_at <= ?1 ORDER BY due_at LIMIT ${RETRY_BATCH}) o
		LEFT JOIN remote_media_stills st ON st.token = o.token
		ORDER BY o.due_at`,
    now,
  );
  const fewest = Math.min(...retried.map((row) => row.attempts));
  const retry = retried
    .filter((row) => row.attempts === fewest)
    .slice(0, Math.max(1, RETRY_BATCH >> Math.min(fewest - 1, DELETE_SPLITS)));
  const fresh = db.all<Due>(
    `SELECT o.token, st.state AS still_state, st.attempt
		FROM (SELECT token, due_at FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_DUE_INDEX}
			WHERE state = 'doomed' AND delete_attempts = 0 AND due_at <= ?1 ORDER BY due_at LIMIT ?2) o
		LEFT JOIN remote_media_stills st ON st.token = o.token
		ORDER BY o.due_at`,
    now,
    DELETE_BATCH - retry.length,
  );
  return [fresh, retry]
    .filter((group) => group.length > 0)
    .map((group) =>
      group.map(({ token, still_state, attempt }) => ({
        token,
        keys: deletionKeys(token, { state: still_state, attempt }),
      })),
    );
}

function validityWalk(db: Db, now: number): number {
  const cursor = state(db, STATE.walk) ?? "0";
  const from = isIntegerKey(cursor) ? cursor : "0";
  const rows = db.all<{ id: string; eligible: number }>(
    `SELECT CAST(r.id AS TEXT) AS id, ${slotEligibleSql("r")}
			AND (r.kind <> 'emoji' OR coalesce(r.seen_at, r.enqueued_at) >= ?2) AS eligible
		FROM (SELECT id FROM remote_media WHERE id > CAST(?1 AS INTEGER) ORDER BY id LIMIT ${VALIDITY_WALK}) w
		CROSS JOIN remote_media r ON r.id = w.id`,
    from,
    now - EMOJI_UNSEEN_MS,
  );
  let retired = 0;
  for (const row of rows) {
    if (row.eligible !== 1) {
      deleteSlot(db, row.id, now);
      retired++;
    }
  }
  setState(db, STATE.walk, rows.length < VALIDITY_WALK ? "0" : (rows.at(-1)?.id ?? "0"));
  return retired;
}

// An unsuspended account's images return with its next refresh.
function suspendedWalk(db: Db, now: number): number {
  const stored = state(db, STATE.suspended) ?? "";
  const cursor = /^\d{18}$/.test(stored) ? stored : "";
  const accounts = db.all<{ id: string }>(
    `SELECT a.id FROM accounts a INDEXED BY accounts_suspended WHERE ${suspendedSql("a")} AND a.id > ?1
		ORDER BY a.id LIMIT ${SUSPENDED_ACCOUNTS}`,
    cursor,
  );
  let retired = 0;
  let last = cursor;
  let whole = true;
  for (const { id } of accounts) {
    const slots = db.all<{ id: string }>(
      `SELECT CAST(id AS TEXT) AS id FROM remote_media INDEXED BY ${REMOTE_MEDIA_ACCOUNT_INDEX} WHERE account_id = ?1 LIMIT ?2`,
      id,
      SUSPENDED_SLOTS - retired + 1,
    );
    if (retired + slots.length > SUSPENDED_SLOTS) {
      whole = false;
      break;
    }
    for (const slot of slots) {
      deleteSlot(db, slot.id, now);
      retired++;
    }
    last = id;
  }
  setState(db, STATE.suspended, whole && accounts.length < SUSPENDED_ACCOUNTS ? "" : last);
  return retired;
}

// After a restore the cutoff is the restore: the settle period outlasts any put of theirs.
function expireReservations(db: Db, now: number, cutoff = now - LATE_PUT_MS): number {
  const rows = db.all<{ token: string }>(
    `SELECT token FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_RESERVED_INDEX}
		WHERE state = 'reserved' AND claimed_at < ?1 ORDER BY claimed_at LIMIT ${RESERVATION_EXPIRY_BATCH}`,
    cutoff,
  );
  for (const { token } of rows) {
    doomObject(db, token, now, true);
  }
  return rows.length;
}

// A file is stored after its attachment row was created, so it is older than the retention too (Mastodon: created
// and updated before it).
function retentionWalk(db: Db, now: number, days: number): number {
  if (days === 0) {
    return 0;
  }
  const rows = ["attachment", "thumbnail"].flatMap((kind) =>
    db.all<{ slot_id: string | null }>(
      `SELECT CAST(slot_id AS TEXT) AS slot_id FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_STORED_INDEX}
			WHERE state = 'stored' AND kind = ?1 AND stored_at < ?2 ORDER BY kind, stored_at LIMIT ${RETENTION_BATCH / 2}`,
      kind,
      now - days * DAY_MS,
    ),
  );
  let retired = 0;
  for (const { slot_id } of rows) {
    if (slot_id !== null) {
      deleteSlot(db, slot_id, now);
      retired++;
    }
  }
  return retired;
}

function demand(db: Db, now: number): number {
  const rows = [0, 1].flatMap((lane) =>
    db.all<{ kind: string; category: string }>(
      `SELECT r.kind, r.category FROM (SELECT id FROM remote_media INDEXED BY ${REMOTE_MEDIA_DUE_INDEX}
				WHERE lane = ?2 AND due_at <= ?1 ORDER BY lane, due_at, id LIMIT ?3) w
			CROSS JOIN remote_media r ON r.id = w.id`,
      now,
      lane,
      lane === 0 ? LANE0_CLAIMS : LANE1_CLAIMS,
    ),
  );
  return rows.reduce(
    (sum, row) => sum + (reservationOf(row.kind as RemoteFileKind, row.category as RemoteCategory) ?? 0),
    0,
  );
}

function reclaim(db: Db, cap: number, now: number): number {
  const need = demand(db, now);
  const counted = usage(db);
  if (counted.bytes + need <= cap - LANE1_HEADROOM) {
    return 0;
  }
  let projected = counted.bytes - counted.doomed;
  let victims = 0;
  // The configuration keeps the cap at least REMOTE_MEDIA_CACHE_MIN_BYTES, so the threshold is positive.
  const target = Math.min(0.9 * cap, cap - LANE1_HEADROOM);
  for (const kind of RECLAIM_ORDER) {
    while (victims < RECLAIM_VICTIMS && projected + need > target) {
      const rows = db.all<{ token: string; slot_id: string | null; charge: number }>(
        `SELECT token, CAST(slot_id AS TEXT) AS slot_id, charge FROM remote_media_objects INDEXED BY ${REMOTE_OBJECTS_STORED_INDEX}
				WHERE kind = ?1 AND state = 'stored' ORDER BY stored_at LIMIT ?2`,
        kind,
        Math.min(50, RECLAIM_VICTIMS - victims),
      );
      if (rows.length === 0) {
        break;
      }
      for (const row of rows) {
        if (projected + need <= target) {
          break;
        }
        if (row.slot_id !== null) {
          deleteSlot(db, row.slot_id, now);
        } else {
          doomObject(db, row.token, now);
        }
        projected -= row.charge;
        victims++;
      }
    }
  }
  return victims;
}

type Backfill = {
  v: number;
  phase: "accounts" | "attachments" | "statuses";
  cursor: string;
  partial: { id: string; at: number; digest: string } | null;
  done: boolean;
};

// Arrival is not in id order, so the walk covers every status and keeps those within retention.
export const STATUS_BACKFILL_WINDOW = 1000;

// A verified change of address changes the domain, and with it every slot's key, so a saved position holds only for
// the same snapshot and domain.
function walkDigest(snapshot: string | null, domain: string): string {
  const value = `${domain}\n${snapshot ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `${hash.toString(16)}:${value.length}`;
}

// Each enqueued BACKFILL_DELAY_MS later, so fresh content goes first. A version other than COVERAGE_VERSION starts
// again from the top.
function backfill(db: Db, now: number, retentionDays: number): number {
  const saved = json<Backfill>(db, STATE.backfill);
  const fresh = saved.v !== COVERAGE_VERSION;
  if (!fresh && saved.done === true) {
    return 0;
  }
  const phase = !fresh && (saved.phase === "statuses" || saved.phase === "attachments") ? saved.phase : "accounts";
  // Ids are 18-digit text; the start of a walk is past all of them.
  const cursor =
    !fresh && typeof saved.cursor === "string" && /^\d{18}$/.test(saved.cursor) ? saved.cursor : "9".repeat(19);
  const partial =
    !fresh &&
    typeof saved.partial?.id === "string" &&
    /^\d{18}$/.test(saved.partial.id) &&
    saved.partial.id < cursor &&
    isTime(saved.partial.at) &&
    typeof saved.partial.digest === "string"
      ? saved.partial
      : null;
  const fromOf = (row: { id: string; emojis: string | null; domain: string }) =>
    partial?.id === row.id && partial.digest === walkDigest(row.emojis, row.domain) ? partial.at : 0;
  const stop = (row: { id: string; emojis: string | null; domain: string }, at: number) => ({
    id: row.id,
    at,
    digest: walkDigest(row.emojis, row.domain),
  });
  const record = (next: Omit<Backfill, "v">) =>
    setState(db, STATE.backfill, JSON.stringify({ v: COVERAGE_VERSION, ...next }));
  const due = now + BACKFILL_DELAY_MS;
  if (phase === "accounts") {
    const rows = db.all<{
      id: string;
      domain: string;
      avatar_url: string | null;
      header_url: string | null;
      emojis: string | null;
      available: number;
    }>(
      `SELECT a.id, a.domain, a.avatar_url, a.header_url, a.emojis, ${availableSql("a.id")} AS available
			FROM (SELECT id FROM accounts INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE id < ?1
				ORDER BY id DESC LIMIT ${BACKFILL_BATCH}) w
			CROSS JOIN accounts a ON a.id = w.id
			WHERE a.domain IS NOT NULL
			ORDER BY a.id DESC`,
      cursor,
    );
    let done = 0;
    let last = cursor;
    for (const row of rows) {
      const from = fromOf(row);
      if (from === 0 && usage(db).pending >= REMOTE_MEDIA_PENDING_LIMIT - 2) {
        record({ phase, cursor: last, partial: null, done: false });
        return done;
      }
      if (from === 0 && row.available === 1) {
        syncProfileFiles(db, row.id, { avatar: row.avatar_url, header: row.header_url }, now, due);
      }
      const stopped = noteEmojiSnapshot(db, row.emojis, row.domain, now, { due, from });
      if (stopped !== null) {
        record({ phase, cursor: last, partial: stop(row, stopped), done: false });
        return done;
      }
      last = row.id;
      done++;
    }
    const raw = windowOf(db, "accounts", cursor);
    const finished = raw.n < BACKFILL_BATCH;
    record(
      finished
        ? { phase: "attachments", cursor: "9".repeat(19), partial: null, done: false }
        : { phase, cursor: raw.last ?? last, partial: null, done: false },
    );
    return done;
  }
  if (phase === "attachments") {
    // Attachment ids are their arrival (domain/ids.ts remoteId: now << 16), so the retention bounds the walk.
    const oldest = retentionDays > 0 ? (BigInt(Math.max(now - retentionDays * DAY_MS, 0)) << 16n).toString() : "";
    const rows = db.all<{ id: string }>(
      `SELECT m.id FROM (SELECT id FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX} WHERE id < ?1 AND id >= ?2
				ORDER BY id DESC LIMIT ${BACKFILL_BATCH}) w
			CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = w.id
			WHERE m.file_token IS NULL AND m.status_id IS NOT NULL AND m.shown = 1
			ORDER BY m.id DESC`,
      cursor,
      oldest,
    );
    let done = 0;
    let last = cursor;
    for (const row of rows) {
      if (usage(db).pending >= REMOTE_MEDIA_PENDING_LIMIT - 2) {
        record({ phase, cursor: last, partial: null, done: false });
        return done;
      }
      syncAttachmentFiles(db, row.id, now, due);
      last = row.id;
      done++;
    }
    const raw = db.first<{ n: number; last: string | null }>(
      `SELECT count(*) AS n, min(id) AS last FROM (SELECT id FROM media_attachments INDEXED BY ${MEDIA_ID_INDEX}
					WHERE id < ?1 AND id >= ?2 ORDER BY id DESC LIMIT ${BACKFILL_BATCH})`,
      cursor,
      oldest,
    ) ?? { n: 0, last: null };
    record(
      raw.n < BACKFILL_BATCH
        ? { phase: "statuses", cursor: "9".repeat(19), partial: null, done: false }
        : { phase, cursor: raw.last ?? last, partial: null, done: false },
    );
    return done;
  }
  const arrived =
    retentionDays > 0 ? new Date(Math.max(now - retentionDays * 24 * 60 * 60 * 1000, 0)).toISOString() : "";
  const rows = db.all<{ id: string; emojis: string | null; domain: string }>(
    `SELECT s.id, s.emojis, au.domain
		FROM (SELECT id FROM statuses INDEXED BY ${STATUSES_ID_INDEX} WHERE id < ?1
			ORDER BY id DESC LIMIT ${STATUS_BACKFILL_WINDOW}) w
		CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = w.id
		CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX} ON au.id = s.account_id
		WHERE au.domain IS NOT NULL AND s.reblog_of_id IS NULL AND s.emojis IS NOT NULL AND s.created_at >= ?2
		ORDER BY s.id DESC LIMIT ${BACKFILL_BATCH}`,
    cursor,
    arrived,
  );
  let done = 0;
  let last = cursor;
  for (const row of rows) {
    const from = fromOf(row);
    const stopped = noteEmojiSnapshot(db, row.emojis, row.domain, now, { due, from });
    if (stopped !== null) {
      record({ phase, cursor: last, partial: stop(row, stopped), done: false });
      return done;
    }
    last = row.id;
    done++;
  }
  const raw = windowOf(db, "statuses", cursor, STATUS_BACKFILL_WINDOW);
  const next = rows.length === BACKFILL_BATCH ? last : (raw.last ?? last);
  const finished = rows.length < BACKFILL_BATCH && raw.n < STATUS_BACKFILL_WINDOW;
  record({ phase, cursor: finished ? "" : next, partial: null, done: finished });
  return done;
}

function windowOf(db: Db, table: "accounts" | "statuses", cursor: string, size = BACKFILL_BATCH) {
  const index = table === "accounts" ? ACCOUNTS_ID_INDEX : STATUSES_ID_INDEX;
  return (
    db.first<{ n: number; last: string | null }>(
      `SELECT count(*) AS n, min(id) AS last FROM (SELECT id FROM ${table} INDEXED BY ${index}
				WHERE id < ?1 ORDER BY id DESC LIMIT ${size})`,
      cursor,
    ) ?? { n: 0, last: null }
  );
}

type Audit = { cursor: string; bytes: number; doomed: number };

// A drift is only logged; nothing overwrites the counters.
function audit(db: Db): RemoteMediaUsage | null {
  const saved = json<Audit>(db, STATE.audit);
  const cursor = typeof saved.cursor === "string" && FILE_TOKEN.test(saved.cursor) ? saved.cursor : "";
  const chunk = db.first<{ n: number; bytes: number | null; doomed: number | null; last: string | null }>(
    `SELECT count(*) AS n, sum(charge) AS bytes, sum(CASE state WHEN 'doomed' THEN charge ELSE 0 END) AS doomed,
			max(token) AS last
		FROM (SELECT token, charge, state FROM remote_media_objects WHERE token > ?1 ORDER BY token LIMIT ${AUDIT_CHUNK})`,
    cursor,
  ) ?? { n: 0, bytes: 0, doomed: 0, last: null };
  const bytes = (cursor === "" ? 0 : (saved.bytes ?? 0)) + (chunk.bytes ?? 0);
  const doomed = (cursor === "" ? 0 : (saved.doomed ?? 0)) + (chunk.doomed ?? 0);
  if (chunk.n < AUDIT_CHUNK) {
    setState(db, STATE.audit, JSON.stringify({ cursor: "", bytes: 0, doomed: 0 }));
    const counted = usage(db);
    const pending =
      db.first<{ n: number }>(
        `SELECT count(*) AS n FROM remote_media INDEXED BY ${REMOTE_MEDIA_EXPIRY_INDEX} WHERE due_at IS NOT NULL`,
      )?.n ?? 0;
    const drift = { bytes: counted.bytes - bytes, doomed: counted.doomed - doomed, pending: counted.pending - pending };
    return drift.bytes === 0 && drift.doomed === 0 && drift.pending === 0 ? null : drift;
  }
  setState(db, STATE.audit, JSON.stringify({ cursor: chunk.last ?? "", bytes, doomed }));
  return null;
}

// The settle period outlasts any put of a restored reservation.
function validationCursor(db: Db): {
  restore: number | null;
  cursor: string;
  failedToken: string | null;
  failures: number;
  stillVariant: string | null;
  stillFailures: number;
} {
  const stored = json<{
    restore?: unknown;
    cursor?: unknown;
    failedToken?: unknown;
    failures?: unknown;
    stillVariant?: unknown;
    stillFailures?: unknown;
  }>(db, STATE.validation);
  return {
    restore: isTime(stored.restore) ? stored.restore : null,
    cursor: typeof stored.cursor === "string" && FILE_TOKEN.test(stored.cursor) ? stored.cursor : "",
    failedToken:
      typeof stored.failedToken === "string" && FILE_TOKEN.test(stored.failedToken) ? stored.failedToken : null,
    // Two counts, so a named still's failures never spend the allowance of `full`.
    failures: isTime(stored.failures) ? stored.failures : 0,
    stillVariant:
      typeof stored.stillVariant === "string" &&
      stored.stillVariant.startsWith("s") &&
      STILL_ATTEMPT.test(stored.stillVariant.slice(1))
        ? stored.stillVariant
        : null,
    stillFailures: isTime(stored.stillFailures) ? stored.stillFailures : 0,
  };
}

function validationBatch(db: Db, now: number, restoredAt: number): { batch: RemoteMediaDeletion[]; restored: number } {
  const restored = expireReservations(db, now, restoredAt);
  // A bookmark taken mid-validation rewinds the walk, so a cursor of another restore starts again.
  const progress = validationCursor(db);
  const cursor = progress.restore === restoredAt ? progress.cursor : "";
  if (progress.restore !== restoredAt) {
    writeState(db, STATE.validation, { restore: restoredAt, cursor });
  }
  const rows = db.all<{ token: string; still: number; named: string | null }>(
    `SELECT o.token, o.still_type IS NOT NULL AS still,
			(SELECT st.attempt FROM remote_media_stills st WHERE st.token = o.token AND st.state = 'stored') AS named
		FROM remote_media_objects o INDEXED BY ${REMOTE_OBJECTS_VALIDATION_INDEX}
		WHERE state = 'stored' AND token > ?1 ORDER BY token LIMIT ${VALIDATION_HEADS}`,
    cursor,
  );
  const batch: RemoteMediaDeletion[] = [];
  let heads = 0;
  for (const row of rows) {
    const keys = row.still === 1 ? keysOf(row.token) : [remoteFileKey(row.token, "full")];
    if (row.named !== null && STILL_ATTEMPT.test(row.named)) {
      keys.push(remoteFileKey(row.token, `s${row.named}`));
    }
    if (heads + keys.length > VALIDATION_HEADS) {
      break;
    }
    heads += keys.length;
    batch.push({ token: row.token, keys });
  }
  return { batch, restored };
}

// A restore younger than REMOTE_SETTLE_MS stops the round before any write.
export const maintainRemoteMedia = writeOperation.atStoreTime("now")<
  { now: number; restoredAt: Marker; cap: number; retentionDays?: number },
  RemoteMediaMaintenance
>((db, { now, restoredAt: restore, cap, retentionDays: retention }) => {
  const counts = { expired: 0, walked: 0, retired: 0, aged: 0, reclaimed: 0, backfilled: 0, restored: 0 };
  const empty = (status: RemoteMediaMaintenance["status"]): RemoteMediaMaintenance => ({
    status,
    deletions: [],
    validation: [],
    validationRestore: null,
    sweep: null,
    counts,
    drift: null,
    usage: usage(db),
  });
  if (!isTime(now) || !isTime(cap) || instanceDomain(db) === null) {
    return empty("unset");
  }
  const restoredAt = restoreTime(restore);
  if (restoredAt !== null && now - restoredAt < REMOTE_SETTLE_MS) {
    return empty("settling");
  }
  let validation: RemoteMediaDeletion[] = [];
  const validated = Number(state(db, STATE.validated) ?? "-1");
  if (restoredAt !== null && restoredAt > validated) {
    const started = validationBatch(db, now, restoredAt);
    validation = started.batch;
    counts.restored = started.restored;
    if (validation.length === 0) {
      setState(db, STATE.validated, String(restoredAt));
      writeState(db, STATE.validation, { restore: restoredAt, cursor: "" });
    }
  }
  const days =
    isTime(retention) && retention <= MEDIA_CACHE_RETENTION_MAX_DAYS ? retention : MEDIA_CACHE_RETENTION_DEFAULT_DAYS;
  setState(db, STATE.retention, String(days));
  counts.expired = expireReservations(db, now);
  counts.retired = validityWalk(db, now) + suspendedWalk(db, now);
  counts.aged = retentionWalk(db, now, days);
  counts.backfilled = backfill(db, now, days);
  // Caching off reclaims nothing: what is cached stays, and its slots are kept for when caching is on again.
  counts.reclaimed = cap < REMOTE_MEDIA_CACHE_MIN_BYTES ? 0 : reclaim(db, cap, now);
  const drift = audit(db);
  // At most once an hour: a sweep that fails costs one round an hour.
  const sweep = json<{ at: number; cursor: string }>(db, STATE.sweep);
  const sweepCursor = typeof sweep.cursor === "string" ? sweep.cursor : "";
  const sweepDue = !isTime(sweep.at) || now - sweep.at >= ORPHAN_SWEEP_MS;
  if (sweepDue) {
    setState(db, STATE.sweep, JSON.stringify({ at: now, cursor: sweepCursor }));
  }
  return {
    status: "ready",
    deletions: dueDeletions(db, now),
    validation,
    validationRestore: validation.length > 0 ? restoredAt : null,
    sweep: sweepDue ? sweepCursor : null,
    counts,
    drift,
    usage: usage(db),
  };
});

export const confirmRemoteMediaDeleted = writeOperation.atStoreTime("now")<
  { results: readonly { token: string; deleted: boolean }[]; now: number },
  { confirmed: number }
>((db, { results, now }) => {
  let confirmed = 0;
  for (const result of listOf(results).slice(0, 2 * DELETE_BATCH)) {
    const token = result?.token;
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- unchecked RPC input
    const deleted = result?.deleted === true;
    if (typeof token !== "string") {
      continue;
    }
    const row = db.first<{ charge: number; delete_attempts: number }>(
      "SELECT charge, delete_attempts FROM remote_media_objects WHERE token = ?1 AND state = 'doomed'",
      token,
    );
    if (row === undefined) {
      continue;
    }
    if (deleted) {
      db.run("DELETE FROM remote_media_objects WHERE token = ?1", token);
      chargeObject(db, token, { bytes: -row.charge, doomed: -row.charge });
      confirmed++;
    } else if (isTime(now)) {
      const attempts = Math.min(row.delete_attempts + 1, REMOTE_MEDIA_DELETE_ATTEMPTS);
      const wait = Math.min(DELETE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 30), DELETE_BACKOFF_MAX_MS);
      db.run(
        "UPDATE remote_media_objects SET delete_attempts = ?2, due_at = ?3 WHERE token = ?1",
        token,
        attempts,
        now + wait,
      );
    }
  }
  return { confirmed };
});

export type ValidationHead = "present" | "missing" | "unknown";

export type ValidationResult = { token: string; heads: readonly { variant: string; head: ValidationHead }[] };

// A result of an earlier restore's batch, or of a completed walk, changes nothing. A failed head counts as missing
// after VALIDATION_FAILURES in a row, so it never holds the walk back (the cache is disposable). A still result never
// dooms `full`.
export const recordRemoteMediaValidation = writeOperation.atStoreTime("now")<
  { restore: number; results: readonly ValidationResult[]; now: number; restoredAt: Marker },
  { status: "recorded"; reset: number; stills: number } | { status: "stale" }
>((db, { restore, results, now, restoredAt }) => {
  const progress = validationCursor(db);
  const validated = Number(state(db, STATE.validated) ?? "-1");
  if (!isTime(restore) || !isTime(now) || progress.restore !== restore || validated >= restore) {
    return { status: "stale" };
  }
  if (restoreTime(restoredAt) !== restore) {
    return { status: "stale" };
  }
  let reset = 0;
  let stills = 0;
  let last = progress.cursor;
  let failures = {
    token: progress.failedToken,
    object: progress.failures,
    stillVariant: progress.stillVariant,
    still: progress.stillFailures,
  };
  const none = { token: null, object: 0, stillVariant: null, still: 0 };
  const missing = (token: string) => {
    const slot = db.first<{ id: string; url: string; host: string }>(
      `SELECT CAST(r.id AS TEXT) AS id, r.url, r.host FROM remote_media_objects o CROSS JOIN remote_media r ON r.id = o.slot_id
			WHERE o.token = ?1 AND o.state = 'stored'`,
      token,
    );
    doomObject(db, token, now);
    if (slot !== undefined && !resetSlot(db, slot.id, slot.url, slot.host, now)) {
      db.run(
        `UPDATE remote_media SET token = NULL, ext = NULL, still_ext = NULL, still_key = NULL, still_blurhash = NULL,
					stored_at = NULL, failed_at = ?2 WHERE id = CAST(?1 AS INTEGER)`,
        slot.id,
        now,
      );
    }
    reset++;
  };
  const failedOut = (token: string, variant: string): boolean => {
    const held = failures.token === token ? failures : { ...none, token };
    if (variant === "object") {
      failures = { ...held, object: held.object + 1 };
      return failures.object >= VALIDATION_FAILURES;
    }
    const still = held.stillVariant === variant ? held.still + 1 : 1;
    failures = { ...held, object: 0, stillVariant: variant, still };
    return still >= VALIDATION_FAILURES;
  };
  for (const result of listOf(results).slice(0, VALIDATION_HEADS)) {
    const token = result?.token;
    if (typeof token !== "string" || !FILE_TOKEN.test(token) || token <= last) {
      continue;
    }
    const heads = new Map<string, ValidationHead>();
    for (const entry of listOf(result.heads).slice(0, 3)) {
      const head = entry?.head;
      if (
        typeof entry?.variant === "string" &&
        REMOTE_VARIANT.test(entry.variant) &&
        (head === "present" || head === "missing" || head === "unknown")
      ) {
        heads.set(entry.variant, head);
      }
    }
    const full = heads.get("full") ?? "unknown";
    const legacy = heads.get("still");
    const named = [...heads].find(([variant]) => variant !== "full" && variant !== "still");
    // As an earlier release counted any failed head of the object first.
    if (full === "unknown" || legacy === "unknown") {
      if (!failedOut(token, "object")) {
        break;
      }
      missing(token);
    } else if (full === "missing" || legacy === "missing") {
      missing(token);
    } else if (named !== undefined && named[1] !== "present") {
      // A result naming an attempt the stored row no longer names is stale.
      const row = namedStill(db, token, named[0].slice(1));
      if (row !== undefined) {
        if (named[1] === "unknown" && !failedOut(token, named[0])) {
          break;
        }
        resetNamedStill(db, token, row.still_charge, now);
        stills++;
      }
    }
    last = token;
    failures = none;
  }
  writeState(db, STATE.validation, {
    restore,
    cursor: last,
    failedToken: failures.token,
    failures: failures.object,
    stillVariant: failures.stillVariant,
    stillFailures: failures.still,
  });
  return { status: "recorded", reset, stills };
});

// Safe because the ledger records every token before its put (MEDIA-2). Checkpointed only once nothing of the page is
// left to delete, so a page whose delete failed is listed again.
export const remoteMediaOrphans = writeOperation.atStoreTime("now")<
  { keys: readonly { key: string; uploaded: number }[]; cursor: string | null; now: number },
  { orphans: string[] }
>((db, { keys, cursor, now }) => {
  const orphans: string[] = [];
  for (const entry of listOf(keys).slice(0, 1000)) {
    const match = typeof entry?.key === "string" ? /^remote\/([A-Za-z0-9_-]{32,64})\/([^/]+)$/.exec(entry.key) : null;
    const variant = match?.[2] ?? "";
    if (match === null || !REMOTE_VARIANT.test(variant) || !isTime(entry.uploaded) || !isTime(now)) {
      continue;
    }
    const still = variant !== "full" && variant !== "still";
    if (still ? entry.uploaded >= now - LATE_PUT_MS : entry.uploaded > now - ORPHAN_GRACE_MS) {
      continue;
    }
    const token = match[1] ?? "";
    const held = db.first("SELECT 1 AS x FROM remote_media_objects WHERE token = ?1", token) !== undefined;
    if (held && still) {
      if (!stillKeyKept(db, token, variant.slice(1), now)) {
        orphans.push(entry.key);
      }
    } else if (!held && entry.uploaded <= now - ORPHAN_GRACE_MS) {
      orphans.push(entry.key);
    }
  }
  if (orphans.length === 0) {
    sweepCheckpoint(db, cursor);
  }
  return { orphans };
});

export const remoteMediaSwept = writeOperation.atStoreTime("now")<
  { cursor: string | null; now: number },
  { swept: boolean }
>((db, { cursor }) => {
  sweepCheckpoint(db, cursor);
  return { swept: true };
});

function sweepCheckpoint(db: Db, cursor: string | null): void {
  const sweep = json<{ at: number }>(db, STATE.sweep);
  setState(
    db,
    STATE.sweep,
    JSON.stringify({
      at: isTime(sweep.at) ? sweep.at : 0,
      cursor: typeof cursor === "string" && cursor.length <= 1024 ? cursor : "",
    }),
  );
}

// ---- Presentation

export type CachedImages = ReadonlyMap<string, { avatar?: string; header?: string }>;

export const CACHED_IMAGE_BYTES = 64 + 1 + 4 + 1 + 4;
export const CACHED_IMAGE_KINDS = ["avatar", "header"] as const;
export const CACHED_IMAGE_COLUMNS = fixedColumns(
  {
    owner: "cm.owner_id",
    kind: "cm.kind",
    packed: "cm.token || ':' || cm.ext || ':' || COALESCE(cm.still_ext, '')",
  },
  { owner: 18, kind: 6, packed: CACHED_IMAGE_BYTES },
);

// A stale URL shows nothing cached; a local account owns no slot (ID-3). Availability and reject_media withhold the
// images whether or not a slot is still stored (MEDIA-7).
function cachedImagesSql(): string {
  return `SELECT ${selectSql(CACHED_IMAGE_COLUMNS.columns)}
		FROM json_each(?1) c CROSS JOIN (SELECT value AS kind FROM json_each(?2)) k
		CROSS JOIN remote_media cm INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX} ON cm.owner_id = c.value AND cm.kind = k.kind
		WHERE cm.token IS NOT NULL AND ${slotOwnsSql("cm")}`;
}

export function cachedImagesOf(db: Db, ids: readonly string[]): CachedImages {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return new Map();
  }
  const rows = db.all<{ owner: string; kind: string; packed: string }>(
    cachedImagesSql(),
    JSON.stringify(unique),
    JSON.stringify(CACHED_IMAGE_KINDS),
  );
  const out = new Map<string, { avatar?: string; header?: string }>();
  for (const row of rows) {
    const entry = out.get(row.owner) ?? {};
    if (row.kind === "avatar" || row.kind === "header") {
      entry[row.kind] = row.packed;
    }
    out.set(row.owner, entry);
  }
  return out;
}

const REMOTE_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set(Object.values(REMOTE_MEDIA_TYPES));

export const CACHED_MEDIA_BYTES = 64 + 1 + 4 + 1 + 4 + 1 + 33 + 1 + BLURHASH_BYTES;

// As cachedImageUrls, the one decision of cached against remote for the file.
export function cachedMediaUrls(
  packed: string | null,
  origin: string,
): { image: string; still: string | null; stillBlurhash: string | null } | null {
  if (typeof packed !== "string" || packed.length > CACHED_MEDIA_BYTES) {
    return null;
  }
  const space = packed.indexOf(" ");
  const head = space < 0 ? packed : packed.slice(0, space);
  const [token = "", ext = "", stillExt = "", stillKey = "", ...rest] = head.split(":");
  if (
    rest.length > 0 ||
    !FILE_TOKEN.test(token) ||
    !REMOTE_MEDIA_EXTENSIONS.has(ext) ||
    (stillExt !== "" && !REMOTE_MEDIA_EXTENSIONS.has(stillExt)) ||
    (stillKey !== "" &&
      (stillExt === "" || stillKey === "full" || stillKey === "still" || !REMOTE_VARIANT.test(stillKey)))
  ) {
    return null;
  }
  const image = `${origin}/media/r/${token}/full.${ext}`;
  const still =
    stillExt === "" ? null : `${origin}/media/r/${token}/${stillKey === "" ? "still" : stillKey}.${stillExt}`;
  return {
    image,
    still,
    stillBlurhash: stillKey === "" || space < 0 ? null : storedBlurhash(packed.slice(space + 1)),
  };
}

// The one decision of cached against remote: a presenter shows the cached copy exactly when this gives URLs.
export function cachedImageUrls(packed: string | null, origin: string): { image: string; still: string } | null {
  if (typeof packed !== "string" || packed.length > CACHED_IMAGE_BYTES) {
    return null;
  }
  const [token = "", ext = "", still = ""] = packed.split(":");
  if (
    !FILE_TOKEN.test(token) ||
    !REMOTE_MEDIA_EXTENSIONS.has(ext) ||
    (still !== "" && !REMOTE_MEDIA_EXTENSIONS.has(still))
  ) {
    return null;
  }
  const image = `${origin}/media/r/${token}/full.${ext}`;
  return { image, still: still === "" ? image : `${origin}/media/r/${token}/still.${still}` };
}

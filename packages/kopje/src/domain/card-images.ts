import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { FILE_TOKEN } from "../platform/media-files";
import {
  blurhashPastBoundSql,
  CARD_IMAGE_DUE_INDEX,
  CARD_IMAGE_EXPIRY_INDEX,
  CARD_IMAGE_LINK_INDEX,
  CARD_IMAGE_MAX_ATTEMPTS,
  CARD_IMAGE_PENDING_INDEX,
  CARD_IMAGE_STORED_ID_INDEX,
  CARD_IMAGE_STORED_INDEX,
  cardImageEdgeSql,
  cardImagePastBoundSql,
  cardUrlPastSql,
  SAFE_INTEGER_MAX,
  storedCountSql,
} from "../platform/stored-bounds";
import { allocateLocalId } from "./ids";
import { setState, state } from "./kopje-state";
import { MEDIA_TOKEN_FREE_SQL, ORPHAN_GRACE_MS } from "./media";
import { mediaDeleteOperation, writeOperation } from "./operation";

// Card images (Mastodon's PreviewCard image, app/models/preview_card.rb remotable_attachment :image, v4.7.5): the
// Store's part and the only writer of card_images; federation/card-images.ts is the Worker's round. The claim's order
// and bounds are in docs/threat-model.md (Card images) and its delays in docs/mastodon-deviations.md.

export const CARD_IMAGE_HOLD_MS = 5 * 60 * 1000;
export const CARD_IMAGE_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const CARD_IMAGE_EXPIRE_BATCH = 500;
export const CARD_IMAGE_CLAIM_WALK = 64;
export const CARD_IMAGE_GC_WALK = 64;
export const CARD_IMAGE_GC_BACKLOG = 100;
export const CARD_IMAGE_ROUND_CLAIMS = 3;
export const CARD_IMAGE_BACKOFF_STEPS = 8;

const GC_CURSOR = "card_images_gc_cursor";
const CARD_TRANSFORMS = "images_card_transforms:";
const DOMAIN = /^[a-z0-9.-]{1,253}$/;
const SNOWFLAKE = /^\d{18}$/;

const isTime = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function monthName(now: number): string {
  return `${CARD_TRANSFORMS}${iso(now).slice(0, 7)}`;
}

function used(db: Db, now: number): number {
  const value = Number(state(db, monthName(now)) ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : SAFE_INTEGER_MAX;
}

export function linkCardImage(db: Db, statusId: string, fresh: number, now: number): void {
  const found = db.first<{ id: string }>(
    `SELECT i.id FROM status_cards c CROSS JOIN card_images i INDEXED BY ${CARD_IMAGE_STORED_INDEX}
			ON i.source_url = c.image_url AND i.stored_at > ?2
		WHERE c.status_id = ?1 AND c.image_url <> '' AND CAST(i.source_url AS BLOB) = CAST(c.image_url AS BLOB)
			AND i.stored_at IS NOT NULL
		ORDER BY i.stored_at DESC LIMIT 1`,
    statusId,
    fresh,
  );
  const pending =
    found ??
    db.first<{ id: string }>(
      `SELECT i.id FROM status_cards c CROSS JOIN card_images i INDEXED BY ${CARD_IMAGE_PENDING_INDEX}
				ON i.source_url = c.image_url
			WHERE c.status_id = ?1 AND c.image_url <> '' AND CAST(i.source_url AS BLOB) = CAST(c.image_url AS BLOB)
				AND i.due_at IS NOT NULL
			LIMIT 1`,
      statusId,
    );
  let id = pending?.id;
  if (id === undefined) {
    if (db.first("SELECT 1 AS x FROM status_cards WHERE status_id = ?1 AND image_url <> ''", statusId) === undefined) {
      return;
    }
    id = allocateLocalId(db, now);
    db.run(
      `INSERT INTO card_images (id, source_url, due_at, enqueued_at)
			SELECT ?2, image_url, ?3, ?3 FROM status_cards WHERE status_id = ?1 AND image_url <> ''`,
      statusId,
      id,
      now,
    );
  }
  db.run("UPDATE status_cards SET image_id = ?2 WHERE status_id = ?1 AND image_url <> ''", statusId, id);
  joinCardImage(db, statusId, now);
}

// A row past the bounds trigger's predicate is skipped: updating it would abort the card's record or copy.
export function joinCardImage(db: Db, statusId: string, now: number): void {
  db.run(
    `UPDATE card_images SET enqueued_at = ?2
		WHERE id = (SELECT image_id FROM status_cards WHERE status_id = ?1) AND due_at IS NOT NULL
			AND enqueued_at < ?2 AND NOT (${cardImagePastBoundSql("card_images")})`,
    statusId,
    now,
  );
}

export type CardImageClaim = { id: string; claim: number; token: string; sourceUrl: string };

export type CardImageClaims = {
  domain: string | null;
  claims: CardImageClaim[];
  expired: number;
  collected: number;
  paused: boolean;
  dropped: number;
};

const ID_SQL = `CASE WHEN typeof(id) = 'text' AND length(CAST(id AS BLOB)) = 18 AND id NOT GLOB '*[^0-9]*' THEN id END`;

type Walked = {
  id: string | null;
  held: number;
  due: number;
  past: number;
  url: string | null;
  attempts: number | null;
  claim: number | null;
  enqueued: number | null;
};

// An open hold is never dropped, whatever else it holds: its claim's record may still store over it.
const OPEN_HOLD_SQL = `(typeof(attempts) = 'integer' AND attempts > 0 AND typeof(due_at) = 'integer' AND due_at > ?2)`;

const WALKED = `${ID_SQL} AS id, CASE WHEN NOT (${cardUrlPastSql("source_url", false)}) THEN source_url END AS url,
	${storedCountSql("attempts", CARD_IMAGE_MAX_ATTEMPTS)} AS attempts, ${storedCountSql("claim")} AS claim,
	${storedCountSql("enqueued_at")} AS enqueued`;

// The id is qualified: a bare one names WALKED's projection, which the index does not order. The walk and the delete of
// the rows whose id fails its projection share this tail, so in one transaction they pick the same rows.
const WALK_SQL = `INDEXED BY ${CARD_IMAGE_EXPIRY_INDEX} WHERE due_at IS NOT NULL AND enqueued_at >= ?1
	ORDER BY enqueued_at DESC, card_images.id DESC LIMIT ${CARD_IMAGE_CLAIM_WALK}`;

// ?1 is unused, so it binds as WALK_SQL does.
const DUE_SQL = `INDEXED BY ${CARD_IMAGE_DUE_INDEX} WHERE due_at IS NOT NULL AND due_at <= ?2
	AND ?1 IS NOT NULL ORDER BY due_at, card_images.id LIMIT ${CARD_IMAGE_CLAIM_WALK}`;

const UNREFERENCED = `NOT EXISTS (SELECT 1 FROM status_cards INDEXED BY ${CARD_IMAGE_LINK_INDEX} WHERE image_id = ?1)`;

const DUE_BACKLOG_SQL = `SELECT count(*) AS n FROM (SELECT 1 FROM media_orphans INDEXED BY media_orphans_due
	WHERE delete_after <= ?1 LIMIT ${CARD_IMAGE_GC_BACKLOG})`;

const GC_WALK_SQL = `SELECT id, NOT EXISTS (SELECT 1 FROM status_cards INDEXED BY ${CARD_IMAGE_LINK_INDEX}
		WHERE image_id = i.id) AS orphan
	FROM card_images i INDEXED BY ${CARD_IMAGE_STORED_ID_INDEX}
	WHERE i.stored_at IS NOT NULL AND i.id > ?1 ORDER BY i.id LIMIT ${CARD_IMAGE_GC_WALK}`;

// media_orphans is shared with the media sweep, so it is read and written at the Store's time.
function collect(db: Db, storeNow: number): number | null {
  const due = db.first<{ n: number }>(DUE_BACKLOG_SQL, iso(storeNow))?.n ?? CARD_IMAGE_GC_BACKLOG;
  if (due >= CARD_IMAGE_GC_BACKLOG) {
    return null;
  }
  const stored = state(db, GC_CURSOR) ?? "";
  const cursor = SNOWFLAKE.test(stored) ? stored : "";
  const rows = db.all<{ id: string; orphan: number }>(GC_WALK_SQL, cursor);
  let collected = 0;
  for (const row of rows) {
    if (row.orphan !== 1) {
      continue;
    }
    db.run(
      `INSERT OR REPLACE INTO media_orphans (file_token, media_id, delete_after)
			SELECT token, id, ?2 FROM card_images WHERE id = ?1 AND stored_at IS NOT NULL`,
      row.id,
      iso(storeNow),
    );
    db.run("DELETE FROM card_images WHERE id = ?1 AND stored_at IS NOT NULL", row.id);
    collected++;
  }
  setState(db, GC_CURSOR, rows.length < CARD_IMAGE_GC_WALK ? "" : (rows.at(-1)?.id ?? ""));
  return collected;
}

export const claimCardImages = mediaDeleteOperation.atStoreTime("storeNow")<
  { now: number; storeNow: number; tokens: readonly string[]; share: number },
  CardImageClaims
>((db, { now, storeNow, tokens, share }) => {
  const out: CardImageClaims = { domain: null, claims: [], expired: 0, collected: 0, paused: false, dropped: 0 };
  const domain = db.first<{ value: SqlStorageValue }>(
    "SELECT value FROM instance_settings WHERE name = 'domain'",
  )?.value;
  if (
    typeof domain !== "string" ||
    !DOMAIN.test(domain) ||
    !isTime(now) ||
    now > SAFE_INTEGER_MAX - CARD_IMAGE_HOLD_MS
  ) {
    return out;
  }
  out.domain = domain;
  const cutoff = now - CARD_IMAGE_EXPIRE_MS;
  out.expired = db.run(
    `DELETE FROM card_images WHERE id IN (SELECT id FROM card_images INDEXED BY ${CARD_IMAGE_EXPIRY_INDEX}
				WHERE due_at IS NOT NULL AND enqueued_at < ?1 ORDER BY enqueued_at LIMIT ${CARD_IMAGE_EXPIRE_BATCH})
			AND NOT ${OPEN_HOLD_SQL}`,
    cutoff,
    now,
  );
  const collected = collect(db, storeNow);
  out.paused = collected === null;
  out.collected = collected ?? 0;
  const shareLeft = Number.isSafeInteger(share) && share > 0 ? Math.max(0, share - used(db, now)) : 0;
  const given: unknown[] = (Array.isArray(tokens) ? tokens : []).slice(0, CARD_IMAGE_ROUND_CLAIMS);
  const claimable = Math.min(given.length, shareLeft);
  if (claimable === 0) {
    return out;
  }
  const read = (rows: string): Walked[] => {
    const walked = db.all<Walked>(
      `SELECT ${WALKED}, ${OPEN_HOLD_SQL} AS held, due_at <= ?2 AS due,
		${cardImagePastBoundSql("card_images")} AS past FROM card_images ${rows}`,
      cutoff,
      now,
    );
    if (walked.some((row) => row.id === null && row.held !== 1)) {
      db.run(
        `DELETE FROM card_images WHERE id IN (SELECT id FROM card_images ${rows}) AND ${ID_SQL} IS NULL AND NOT ${OPEN_HOLD_SQL}`,
        cutoff,
        now,
      );
    }
    return walked;
  };
  let next = 0;
  const consider = (row: Walked): boolean => {
    const { id, held, due, past, url, attempts, claim, enqueued } = row;
    if (id === null || held === 1) {
      return true;
    }
    const drop = () => {
      out.dropped++;
      db.run("DELETE FROM card_images WHERE id = ?1", id);
      return true;
    };
    // Dropped by key before any update could abort the claim on it.
    if (past === 1) {
      return drop();
    }
    if (due !== 1) {
      return true;
    }
    if (url === null || attempts === null || claim === null || enqueued === null || enqueued < cutoff) {
      return drop();
    }
    if (attempts >= CARD_IMAGE_MAX_ATTEMPTS || claim + 1 > SAFE_INTEGER_MAX) {
      return drop();
    }
    if (db.first(`SELECT 1 AS x WHERE ${UNREFERENCED}`, id) !== undefined) {
      return drop();
    }
    const token = given[next++];
    if (
      typeof token !== "string" ||
      !FILE_TOKEN.test(token) ||
      db.first(`SELECT 1 AS x WHERE ${MEDIA_TOKEN_FREE_SQL}`, token) === undefined
    ) {
      return next < given.length;
    }
    const claimed = db.first<{ claim: number }>(
      `UPDATE card_images SET claim = claim + 1, attempts = attempts + 1, due_at = ?2 WHERE id = ?1
			RETURNING claim`,
      id,
      now + CARD_IMAGE_HOLD_MS,
    )!.claim;
    db.run(
      "INSERT INTO media_orphans (file_token, media_id, delete_after) VALUES (?1, ?2, ?3)",
      token,
      id,
      iso(storeNow + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS),
    );
    out.claims.push({ id, claim: claimed, token, sourceUrl: url });
    return out.claims.length < claimable && next < given.length;
  };
  const walk = read(WALK_SQL);
  if (walk.every(consider) && walk.length === CARD_IMAGE_CLAIM_WALK && next === 0) {
    read(DUE_SQL).every(consider);
  }
  return out;
});

export type CardImageFence = { id: string; claim: number; token: string };

const FENCE = `SELECT 1 AS x FROM card_images WHERE id = ?1 AND claim = ?2 AND attempts > 0 AND due_at IS NOT NULL
	AND stored_at IS NULL AND EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?3 AND media_id = ?1)`;

function fenced(db: Db, fence: CardImageFence): boolean {
  const { id, claim, token } = fence;
  return (
    typeof id === "string" &&
    typeof token === "string" &&
    isTime(claim) &&
    db.first(FENCE, id, claim, token) !== undefined
  );
}

export const admitCardImage = writeOperation<CardImageFence, { held: boolean }>((db, fence) => ({
  held: fenced(db, fence),
}));

export type CardImageStart = { status: "ok" } | { status: "budget" } | { status: "lost" };

// Images may bill a claim's two outputs (WebP and RGBA) as one: the card counter is a ceiling.
export const startCardImage = writeOperation<CardImageFence & { share: number; now: number }, CardImageStart>(
  (db, input) => {
    if (!fenced(db, input) || !isTime(input.now)) {
      return { status: "lost" };
    }
    const count = used(db, input.now);
    if (!Number.isSafeInteger(input.share) || count + 1 > input.share) {
      return { status: "budget" };
    }
    const date = new Date(input.now);
    const previous = iso(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).slice(0, 7);
    db.run(
      "DELETE FROM kopje_state WHERE substr(name, 1, ?1) = ?2 AND substr(name, ?1 + 1, 7) < ?3",
      CARD_TRANSFORMS.length,
      CARD_TRANSFORMS,
      previous,
    );
    setState(db, monthName(input.now), String(count + 1));
    return { status: "ok" };
  },
);

export type CardImageOutcome =
  | { kind: "stored"; width: number; height: number; blurhash: string | null }
  | { kind: "none" }
  | { kind: "unattempted" }
  | { kind: "released" };

export function cardImageBackoffMs(claim: number): number {
  return CARD_IMAGE_HOLD_MS * 2 ** Math.min(Math.max(claim - 1, 0), CARD_IMAGE_BACKOFF_STEPS);
}

// workerd binds every number as REAL: cast back before cardImageEdgeSql judges it.
const edgeOf = (value: unknown): number | null => (Number.isSafeInteger(value) ? (value as number) : null);

export const recordCardImage = writeOperation<
  CardImageFence & { outcome: CardImageOutcome; now: number },
  { held: boolean }
>((db, input) => {
  const { id, claim, token, now } = input;
  if (!fenced(db, input) || !isTime(now)) {
    return { held: false };
  }
  const outcome: CardImageOutcome =
    typeof input.outcome === "object" && input.outcome !== null ? input.outcome : { kind: "none" };
  if (outcome.kind === "released") {
    db.run("UPDATE card_images SET attempts = attempts - 1, due_at = ?2 WHERE id = ?1", id, now);
    return { held: true };
  }
  if (outcome.kind === "unattempted") {
    db.run(
      `UPDATE card_images SET attempts = attempts - 1, due_at = min(due_at + ?2,
			CASE WHEN typeof(enqueued_at) = 'integer' THEN max(?3, enqueued_at + ${CARD_IMAGE_EXPIRE_MS - 2 * CARD_IMAGE_HOLD_MS})
				ELSE due_at + ?2 END, ${SAFE_INTEGER_MAX}) WHERE id = ?1`,
      id,
      cardImageBackoffMs(claim),
      now,
    );
    return { held: true };
  }
  const stored =
    outcome.kind === "stored" &&
    db.run(
      `UPDATE card_images SET token = (SELECT file_token FROM media_orphans WHERE file_token = ?3 AND media_id = ?1),
				width = ${cardImageEdgeSql("CAST(?4 AS INTEGER)")}, height = ${cardImageEdgeSql("CAST(?5 AS INTEGER)")},
				blurhash = CASE WHEN ${blurhashPastBoundSql("?6")} THEN NULL ELSE ?6 END,
				stored_at = ?7, due_at = NULL, attempts = 0
			WHERE id = ?1 AND claim = ?2 AND ${cardImageEdgeSql("CAST(?4 AS INTEGER)")} IS NOT NULL
				AND ${cardImageEdgeSql("CAST(?5 AS INTEGER)")} IS NOT NULL`,
      id,
      claim,
      token,
      edgeOf(outcome.width),
      edgeOf(outcome.height),
      typeof outcome.blurhash === "string" ? outcome.blurhash : null,
      now,
    ) > 0;
  if (stored) {
    db.run("DELETE FROM media_orphans WHERE file_token = ?1 AND media_id = ?2", token, id);
  } else {
    db.run("DELETE FROM card_images WHERE id = ?1", id);
  }
  return { held: true };
});

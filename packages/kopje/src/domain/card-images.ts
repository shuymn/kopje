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

// Card images (Mastodon's PreviewCard image, app/models/preview_card.rb remotable_attachment :image, LIMIT, v4.7.5):
// the Store's part, the only module that writes card_images (migration 0070_card_images). The Worker's part, a cron
// round that fetches, re-encodes and stores each image, is federation/card-images.ts. A row holds one image source
// URL, pending or stored; status_cards rows name it (image_id, no foreign key) as copies do (domain/link-cards.ts
// recordCard, the donor copy):
//
// - Record (link-cards.ts recordCard, linkCardImage): an attached card with an image_url takes a stored row of that URL
//   stored within CARD_FRESH_MS, else a pending one, whose enqueued_at moves to now (joinCardImage, also called by the
//   link-card walk's donor copy: its rank and its day run from the last card that needs it), else a new pending row:
//   at most one row written.
// - A claim (claimCardImages, one per round, at every share, so the expiry and GC run at 0 too) first expires at most
//   CARD_IMAGE_EXPIRE_BATCH pending rows enqueued (or last joined) more than CARD_IMAGE_EXPIRE_MS ago (never one whose
//   hold is open by its typed values), then, only while fewer than CARD_IMAGE_GC_BACKLOG tombstones are due, collects
//   at most CARD_IMAGE_GC_WALK stored rows from its cursor (a row no status_cards row names gets a tombstone due at
//   once and is deleted), then walks at most CARD_IMAGE_CLAIM_WALK pending rows within their day by (enqueued_at, id)
//   from the latest. Among them, a row whose id fails its projection is deleted first unless its hold is open by its
//   typed values; then a row with an open hold is skipped, a row past a stored bound is deleted (C1), a row whose
//   due_at is still ahead (a refunded claim's wait) is skipped, and each other is deleted (unreferenced: C0; given up
//   or a counter past its range: C1) or claimed with one of the Worker's tokens, until the round's claims, the tokens
//   or the month's share (C2, read at the claim) run out; a token any owner holds (MEDIA_TOKEN_FREE_SQL, C3) leaves its
//   row due. When that window was full and held no row to claim, the claim walks at most CARD_IMAGE_CLAIM_WALK more
//   rows, the due ones by (due_at, id) as main walks them, by the same rules (one past its day dropped). Apart from
//   those deletes, the rows after that point are untouched. The latest first: a due row is claimed in a round that
//   starts no claim after a stopping one and has a claim, a token and share left once the due rows of the window above
//   it take theirs, or by the fallback once none of them can be claimed; a release or refund never changes a row's
//   rank. Under a backlog the oldest rows wait and expire instead, and newer rows refunded at every claim delay an
//   older one by a bounded number of rounds, which can outlast a row near the end of its day
//   (docs/mastodon-deviations.md, the card image entry).
// - A claim inserts its tombstone (media_orphans: token, id, due CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS after it), so a
//   put that lands after the claim ends is deleted by reconciliation (mastodon/media.ts reconcileMedia); a stored
//   record moves the token to the row and deletes the tombstone in one transaction.
// - The fence (FENCE): the row is pending with the claim's number and an open attempt, and the claim's tombstone (its
//   token and the row's id) exists. admitCardImage checks it as a write (the admissions before the preflight info() and
//   the put), startCardImage also charges one transformation to the month's card counter (images_card_transforms, apart
//   from IMAGES_MONTHLY_TRANSFORMS), once before each of a claim's two Images outputs (its WebP and its RGBA, which
//   Images may bill as one: the counter is a ceiling), recordCardImage records: stored, none (the row deleted, copies
//   keep their dangling id), released (a claim the round never started: its attempt given back and due_at now, as if
//   unclaimed) or unattempted (started and refunded: its attempt given back and due_at cardImageBackoffMs(claim) past
//   the claim's hold end, but never later than a hold before the row's day ends, or the record's own time when that is
//   later, capped at the safe integer, so a row whose every claim is started and refunded, with rounds a hold apart, is
//   claimed 10 times within 24 hours and an 11th at the day's exact end, as test/card-images.test.ts derives). A
//   refunded claim's fence stays open until the next claim, as on main, where the next tick's claim closes it; the wait
//   only delays that claim. After a lost claim and a refunded one, the row has an attempt left and a due_at ahead, so
//   it reads as an open hold and the expiry keeps it until its wait ends: new with the wait (a refund on main is due at
//   once), and ended a hold before the row's day ends, or at the record when that is later. Only the claim's own Worker
//   holds that fence and records once, and a late put goes through the claim's tombstone.

export const CARD_IMAGE_HOLD_MS = 5 * 60 * 1000;
export const CARD_IMAGE_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const CARD_IMAGE_EXPIRE_BATCH = 500;
export const CARD_IMAGE_CLAIM_WALK = 64;
export const CARD_IMAGE_GC_WALK = 64;
// Equal to media.ts RECONCILE_BATCH, one reconciliation run's tombstones (test/card-images.test.ts pins them equal).
export const CARD_IMAGE_GC_BACKLOG = 100;
export const CARD_IMAGE_ROUND_CLAIMS = 3;
// The doublings of a refunded claim's wait: the claim-th refund of a row waits CARD_IMAGE_HOLD_MS × 2^min(claim − 1,
// CARD_IMAGE_BACKOFF_STEPS) past its hold end, the longest with its hold under CARD_IMAGE_EXPIRE_MS
// (test/card-images.test.ts derives it).
export const CARD_IMAGE_BACKOFF_STEPS = 8;

const GC_CURSOR = "card_images_gc_cursor";
const CARD_TRANSFORMS = "images_card_transforms:";
const DOMAIN = /^[a-z0-9.-]{1,253}$/;
const SNOWFLAKE = /^\d{18}$/;

const isTime = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

// The card transformations charged in the month `now` is in (UTC).
function monthName(now: number): string {
  return `${CARD_TRANSFORMS}${iso(now).slice(0, 7)}`;
}

function used(db: Db, now: number): number {
  const value = Number(state(db, monthName(now)) ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : SAFE_INTEGER_MAX;
}

// ---- Record (domain/link-cards.ts recordCard)

// The image of the attached card of status ?1 linked in SQL from its image_url (never read into the Worker): a row of
// that URL stored after ?2 (now − CARD_FRESH_MS), the latest, else a pending one, else a new pending row ?2 due at
// ?3. Two seeks and at most one row written; nothing without an image_url.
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
  // A stored row found, or a row inserted above (enqueued at now), is not written.
  joinCardImage(db, statusId, now);
}

// A fresh card of status ?1 needs its pending image at ?2: the row's enqueued_at (its rank and the start of its day)
// moves to ?2. due_at, attempts and claim are kept, so a hold stays open, a refunded row keeps its wait (due_at,
// however often it is re-shared), and the attempts still cap its claims: a pending image lives while cards keep naming
// it within a day, at most one started claim per hold of it (a released one is due at once). Never moved back (an
// enqueued_at at or after ?2 stays). A row whose stored values fail the bounds trigger's predicate is skipped, never
// updated (the trigger would abort the card's record or copy). Called for a fresh card only (a record, the link-card
// walk's donor copy), never by an expiry. One key seek of status_cards and one of card_images.
export function joinCardImage(db: Db, statusId: string, now: number): void {
  db.run(
    `UPDATE card_images SET enqueued_at = ?2
		WHERE id = (SELECT image_id FROM status_cards WHERE status_id = ?1) AND due_at IS NOT NULL
			AND enqueued_at < ?2 AND NOT (${cardImagePastBoundSql("card_images")})`,
    statusId,
    now,
  );
}

// ---- The round's operations

export type CardImageClaim = { id: string; claim: number; token: string; sourceUrl: string };

export type CardImageClaims = {
  // The instance's domain, for the round's User-Agent; null: nothing was done.
  domain: string | null;
  claims: CardImageClaim[];
  expired: number;
  collected: number;
  // Whether the image GC paused for the reconciliation backlog.
  paused: boolean;
  dropped: number;
};

// A snowflake as read: 18 decimal digits as TEXT, else NULL.
const ID_SQL = `CASE WHEN typeof(id) = 'text' AND length(CAST(id AS BLOB)) = 18 AND id NOT GLOB '*[^0-9]*' THEN id END`;

type Walked = {
  id: string | null;
  // 1 when the row is an open hold, judged by its typed values (OPEN_HOLD_SQL).
  held: number;
  // 1 when the row is due.
  due: number;
  // 1 when a stored value of the row is past its bound (card_images_bounds_update's predicate).
  past: number;
  url: string | null;
  attempts: number | null;
  claim: number | null;
  enqueued: number | null;
};

// Whether the row is an open hold at ?2, by its typed values: an integer attempt open and an integer due time later than
// now. Such a row is never dropped, whatever else it holds, so its claim's record may still store over it.
const OPEN_HOLD_SQL = `(typeof(attempts) = 'integer' AND attempts > 0 AND typeof(due_at) = 'integer' AND due_at > ?2)`;

// The walk's projections: each NULL past its stored bound.
const WALKED = `${ID_SQL} AS id, CASE WHEN NOT (${cardUrlPastSql("source_url", false)}) THEN source_url END AS url,
	${storedCountSql("attempts", CARD_IMAGE_MAX_ATTEMPTS)} AS attempts, ${storedCountSql("claim")} AS claim,
	${storedCountSql("enqueued_at")} AS enqueued`;

// The walk's rows: the pending ones within their day (enqueued at or after ?1, the expiry's cutoff; the expiry takes
// the older ones), the one a card needed last first, ties by the higher id: a backward range of card_images_expiry,
// whose entries hold (enqueued_at, id) (card_images has no rowid; its key is id), without a sort. The id is qualified,
// since a bare one would name WALKED's projection, which the index does not order. Both statements that read it (the
// walk and the delete of the rows whose id fails its projection, before the loop changes any) take this tail, so with
// the same ?1 in one transaction they pick the same rows. At most CARD_IMAGE_CLAIM_WALK rows are read, rows not due
// (open holds) among them.
const WALK_SQL = `FROM card_images INDEXED BY ${CARD_IMAGE_EXPIRY_INDEX} WHERE due_at IS NOT NULL AND enqueued_at >= ?1
	ORDER BY enqueued_at DESC, card_images.id DESC LIMIT ${CARD_IMAGE_CLAIM_WALK}`;

// The fallback's rows, when the ranked walk read a full window and found none it could claim (every row held, waiting
// or dropped): the due ones by (due_at, id), the order main walks, at most CARD_IMAGE_CLAIM_WALK, a forward range of
// card_images_due without a sort (?2: now; ?1 unused, so it binds as the walk does). Held and waiting rows are not in
// the range, so it reads none the window skipped; one past its day is dropped, as the expiry would.
const DUE_SQL = `FROM card_images INDEXED BY ${CARD_IMAGE_DUE_INDEX} WHERE due_at IS NOT NULL AND due_at <= ?2
	AND ?1 IS NOT NULL ORDER BY due_at, card_images.id LIMIT ${CARD_IMAGE_CLAIM_WALK}`;

// Whether no status_cards row names the image ?1: one seek of the link index.
const UNREFERENCED = `NOT EXISTS (SELECT 1 FROM status_cards INDEXED BY ${CARD_IMAGE_LINK_INDEX} WHERE image_id = ?1)`;

// The bounded count of due tombstones: at most CARD_IMAGE_GC_BACKLOG index entries of media_orphans_due.
const DUE_BACKLOG_SQL = `SELECT count(*) AS n FROM (SELECT 1 FROM media_orphans INDEXED BY media_orphans_due
	WHERE delete_after <= ?1 LIMIT ${CARD_IMAGE_GC_BACKLOG})`;

// The stored rows the image GC walks from cursor ?1 ('' from the start): at most CARD_IMAGE_GC_WALK by id, each with
// whether it is unreferenced.
const GC_WALK_SQL = `SELECT id, NOT EXISTS (SELECT 1 FROM status_cards INDEXED BY ${CARD_IMAGE_LINK_INDEX}
		WHERE image_id = i.id) AS orphan
	FROM card_images i INDEXED BY ${CARD_IMAGE_STORED_ID_INDEX}
	WHERE i.stored_at IS NOT NULL AND i.id > ?1 ORDER BY i.id LIMIT ${CARD_IMAGE_GC_WALK}`;

// The image GC: when fewer than CARD_IMAGE_GC_BACKLOG tombstones are due at the Store's time `storeNow` (media_orphans
// is shared with the media sweep, which stamps and reconciles it on that clock), at most CARD_IMAGE_GC_WALK stored rows
// from the cursor, each unreferenced one given a tombstone due at once (its token and id, copied in SQL) and deleted;
// the cursor moves to the last row walked, or back to the start when fewer were left. Null when paused.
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

// See the module's head. `tokens`: the Worker's fresh file tokens, one per claim it may start (at most
// CARD_IMAGE_ROUND_CLAIMS are used); `share`: IMAGES_CARD_MONTHLY_TRANSFORMS. At most CARD_IMAGE_EXPIRE_BATCH +
// 2 × CARD_IMAGE_GC_WALK + 2 × CARD_IMAGE_CLAIM_WALK (the window and the fallback) + CARD_IMAGE_ROUND_CLAIMS rows
// written (759), and the cursor; at most 2 × CARD_IMAGE_CLAIM_WALK pending rows read, each re-read at most once by
// the delete of the rows whose id fails its projection. The tombstones (media_orphans) are read and written at the
// Store's time `storeNow`, as the media sweep's.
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
  const claimable = Math.min(CARD_IMAGE_ROUND_CLAIMS, given.length, shareLeft);
  // C2: with no share left, nothing is walked or claimed.
  if (claimable === 0) {
    return out;
  }
  // `select`: the rows' projections over `rows` (the window's or the fallback's).
  const read = (select: string, rows: string): Walked[] => {
    const walked = db.all<Walked>(select, cutoff, now);
    // A row whose id fails its projection (never, under the triggers) is deleted in SQL among the same rows, before the
    // loop changes any of them, unless it is an open hold.
    if (walked.some((row) => row.id === null && row.held !== 1)) {
      db.run(
        `DELETE FROM card_images WHERE id IN (SELECT id ${rows}) AND ${ID_SQL} IS NULL AND NOT ${OPEN_HOLD_SQL}`,
        cutoff,
        now,
      );
    }
    return walked;
  };
  let next = 0;
  // One row: false once the round's claims or the tokens are used up.
  const consider = (row: Walked): boolean => {
    const { id, held, due, past, url, attempts, claim, enqueued } = row;
    // Deleted above, or an open hold: skipped, without a write, keeping its rank.
    if (id === null || held === 1) {
      return true;
    }
    const drop = () => {
      out.dropped++;
      db.run("DELETE FROM card_images WHERE id = ?1", id);
      return true;
    };
    // C1: a stored value past its bound (a due time that is not an integer included), dropped by key before any update
    // could abort the claim on it.
    if (past === 1) {
      return drop();
    }
    // Not due yet (a refunded claim's wait, by due_at): skipped, keeping its rank.
    if (due !== 1) {
      return true;
    }
    // C1: a counter past its range, given up, or past its day (only the fallback reads one); C0: unreferenced.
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
    // C3: a token that is not a server token, or that any owner holds, claims nothing; the row stays due.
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
  const walk = read(
    `SELECT ${WALKED}, ${OPEN_HOLD_SQL} AS held, due_at <= ?2 AS due,
		${cardImagePastBoundSql("card_images")} AS past ${WALK_SQL}`,
    WALK_SQL,
  );
  if (walk.every(consider) && walk.length === CARD_IMAGE_CLAIM_WALK && next === 0) {
    // E2: a full window with no row to claim; the due rows behind it, as main walks them.
    read(
      `SELECT ${WALKED}, ${OPEN_HOLD_SQL} AS held, due_at <= ?2 AS due,
		${cardImagePastBoundSql("card_images")} AS past ${DUE_SQL}`,
      DUE_SQL,
    ).every(consider);
  }
  return out;
});

export type CardImageFence = { id: string; claim: number; token: string };

// The claim `fence` names is still open: see the module's head.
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

// Admissions #1 and #3 (before the preflight info() and before the put): a write, so the Store refuses it in any
// maintenance, under the fence. Charges nothing.
export const admitCardImage = writeOperation<CardImageFence, { held: boolean }>((db, fence) => ({
  held: fenced(db, fence),
}));

export type CardImageStart = { status: "ok" } | { status: "budget" } | { status: "lost" };

// Admission #2, right before each Images output (as media.ts startTransforms): under the fence, one transformation
// charged to the card counter of the month `now` is in while it stays within `share`; counters before the previous
// month pruned.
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

// The wait past its hold end of a refunded claim numbered `claim`: CARD_IMAGE_HOLD_MS doubled per earlier claim of the
// row, at most CARD_IMAGE_BACKOFF_STEPS times.
export function cardImageBackoffMs(claim: number): number {
  return CARD_IMAGE_HOLD_MS * 2 ** Math.min(Math.max(claim - 1, 0), CARD_IMAGE_BACKOFF_STEPS);
}

// A stored edge as bound: workerd binds every number as REAL, cast back before cardImageEdgeSql judges it.
const edgeOf = (value: unknown): number | null => (Number.isSafeInteger(value) ? (value as number) : null);

// The outcome of one claim, under its fence (see the module's head). A stored outcome takes the claim's token from its
// tombstone in SQL and deletes the tombstone; a size the stored rule refuses records none (the tombstone kept, so the
// object put is deleted by reconciliation), and a blurhash it refuses is dropped.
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
    // Never started: the attempt given back and due at once, as if the claim had not been made.
    db.run("UPDATE card_images SET attempts = attempts - 1, due_at = ?2 WHERE id = ?1", id, now);
    return { held: true };
  }
  if (outcome.kind === "unattempted") {
    // Started and refunded: the attempt given back, due cardImageBackoffMs(claim) past the claim's hold end, so a row
    // that keeps being refunded takes geometrically fewer rounds, but never later than a hold before its day ends, or
    // the record's own time when that is later (the refund closes the claim): the wait never skips its last chance.
    // Capped at the safe integer.
    db.run(
      `UPDATE card_images SET attempts = attempts - 1, due_at = min(due_at + ?2,
			CASE WHEN typeof(enqueued_at) = 'integer' THEN max(?3, enqueued_at + ${CARD_IMAGE_EXPIRE_MS - CARD_IMAGE_HOLD_MS})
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

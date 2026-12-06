import { ACCOUNTS_ID_INDEX, CUSTOM_EMOJIS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { mediaUrl } from "../platform/media-files";
import type { ImportAuthority } from "../platform/store-admin";
import { MAX_ENABLED_EMOJIS, presentedCategory, storedMediaMeta } from "../platform/stored-bounds";
import { accessAdmin, oauthAdmin } from "./admin-authority";
import { admit, ARRAY_ANSWER_BYTES } from "./answer-budget";
import { type Credential, type Judged, unlessSuspended } from "./auth";
import { emojiHref, type EmojiTag, emojiTag } from "./custom-emojis";
import {
  chargeInstanceTransforms,
  EMOJI_RESERVATION_META,
  emojiReservationSql,
  insertReservation,
  mediaTokenTaken,
  TRANSFORMS_PER_EMOJI,
  WRITE_WINDOW_MS,
} from "./media";
import { DOOMED_AT, gcAtSet, SWEPT_AT } from "./media-gc";
import { logAction } from "./moderation-log";
import { mediaDeleteOperation, readOperation, writeOperation } from "./operation";

// Local custom emoji: the Access admin's uploads, changes and listing, the public list (GET /api/v1/custom_emojis) and
// the Emoji object (GET /emojis/:id). Snapshots and outbound tags: custom-emojis.ts.
//
// An emoji's image is an upload of the OAuth admin (the account that owns instance data), refused with `no-oauth-admin`
// when there is none. The upload goes reserve, re-encode, write, complete (mastodon/emoji-upload.ts): reserveEmoji
// authorizes, checks the shortcode and cap, charges the transformations and inserts the reservation (processed = 0, so
// never live under liveMediaSql; marked EMOJI_RESERVATION_META, so only the emoji operations act on it, and only on
// it); the Worker re-encodes and writes the files; completeEmoji promotes the row with its emoji row in one
// transaction, gc_at NULL, so a completed emoji image never carries a gc_at (MEDIA-2, MEDIA-5). A failure abandons the
// reservation, which the sweep deletes with a tombstone like any upload.
//
// Every write checks the Access admin in its transaction (AUTH-5) and is logged (CustomEmoji targets). Each runs at the
// Store's time (atStoreTime), so the writer deadline is judged on one clock.

export type AdminEmoji = {
  id: string;
  shortcode: string;
  url: string;
  static_url: string;
  // Judged again as decoded (presentedCategory): null when the stored value does not pass.
  category: string | null;
  visible_in_picker: boolean;
  disabled: boolean;
  created_at: string;
};

export type EmojiRefusal = {
  ok: false;
  code:
    | "wrong-authority"
    | "no-oauth-admin"
    | "shortcode-taken"
    | "emoji-limit"
    | "budget-exhausted"
    | "upload-expired"
    | "emoji-not-found"
    // The Worker's file token is taken: nothing charged or reserved; add it again.
    | "upload-retry";
  message: string;
};

function refusal(code: EmojiRefusal["code"], message: string): EmojiRefusal {
  return { ok: false, code, message };
}

const ACCESS_ONLY = "only an Access admin manages custom emoji";

type EmojiRow = {
  id: string;
  shortcode: string;
  url: string;
  category: string | null;
  visible_in_picker: number;
  disabled: number;
  created_at: string;
};

const ADMIN_COLUMNS = `e.id, e.shortcode, m.url, e.category, e.visible_in_picker, e.disabled, e.created_at`;

function adminEmoji(row: EmojiRow): AdminEmoji {
  return {
    id: row.id,
    shortcode: row.shortcode,
    url: row.url,
    static_url: row.url,
    category: presentedCategory(row.category),
    visible_in_picker: row.visible_in_picker === 1,
    disabled: row.disabled === 1,
    created_at: row.created_at,
  };
}

function emojiById(db: Db, id: string): AdminEmoji | null {
  const row = db.first<EmojiRow>(
    `SELECT ${ADMIN_COLUMNS} FROM custom_emojis e INDEXED BY ${CUSTOM_EMOJIS_ID_INDEX}
		CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.id WHERE e.id = ?`,
    id,
  );
  return row === undefined ? null : adminEmoji(row);
}

function enabledCount(db: Db): number {
  return db.first<{ n: number }>("SELECT count(*) AS n FROM custom_emojis WHERE disabled = 0")?.n ?? 0;
}

function enabledId(db: Db, shortcode: string): string | null {
  return (
    db.first<{ id: string }>(
      "SELECT id FROM custom_emojis INDEXED BY custom_emojis_enabled WHERE shortcode = ? AND disabled = 0",
      shortcode,
    )?.id ?? null
  );
}

// The cap is judged net of the row a replace disables in the same transaction.
function placeRefusal(db: Db, shortcode: string, replace: boolean): EmojiRefusal | null {
  const holder = enabledId(db, shortcode);
  if (holder !== null && !replace) {
    return refusal("shortcode-taken", `an enabled emoji is :${shortcode}: (add it with --replace to replace it)`);
  }
  if (enabledCount(db) - (holder === null ? 0 : 1) >= MAX_ENABLED_EMOJIS) {
    return refusal("emoji-limit", `at most ${MAX_ENABLED_EMOJIS} emoji are enabled; disable one first`);
  }
  return null;
}

export type EmojiReserved = { ok: true; id: string; deadline: number } | EmojiRefusal;

// Step 1. The two transformations are charged to the budget of the month of `storeNow` (`limit`:
// IMAGES_MONTHLY_TRANSFORMS, RES-6), and the reservation is stamped at `storeNow`. The answer's deadline is the route's
// own `now`, read right before the call, plus WRITE_WINDOW_MS, as reserveMedia answers: the route decides on its own
// clock whether to start its writes (MEDIA-2), whatever the clocks differ by; completeEmoji keeps the Store's limit,
// created_at plus it.
export const reserveEmoji = writeOperation.atStoreTime("storeNow")<
  {
    authority: ImportAuthority;
    token: string;
    shortcode: string;
    replace: boolean;
    limit: number;
    now: number;
    storeNow: number;
  },
  EmojiReserved
>((db, { authority, token, shortcode, replace, limit, now, storeNow }) => {
  const admin = accessAdmin(db, authority, ACCESS_ONLY);
  if (!admin.ok) {
    return admin;
  }
  const placed = placeRefusal(db, shortcode, replace);
  if (placed !== null) {
    return placed;
  }
  const owner = oauthAdmin(db);
  if (owner.accountId === null) {
    return refusal(
      "no-oauth-admin",
      `an emoji's image belongs to the OAuth admin, and there is none (${owner.status})`,
    );
  }
  // Before the charge, in this transaction.
  if (mediaTokenTaken(db, token)) {
    return refusal("upload-retry", "the upload could not be reserved; add the emoji again");
  }
  if (!chargeInstanceTransforms(db, TRANSFORMS_PER_EMOJI, limit, storeNow)) {
    return refusal("budget-exhausted", "this server's media processing budget for the month is used up");
  }
  const reserved = insertReservation(db, owner.accountId, token, storeNow, "emoji");
  if ("retry" in reserved) {
    // Thrown so the charge rolls back with it.
    throw new Error("the reservation token was taken within its transaction");
  }
  return { ok: true, id: reserved.ok, deadline: now + WRITE_WINDOW_MS };
});

type Size = { width: number; height: number };

export type EmojiCompleted = { ok: true; emoji: AdminEmoji } | EmojiRefusal;

// Step 3, idempotent: an existing emoji with this id answers as it is (the first answer may have been lost). Otherwise,
// in one transaction: the reservation is still open (this id and token, an emoji's reservation by emojiReservationSql,
// not doomed, not SWEPT_AT, within its writer deadline at `now`, unattached), the shortcode and cap are judged again,
// the row promoted (gc_at NULL), a replaced emoji disabled, and the emoji row written and logged. A refusal leaves the
// reservation for abandonEmoji.
export const completeEmoji = writeOperation.atStoreTime("now")<
  {
    authority: ImportAuthority;
    id: string;
    token: string;
    shortcode: string;
    category: string | null;
    visibleInPicker: boolean;
    replace: boolean;
    contentType: string;
    original: Size;
    small: Size;
    now: number;
  },
  EmojiCompleted
>((db, input) => {
  const admin = accessAdmin(db, input.authority, ACCESS_ONLY);
  if (!admin.ok) {
    return admin;
  }
  const done = emojiById(db, input.id);
  if (done !== null) {
    return { ok: true, emoji: done };
  }
  const row = db.first<{ uri: string }>(
    `SELECT a.uri FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id
		WHERE m.id = ?1 AND m.file_token = ?2 AND m.processed = 0 AND ${emojiReservationSql("m", "?6")}
			AND m.gc_at IS NOT ?3 AND m.gc_at IS NOT ?4 AND m.created_at > ?5 AND m.status_id IS NULL
			AND m.scheduled_status_id IS NULL`,
    input.id,
    input.token,
    DOOMED_AT,
    SWEPT_AT,
    iso(input.now - WRITE_WINDOW_MS),
    EMOJI_RESERVATION_META,
  );
  if (row === undefined) {
    return refusal("upload-expired", "the upload expired before it completed; add the emoji again");
  }
  const placed = placeRefusal(db, input.shortcode, input.replace);
  if (placed !== null) {
    return placed;
  }
  const origin = new URL(row.uri).origin;
  db.run(
    `UPDATE media_attachments SET url = ?1, preview_url = ?2, content_type = ?3, meta = ?4, processed = 1,
			${gcAtSet("NULL")} WHERE id = ?5`,
    mediaUrl(origin, input.token, "full", input.contentType),
    mediaUrl(origin, input.token, "small", input.contentType),
    input.contentType,
    storedMediaMeta(JSON.stringify({ original: input.original, small: input.small })),
    input.id,
  );
  const replaced = enabledId(db, input.shortcode);
  if (replaced !== null) {
    db.run("UPDATE custom_emojis SET disabled = 1 WHERE id = ?", replaced);
    logAction(db, admin.actor, "disable", { type: "CustomEmoji", id: replaced }, { replacedBy: input.id }, input.now);
  }
  db.run(
    `INSERT INTO custom_emojis (id, shortcode, category, visible_in_picker, disabled, created_at)
		VALUES (?, ?, ?, ?, 0, ?)`,
    input.id,
    input.shortcode,
    input.category,
    input.visibleInPicker ? 1 : 0,
    iso(input.now),
  );
  logAction(
    db,
    admin.actor,
    "create",
    { type: "CustomEmoji", id: input.id },
    { shortcode: input.shortcode, ...(replaced === null ? {} : { replaces: replaced }) },
    input.now,
  );
  return { ok: true, emoji: emojiById(db, input.id)! };
});

// abandoned: the reservation is doomed and its objects may go; kept: the emoji exists, or the row completed or belongs
// to another path, so its objects stay; gone: nothing refers to its objects.
export type EmojiAbandoned = "abandoned" | "kept" | "gone" | "denied";

// Only an emoji's reservation (emojiReservationSql) of this id and the Worker's own token, so no other upload in flight
// is touched; refused while the media rebuild holds its lease (mediaDeleteOperation). The reservation is judged before
// the doom, so no other row is ever answered `abandoned`, on which the route deletes its keys.
export const abandonEmoji = mediaDeleteOperation.atStoreTime("now")<
  { authority: ImportAuthority; id: string; token: string; now: number },
  EmojiAbandoned
>((db, { authority, id, token, now }) => {
  if (!accessAdmin(db, authority, ACCESS_ONLY).ok) {
    return "denied";
  }
  const row = db.first<{ processed: number; gc_at: string | null; emoji: number }>(
    `SELECT processed, gc_at, ${emojiReservationSql("m", "?3")} AS emoji
		FROM media_attachments m WHERE id = ?1 AND file_token = ?2`,
    id,
    token,
    EMOJI_RESERVATION_META,
  );
  if (row === undefined) {
    return "gone";
  }
  // MEDIA-5: any other row (emoji image, thumbnail, other type, a row with a URL, an ordinary image) is kept, its files
  // left to its own path and the sweep.
  if (row.emoji !== 1) {
    return "kept";
  }
  if (row.gc_at === DOOMED_AT || row.processed === 1) {
    return "abandoned";
  }
  db.run(
    `UPDATE media_attachments SET processed = 1, ${gcAtSet("?1")} WHERE id = ?2 AND status_id IS NULL`,
    iso(now),
    id,
  );
  return "abandoned";
});

export type EmojiChanges = { category?: string | null; visibleInPicker?: boolean; disabled?: boolean };

export type EmojiUpdated = { ok: true; emoji: AdminEmoji } | EmojiRefusal;

// Logged `update`, `disable` or `enable`. Enabling is refused while another emoji of the shortcode is enabled, or at
// the cap. Changing nothing logs nothing.
export const updateEmoji = writeOperation.atStoreTime("now")<
  { authority: ImportAuthority; id: string; changes: EmojiChanges; now: number },
  EmojiUpdated
>((db, { authority, id, changes, now }) => {
  const admin = accessAdmin(db, authority, ACCESS_ONLY);
  if (!admin.ok) {
    return admin;
  }
  const current = db.first<{ shortcode: string; category: string | null; visible_in_picker: number; disabled: number }>(
    "SELECT shortcode, category, visible_in_picker, disabled FROM custom_emojis WHERE id = ?",
    id,
  );
  if (current === undefined) {
    return refusal("emoji-not-found", `no custom emoji has id ${id}`);
  }
  const target = { type: "CustomEmoji" as const, id };
  if (changes.disabled === false && current.disabled === 1) {
    const placed = placeRefusal(db, current.shortcode, false);
    if (placed !== null) {
      return placed;
    }
    db.run("UPDATE custom_emojis SET disabled = 0 WHERE id = ?", id);
    logAction(db, admin.actor, "enable", target, { shortcode: current.shortcode }, now);
  } else if (changes.disabled === true && current.disabled === 0) {
    db.run("UPDATE custom_emojis SET disabled = 1 WHERE id = ?", id);
    logAction(db, admin.actor, "disable", target, { shortcode: current.shortcode }, now);
  }
  // A stored value is kept in SQL, never read into the Worker and bound again: an imported value of malformed UTF-8
  // would come back as replacement characters, past its CHECK.
  const category = changes.category !== undefined && changes.category !== current.category;
  const picker = changes.visibleInPicker === undefined ? current.visible_in_picker : changes.visibleInPicker ? 1 : 0;
  if (category || picker !== current.visible_in_picker) {
    db.run(
      `UPDATE custom_emojis SET category = CASE WHEN ?1 THEN ?2 ELSE category END, visible_in_picker = ?3
			WHERE id = ?4`,
      category ? 1 : 0,
      category ? (changes.category ?? null) : null,
      picker,
      id,
    );
    logAction(
      db,
      admin.actor,
      "update",
      target,
      {
        shortcode: current.shortcode,
        ...(category ? { category: changes.category ?? null } : {}),
        picker: picker === 1,
      },
      now,
    );
  }
  return { ok: true, emoji: emojiById(db, id)! };
});

const ADMIN_EMOJI_PAGE = 100;
const MAX_ADMIN_EMOJI_PAGE = 200;

// Enabled and disabled, oldest first, a primary-key range after `after`.
export const adminEmojis = readOperation<
  { after?: string; limit?: number },
  { emojis: AdminEmoji[]; next: string | null }
>((db, { after, limit }) => {
  const size = Math.min(Math.max(limit ?? ADMIN_EMOJI_PAGE, 1), MAX_ADMIN_EMOJI_PAGE);
  const rows = db.all<EmojiRow>(
    `SELECT ${ADMIN_COLUMNS} FROM custom_emojis e INDEXED BY ${CUSTOM_EMOJIS_ID_INDEX}
		CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.id
		WHERE e.id > ?1 ORDER BY e.id LIMIT ?2`,
    after ?? "",
    size,
  );
  return { emojis: rows.map(adminEmoji), next: rows.length === size ? (rows.at(-1)?.id ?? null) : null };
});

// REST::CustomEmojiSerializer (custom_emoji_serializer.rb:8-31): static_url is url (Kopje makes no still rendition, an
// accepted risk); category only when it passes presentedCategory, with featured after it as Mastodon pairs them;
// featured is false, as no category has a featured emoji.
export type ListedEmoji = {
  shortcode: string;
  url: string;
  static_url: string;
  visible_in_picker: true;
} & ({ category?: never; featured?: never } | { category: string; featured: false });

// CustomEmojisController#index (CustomEmoji.listed): local, enabled, visible in the picker, in shortcode order through
// custom_emojis_enabled (Mastodon's order is unspecified). RES-3: at most MAX_ENABLED_EMOJIS rows, each within 1,506
// JSON bytes with its separator (docs/threat-model.md), admitted whole within ARRAY_ANSWER_BYTES with no continuation;
// an entry whose url fails emojiHref is left out (HTML-3).
export const customEmojis = readOperation<{ credential: Credential | null }, Judged<ListedEmoji[]>>(
  (db, { credential }) =>
    // AUTH-2's anonymous routes: a suspended owner of the token sent is refused.
    unlessSuspended(db, credential, () => {
      const rows = db.all<{ shortcode: string; category: string | null; url: string }>(
        `SELECT e.shortcode, e.category, m.url FROM custom_emojis e INDEXED BY custom_emojis_enabled
		CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.id
		WHERE e.disabled = 0 AND e.visible_in_picker = 1 ORDER BY e.shortcode LIMIT ?`,
        MAX_ENABLED_EMOJIS,
      );
      const entries = rows.map((row): ListedEmoji | undefined => {
        const url = emojiHref(row.url);
        if (url === null) {
          return undefined;
        }
        const category = presentedCategory(row.category);
        return {
          shortcode: row.shortcode,
          url,
          static_url: url,
          visible_in_picker: true,
          ...(category === null ? {} : { category, featured: false as const }),
        };
      });
      return admit(entries, ARRAY_ANSWER_BYTES, true).items;
    }),
);

// EmojisController#show (CustomEmoji.local.find): disabled ones included; null when its url fails emojiHref or its time
// is not an instant (emojiTag).
export function localEmojiObjectOf(db: Db, id: string, origin: string): EmojiTag | null {
  const row = db.first<{ id: string; shortcode: string; created_at: string; content_type: string; url: string }>(
    `SELECT e.id, e.shortcode, e.created_at, m.content_type, m.url
			FROM custom_emojis e INDEXED BY ${CUSTOM_EMOJIS_ID_INDEX} CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.id WHERE e.id = ?`,
    id,
  );
  return row === undefined || emojiHref(row.url) !== row.url ? null : emojiTag(origin, row);
}

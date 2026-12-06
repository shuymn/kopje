import { CUSTOM_EMOJIS_ID_INDEX, MEDIA_FILE_TOKEN_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { boundedHref } from "../platform/http-url";
import { FILE_TOKEN } from "../platform/media-files";
import {
  EMOJI_CACHE_LIMIT,
  EMOJI_ENTRY_BYTES,
  EMOJI_SHORTCODE,
  EMOJI_SHORTCODE_LIMIT,
  EMOJI_URL_LIMIT,
  isEmojiUrl,
  LOCAL_EMOJI_SHORTCODE,
  MAX_EMOJIS,
} from "../platform/stored-bounds";
import { cachedImageUrls } from "./remote-media";

// Remote custom emoji (RES-2, HTML-3): the snapshot each object's Emoji tags leave, where Mastodon keeps a global
// (shortcode, domain) registry. Bounds and triggers: platform/stored-bounds.ts (EMOJI_COLUMNS); images: MEDIA-7.

export type EmojiCandidate = { shortcode: string; url: string };

// REST::CustomEmojiSerializer. static_url is the cached still, else url, where Mastodon serves a still it generates
// (an accepted risk); category is omitted, as Mastodon omits it when none is loaded.
export type CustomEmoji = { shortcode: string; url: string; static_url: string; visible_in_picker: true };

export function emojiHref(raw: string | null): string | null {
  const href = boundedHref(raw, EMOJI_URL_LIMIT);
  return href !== null && isEmojiUrl(href) ? href : null;
}

export function isShortcode(name: string): boolean {
  return name.length <= EMOJI_SHORTCODE_LIMIT && EMOJI_SHORTCODE.test(name);
}

// RES-2: linear, no pattern built from data. A superset of Mastodon's SCAN_RE (custom_emoji.rb:34-37), which asks for
// a boundary outside both colons: `:aa:bb:` references aa and bb here, neither there.
export function shortcodesIn(texts: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const text of texts) {
    const segments = text.split(":");
    for (let i = 1; i < segments.length - 1; i++) {
      const segment = segments[i]!;
      if (segment !== "" && isShortcode(segment)) {
        names.add(segment);
      }
    }
  }
  return names;
}

function entryBytes(shortcode: string, url: string, staticUrl = url): number {
  return EMOJI_ENTRY_BYTES + shortcode.length + url.length + staticUrl.length;
}

type EmojiCache = { packed: ReadonlyMap<number, string>; origin: string };

export function emojiCacheOf(value: string | null, origin: string): EmojiCache {
  const packed = new Map<number, string>();
  let entries: unknown;
  try {
    entries = value === null ? [] : JSON.parse(value);
  } catch {
    entries = [];
  }
  for (const entry of Array.isArray(entries) ? (entries as unknown[]) : []) {
    if (Array.isArray(entry) && entry.length === 2) {
      const [index, object] = entry as [unknown, unknown];
      if (Number.isInteger(index) && (index as number) >= 0 && (index as number) < EMOJI_CACHE_LIMIT) {
        if (typeof object === "string") {
          packed.set(index as number, object);
        }
      }
    }
  }
  return { packed, origin };
}

function emojiUrls(url: string, index: number, cache: EmojiCache | undefined): { url: string; static_url: string } {
  const cached =
    cache === undefined || index >= EMOJI_CACHE_LIMIT
      ? null
      : cachedImageUrls(cache.packed.get(index) ?? null, cache.origin);
  const image = cached === null ? null : emojiHref(cached.image);
  const still = cached === null ? null : emojiHref(cached.still);
  return image === null || still === null ? { url, static_url: url } : { url: image, static_url: still };
}

export function emojiSnapshot(
  candidates: readonly EmojiCandidate[],
  texts: readonly string[],
  bytes: number,
): string | null {
  const referenced = shortcodesIn(texts);
  const pairs: [string, string][] = [];
  const kept = new Set<string>();
  let size = 1;
  for (const { shortcode, url } of candidates) {
    if (kept.has(shortcode) || !referenced.has(shortcode)) {
      continue;
    }
    size += entryBytes(shortcode, url);
    if (pairs.length === MAX_EMOJIS || size > bytes) {
      break;
    }
    kept.add(shortcode);
    pairs.push([shortcode, url]);
  }
  return pairs.length === 0 ? null : JSON.stringify(pairs);
}

// HTML-3, RES-3. A stored value that is not a JSON array shows none, so a row never fails the request presenting it.
export function presentEmojis(stored: string | null, bytes: number, cache?: EmojiCache): CustomEmoji[] {
  let entries: unknown;
  try {
    entries = stored === null ? [] : JSON.parse(stored);
  } catch {
    entries = [];
  }
  const emojis: CustomEmoji[] = [];
  let size = 1;
  const list = Array.isArray(entries) ? (entries as unknown[]) : [];
  for (const [index, entry] of list.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      continue;
    }
    const [shortcode, raw] = entry as [unknown, unknown];
    if (typeof shortcode !== "string" || typeof raw !== "string") {
      continue;
    }
    const url = emojiHref(raw);
    if (url === null || !isShortcode(shortcode)) {
      continue;
    }
    const shown = emojiUrls(url, index, cache);
    size += entryBytes(shortcode, shown.url, shown.static_url);
    if (emojis.length === MAX_EMOJIS || size > bytes) {
      break;
    }
    emojis.push({ shortcode, ...shown, visible_in_picker: true });
  }
  return emojis;
}

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"/g;

// Read one literal at a time, never parsed whole, so at most one entry past the admitted ones is held.
export function referencedEmojis(
  stored: string | null,
  texts: readonly string[],
  bytes: number,
  cache?: EmojiCache,
): CustomEmoji[] {
  if (stored === null) {
    return [];
  }
  const referenced = shortcodesIn(texts);
  const literals = stored.matchAll(STRING_LITERAL);
  const emojis: CustomEmoji[] = [];
  let size = 1;
  for (let name = literals.next(), index = 0; name.done !== true; name = literals.next(), index++) {
    const url = literals.next();
    if (url.done === true) {
      break;
    }
    const shortcode = decodedString(name.value[0]);
    if (shortcode === null || !referenced.has(shortcode) || !isShortcode(shortcode)) {
      continue;
    }
    const href = emojiHref(decodedString(url.value[0]));
    if (href === null) {
      continue;
    }
    const shown = emojiUrls(href, index, cache);
    size += entryBytes(shortcode, shown.url, shown.static_url);
    if (emojis.length === MAX_EMOJIS || size > bytes) {
      break;
    }
    emojis.push({ shortcode, ...shown, visible_in_picker: true });
  }
  return emojis;
}

function decodedString(literal: string): string | null {
  try {
    const value = JSON.parse(literal) as unknown;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

// Poll#emojis (app/models/poll.rb:69-71): the status's emojis its choices reference, a subset of the status's.
export function pollEmojis(emojis: readonly CustomEmoji[], titles: readonly string[]): CustomEmoji[] {
  const referenced = shortcodesIn(titles);
  return emojis.filter((emoji) => referenced.has(emoji.shortcode));
}

// ---- Local custom emoji (local-emojis.ts)

// Names a local snapshot looks up at most (RES-2): the texts' first distinct shortcodes in the local grammar.
export const MAX_LOCAL_EMOJI_NAMES = 1024;

// Unlisted emoji are used, disabled ones are not, as Mastodon's CustomEmoji.from_text (status.rb:279-286).
export function localEmojiSnapshot(db: Db, texts: readonly string[], bytes: number): string | null {
  const names = [...shortcodesIn(texts)].filter((name) => LOCAL_EMOJI_SHORTCODE.test(name));
  if (names.length === 0) {
    return null;
  }
  // json_each drives the join (CROSS JOIN), one index search per name; no sort runs in SQLite.
  const rows = db
    .all<{ i: number; shortcode: string; url: string }>(
      `SELECT j.key AS i, e.shortcode, m.url FROM json_each(?1) j
			CROSS JOIN custom_emojis e INDEXED BY custom_emojis_enabled ON e.shortcode = j.value AND e.disabled = 0
			CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.id`,
      JSON.stringify(names.slice(0, MAX_LOCAL_EMOJI_NAMES)),
    )
    .toSorted((a, b) => a.i - b.i);
  const candidates = rows.flatMap((row) => {
    const url = emojiHref(row.url);
    return url === null ? [] : [{ shortcode: row.shortcode, url }];
  });
  return emojiSnapshot(candidates, texts, bytes);
}

// ActivityPub::EmojiSerializer (emoji_serializer.rb:8-30; its icon, image_serializer.rb:8-21).
export type EmojiTag = {
  id: string;
  type: "Emoji";
  name: string;
  updated: string;
  icon: { type: "Image"; mediaType: string; url: string };
};

// Disabled emoji are kept: the object shows what was posted.
export function localEmojiTags(db: Db, stored: string | null, origin: string, bytes: number): EmojiTag[] {
  const entries = presentEmojis(stored, bytes);
  const prefix = `${origin}/media/`;
  const tokens = entries.flatMap(({ url }) => {
    const match = url.startsWith(prefix) ? /^([^/]+)\/full\.(png|webp)$/.exec(url.slice(prefix.length)) : null;
    return match !== null && FILE_TOKEN.test(match[1]!) ? [match[1]!] : [];
  });
  if (tokens.length === 0) {
    return [];
  }
  const rows = db.all<{ url: string; content_type: string; id: string; shortcode: string; created_at: string }>(
    `SELECT m.url, m.content_type, e.id, e.shortcode, e.created_at FROM json_each(?1) j
		CROSS JOIN media_attachments m INDEXED BY ${MEDIA_FILE_TOKEN_INDEX} ON m.file_token = j.value
		CROSS JOIN custom_emojis e INDEXED BY ${CUSTOM_EMOJIS_ID_INDEX} ON e.id = m.id`,
    JSON.stringify(tokens.slice(0, MAX_EMOJIS)),
  );
  const byUrl = new Map(rows.map((row) => [row.url, row]));
  return entries.flatMap(({ shortcode, url }) => {
    const row = byUrl.get(url);
    const tag = row === undefined || row.shortcode !== shortcode ? null : emojiTag(origin, row);
    return tag === null ? [] : [tag];
  });
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;

// A stored value the 0055 CHECK should have refused drops the tag (or answers 404) rather than failing the document.
export function emojiInstant(stored: string): boolean {
  if (!INSTANT.test(stored)) {
    return false;
  }
  const ms = Date.parse(stored);
  return Number.isFinite(ms) && new Date(ms).toISOString() === stored;
}

export function emojiTag(
  origin: string,
  row: { id: string; shortcode: string; created_at: string; content_type: string; url: string },
): EmojiTag | null {
  if (!emojiInstant(row.created_at)) {
    return null;
  }
  return {
    id: `${origin}/emojis/${row.id}`,
    type: "Emoji",
    name: `:${row.shortcode}:`,
    updated: row.created_at,
    icon: { type: "Image", mediaType: row.content_type, url: row.url },
  };
}

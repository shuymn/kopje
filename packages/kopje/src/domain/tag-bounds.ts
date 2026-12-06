import { fromHex } from "../platform/dump-literals";
import { jsonBytes } from "./answer-budget";
import { MAX_TAG_LENGTH, TAG_NAME_BYTES, tagNameSql } from "./status-bounds";

// RES-3: the name bound of a hashtag Kopje lists and accepts for a follow or a feature: MAX_TAG_LENGTH code points and
// TAG_NAME_BYTES UTF-8 bytes, the bound tagNameSql reads a status's hashtags by. Mastodon sets none; past it is a 422
// (docs/mastodon-deviations.md, Hashtags). A listed name also round-trips through strict UTF-8 and holds no NUL, so the
// presented name is the stored bytes, escapes in JSON to TAG_NAME_JSON_BYTES at most and percent-encodes to 3 ×
// TAG_NAME_BYTES.
export const TAG_NAME_JSON_BYTES = 6 * MAX_TAG_LENGTH;
export const TAG_NAME_TOO_LONG = `Name is too long (maximum is ${MAX_TAG_LENGTH} characters)`;

const ENCODER = new TextEncoder();
const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function withinTagNameBound(name: string): boolean {
  return ENCODER.encode(name).length <= TAG_NAME_BYTES && [...name].length <= MAX_TAG_LENGTH;
}

// The hex of a stored name's bytes within tagNameSql's bound, else NULL (never read whole).
export function listedTagNameSql(column: string): string {
  return `hex(${tagNameSql(column)})`;
}

// Null when not well-formed UTF-8, holding a NUL, or past the bounds as decoded (an import's).
export function listedTagName(key: string | null): string | null {
  if (key === null || key === "") {
    return null;
  }
  let name: string;
  try {
    name = STRICT.decode(fromHex(key));
  } catch {
    return null;
  }
  return withinTagNameBound(name) && !name.includes("\0") && jsonBytes(name) - 2 <= TAG_NAME_JSON_BYTES ? name : null;
}

const LENIENT = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

// A v2 search hashtag from its key: the name decoded as the Store reads text (a malformed byte as U+FFFD), never left
// out, so the page's count is the rows consumed and a client advancing its offset neither repeats nor skips.
export function searchedTagKey(key: string): { name: string; key: string } {
  return { name: LENIENT.decode(fromHex(key)), key };
}

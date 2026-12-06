import { MAX_FIELD_NAME, MAX_FIELD_VALUE, MAX_FIELDS, VERIFIED_AT_JSON_BYTES } from "../src/domain/accounts";
import { jsonBytes } from "../src/domain/answer-budget";

// The most JSON a local account's fields present (RES-3), from their caps.

const C = "\u0001";

// A local field value at its bound that renderFieldValue links: a URL of MAX_FIELD_VALUE code units, its path '&'.
export function localLinkValue(i: number): string {
  const prefix = `https://x.test/${i}`;
  return prefix + "&".repeat(MAX_FIELD_VALUE - prefix.length);
}

// The most JSON a local field value presents (renderFieldValue): each code unit at most twice as a six-byte HTML
// escape, in at most (MAX_FIELD_VALUE + 1) / 9 links.
const LINK_MARKUP =
  '<a href="" target="_blank" rel="nofollow noopener noreferrer"><span class="invisible"></span><span class="ellipsis">' +
  '</span><span class="invisible"></span></a>';
export const LOCAL_FIELD_VALUE_JSON_MAX =
  2 + 12 * MAX_FIELD_VALUE + (jsonBytes(LINK_MARKUP) - 2) * Math.floor((MAX_FIELD_VALUE + 1) / ("http://".length + 2));

export const LOCAL_FIELDS_JSON_MAX =
  jsonBytes(
    Array.from({ length: MAX_FIELDS }, () => ({ name: C.repeat(MAX_FIELD_NAME), value: "", verified_at: "" })),
  ) +
  MAX_FIELDS * (LOCAL_FIELD_VALUE_JSON_MAX - 2 + VERIFIED_AT_JSON_BYTES - 2);

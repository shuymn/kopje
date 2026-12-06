import { railsBlank } from "./rails-blank";
import { rubyToI } from "./ruby-to-i";
import { MAX_UNTRUSTED_COUNT } from "./stored-bounds";

// A remote status's `likes` or `shares` as Mastodon 4.7.5 stores its count: totalItems read only from a collection that
// is a JSON object and assigned only when not nil, cast by ActiveModel's BigInteger and clamped to
// 0..MAX_UNTRUSTED_COUNT (test/fixtures/untrusted-counts.json, captured from Mastodon's image). So undefined when
// nothing is assigned (the stored count stays), null when the cast is nil (the stored count is cleared), else the
// count.
export function untrustedCount(collection: unknown): number | null | undefined {
  if (typeof collection !== "object" || collection === null || Array.isArray(collection)) {
    return undefined;
  }
  const value: unknown = (collection as Record<string, unknown>).totalItems;
  if (value === undefined || value === null) {
    return undefined;
  }
  let count: number;
  if (typeof value === "string") {
    if (railsBlank(value)) {
      return null;
    }
    count = rubyToI(value);
  } else if (typeof value === "number") {
    // A Float past its range (1e400) is Infinity, whose to_i raises FloatDomainError, which the cast rescues as nil.
    if (!Number.isFinite(value)) {
      return null;
    }
    count = Math.trunc(value);
  } else if (typeof value === "boolean") {
    count = value ? 1 : 0;
  } else {
    return null;
  }
  return Math.min(Math.max(count, 0), MAX_UNTRUSTED_COUNT);
}

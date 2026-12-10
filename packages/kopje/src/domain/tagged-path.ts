import { MAX_HASHTAG_NAME_LENGTH } from "./status-text";

// Mastodon's short_account_tag_url: /@acct/tagged/:tag, the hashtag percent-encoded.
export function taggedPath(acct: string, tag: string): string {
  return `/@${acct}/tagged/${encodeURIComponent(tag)}`;
}

// The page repeats the segment five times, within the markup allowance only for a bounded one. Mastodon serves any
// segment (config/routes.rb:167).
export function taggedSegmentServes(segment: string): boolean {
  return segment.length <= MAX_HASHTAG_NAME_LENGTH;
}

// Refuses a stored username such as `u/../v` or one holding `?` or `#`, and a hashtag `.` or `..`.
export function taggedRouteUrl(origin: string, acct: string, tag: string): string | undefined {
  if (acct === "" || acct.includes("/")) {
    return undefined;
  }
  const path = taggedPath(acct, tag);
  try {
    return new URL(origin + path).pathname === path ? `${origin}${path}` : undefined;
  } catch {
    return undefined;
  }
}

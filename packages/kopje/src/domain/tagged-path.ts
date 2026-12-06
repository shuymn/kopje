import { MAX_HASHTAG_NAME_LENGTH } from "./status-text";

// Mastodon's short_account_tag_url: /@acct/tagged/:tag, the hashtag percent-encoded.
export function taggedPath(acct: string, tag: string): string {
  return `/@${acct}/tagged/${encodeURIComponent(tag)}`;
}

// At most MAX_HASHTAG_NAME_LENGTH UTF-16 code units of the segment as requested, not its normalized key. The page
// repeats the segment in its heading and four links, which stay within the markup allowance only for a bounded segment
// (test/web-page-maxima.test.ts). Mastodon serves any segment (config/routes.rb:167); the hashtag page adds its own
// rule (tag-page-name.ts).
export function taggedSegmentServes(segment: string): boolean {
  return segment.length <= MAX_HASHTAG_NAME_LENGTH;
}

// Undefined unless a URL parser reads the URL back as the tagged route of `acct`: `acct` non-empty without `/`, and a
// pathname that parses back unchanged. Refuses a stored username such as `u/../v` or one holding `?` or `#`, and a
// hashtag `.` or `..`.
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

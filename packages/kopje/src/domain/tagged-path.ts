import { MAX_HASHTAG_NAME_LENGTH } from "./status-text";

// The path of an account's statuses with the hashtag `tag` (Mastodon's short_account_tag_url): /@acct/tagged/:tag,
// `acct` as the caller gives it and the hashtag percent-encoded. The profile's tagged tab, the Featured tab's links and
// the API's featured tag url (featured-tags.ts taggedUrl) are built by it.
export function taggedPath(acct: string, tag: string): string {
  return `/@${acct}/tagged/${encodeURIComponent(tag)}`;
}

// Whether a requested hashtag segment is within the bound the tagged route and the hashtag page share: at most
// MAX_HASHTAG_NAME_LENGTH UTF-16 code units of the segment as requested, not its normalized key. The tagged route
// serves any segment within it, as Mastodon does (config/routes.rb:167); its page repeats the segment as typed in its
// heading and four links, which stay within the markup allowance only for a bounded segment
// (test/web-page-maxima.test.ts). The hashtag page applies its own rule on top (tag-page-name.ts).
export function taggedSegmentServes(segment: string): boolean {
  return segment.length <= MAX_HASHTAG_NAME_LENGTH;
}

// Whether taggedPath(acct, tag) names the tagged route of `acct` once a URL parser reads it on `origin`: exactly four
// `/`-separated segments ('', `@acct` with `acct` non-empty, `tagged`, the encoded hashtag) and a pathname that parses
// back unchanged. A stored username such as `u/../v` or one holding `?` or `#`, or a hashtag `.` or `..` (a dot
// segment), fails it.
export function taggedRouteSafe(origin: string, acct: string, tag: string): boolean {
  const path = taggedPath(acct, tag);
  const segments = path.split("/");
  if (acct === "" || segments.length !== 4 || segments[1] !== `@${acct}` || segments[2] !== "tagged") {
    return false;
  }
  try {
    return new URL(origin + path).pathname === path;
  } catch {
    return false;
  }
}

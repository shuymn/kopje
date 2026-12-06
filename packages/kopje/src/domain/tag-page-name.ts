import { isHashtagName } from "./status-text";
import { withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { taggedSegmentServes } from "./tagged-path";

// Mastodon's /tags/:id(.:format) (config/routes.rb): Rails takes the segment's last `.html`, and only that, as the
// format.
const HTML_FORMAT = ".html";

// The page a /tags/:name segment names (Mastodon's Tag.usable.find_normalized!), as its normalized name, or null. The
// rule of the page and of the links to it, in layers:
// 1. A trailing `.html` is dropped; what is left is not found when it still holds a `.` (`.rss` and `.json` are formats
//    Kopje does not serve, docs/mastodon-deviations.md).
// 2. Past taggedSegmentServes' bound is not found.
// 3. Its normalizeTag is not found when empty or past withinTagNameBound: no stored status presents such a hashtag.
// 4. A normalized name that is a hashtag name is served.
// 5. Any other is served only while `carried` says a public status carries it (Kopje's own `#_́_` stores `__`, which
//    is no hashtag name).
// After step 2 the answer depends on the normalized name alone, a fixed point of normalizeTag holding no `.`, so the
// page's canonical path answers.
export function tagPageName(segment: string, carried: (key: string) => boolean): string | null {
  const name = segment.endsWith(HTML_FORMAT) ? segment.slice(0, -HTML_FORMAT.length) : segment;
  if (!taggedSegmentServes(name) || name.includes(".")) {
    return null;
  }
  const tag = normalizeTag(name);
  if (tag === "" || !withinTagNameBound(tag)) {
    return null;
  }
  return isHashtagName(tag) || carried(tag) ? tag : null;
}

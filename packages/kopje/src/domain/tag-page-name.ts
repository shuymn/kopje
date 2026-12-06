import { isHashtagName } from "./status-text";
import { withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { taggedSegmentServes } from "./tagged-path";

// Mastodon's /tags/:id(.:format) (config/routes.rb): Rails takes the segment's last `.html` as the format.
const HTML_FORMAT = ".html";

// Mastodon's Tag.usable.find_normalized!. `.rss` and `.json` are formats Kopje does not serve
// (docs/mastodon-deviations.md). Kopje's own `#_́_` stores `__`, which is no hashtag name, so such a name is served
// only while a public status carries it.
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

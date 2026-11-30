import { isHashtagName } from "./status-text";
import { withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { taggedSegmentServes } from "./tagged-path";

// Mastodon's HTML format of /tags/:id(.:format) (config/routes.rb `resources :tags`): Rails takes the segment's last
// `.html`, and only that, as the format.
const HTML_FORMAT = ".html";

// The hashtag page a requested /tags/:name segment names (Mastodon's Tag.usable.find_normalized!, tags_controller.rb),
// as its normalized name, or null when no page serves it. The rule of the page (web-pages/tags.ts) and of the links to
// it (a collection's hashtag), in layers:
// 1. A segment holding a `.` is not found, unless it is `<name>.html` with `<name>` non-empty and dotless, which serves
//    the page of `<name>` (Mastodon's :id and :format each stop at a `.`; `.rss` and `.json` are formats Kopje does not
//    serve, docs/mastodon-deviations.md, any other one Mastodon refuses too).
// 2. A segment past the bound the tagged route shares (taggedSegmentServes) is not found.
// 3. Its normalized name (normalizeTag) is not found when empty, or past the bound every hashtag Kopje lists is read by
//    (withinTagNameBound): no stored status presents such a hashtag (tagNameSql).
// 4. A normalized name that is a hashtag name is served.
// 5. Any other is served only while `carried` says a public status carries it as a hashtag, the only call made to it
//    (Kopje's own `#_́_` stores `__`, which is no hashtag name).
// The answer depends on the normalized name alone after step 2, a fixed point of normalizeTag that holds no `.`, so a
// served name serves itself: the page's canonical path answers.
export function tagPageName(segment: string, carried: (key: string) => boolean): string | null {
  let name = segment;
  if (name.includes(".")) {
    const stem = name.endsWith(HTML_FORMAT) ? name.slice(0, -HTML_FORMAT.length) : "";
    if (stem === "" || stem.includes(".")) {
      return null;
    }
    name = stem;
  }
  if (!taggedSegmentServes(name)) {
    return null;
  }
  const tag = normalizeTag(name);
  if (tag === "" || !withinTagNameBound(tag)) {
    return null;
  }
  return isHashtagName(tag) || carried(tag) ? tag : null;
}

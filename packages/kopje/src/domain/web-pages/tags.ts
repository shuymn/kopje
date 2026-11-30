import type { Db } from "../../db/sql";
import type { Status } from "../status-presenter";
import { tagPageName } from "../tag-page-name";
import { tagTimelineWithin } from "../timelines";
import { LONGEST_STATUS_STUB, pageBudget, type StatusStub, statusList, WEB_PAGE_BYTES } from "./budget";
import { type PageCursor, type Paging, LONGEST_PAGING, pagingOf } from "./paging";
import { listParents, type ParentLink } from "./parents";
import { anonymous, pagePresent, pageRead, type Site } from "./site";

export const TAG_PAGE_SIZE = 20;

export type TagPageInput = { name: string; cursor: PageCursor; now: number };

export type TagPage =
  | {
      status: "ok";
      // The hashtag's normalized name: the page's heading and canonical path.
      tag: string;
      // The posts newest first; when the first did not fit, none, and its stub.
      statuses: Status[];
      stub: StatusStub | null;
      parents: Record<string, ParentLink>;
      paging: Paging;
    }
  | { status: "not_found" };

// /tags/:name: the hashtag's local public posts, replies included and boosts not, as the hashtag timeline
// lists them for an anonymous viewer with `local` (VIS-4; no remote posts, and no any, all or none), newest first,
// paged both ways by status id. The page of the segment's normalized name, when tagPageName serves it (with the probe
// publicTagKeyCarried), else not found. A hashtag name with no posts is an empty page, as Kopje keeps no table of
// hashtags.
export const webTagPage = pageRead<TagPageInput, TagPage>((db, input, site) =>
  tagPageWithin(db, input, site, WEB_PAGE_BYTES),
);

// Whether a public status, local or remote, carries the hashtag `key` (a normalized name): one seek of the public
// hashtags' index (status_tags_public). Never an unlisted, private or direct status's, so a page it admits tells an
// anonymous visitor nothing about those.
export function publicTagKeyCarried(db: Db, key: string): boolean {
  return (
    db.first(
      "SELECT 1 AS x FROM status_tags INDEXED BY status_tags_public WHERE name = ?1 AND public = 1 LIMIT 1",
      key,
    ) !== undefined
  );
}

// The read, within `answerBytes` (tests pass less to reach the stub at a small size).
export function tagPageWithin(db: Db, input: TagPageInput, site: Site, answerBytes: number): TagPage {
  // The request's name normalized, as posting stores a hashtag's key: the key the read below seeks (the timeline
  // normalizes it again, a fixed point), the heading and the canonical path.
  const tag = tagPageName(input.name, (key) => publicTagKeyCarried(db, key));
  if (tag === null) {
    return { status: "not_found" };
  }
  // The frame holds the name itself: it is the page's head, within the bound above.
  const budget = pageBudget(
    {
      status: "ok",
      tag,
      statuses: [],
      stub: LONGEST_STATUS_STUB,
      parents: {},
      paging: LONGEST_PAGING,
      site,
    } satisfies Extract<TagPage, { status: "ok" }> & { site: Site },
    answerBytes,
  );
  const list = statusList(budget);
  const read = tagTimelineWithin(
    db,
    {
      tag,
      any: [],
      all: [],
      none: [],
      local: true,
      remote: false,
      onlyMedia: false,
      page: { limit: TAG_PAGE_SIZE, ...input.cursor },
      present: pagePresent(site),
    },
    anonymous(site, input.now).viewer,
    list.admission,
  );
  const statuses = read.page.items;
  return {
    status: "ok",
    tag,
    statuses,
    stub: list.stub(),
    parents: listParents(db, budget, statuses),
    paging: pagingOf({ newest: read.page.newest, oldest: read.page.oldest, more: read.more }),
  };
}

import { STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { fromHex } from "../platform/dump-literals";
import { statusPublishedSql } from "../platform/stored-bounds";
import type { Page, PageQuery, PresentInput } from "./accounts";
import { visibleSql } from "./audience";
import { optionalUserReadOperation, userReadOperation, userWriteOperation } from "./auth";
import { featureTag, unfeatureTag } from "./featured-tags";
import { EARLIEST_MS } from "./ids";
import { tagNameSql } from "./status-bounds";
import { isHashtagName } from "./status-text";
import { listedTagName, listedTagNameSql, TAG_NAME_TOO_LONG, withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { edgeRangeSql } from "./windows";

// REST::TagSerializer. Kopje has no tags table: any valid name is a tag, as Mastodon builds an unsaved Tag for an
// unseen name (TagsController#set_or_create_tag).

export type TagHistory = { day: string; uses: string; accounts: string };

export type Tag = {
  id: string;
  name: string;
  url: string;
  history: TagHistory[];
  following?: boolean;
  featuring?: boolean;
};

// Mastodon 4.3.1+ sends its tags row id. Kopje derives it from the normalized name: 64-bit FNV-1a of its UTF-8 bytes,
// cut to 63 bits so it reads as a positive bigint, in decimal. Stable across endpoints, instances and releases;
// collisions are about n²/2⁶⁴ for n names. Nothing takes it back: /api/v1/tags/:id takes the name, and surveyed clients
// use a Tag's id only to tell tags apart (Phanpy, Mastodon Android) or use the name (Ice Cubes).
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;
const MASK_63 = (1n << 63n) - 1n;

export function tagId(name: string): string {
  return idOfBytes(new TextEncoder().encode(name));
}

export function idOfBytes(bytes: Uint8Array): string {
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & MASK_64;
  }
  return (hash & MASK_63).toString();
}

// `key` is the hex of the stored bytes: the identity its id, history and relationships are read by, so a stored name
// whose bytes are not UTF-8 (an import's) never takes another row's identity.
export type TagKey = { name: string; key: string };

export function tagKey(name: string): TagKey {
  return { name, key: hexOf(new TextEncoder().encode(name)) };
}

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

const HISTORY_DAYS = 7;
const DAY_MS = 86_400_000;

// Mastodon has none: home reads a window of each followed hashtag's public statuses on every page (timelines.ts), so
// this bounds that read (RES-7).
export const MAX_FOLLOWED_TAGS = 100;
const TOO_MANY_FOLLOWED = "You have reached the maximum number of followed hashtags";

// Seven days of uses and distinct authors, today (UTC) first (TagSerializer#history): an anonymous public aggregate
// (VIS-12). Counts public originals (as Trends::Tags) of available authors (visibleSql with no viewer), so it is the
// same for every viewer and reveals nothing an audience hides. Days come from statusPublishedSql. The work is a range
// of status_tags_public cut by status id (RES-7): ids carry the publication time (or a cutover's receipt time,
// domain/ids.ts), so the range is the tag's public statuses received in the last seven days; each status is sought by
// id.
// `rows` 'full' (one hashtag) applies the rule to the whole range, so the work follows receive volume. A number (a
// list, MD-5) takes the newest that many entries raw, before the rule, so a list may undercount. The cap is per
// hashtag, so counts do not depend on the list.
export type HistoryRows = "full" | number;
// The trends lists' cap, and every other list's: those page up to 200 hashtags, which LISTED_HISTORY_ROWS keeps within
// RES-7.
export const TREND_HISTORY_ROWS = 200;
export const LISTED_HISTORY_ROWS = 20;

export function tagHistory(db: Db, tag: TagKey, now: number, rows: HistoryRows): TagHistory[] {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const since = (BigInt(today - (HISTORY_DAYS - 1) * DAY_MS) << 16n).toString();
  const rule = `s.visibility = 'public' AND s.reblog_of_id IS NULL AND ${visibleSql("s", "NULL")}`;
  const from =
    rows === "full"
      ? `status_tags t INDEXED BY status_tags_public
				CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = t.status_id
				WHERE t.name = CAST(unhex(?1) AS TEXT) AND t.public = 1 AND t.status_id >= ?2 AND ${rule}`
      : `(SELECT t.status_id FROM status_tags t INDEXED BY status_tags_public
					WHERE t.name = CAST(unhex(?1) AS TEXT) AND t.public = 1 AND t.status_id >= ?2
					ORDER BY t.status_id DESC LIMIT ?3) c
				CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.status_id WHERE ${rule}`;
  const days = db.all<{ day: string; uses: number; accounts: number }>(
    `SELECT substr(${statusPublishedSql("s")}, 1, 10) AS day, count(*) AS uses, count(DISTINCT s.account_id) AS accounts
		FROM ${from} GROUP BY day`,
    ...(rows === "full" ? [tag.key, since] : [tag.key, since, rows]),
  );
  return historyDays(days, today);
}

export function historyDays(
  rows: readonly { day: string; uses: number; accounts: number }[],
  today: number,
): TagHistory[] {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  return Array.from({ length: HISTORY_DAYS }, (_, index) => {
    const start = today - index * DAY_MS;
    const row = byDay.get(new Date(start).toISOString().slice(0, 10));
    return { day: String(start / 1000), uses: String(row?.uses ?? 0), accounts: String(row?.accounts ?? 0) };
  });
}

// TagRelationshipsPresenter: two seeks of the (account_id, name) indexes per name, by its stored bytes.
function tagRelationships(
  db: Db,
  viewerId: string,
  tags: readonly TagKey[],
): { following: Set<string>; featuring: Set<string> } {
  const of = (table: "tag_follows" | "featured_tags") =>
    new Set(
      db
        .all<{ key: string }>(
          `SELECT hex(name) AS key FROM ${table}
					WHERE account_id = ?1 AND name IN (SELECT CAST(unhex(value) AS TEXT) FROM json_each(?2))`,
          viewerId,
          JSON.stringify([...new Set(tags.map((tag) => tag.key))]),
        )
        .map((row) => row.key),
    );
  return { following: of("tag_follows"), featuring: of("featured_tags") };
}

// A name given as text is keyed by its UTF-8 bytes. A list's names are read through listedTagNameSql and listedTagName,
// v2 search's through searchedTagKey (tag-bounds.ts).
export function presentTags(
  db: Db,
  names: readonly (string | TagKey)[],
  viewerId: string | null,
  present: PresentInput,
  now: number,
  rows: HistoryRows,
): Tag[] {
  const tags = names.map((name) => (typeof name === "string" ? tagKey(name) : name));
  const relationships = viewerId === null ? null : tagRelationships(db, viewerId, tags);
  return tags.map((tag) => ({
    id: idOfBytes(new Uint8Array(fromHex(tag.key))),
    name: tag.name,
    url: `${present.origin}/tags/${encodeURIComponent(tag.name)}`,
    history: tagHistory(db, tag, now, rows),
    ...(relationships === null
      ? {}
      : { following: relationships.following.has(tag.key), featuring: relationships.featuring.has(tag.key) }),
  }));
}

function presentTag(db: Db, name: string, viewerId: string | null, present: PresentInput, now: number): Tag {
  const [tag] = presentTags(db, [name], viewerId, present, now, "full");
  if (tag === undefined) {
    throw new Error("a tag was not presented");
  }
  return tag;
}

export const getTag = optionalUserReadOperation<{ name: string; now: number; present: PresentInput }, Tag | null>(
  (db, { name, now, present }, { accountId: viewerId }) => {
    const tag = tagName(name);
    return tag === null ? null : presentTag(db, tag, viewerId, present, now);
  },
);

// Tag::HASHTAG_NAME_RE, normalized; null when it leaves no name (a lone combining mark).
export function tagName(name: string): string | null {
  const tag = isHashtagName(name) ? normalizeTag(name) : "";
  return tag === "" ? null : tag;
}

export type TagInput = { name: string; now: number; present: PresentInput };

export type TagResult =
  | { status: "ok"; value: Tag }
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] };

// A non-hashtag name is not found; the response is the hashtag as the viewer now sees it.
function tagWrite(
  change: (
    db: Db,
    accountId: string,
    input: TagInput & { tag: string },
  ) => { status: "ok" } | { status: "invalid"; errors: string[] },
) {
  return userWriteOperation<TagInput, TagResult>((db, input, { accountId }) => {
    const tag = tagName(input.name);
    if (tag === null) {
      return { status: "not_found" };
    }
    const result = change(db, accountId, { ...input, tag });
    return result.status === "ok"
      ? { status: "ok", value: presentTag(db, tag, accountId, input.present, input.now) }
      : result;
  });
}

// TagFollow.find_or_create_by!. Kopje's own caps refuse a name past the list bound (tag-bounds.ts), even one an import
// already follows, and MAX_FOLLOWED_TAGS.
export const followTag = tagWrite((db, accountId, { tag, now }) => {
  if (!withinTagNameBound(tag)) {
    return { status: "invalid", errors: [TAG_NAME_TOO_LONG] };
  }
  if (db.first("SELECT 1 AS x FROM tag_follows WHERE account_id = ? AND name = ?", accountId, tag) !== undefined) {
    return { status: "ok" };
  }
  const followed = db.first<{ n: number }>("SELECT count(*) AS n FROM tag_follows WHERE account_id = ?", accountId);
  if ((followed?.n ?? 0) >= MAX_FOLLOWED_TAGS) {
    return { status: "invalid", errors: [TOO_MANY_FOLLOWED] };
  }
  db.run(
    "INSERT INTO tag_follows (account_id, name, created_at) VALUES (?, ?, ?)",
    accountId,
    tag,
    new Date(now).toISOString(),
  );
  return { status: "ok" };
});

// Home is a read, so the hashtag's statuses leave it at once (Mastodon's TagUnmergeWorker).
export const unfollowTag = tagWrite((db, accountId, { tag }) => {
  db.run("DELETE FROM tag_follows WHERE account_id = ? AND name = ?", accountId, tag);
  return { status: "ok" };
});

// CreateFeaturedTagService / RemoveFeaturedTagService. Shown under its normalized name.
export const featureTagOperation = tagWrite((db, accountId, { tag, now }) => featureTag(db, accountId, tag, now));

export const unfeatureTagOperation = tagWrite((db, accountId, { tag, now }) => {
  unfeatureTag(db, accountId, tag, now);
  return { status: "ok" };
});

// Paged by the follow's id through tag_follows_account.
export const followedTags = userReadOperation<{ page: PageQuery; present: PresentInput }, Page<Tag>>(
  (db, { page, present }, { accountId, now }) => {
    const ascending = page.minId !== undefined;
    // A name the list bound refuses (an import's) is left out; the page still counts its rows (Page.cut), so the Link
    // header passes it.
    const rows = db.all<{ id: string; key: string | null }>(
      `SELECT CAST(f.id AS TEXT) AS id, ${listedTagNameSql("f.name")} AS key FROM tag_follows f
			WHERE f.account_id = ?1 AND ${edgeRangeSql("f.id", "?2", "?3")}
			ORDER BY f.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
      accountId,
      page.maxId ?? null,
      page.minId ?? page.sinceId ?? null,
      page.limit,
    );
    if (ascending) {
      rows.reverse();
    }
    return {
      items: presentTags(
        db,
        rows.flatMap((row) => listedTagName(row.key) ?? []),
        accountId,
        present,
        now,
        LISTED_HISTORY_ROWS,
      ),
      newest: rows[0]?.id ?? null,
      oldest: rows.at(-1)?.id ?? null,
      cut: rows.length >= page.limit,
    };
  },
);

// Tag::RECENT_STATUS_LIMIT and Api::V1::FeaturedTags::SuggestionsController::RECENT_TAGS_LIMIT.
const RECENT_STATUSES = 1000;
const SUGGESTIONS = 10;

// ActiveSupport's `1.year.ago` in UTC: Feb 29 becomes Feb 28.
export function yearBefore(ms: number): number {
  const at = new Date(ms);
  const year = at.getUTCFullYear() - 1;
  const month = at.getUTCMonth();
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return (
    Date.UTC(year, month, Math.min(at.getUTCDate(), last)) +
    (ms - Date.UTC(at.getUTCFullYear(), month, at.getUTCDate()))
  );
}

// Mastodon::Snowflake.id_at(1.year.ago) without its random bits, raised to the earliest 18-digit id so it compares as
// stored ids do.
export function suggestionsSince(now: number): string {
  return (BigInt(Math.max(yearBefore(now), EARLIEST_MS)) << 16n).toString();
}

// Tag.suggestions_for_account: of the viewer's newest RECENT_STATUSES statuses of the last calendar year, the hashtags
// more than one kept original carries and the viewer does not feature, most used first (ties by name), at most
// SUGGESTIONS. The window is pinned to statuses_account, which the id bound cannot draw the planner off, and the
// filters stay outside its LIMIT: a withdrawn status or a legacy boost row takes a place and counts no hashtag
// (docs/mastodon-deviations.md, "Hashtags"). Every hashtag row in the window is read (RES-7's gap).
export const featuredTagSuggestions = userReadOperation<{ present: PresentInput }, Tag[]>(
  (db, { present }, { accountId, now }) => {
    const rows = db.all<{ key: string }>(
      `SELECT ${listedTagNameSql("t.name")} AS key FROM (
				SELECT id, withdrawn, reblog_of_id FROM statuses INDEXED BY statuses_account
				WHERE account_id = ?1 AND id >= ?4 ORDER BY id DESC LIMIT ?2) r
			CROSS JOIN status_tags t ON t.status_id = r.id
			WHERE r.withdrawn = 0 AND r.reblog_of_id IS NULL AND ${tagNameSql("t.name")} IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM featured_tags f WHERE f.account_id = ?1 AND f.name = t.name)
			GROUP BY t.name HAVING count(*) > 1 ORDER BY count(*) DESC, t.name LIMIT ?3`,
      accountId,
      RECENT_STATUSES,
      SUGGESTIONS,
      suggestionsSince(now),
    );
    return presentTags(
      db,
      rows.flatMap((row) => listedTagName(row.key) ?? []),
      accountId,
      present,
      now,
      LISTED_HISTORY_ROWS,
    );
  },
);

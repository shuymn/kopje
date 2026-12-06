import { ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import {
  type Account,
  presentAccountsWithin,
  presentFor,
  resolveAccountId,
  searchAccountIds,
  type SearchInput,
} from "./accounts";
import { admit, ANSWER_BYTES, jsonBytes, STATUS_ANSWER_BYTES } from "./answer-budget";
import { listableSql, statusReads } from "./audience";
import { type UserContext, userReadOperation } from "./auth";
import type { Collection } from "./collection-presenter";
import { ownVotedPollsSql, ownVotedSql } from "./polls";
import { statusQueryTerms } from "./search-text";
import { tagNameSql } from "./status-bounds";
import { presentation, presentStatusesWithin, type Status } from "./status-presenter";
import { searchedTagKey } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { LISTED_HISTORY_ROWS, presentTags, type Tag } from "./tags";
import { tagReviewedSql } from "./trends";
import { statusCursor } from "./windows";

// GET /api/v2/search: local data only, matched with instr on search_text (NFKC), no virtual table. Every status passes
// listableSql (VIS-1 and the viewer's filters) in the query, before LIMIT (RES-7).
//
// The viewer's library is what Mastodon's searchable_by holds for them: their own statuses, and those they boosted
// (kept), favourited, bookmarked, are actively mentioned in or voted in (the poll's current generation). Without
// account_id the search returns the library; with another account's account_id, that account's statuses in the library
// and, when its indexable is 1, its public statuses (Mastodon's public index). Candidates are the author's newest
// LIBRARY_SOURCE_LIMIT originals (the viewer's, without account_id), the windows of the viewer's INTERACTIONS, and the
// polls of the viewer's newest LIBRARY_SOURCE_LIMIT vote rows, each within the cursors; each is then judged by
// listableSql and a condition, the interactions probed by key (libraryProbes). Candidacy is not eligibility: a status
// found through one window (a silent mention, a past generation's vote) is returned only when it is the viewer's own, a
// probe makes it eligible, or, with account_id, it is public and its account indexable. A search of the viewer's own
// account reads the author window alone.
//
// Accepted limits (docs/mastodon-deviations.md, Profile credentials and Search): a status outside every window is not
// found; a window counts its rows whatever their eligibility; the vote window's LIMIT counts vote rows of any choice
// and generation, and its cursors apply outside its LIMIT.
//
// RES-3, RES-7: each source reads at most LIBRARY_SOURCE_LIMIT rows through an index ordered by the returned status id
// (the vote window: the vote's), so a query matches at most 6 x LIBRARY_SOURCE_LIMIT candidates, each judged by at most
// six key seeks. The five windows ordered by status id apply max_id and min_id inside their LIMIT.
//
// Hashtag search is recent autocomplete: tags come only from statuses the viewer may see (listableSql before tags are
// taken, so a tag used only in hidden posts never shows), inside the newest HASHTAG_LIBRARY_LIMIT entries of each
// source the viewer writes and the newest HASHTAG_PUBLIC_WINDOW public originals. Mentions are not a source: others
// write them, and a hidden mention could push a visible entry out. A status the viewer saved that later became hidden
// still takes a slot of the viewer's windows, which reveals that something changed, not what.
//
// RES-3: accounts, statuses and hashtags are one answer within ANSWER_BYTES (STATUS_ANSWER_BYTES from its first
// admission when it may present statuses), admitted in that order with the resolve=true account first. Paged by offset,
// so a cut answer holds fewer results; Mastodon's web client takes a short answer for the last
// (docs/response-inventory.md).

export const LIBRARY_SOURCE_LIMIT = 2500;
export const HASHTAG_LIBRARY_LIMIT = 500;
export const HASHTAG_PUBLIC_WINDOW = 2000;

// With a list's history (LISTED_HISTORY_ROWS) and the viewer's following and featuring.
export type Hashtag = Tag;

export type SearchType = "accounts" | "statuses" | "hashtags";

export type SearchRequest = SearchInput & {
  types: readonly SearchType[];
  // Tag.search_for: only hashtags the admin reviewed (trends.ts tagReviewedSql), and the exact match.
  excludeUnreviewed?: boolean;
  accountId?: string | undefined;
  maxId?: string | undefined;
  minId?: string | undefined;
};

// REST::SearchSerializer. `collections` holds only what resolve=true found (mastodon/search.ts).
export type SearchResults = { accounts: Account[]; statuses: Status[]; hashtags: Hashtag[]; collections: Collection[] };

// Each list's items are counted with a separator, one more than they take.
const SEARCH_FRAME_BYTES = jsonBytes({
  accounts: [],
  statuses: [],
  hashtags: [],
  collections: [],
} satisfies SearchResults);

export const search = userReadOperation<SearchRequest, SearchResults>((db, input, viewer, context) => {
  let left = (input.types.includes("statuses") ? STATUS_ANSWER_BYTES : ANSWER_BYTES) - SEARCH_FRAME_BYTES;
  let leading = true;
  const accounts = input.types.includes("accounts")
    ? presentAccountsWithin(
        db,
        searchAccountIds(db, input, context.accountId),
        presentFor(input.present, context.accountId),
        left,
        leading,
      )
    : { items: [], bytes: 0 };
  left -= accounts.bytes;
  leading &&= accounts.items.length === 0;
  const statusIds = input.types.includes("statuses") ? searchStatuses(db, input, context) : [];
  const options = { ...input.present, viewer: context };
  const statuses = presentStatusesWithin(db, presentation(db, statusIds, options), statusIds, left, leading);
  left -= statuses.bytes;
  leading &&= statuses.items.length === 0;
  const hashtags = input.types.includes("hashtags") ? searchHashtags(db, input, context, viewer.now) : [];
  return {
    accounts: accounts.items,
    statuses: statuses.items,
    hashtags: admit(hashtags, left, leading).items,
    collections: [],
  };
});

// Numbered, so fragments using ?1 (the viewer) combine with any number of terms.
class Params {
  readonly values: SqlStorageValue[];
  constructor(first: SqlStorageValue) {
    this.values = [first];
  }
  add(value: SqlStorageValue): string {
    this.values.push(value);
    return `?${this.values.length}`;
  }
}

// key: what the probe seeks a status by (none: the primary key; status_mentions is WITHOUT ROWID, so it takes no
// INDEXED BY). probeWhere: what the probe alone also asks (Mastodon's searchable_by counts active mentions only,
// status.rb:104); the window still reads every mention, so a row filter never walks it past its LIMIT.
type Source = {
  table: string;
  status: string;
  where?: string;
  window: string;
  probe?: string;
  probeWhere?: string;
};
const ORIGINALS: Source = {
  table: "statuses",
  status: "id",
  where: "reblog_of_id IS NULL",
  window: "statuses_account_originals",
};
const SAVED: readonly Source[] = [
  {
    table: "statuses",
    status: "reblog_of_id",
    where: "reblog_of_id IS NOT NULL AND withdrawn = 0",
    window: "statuses_account_reblogs_kept",
    probe: "statuses_account_reblogs_kept",
  },
  { table: "favourites", status: "status_id", window: "favourites_account_status", probe: "favourites_pair" },
  { table: "bookmarks", status: "status_id", window: "bookmarks_account_status", probe: "bookmarks_pair" },
];
// Others write mentions, so they are never a hashtag window source.
const MENTIONS: Source = {
  table: "status_mentions",
  status: "status_id",
  window: "status_mentions_account",
  probeWhere: "silent = 0",
};
const INTERACTIONS: readonly Source[] = [...SAVED, MENTIONS];

// `cursor` (max_id and min_id on the status id) applies inside the LIMIT.
function sourceWindow(source: Source, account: string, limit: string, cursor: (column: string) => string): string {
  const { table, status, where, window } = source;
  return `SELECT id FROM (SELECT ${status === "id" ? "id" : `${status} AS id`} FROM ${table} INDEXED BY ${window}
				WHERE account_id = ${account}${where === undefined ? "" : ` AND ${where}`} ${cursor(status)}
				ORDER BY ${status} DESC LIMIT ${limit})`;
}

// Boosted originals come through kept boosts only, so withdrawn ones awaiting their job never fill the source's limit.
function librarySources(sources: readonly Source[], limit: string, cursor: (column: string) => string): string {
  return sources.map((source) => sourceWindow(source, "?1", limit, cursor)).join("\n\t\t\tUNION ");
}

// Each a key seek.
function libraryProbes(): string[] {
  return [
    ...INTERACTIONS.map(({ table, status, where, probe, probeWhere }) => {
      const conditions = [`${status} = s.id`, "account_id = ?1", ...[where, probeWhere].filter((c) => c !== undefined)];
      const index = probe === undefined ? "" : ` INDEXED BY ${probe}`;
      return `EXISTS (SELECT 1 FROM ${table}${index} WHERE ${conditions.join(" AND ")})`;
    }),
    ownVotedSql("s.id", "?1"),
  ];
}

function searchStatuses(db: Db, input: SearchRequest, viewer: UserContext) {
  const { accountId: viewerId, now } = viewer;
  const { include, exclude } = statusQueryTerms(input.query);
  if (include.length === 0) {
    return [];
  }
  const p = new Params(viewerId);
  const read = statusReads(viewer, { viewer: "?1", now: p.add(now) });
  const limit = p.add(LIBRARY_SOURCE_LIMIT);
  // statusCursor pads a short cursor and puts an over-long one above every id (ids are 18-digit TEXT).
  const maxCursor = statusCursor(input.maxId);
  const minCursor = statusCursor(input.minId);
  const maxId = maxCursor === null ? null : p.add(maxCursor);
  const minId = minCursor === null ? null : p.add(minCursor);
  const cursor = (column: string) =>
    `${maxId === null ? "" : `AND ${column} < ${maxId}`} ${minId === null ? "" : `AND ${column} > ${minId}`}`;
  const accountId = input.accountId === undefined ? undefined : resolveAccountId(db, input.accountId);
  if (accountId === null) {
    return [];
  }
  const author = accountId === undefined ? "?1" : p.add(accountId);
  let candidates = sourceWindow(ORIGINALS, author, limit, cursor);
  let libraryCte = "";
  const scope: string[] = [];
  if (accountId !== viewerId) {
    // Two CTEs: the Store's SQLite allows five terms per compound SELECT. The conditions are judged outside the
    // candidates.
    libraryCte = `library(id) AS (${librarySources(INTERACTIONS, limit, cursor)}),\n\t\t`;
    candidates += `
			UNION SELECT id FROM library
			UNION SELECT id FROM (${ownVotedPollsSql("?1", limit)}) WHERE 1 ${cursor("id")}`;
    const eligible = libraryProbes();
    if (accountId === undefined) {
      eligible.unshift("s.account_id = ?1");
    } else {
      scope.push(`s.account_id = ${author}`);
      const indexable =
        db.first<{ indexable: number }>(
          `SELECT 1 AS indexable FROM accounts INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE id = ? AND indexable = 1`,
          accountId,
        ) !== undefined;
      if (indexable) {
        eligible.unshift("s.visibility = 'public'");
      }
    }
    scope.push(`(${eligible.join("\n\t\t\tOR ")})`);
  }
  const matches = (variants: string[]) =>
    `(${variants.map((variant) => `instr(s.search_text, ${p.add(variant)}) > 0`).join(" OR ")})`;
  const where = [
    "s.reblog_of_id IS NULL",
    "s.search_text IS NOT NULL",
    ...include.map(matches),
    ...exclude.map((variants) => `NOT ${matches(variants)}`),
    ...scope,
  ];
  return read
    .select(
      db,
      "listable",
      {
        with: `WITH ${libraryCte}candidates(id) AS (${candidates})`,
        // Each candidate's status looked up by id.
        from: "candidates c CROSS JOIN",
        join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.id`,
        where: where.join(" AND "),
        tail: `ORDER BY s.id DESC LIMIT ${p.add(input.limit)} OFFSET ${p.add(input.offset)}`,
      },
      ...p.values,
    )
    .map((row) => row.id);
}

// The largest code point: every name with the prefix sorts below prefix + this.
const PREFIX_END = "\u{10FFFF}";

// Exact match first, then shorter names. With excludeUnreviewed, only reviewed tags and the exact match, filtered
// before the page (Tag.search_for: `matching_name(term).or(reviewed)`).
function searchHashtags(
  db: Db,
  input: SearchRequest,
  { accountId: viewerId, now }: UserContext,
  at: number,
): Hashtag[] {
  // Tag.matches_name: normalized as a hashtag name, dropping characters a hashtag cannot hold.
  const prefix = normalizeTag(input.query.replace(/^#/, ""));
  if (prefix === "") {
    return [];
  }
  const rows = db.all<{ key: string }>(
    // Five terms per compound SELECT, so two CTEs. CROSS JOIN keeps the windows outside: statuses are looked up by id
    // per candidate (the index named, so a small Store's statistics cannot turn it into a scan per candidate), and tags
    // per visible status, never scanned by name.
    `WITH library(id) AS (${librarySources([ORIGINALS, ...SAVED], "?4", () => "")}),
		public(id) AS (SELECT id FROM statuses WHERE visibility = 'public' AND reblog_of_id IS NULL ORDER BY id DESC LIMIT ?5),
		candidates(id) AS (SELECT id FROM library UNION SELECT id FROM public),
		visible(id) AS (SELECT s.id FROM candidates c
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.id WHERE ${listableSql("s", "?1", "?8")})
		SELECT DISTINCT hex(${tagNameSql("t.name")}) AS key FROM visible v
			CROSS JOIN status_tags t ON t.status_id = v.id AND t.name >= ?2 AND t.name < ?3
		WHERE ${tagNameSql("t.name")} IS NOT NULL AND (?9 = 0 OR t.name = ?2 OR ${tagReviewedSql("t.name")})
		ORDER BY t.name = ?2 DESC, length(t.name), t.name LIMIT ?6 OFFSET ?7`,
    viewerId,
    prefix,
    `${prefix}${PREFIX_END}`,
    HASHTAG_LIBRARY_LIMIT,
    HASHTAG_PUBLIC_WINDOW,
    input.limit,
    input.offset,
    now,
    input.excludeUnreviewed === true ? 1 : 0,
  );
  return presentTags(
    db,
    rows.map(({ key }) => searchedTagKey(key)),
    viewerId,
    input.present,
    at,
    LISTED_HISTORY_ROWS,
  );
}

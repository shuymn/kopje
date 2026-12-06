import { ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { CARD_PUBLIC_LINK_INDEX } from "../platform/stored-bounds";
import { type Page, type PageQuery, type PresentInput, routeAccountId } from "./accounts";
import { admit, type Admitted, admittedPage, STATUS_ARRAY_ANSWER_BYTES } from "./answer-budget";
import {
  audienceSql,
  blocksSql,
  DISTRIBUTABLE_SQL,
  filteredForSql,
  linkFeedAuthorSql,
  listEligibleSql,
  NOT_A_REPLY_TO_OTHERS,
  REACHES_FOLLOWERS_SQL,
  REQUIRES_MENTION_SQL,
  type StatusRule,
  statusReads,
  type ViewerContext,
  type VisibleStatusId,
  visibleSql,
} from "./audience";
import { optionalUserReadOperation, type UserContext, userReadOperation } from "./auth";
import { holdingSql, ownList, type RepliesPolicy } from "./lists";
import { makesQuoteSql } from "./quotes";
import { presentation, type Status, statusStream } from "./status-presenter";
import { normalizeTag } from "./tag-name";
import { listedTrendLinkSql, publicCopiesSql, trendSettings } from "./trends";
import {
  edgeRangeSql,
  mergedWindow,
  readWindow,
  singleWindow,
  statusCursor,
  streamWindow,
  walkedWindow,
  type Window,
  windowJson,
  windowPage,
} from "./windows";

// Timelines: newest first, each page a candidate window from its cursor with the audience rule applied to it
// (docs/visibility.md "Read bounds"), within STATUS_ANSWER_BYTES (RES-3).

const FEED = `s.visibility IN ${REACHES_FOLLOWERS_SQL}`;

// Mastodon's feeds read none for a limit of 0 (Feed#get's Redis LIMIT 0 0, Paginable's LIMIT 0).
function emptyPage(): Page<Status> {
  return { items: [], newest: null, oldest: null };
}

type Cursor = { max: string | null; min: string | null; ascending: boolean; limit: number };

function statusPage(page: PageQuery): Cursor {
  return {
    max: statusCursor(page.maxId),
    min: statusCursor(page.minId ?? page.sinceId),
    ascending: page.minId !== undefined,
    limit: page.limit,
  };
}

// No cursor is '' or ':', below and above every id of digits.
function rangeSql(column: string): string {
  return `${column} < ?2 AND ${column} > ?3`;
}

function orderOf(cursor: Cursor): "ASC" | "DESC" {
  return cursor.ascending ? "ASC" : "DESC";
}

function rangeParams(cursor: Cursor): [string, string] {
  return [cursor.max ?? ":", cursor.min ?? ""];
}

function walkStart(cursor: Cursor): { max: string; min: string; ascending: boolean } {
  const [max, min] = rangeParams(cursor);
  return { max, min, ascending: cursor.ascending };
}

function binder(from: number): { values: SqlStorageValue[]; bind: (value: SqlStorageValue) => string } {
  const values: SqlStorageValue[] = [];
  return {
    values,
    bind: (value) => {
      values.push(value);
      return `?${from + values.length - 1}`;
    },
  };
}

// Applied outside the LIMIT of the walk that examined the candidates, never inside it.
function passingIds(
  db: Db,
  candidates: Window["candidates"],
  conditions: string,
  ...params: SqlStorageValue[]
): ReadonlySet<string> {
  const rows = db.all<{ id: string }>(
    `SELECT s.id FROM json_each(?1) c
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = json_extract(c.value, '$.id')
			WHERE ${conditions}`,
    JSON.stringify(candidates),
    ...params,
  );
  return new Set(rows.map((row) => row.id));
}

// RES-3.
export type StatusAdmission = (entries: Iterable<Status | undefined>) => Admitted<Status>;

const answerAdmission: StatusAdmission = (entries) => admit(entries, STATUS_ARRAY_ANSWER_BYTES, true);

export type StatusList = { page: Page<Status>; more: boolean };

function windowStatuses(
  db: Db,
  viewer: ViewerContext,
  rule: StatusRule,
  window: Window,
  cursor: Cursor,
  present: PresentInput,
  and?: string,
  ...params: SqlStorageValue[]
): Page<Status> {
  return windowStatusesWithin(db, viewer, rule, window, cursor, present, answerAdmission, and, ...params).page;
}

function windowStatusesWithin(
  db: Db,
  viewer: ViewerContext,
  rule: StatusRule,
  window: Window,
  cursor: Cursor,
  present: PresentInput,
  admission: StatusAdmission,
  and?: string,
  ...params: SqlStorageValue[]
): StatusList {
  const passed =
    window.candidates.length === 0
      ? []
      : statusReads(viewer, { viewer: "?1", now: "?2" }).select(
          db,
          rule,
          {
            from: "json_each(?3) c CROSS JOIN",
            join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = json_extract(c.value, '$.id')`,
            and,
          },
          viewer.accountId,
          viewer.now,
          windowJson(window),
          ...params,
        );
  const page = windowPage(window, passed, (row) => row.id, cursor.limit, cursor.ascending);
  const presented = presentedPage(
    db,
    viewer,
    page,
    page.rows.map((row) => row.id),
    page.rows.map((row) => row.id),
    cursor.ascending,
    present,
    admission,
  );
  return { page: presented, more: page.more || presented.cut === true };
}

function presentedPage(
  db: Db,
  viewer: ViewerContext,
  page: { newest: string | null; oldest: string | null; cut?: boolean },
  ids: readonly VisibleStatusId[],
  keys: readonly string[],
  ascending: boolean,
  present: PresentInput,
  admission: StatusAdmission = answerAdmission,
): Page<Status> {
  const shared = presentation(db, ids, { ...present, viewer });
  return admittedPage(
    { ...page, rows: ids.map((_, i) => i) },
    ascending,
    (i) => keys[i] ?? "",
    (traversal) =>
      admission(
        statusStream(
          db,
          shared,
          traversal.flatMap((i) => ids[i] ?? []),
        ),
      ),
  );
}

const OWN = 1;
const FOLLOWED_STREAM = 2;
const TAG_STREAM = 4;

function streamBitsSql(options: string): string {
  return `((json_extract(c.value, '$.o') & ${OWN}) <> 0
		OR ((json_extract(c.value, '$.o') & ${FOLLOWED_STREAM}) <> 0 AND ${options})
		OR ((json_extract(c.value, '$.o') & ${TAG_STREAM}) <> 0 AND s.visibility = 'public' AND s.reblog_of_id IS NULL))`;
}

const FOLLOWED_REPLIES_SQL = `s.account_id = ?1 OR EXISTS (SELECT 1 FROM follows hr
	WHERE hr.account_id = ?1 AND hr.target_account_id = s.in_reply_to_account_id AND hr.state = 'accepted')`;

// A boost row has language NULL, so boosts pass whatever the original's language, as in Mastodon's FeedManager.
function followOptionsSql(partner: string): string {
  return `(s.reblog_of_id IS NULL OR s.account_id = ?1 OR EXISTS (SELECT 1 FROM follows hf
			WHERE hf.account_id = ?1 AND hf.target_account_id = s.account_id AND hf.show_reblogs = 1))
		AND (s.in_reply_to_uri IS NULL OR s.in_reply_to_account_id IN (?1, s.account_id) OR ${partner})
		AND NOT EXISTS (SELECT 1 FROM follows hl WHERE hl.account_id = ?1 AND hl.target_account_id = s.account_id
			AND hl.languages IS NOT NULL AND s.language IS NOT NULL
			AND s.language NOT IN (SELECT value FROM json_each(hl.languages)))`;
}

// Mastodon's FeedManager#crutches_exclusive_list_users (filter_from_home's :skip_home). Only home applies it: a post
// notification lets :skip_home through, as FeedInsertWorker#notify?. Neither the members of those lists nor anyone
// else's lists are read: an imported list may hold accounts the viewer does not follow.
function exclusiveMemberSql(x: string): string {
  return `EXISTS (SELECT 1 FROM list_accounts em INDEXED BY list_accounts_account WHERE em.account_id = ${x}
		AND em.list_id IN (SELECT el.id FROM lists el INDEXED BY lists_account WHERE el.account_id = ?1 AND el.exclusive = 1))`;
}

const FOLLOWED = `SELECT hx.target_account_id AS account_id FROM follows hx WHERE hx.account_id = ?1 AND hx.state = 'accepted'
	AND NOT ${exclusiveMemberSql("hx.target_account_id")}`;

// Kopje's writers keep an account within MAX_LISTS lists, but no stored bound does, so an imported account's lists
// are walked here.
function followedAuthorSql(author: string): string {
  return `SELECT hf.target_account_id AS account_id FROM follows hf
	WHERE hf.account_id = ?1 AND hf.state = 'accepted'
		AND hf.target_account_id = ${author}
		AND NOT EXISTS (SELECT 1 FROM lists l INDEXED BY lists_account
			WHERE l.exclusive = 1 AND ${holdingSql("?1", "hf.target_account_id")})`;
}

// Home: Mastodon's FeedManager#filter_from_home, and FanOutOnWriteService#deliver_to_hashtag_followers! with
// FeedManager#filter_from_tags? for followed hashtags. A reply whose partner is unknown is left out, so a purge does
// not bring back a reply home hid. As a read, followed hashtags include posts from before the follow.
export const homeTimeline = userReadOperation<
  { page: PageQuery; present: PresentInput; exclude?: HomeExclusions },
  Page<Status>
>((db, { page, present, exclude }, _viewer, viewer) => {
  if (page.limit === 0) {
    return emptyPage();
  }
  const cursor = statusPage(page);
  const and = [streamBitsSql(followOptionsSql(FOLLOWED_REPLIES_SQL)), ...homeRequestTerms(exclude ?? {})].join(" AND ");
  return windowStatuses(db, viewer, "homeFilter", homeWindow(db, viewer, cursor), cursor, present, and);
});

// Mastodon 5.0's Feed#from_redis.
export type HomeExclusions = { direct?: boolean; reblogs?: boolean; quotes?: boolean; replies?: boolean };

// Where these depart from 5.0 is in docs/mastodon-deviations.md ("Paged status lists with request conditions").
function homeRequestTerms(exclude: HomeExclusions): string[] {
  return [
    ...(exclude.direct === true ? ["s.visibility <> 'direct'"] : []),
    ...(exclude.reblogs === true ? ["s.reblog_of_id IS NULL"] : []),
    ...(exclude.quotes === true ? [`NOT ${makesQuoteSql("s")}`] : []),
    ...(exclude.replies === true ? ["s.in_reply_to_uri IS NULL"] : []),
  ];
}

// status_tags.public can trail the status (a removal takes hashtags off the index over its batches, and an imported
// boost may hold hashtag rows of its own), so a followed hashtag's candidates are probed by their key.
function homeWindow(db: Db, viewer: UserContext, cursor: Cursor): Window {
  const order = orderOf(cursor);
  const authors = `SELECT fa.account_id FROM (${FOLLOWED}) fa
		WHERE ${statusReads(viewer, { viewer: "?1", now: "?5" }).authorRule("homeFilter", "fa.account_id")}`;
  return mergedWindow(
    db,
    {
      streams: `SELECT w.id AS id, 'a' || a.account_id AS k, ${FOLLOWED_STREAM} AS o FROM (${authors}) a
					CROSS JOIN statuses w ON w.id IN (SELECT s.id FROM statuses s
						WHERE s.account_id = a.account_id AND ${FEED} AND ${rangeSql("s.id")} AND ${audienceSql("s", "?1")}
						ORDER BY s.id ${order} LIMIT ?4)
				UNION ALL SELECT id, 'own', ${OWN} FROM (SELECT s.id FROM statuses s
					WHERE s.account_id = ?1 AND ${rangeSql("s.id")} ORDER BY s.id ${order} LIMIT ?4)
				UNION ALL SELECT w.id, 'm' || a.account_id, ${FOLLOWED_STREAM} FROM (${authors}) a
					CROSS JOIN statuses w ON w.id IN (SELECT m.status_id FROM status_mentions m
						CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = m.status_id
						WHERE m.account_id = ?1 AND m.author_id = a.account_id AND m.requires_mention = 1
							AND ${rangeSql("m.status_id")} AND ${audienceSql("s", "?1")}
						ORDER BY m.status_id ${order} LIMIT ?4)
				UNION ALL SELECT w.id, 't' || g.name, ${TAG_STREAM} FROM tag_follows g
					CROSS JOIN statuses w ON w.id IN (SELECT t.status_id FROM status_tags t
						WHERE t.name = g.name AND t.public = 1 AND ${rangeSql("t.status_id")}
							AND EXISTS (SELECT 1 FROM statuses x INDEXED BY ${STATUSES_ID_INDEX}
								WHERE x.id = t.status_id AND x.visibility = 'public' AND x.reblog_of_id IS NULL)
						ORDER BY t.status_id ${order} LIMIT ?4)
					WHERE g.account_id = ?1`,
      ascending: cursor.ascending,
      per: streamWindow(cursor.limit),
      size: readWindow(cursor.limit),
    },
    viewer.accountId,
    ...rangeParams(cursor),
    streamWindow(cursor.limit),
    viewer.now,
  );
}

// R33 for `update` and `status.update` on the `user` stream: home positioned at the status and narrowed to it, so it
// returns the status exactly when the positioned read does, and the work does not grow with the viewer's follows,
// lists, followed hashtags or anyone's statuses.
export function homeStatus(db: Db, viewer: UserContext, statusId: string) {
  const cursor = positionedAt(statusId);
  return cursor === null ? null : (homeRows(db, viewer, cursor, statusId)[0]?.id ?? null);
}

// The row read ahead (statusReads' `hoisted`, docs/engineering.md "Queries").
function homeRows(db: Db, viewer: UserContext, cursor: Cursor, only: string) {
  const { accountId, now } = viewer;
  const order = orderOf(cursor);
  const read = statusReads(viewer, { viewer: "?1", now: "?5", only: "?7", hoisted: true });
  const followedAuthor = followedAuthorSql(read.onlyAuthor());
  const options = followOptionsSql(FOLLOWED_REPLIES_SQL);
  const tail = `ORDER BY s.id ${order} LIMIT ?4`;
  return read.union(
    db,
    "homeFilter",
    {
      all: false,
      branches: [
        { authors: followedAuthor, where: `${FEED} AND ${rangeSql("s.id")}`, and: options, tail },
        { where: `s.account_id = ?1 AND ${rangeSql("s.id")}`, tail },
        {
          authors: followedAuthor,
          from: "status_mentions m INDEXED BY status_mentions_requires_mention CROSS JOIN",
          join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = m.status_id`,
          author: "m.author_id",
          where: `m.account_id = ?1 AND m.requires_mention = 1 AND ${rangeSql("m.status_id")}
							AND s.visibility IN ${REQUIRES_MENTION_SQL}`,
          and: options,
          tail: `ORDER BY m.status_id ${order} LIMIT ?4`,
        },
        {
          tags: "SELECT value AS name FROM json_each(?6)",
          tag: "t.name",
          from: "status_tags t CROSS JOIN",
          join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = t.status_id`,
          where: `t.public = 1 AND ${rangeSql("t.status_id")}`,
          and: "s.visibility = 'public' AND s.reblog_of_id IS NULL",
          tail: `ORDER BY t.status_id ${order} LIMIT ?4`,
        },
      ],
      tail: `ORDER BY id ${order} LIMIT ?4`,
    },
    accountId,
    ...rangeParams(cursor),
    cursor.limit,
    now,
    followedTagsOf(db, accountId, only),
    only,
  );
}

function followedTagsOf(db: Db, viewerId: string, only: string): string {
  const rows = db.all<{ name: string }>(
    `SELECT f.name FROM status_tags xt CROSS JOIN tag_follows f ON f.account_id = ?1 AND f.name = xt.name
		WHERE xt.status_id = ?2`,
    viewerId,
    only,
  );
  return JSON.stringify(rows.map((row) => row.name));
}

// Mastodon's FeedManager#filter_from_list? and the list's crutches_following.
function repliesPolicySql(policy: RepliesPolicy, list: string): string {
  switch (policy) {
    case "followed":
      return FOLLOWED_REPLIES_SQL;
    case "list":
      return `EXISTS (SELECT 1 FROM list_accounts lr WHERE lr.list_id = ${list} AND lr.account_id = s.in_reply_to_account_id)`;
    case "none":
      return "0";
  }
}

// Mastodon's ListFeed, filled by FanOutOnWriteService#deliver_to_lists and FeedManager#filter with timeline_type :list.
export const listTimeline = userReadOperation<
  { id: string; page: PageQuery; present: PresentInput },
  Page<Status> | null
>((db, { id, page, present }, _viewer, viewer) => {
  const list = ownList(db, viewer.accountId, id);
  if (list === undefined) {
    return null;
  }
  if (page.limit === 0) {
    return emptyPage();
  }
  const cursor = statusPage(page);
  const and = followOptionsSql(repliesPolicySql(list.replies_policy, "?4"));
  const window = listWindow(db, viewer, list.id, cursor);
  const params = list.replies_policy === "list" ? [list.id] : [];
  return windowStatuses(db, viewer, "homeFilter", window, cursor, present, and, ...params);
});

function listWindow(db: Db, viewer: UserContext, listId: string, cursor: Cursor): Window {
  const order = orderOf(cursor);
  const authors = `SELECT la.account_id FROM list_accounts la WHERE la.list_id = ?6
		AND (la.account_id = ?1 OR EXISTS (SELECT 1 FROM follows lf
			WHERE lf.account_id = ?1 AND lf.target_account_id = la.account_id AND lf.state = 'accepted'))
		AND ${statusReads(viewer, { viewer: "?1", now: "?5" }).authorRule("homeFilter", "la.account_id")}`;
  return mergedWindow(
    db,
    {
      streams: `SELECT w.id AS id, a.account_id AS k, 0 AS o FROM (${authors}) a
				CROSS JOIN statuses w ON w.id IN (SELECT s.id FROM statuses s
					WHERE s.account_id = a.account_id AND ${FEED} AND ${rangeSql("s.id")} AND ${audienceSql("s", "?1")}
					ORDER BY s.id ${order} LIMIT ?4)`,
      ascending: cursor.ascending,
      per: streamWindow(cursor.limit),
      size: readWindow(cursor.limit),
    },
    viewer.accountId,
    ...rangeParams(cursor),
    streamWindow(cursor.limit),
    viewer.now,
    listId,
  );
}

// R33 on a `list` stream, narrowed as homeStatus narrows home.
export function listStatus(db: Db, viewer: UserContext, listId: string, statusId: string) {
  const list = ownList(db, viewer.accountId, listId);
  return list === undefined ? null : ownListStatus(db, viewer, list, statusId);
}

export function ownListStatus(
  db: Db,
  viewer: UserContext,
  list: { id: string; replies_policy: RepliesPolicy },
  statusId: string,
) {
  const cursor = positionedAt(statusId);
  return cursor === null ? null : (listRows(db, viewer, list, cursor, statusId)[0]?.id ?? null);
}

function listRows(
  db: Db,
  viewer: UserContext,
  list: { id: string; replies_policy: RepliesPolicy },
  cursor: Cursor,
  only: string,
) {
  const read = statusReads(viewer, { viewer: "?1", now: "?5", only: "?7" });
  const order = orderOf(cursor);
  return read.union(
    db,
    "homeFilter",
    {
      all: true,
      branches: [
        {
          authors: `SELECT la.account_id FROM list_accounts la WHERE la.list_id = ?6
						AND la.account_id = (SELECT lx.account_id FROM statuses lx WHERE lx.id = ?7)
						AND (la.account_id = ?1 OR EXISTS (SELECT 1 FROM follows lf
							WHERE lf.account_id = ?1 AND lf.target_account_id = la.account_id AND lf.state = 'accepted'))`,
          where: `${FEED} AND ${rangeSql("s.id")}`,
          and: followOptionsSql(repliesPolicySql(list.replies_policy, "?6")),
          tail: `ORDER BY s.id ${order} LIMIT ?4`,
        },
      ],
      tail: `ORDER BY id ${order} LIMIT ?4`,
    },
    viewer.accountId,
    ...rangeParams(cursor),
    cursor.limit,
    viewer.now,
    list.id,
    only,
  );
}

export type PublicTimelineInput = {
  page: PageQuery;
  local: boolean;
  remote: boolean;
  onlyMedia: boolean;
  present: PresentInput;
};

// Mastodon's PublicFeed, with its feed access settings open to everyone, the only setting Kopje has.
function publicConditions(local: boolean, remote: boolean, onlyMedia: boolean, joined = false): string {
  return [PUBLIC_ORIGINAL_SQL, ...publicRequestTerms(local, remote, onlyMedia, joined)].join(" AND ");
}

const PUBLIC_ORIGINAL_SQL = "s.visibility = 'public' AND s.reblog_of_id IS NULL";

// A correlated lookup, not a join, so no plan builds a Bloom filter of every account for it (RES-7).
const AUTHOR_DOMAIN_SQL = `(SELECT pa.domain FROM accounts pa INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pa.id = s.account_id)`;

function publicRequestTerms(local: boolean, remote: boolean, onlyMedia: boolean, joined = false): string[] {
  return [
    ...(local && !remote ? [joined ? "pa.domain IS NULL" : `${AUTHOR_DOMAIN_SQL} IS NULL`] : []),
    ...(remote && !local ? [`${AUTHOR_DOMAIN_SQL} IS NOT NULL`] : []),
    ...(onlyMedia ? ["EXISTS (SELECT 1 FROM media_attachments pm WHERE pm.status_id = s.id AND pm.shown = 1)"] : []),
  ];
}

export const publicTimeline = optionalUserReadOperation<PublicTimelineInput, Page<Status>>((db, input, viewer) => {
  if (input.page.limit === 0) {
    return emptyPage();
  }
  const cursor = statusPage(input.page);
  const size = readWindow(cursor.limit);
  // The local timeline keeps its join to the author, which real statistics enter from the few local accounts; no index
  // holds the local public statuses.
  const local = input.local && !input.remote;
  const window = singleWindow(
    db,
    local
      ? `SELECT s.id FROM statuses s JOIN accounts pa ON pa.id = s.account_id
		WHERE ${publicConditions(true, false, input.onlyMedia, true)} AND ${NOT_A_REPLY_TO_OTHERS}
			AND ${rangeSql("s.id")} AND ${audienceSql("s", "?4")}
		ORDER BY s.id ${orderOf(cursor)} LIMIT ?1`
      : `SELECT s.id FROM statuses s INDEXED BY statuses_public
		WHERE ${publicConditions(input.local, input.remote, input.onlyMedia)} AND ${NOT_A_REPLY_TO_OTHERS}
			AND ${rangeSql("s.id")} AND ${audienceSql("s", "?4")}
		ORDER BY s.id ${orderOf(cursor)} LIMIT ?1`,
    size,
    size,
    ...rangeParams(cursor),
    viewer.accountId,
  );
  return windowStatuses(db, viewer, "listable", window, cursor, input.present);
});

export type PublicFeed = { local: boolean; remote: boolean; onlyMedia: boolean };

// R33 on a `public*` stream, narrowed as homeStatus narrows home.
export function publicStatus(db: Db, viewer: UserContext, feed: PublicFeed, statusId: string) {
  const cursor = positionedAt(statusId);
  if (cursor === null) {
    return null;
  }
  const read = statusReads(viewer, { viewer: "?1", now: "?5", only: "?6" });
  const rows = read.select(
    db,
    "listable",
    {
      join: `INDEXED BY ${STATUSES_ID_INDEX}`,
      where: publicConditions(feed.local, feed.remote, feed.onlyMedia),
      and: `${NOT_A_REPLY_TO_OTHERS} AND ${rangeSql("s.id")}`,
      tail: `ORDER BY s.id ${orderOf(cursor)} LIMIT ?4`,
    },
    viewer.accountId,
    ...rangeParams(cursor),
    cursor.limit,
    viewer.now,
    statusId,
  );
  return rows[0]?.id ?? null;
}

function positionedAt(statusId: string): Cursor | null {
  return /^\d{18}$/.test(statusId) ? statusPage({ maxId: String(BigInt(statusId) + 1n), limit: 1 }) : null;
}

export type TagTimelineInput = PublicTimelineInput & { tag: string; any: string[]; all: string[]; none: string[] };

// The tag and `any`, which the API caps at four as Mastodon's TagFeed does. Each is a term of one compound SELECT, and
// the Store's SQLite allows five.
const MAX_TAG_TIMELINE_NAMES = 5;

// Mastodon's TagFeed, read only from the public rows of status_tags.
export const tagTimeline = optionalUserReadOperation<TagTimelineInput, Page<Status>>((db, input, viewer) =>
  input.page.limit === 0 ? emptyPage() : tagTimelineWithin(db, input, viewer, answerAdmission).page,
);

export function tagTimelineWithin(
  db: Db,
  input: TagTimelineInput,
  viewer: ViewerContext,
  admission: StatusAdmission,
): StatusList {
  const cursor = statusPage(input.page);
  return windowStatusesWithin(
    db,
    viewer,
    "listable",
    tagWindow(db, viewer, input, cursor),
    cursor,
    input.present,
    admission,
  );
}

// R33 on a `hashtag` or `hashtag:local` stream, narrowed as homeStatus narrows home.
export function tagStatus(db: Db, viewer: UserContext, tag: string, local: boolean, statusId: string) {
  const cursor = positionedAt(statusId);
  if (cursor === null) {
    return null;
  }
  // RES-7.
  const read = statusReads(viewer, { viewer: "?1", now: "?5", only: "?7" });
  return (
    read.select(
      db,
      "listable",
      {
        from: "status_tags t CROSS JOIN",
        join: "ON s.id = t.status_id",
        where: `t.public = 1 AND t.name = ?6 AND t.status_id = ?7 AND ${publicConditions(local, false, false)}`,
        and: rangeSql("t.status_id"),
        tail: `ORDER BY t.status_id ${orderOf(cursor)} LIMIT ?4`,
      },
      viewer.accountId,
      ...rangeParams(cursor),
      cursor.limit,
      viewer.now,
      normalizeTag(tag),
      statusId,
    )[0]?.id ?? null
  );
}

function tagNames(input: { tag: string; any: string[] }): string[] {
  return unique([input.tag, ...input.any]).slice(0, MAX_TAG_TIMELINE_NAMES);
}

function unique(names: string[]): string[] {
  return [...new Set(names.map(normalizeTag))];
}

function tagRequestSql(
  input: { local: boolean; remote: boolean; onlyMedia: boolean; all: string[]; none: string[] },
  bind: (value: SqlStorageValue) => string,
): string | null {
  const all = unique(input.all);
  const none = unique(input.none);
  const terms = [
    ...(all.length > 0
      ? [
          `NOT EXISTS (SELECT 1 FROM json_each(${bind(JSON.stringify(all))}) a
						WHERE NOT EXISTS (SELECT 1 FROM status_tags st WHERE st.status_id = s.id AND st.name = a.value))`,
        ]
      : []),
    ...(none.length > 0
      ? [
          `NOT EXISTS (SELECT 1 FROM status_tags st WHERE st.status_id = s.id
						AND st.name IN (SELECT value FROM json_each(${bind(JSON.stringify(none))})))`,
        ]
      : []),
    ...publicRequestTerms(input.local, input.remote, input.onlyMedia),
  ];
  return terms.length === 0 ? null : terms.join(" AND ");
}

// CROSS JOIN and INDEXED BY keep status_tags_public outermost, so each stream starts in the index at the cursor and
// stops at its cap.
function tagWindow(
  db: Db,
  viewer: ViewerContext,
  input: Omit<TagTimelineInput, "page" | "present">,
  cursor: Cursor,
): Window {
  const names = tagNames(input);
  const order = orderOf(cursor);
  const { values, bind } = binder(2);
  const request = tagRequestSql(input, bind);
  // ?1 the viewer, ?2 and ?3 the range, ?4 the per-stream LIMIT, then one parameter per name from ?5.
  const stream = (n: number) => `SELECT id, ${n} AS k, 0 AS o FROM (SELECT t.status_id AS id
		FROM status_tags t INDEXED BY status_tags_public
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = t.status_id
		WHERE t.public = 1 AND t.name = ?${5 + n} AND ${rangeSql("t.status_id")} AND ${PUBLIC_ORIGINAL_SQL}
			AND ${audienceSql("s", "?1")}
		ORDER BY t.status_id ${order} LIMIT ?4)`;
  const streams = names.map((_, n) => stream(n)).join(" UNION ALL ");
  return walkedWindow(
    (range, per) =>
      mergedWindow(
        db,
        {
          streams,
          ascending: cursor.ascending,
          per,
          size: request === null ? readWindow(cursor.limit) : names.length * per,
        },
        viewer.accountId,
        range.max,
        range.min,
        per,
        ...names,
      ),
    request === null ? null : (candidates) => passingIds(db, candidates, request, ...values),
    walkStart(cursor),
    streamWindow(cursor.limit),
    names.length,
    Math.min(readWindow(cursor.limit), names.length * streamWindow(cursor.limit)),
  );
}

export type LinkTimelineInput = { url: string | null; page: PageQuery; present: PresentInput };

// Mastodon's LinkFeed.
const LINK_FEED_SQL = `${publicConditions(false, false, false)} AND ${linkFeedAuthorSql("s")}`;

// Api::V1::Timelines::LinkController: null (404) while trends are off (MD-5); the list rule, R8. Read through
// status_cards_public_link, so unlisted copies never take a public one's place.
export const linkTimeline = optionalUserReadOperation<LinkTimelineInput, Page<Status> | null>((db, input, viewer) => {
  if (
    input.url === null ||
    !trendSettings(db).trends ||
    db.first<{ listed: number }>(`SELECT ${listedTrendLinkSql("?1")} AS listed`, input.url)?.listed !== 1
  ) {
    return null;
  }
  const cursor = statusPage(input.page);
  if (cursor.limit === 0) {
    return emptyPage();
  }
  const size = readWindow(cursor.limit);
  const window = singleWindow(
    db,
    `SELECT c.status_id AS id FROM status_cards c INDEXED BY ${CARD_PUBLIC_LINK_INDEX}
		WHERE ${publicCopiesSql("c", "?1")} AND ${rangeSql("c.status_id")}
		ORDER BY c.status_id ${orderOf(cursor)} LIMIT ?4`,
    size,
    input.url,
    ...rangeParams(cursor),
    size,
  );
  return windowStatuses(db, viewer, "listable", window, cursor, input.present, LINK_FEED_SQL);
});

export type StatusRepliesInput = { id: string; page: PageQuery; present: PresentInput };

// A status page's Replies tab. A private, direct, limited or withdrawn reply is never a candidate, so it never becomes
// a cursor (RES-7).
export function statusRepliesWithin(
  db: Db,
  input: StatusRepliesInput,
  viewer: ViewerContext,
  admission: StatusAdmission,
): StatusList {
  const cursor: Cursor = {
    max: statusCursor(input.page.maxId),
    min: statusCursor(input.page.minId),
    ascending: input.page.maxId === undefined,
    limit: input.page.limit,
  };
  const size = readWindow(cursor.limit);
  const window = singleWindow(
    db,
    `SELECT s.id FROM statuses s INDEXED BY statuses_public_replies
		WHERE s.in_reply_to_id = ?1 AND s.visibility IN ${DISTRIBUTABLE_SQL} AND s.withdrawn = 0 AND ${rangeSql("s.id")}
		ORDER BY s.id ${orderOf(cursor)} LIMIT ?4`,
    size,
    input.id,
    ...rangeParams(cursor),
    size,
  );
  return windowStatusesWithin(db, viewer, "listable", window, cursor, input.present, admission);
}

export type AccountStatusesInput = {
  account: string;
  page: PageQuery;
  onlyMedia: boolean;
  excludeReplies: boolean;
  excludeReblogs: boolean;
  excludeDirect: boolean;
  pinned: boolean;
  tagged: string | null;
  present: PresentInput;
};

// Mastodon's Status.permitted_for and AccountStatusesFilter#pinned_scope (newest pin first, Account#pinned_statuses); a
// page asked by min_id is by status id, as Mastodon's paginate_by_min_id reorders it.
export const accountStatuses = optionalUserReadOperation<AccountStatusesInput, Page<Status> | null>(
  (db, input, viewer) => accountStatusesWithin(db, input, viewer, answerAdmission)?.page ?? null,
);

export function accountStatusesWithin(
  db: Db,
  input: AccountStatusesInput,
  viewer: ViewerContext,
  admission: StatusAdmission,
): StatusList | null {
  const { accountId: viewerId, now } = viewer;
  const accountId = routeAccountId(db, input.account);
  if (accountId === null) {
    return null;
  }
  // AccountStatusesFilter#hashtag_scope answers Status.none for a Tag it does not find
  // (account_statuses_filter.rb:104-112).
  const tagged = input.tagged === null ? null : normalizeTag(input.tagged);
  if (tagged === "") {
    return { page: emptyPage(), more: false };
  }
  const conditions = { ...input, tagged };
  const cursor = statusPage(input.page);
  // Decided once, so a hidden account's history is never read. A mute or a domain block does not hide a profile.
  const author = statusReads(viewer, { viewer: "?1" });
  if (!author.authorShown(db, "visible", { author: "?2", and: `NOT ${blocksSql("?1", "?2")}` }, viewerId, accountId)) {
    return { page: emptyPage(), more: false };
  }
  const order = orderOf(cursor);
  const reblogs = input.excludeReblogs ? "AND s.reblog_of_id IS NULL" : "";
  if (input.pinned) {
    // ?1 the viewer, ?2 and ?3 the range, ?4 the limit, ?5 the account, ?6 the time, the request's conditions from ?7.
    const { values, bind } = binder(7);
    const request = accountConditionsSql(conditions, bind);
    const rows = statusReads(viewer, { viewer: "?1", now: "?6" }).select(
      db,
      "visible",
      {
        from: "status_pins p CROSS JOIN",
        join: "ON s.id = p.status_id",
        where: "p.account_id = ?5 AND s.account_id = ?5",
        and: `NOT ${blocksSql("?1", "s.account_id")} AND ${originalShownSql("?1", "?6")} ${reblogs}
					${request === null ? "" : `AND ${request}`} AND ${rangeSql("s.id")}`,
        tail: `ORDER BY ${cursor.ascending ? "" : "p.created_at DESC, "}s.id ${order} LIMIT ?4`,
      },
      viewerId,
      ...rangeParams(cursor),
      cursor.limit,
      accountId,
      now,
      ...values,
    );
    // Pinned answers carry no paging links (RES-3): a status-id cursor cannot follow pin order.
    const ids = rows.map((row) => row.id);
    const shared = presentation(db, ids, { ...input.present, viewer });
    const { items } = admission(statusStream(db, shared, ids));
    return { page: { items: cursor.ascending ? items.toReversed() : items, newest: null, oldest: null }, more: false };
  }
  // Statuses hidden by their visibility are walked past and never supply a cursor (docs/visibility.md "Read bounds").
  const feed = input.excludeDirect && !input.excludeReblogs;
  const index = input.excludeReblogs ? "statuses_account_originals" : feed ? "statuses_feed" : "statuses_account";
  const kept = feed ? `AND ${listEligibleSql("s")}` : reblogs;
  const { values, bind } = binder(2);
  const request = accountConditionsSql({ ...conditions, excludeDirect: input.excludeDirect && !feed }, bind);
  const size = readWindow(cursor.limit);
  const window = walkedWindow(
    (range, per) =>
      singleWindow(
        db,
        `SELECT s.id FROM statuses s
					INDEXED BY ${index}
				WHERE s.account_id = ?1 AND ${rangeSql("s.id")} ${kept} AND ${audienceSql("s", "?5")}
				ORDER BY s.id ${order} LIMIT ?4`,
        per,
        accountId,
        range.max,
        range.min,
        per,
        viewerId,
      ),
    request === null ? null : (candidates) => passingIds(db, candidates, request, ...values),
    walkStart(cursor),
    size,
    1,
    size,
  );
  return windowStatusesWithin(
    db,
    viewer,
    "visible",
    window,
    cursor,
    input.present,
    admission,
    originalShownSql("?1", "?2"),
  );
}

function accountConditionsSql(
  input: Pick<AccountStatusesInput, "onlyMedia" | "tagged" | "excludeReplies" | "excludeDirect">,
  bind: (value: SqlStorageValue) => string,
): string | null {
  const terms = [
    ...(input.onlyMedia
      ? ["EXISTS (SELECT 1 FROM media_attachments um WHERE um.status_id = s.id AND um.shown = 1)"]
      : []),
    ...(input.tagged === null
      ? []
      : [`EXISTS (SELECT 1 FROM status_tags ut WHERE ut.status_id = s.id AND ut.name = ${bind(input.tagged)})`]),
    ...(input.excludeReplies ? [NOT_A_REPLY_TO_OTHERS] : []),
    ...(input.excludeDirect ? [listEligibleSql("s")] : []),
  ];
  return terms.length === 0 ? null : terms.join(" AND ");
}

// R11 (AccountStatusesFilter#filtered_reblogs_scope).
function originalShownSql(viewer: string, now: string): string {
  return `(s.reblog_of_id IS NULL OR EXISTS (SELECT 1 FROM statuses o WHERE o.id = s.reblog_of_id
		AND ${visibleSql("o", viewer)} AND NOT ${filteredForSql("o.account_id", viewer, now)}))`;
}

// The statuses a local account may report (ReportService#reported_status_ids, report_service.rb:82), by R11. The
// viewer's own block hides none: AccountStatusesFilter#blocked? (account_statuses_filter.rb:106-108) is the account's
// block of the viewer alone. R37 shows the admin a report's statuses by the same rule.
export function accountStatusIds(db: Db, viewer: ViewerContext, accountId: string, ids: readonly string[]) {
  if (
    ids.length === 0 ||
    !statusReads(viewer, { viewer: "?1" }).authorShown(db, "visible", { author: "?2" }, viewer.accountId, accountId)
  ) {
    return [];
  }
  return statusReads(viewer, { viewer: "?1", now: "?3" })
    .select<{ uri: string }>(
      db,
      "visible",
      {
        where: "s.id IN (SELECT value FROM json_each(?2)) AND s.account_id = ?4",
        and: originalShownSql("?1", "?3"),
        tail: "ORDER BY s.id",
        columns: { uri: "s.uri" },
      },
      viewer.accountId,
      JSON.stringify(ids),
      viewer.now,
      accountId,
    )
    .map((row) => ({ id: row.id, uri: row.uri }));
}

function edgeList(table: "bookmarks" | "favourites") {
  return userReadOperation<{ page: PageQuery; present: PresentInput }, Page<Status>>(
    (db, { page, present }, _viewer, viewer) => {
      const { accountId, now } = viewer;
      const ascending = page.minId !== undefined;
      const size = readWindow(page.limit);
      const window = singleWindow(
        db,
        `SELECT CAST(e.id AS TEXT) AS id FROM ${table} e WHERE e.account_id = ?1 AND ${edgeRangeSql("e.id", "?2", "?3")}
				ORDER BY e.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
        size,
        accountId,
        page.maxId ?? null,
        page.minId ?? page.sinceId ?? null,
        size,
      );
      const passed =
        window.candidates.length === 0
          ? []
          : statusReads(viewer, { viewer: "?1", now: "?2" }).select<{ cursor: string }>(
              db,
              "listable",
              {
                from: `json_each(?3) c CROSS JOIN ${table} e INDEXED BY ${table}_account
									ON e.account_id = ?1 AND e.id = CAST(json_extract(c.value, '$.id') AS INTEGER) CROSS JOIN`,
                join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = e.status_id`,
                where: "e.account_id = ?1",
                columns: { cursor: "CAST(e.id AS TEXT)" },
              },
              accountId,
              now,
              windowJson(window),
            );
      const shown = windowPage(window, passed, (row) => row.cursor, page.limit, ascending);
      return presentedPage(
        db,
        viewer,
        shown,
        shown.rows.map((row) => row.id),
        shown.rows.map((row) => row.cursor),
        ascending,
        present,
      );
    },
  );
}

export const bookmarks = edgeList("bookmarks");
export const favourites = edgeList("favourites");

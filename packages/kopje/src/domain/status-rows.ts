import { balancedSum, type ColumnMap, fixedColumns, type FixedColumns, fixedNumeric, rowHeapSql } from "../db/columns";
import {
  ACCOUNTS_ID_INDEX,
  COLLECTIONS_ID_INDEX,
  MEDIA_ID_INDEX,
  OAUTH_CLIENTS_ID_INDEX,
  POLL_VOTES_KEY_INDEX,
  POLLS_STATUS_INDEX,
  STATUSES_ID_INDEX,
} from "../db/indexes";
import {
  mediaCacheSql,
  emojiCacheSql,
  appNameSql,
  appWebsiteSql,
  BLURHASH_BYTES,
  byteBoundSql,
  cardAuthorPastSql,
  CARD_DIMENSION_MAX,
  CARD_EMBED_SRC_BYTES,
  CARD_IMAGE_DESCRIPTION_JSON_BYTES,
  CARD_IMAGE_EDGE_MAX,
  CARD_IMAGE_TOKEN_BYTES,
  CARD_LANGUAGE_BYTES,
  CARD_OPTIONAL_URL_LIMIT,
  CARD_TEXTS,
  CARD_TYPES,
  CARD_URL_LIMIT,
  isoTimeSql,
  MAX_STORED_ITEMS,
  MAX_UNTRUSTED_COUNT,
  spoilerReadSql,
  statusEditedSql,
  statusPublishedSql,
  storedCountSql,
} from "../platform/stored-bounds";
import { ACCOUNT_COLUMN_MAP, LOCAL_ROW_JOIN, MOVED_ACCOUNT_COLUMNS } from "./account-columns";
import { ADMIN_EMAIL_COLUMNS, LOCAL_EMAIL_COLUMNS, OAUTH_ADMIN_HEAP_SQL } from "./admin-authority";
import {
  FEATURE_APPROVAL_COLUMNS,
  presentedMediaRejectedSql,
  QUOTE_APPROVAL_COLUMNS,
  QUOTE_READ_COLUMNS,
  quotedStatusIdSql,
} from "./audience";
import { ITEM_COLUMNS, TAG_REFERENCE_COLUMNS, TAGGED_COLLECTION_COLUMNS } from "./collection-presenter";
import { INSTANCE_DOMAIN_COLUMNS, INSTANCE_DOMAIN_FROM } from "./instance-domain";
import { thumbnailOfSql } from "./media-thumbnails";
import { actorUriSql, usernameSql } from "./profile-bounds";
import { CACHED_IMAGE_COLUMNS, CACHED_IMAGE_KINDS } from "./remote-media";
import {
  MAX_PRESENTED_TAGS,
  MAX_STATUS_MEDIA,
  MAX_STATUS_MENTION_ROWS,
  pollOptionsSql,
  statusUriSql,
  tagNameSql,
} from "./status-bounds";

// hydrate's queries (status-presenter.ts) and R, statusStream's bound on one status's row heap, share these column
// maps, so R cannot drift from what is read (RES-3, "Heap at 8 MiB per answer" in docs/threat-model.md). Imports only
// leaves, so modules that build SQL from these maps at load can use them whatever the import order.

// status_serializer.rb:95-101 (Status#untrusted_favourites_count): a remote status's untrusted count when it stores
// one, read within its bound (storedCountSql: past it reads as none), else its own; a local status always its own,
// whatever an import stored. Over STATUS_FROM's `s` and `au`.
function shownCountSql(untrusted: string, own: string): string {
  return `CASE WHEN au.domain IS NOT NULL THEN COALESCE(${storedCountSql(untrusted, MAX_UNTRUSTED_COUNT)}, ${own})
		ELSE ${own} END`;
}

// in_reply_to_id and in_reply_to_account_id are shown as Mastodon shows them, even when the viewer may not see the
// parent: they belong to the reply, whose object carries inReplyTo to every recipient anyway. The parent itself stays
// behind the audience rule. in_reply_to_account_id is the conversation partner carried through self-replies.
// Text and URLs are bounded as stored (platform/stored-bounds.ts); the content warning, uri and author as read (RES-2;
// "Status text as presented").
export const STATUS_COLUMN_MAP = {
  id: "s.id",
  uri: statusUriSql("s.uri"),
  url: "s.url",
  account_id: "s.account_id",
  reblog_of_id: "s.reblog_of_id",
  in_reply_to_id: "s.in_reply_to_id",
  in_reply_to_account_id: "s.in_reply_to_account_id",
  visibility: "s.visibility",
  spoiler_text: spoilerReadSql("s.spoiler_text"),
  content: "s.content",
  source_text: "s.source_text",
  sensitive: "s.sensitive",
  language: "s.language",
  published_at: statusPublishedSql("s"),
  edited_at: statusEditedSql("s"),
  replies_count: "s.replies_count",
  reblogs_count: shownCountSql("s.untrusted_reblogs_count", "s.reblogs_count"),
  favourites_count: shownCountSql("s.untrusted_favourites_count", "s.favourites_count"),
  quotes_count: "s.quotes_count",
  quote_policy: "s.quote_policy",
  // A boost shows no emoji of its own (its original's are in `reblog`), whatever its row holds.
  emojis: "CASE WHEN s.reblog_of_id IS NULL THEN s.emojis END",
  emoji_cache: `CASE WHEN s.reblog_of_id IS NULL THEN ${emojiCacheSql("s.emojis", "au.domain")} END`,
  author_uri: actorUriSql("au.uri"),
  author_username: usernameSql("au.username"),
  author_domain: "au.domain",
  // Within its raw bounds; none for a remote author's, whose key is absent.
  application_name: `CASE WHEN au.domain IS NULL THEN ${appNameSql("ap.name")} END`,
  application_website: `CASE WHEN au.domain IS NULL THEN ${appWebsiteSql("ap.website")} END`,
  // Whether a domain block's reject_media withholds the author's media: the status's emoji and the attachments it owns.
  author_media_rejected: fixedNumeric(presentedMediaRejectedSql("au")),
} as const satisfies ColumnMap;

// A status whose id names no app (none, or one removed) reads none.
const APPLICATION_JOIN = `LEFT JOIN oauth_clients ap INDEXED BY ${OAUTH_CLIENTS_ID_INDEX} ON ap.id = s.application_id`;

// The indexes named, so stale statistics cannot turn any into a scan (RES-7).
export const STATUS_FROM = `statuses s INDEXED BY ${STATUSES_ID_INDEX}
	CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX} ON au.id = s.account_id
	${APPLICATION_JOIN}`;

// `keys` is a subquery whose `id` column holds each id once; each status sought by key (index named, RES-7).
export function statusesOfSql(keys: string): string {
  return `(${keys}) g CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = g.id
		CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX} ON au.id = s.account_id
		${APPLICATION_JOIN}`;
}

// Mastodon's meta holds a focus only once one was given (MediaAttachment#focus=): focus_given 1, whatever the point
// (0,0 included). A row stored before focus_given existed holds 0 there and an omitted focus as 0,0, so its point
// decides: shown when not 0,0.
function focusShownSql(m: string): string {
  return `(${m}.focus_given = 1 OR ${m}.focus_x <> 0 OR ${m}.focus_y <> 0)`;
}

// Bounded as stored, over media_attachments as `m`. remote: whether the attachment's account is remote, by key (index
// named, RES-7); a file token does not say, as media kept by the cutover may have none. has_file: with remote, decides
// how the original is shown (presentedOriginal). cached and cached_preview are NULL here (these answers present no
// cached copy); STATUS_MEDIA_COLUMN_MAP reads them.
export const MEDIA_COLUMN_MAP = {
  id: "m.id",
  type: "m.type",
  url: "m.url",
  preview_url: "m.preview_url",
  description: "m.description",
  meta: "m.meta",
  // NULL when the attachment shows no focus (focusShownSql).
  focus_x: `CASE WHEN ${focusShownSql("m")} THEN m.focus_x END`,
  focus_y: "m.focus_y",
  blurhash: "m.blurhash",
  remote: `(SELECT md.domain IS NOT NULL FROM accounts md INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE md.id = m.account_id)`,
  has_file: fixedNumeric("m.file_token IS NOT NULL"),
  cached: "NULL",
  cached_preview: "NULL",
  // A local video or audio upload's current thumbnail, as stored (its triggers bound it), one seek of
  // media_attachments_thumbnail apiece; NULL for any other row.
  thumbnail_preview: thumbnailOfSql("m", "preview_url"),
  thumbnail_meta: thumbnailOfSql("m", "meta"),
  thumbnail_blurhash: thumbnailOfSql("m", "blurhash"),
} as const satisfies ColumnMap;

// NULL when the owner is the status's author, whose verdict the status row holds (author_media_rejected): ownership is
// compared by key before any owner is read, so a row Kopje wrote (each remote attachment is its author's) costs one
// seek, and an imported row of another owner one walk.
export function ownerMediaRejectedSql(m: string): string {
  return `CASE WHEN ${m}.account_id = (SELECT os.account_id FROM statuses os INDEXED BY ${STATUSES_ID_INDEX}
			WHERE os.id = ${m}.status_id)
		THEN NULL
		ELSE (SELECT ${presentedMediaRejectedSql("md")} FROM accounts md INDEXED BY ${ACCOUNTS_ID_INDEX}
			WHERE md.id = ${m}.account_id) END`;
}

// Status and position order a status's at most MAX_STATUS_MEDIA attachments in JavaScript (no sort over the chunk's
// payload in SQLite); the cached copies of a remote attachment's file and icon are packed (mediaCacheSql), or NULL.
export const STATUS_MEDIA_COLUMN_MAP = {
  ...MEDIA_COLUMN_MAP,
  cached: mediaCacheSql("m", "attachment"),
  cached_preview: mediaCacheSql("m", "thumbnail"),
  status_id: "m.status_id",
  position: "m.position",
  owner_media_rejected: fixedNumeric(ownerMediaRejectedSql("m")),
} as const satisfies ColumnMap;

// At most MAX_STATUS_MEDIA, through media_attachments_status.
export function shownMediaSql(id: string): string {
  return `SELECT y.id FROM media_attachments y WHERE y.status_id = ${id} AND y.shown = 1 ORDER BY y.position
		LIMIT ${MAX_STATUS_MEDIA}`;
}

export const MENTION_COLUMN_MAP = {
  status_id: "j.value",
  id: "a.id",
  username: usernameSql("a.username"),
  domain: "a.domain",
  url: "a.url",
  uri: actorUriSql("a.uri"),
} as const satisfies ColumnMap;

// At most MAX_STATUS_MENTION_ROWS, through status_mentions_shown.
export const SHOWN_MENTIONS_SQL = `SELECT m.account_id FROM status_mentions m INDEXED BY status_mentions_shown
	WHERE m.status_id = j.value AND m.silent = 0 ORDER BY m.account_id LIMIT ${MAX_STATUS_MENTION_ROWS}`;

export const TAG_COLUMN_MAP = { status_id: "j.value", name: tagNameSql("t.name") } as const satisfies ColumnMap;

// At most MAX_PRESENTED_TAGS, first by name (status_tags' order).
export const SHOWN_TAGS_SQL = `t.status_id = j.value AND t.name IN (SELECT n.name FROM (SELECT ${tagNameSql("name")} AS name
	FROM status_tags WHERE status_id = j.value ORDER BY status_tags.name LIMIT ${MAX_PRESENTED_TAGS}) n
	WHERE n.name IS NOT NULL)`;

// Each column as read: text only (no JSON function sees a BLOB) within its raw bound, an integer only within its range
// (storedCountSql), so a row reads at most its bounds whatever was imported; the presenter judges each value again as
// decoded.
const cardText = (column: string, bytes: number) =>
  `CASE WHEN typeof(${column}) = 'text' THEN ${byteBoundSql(column, bytes)} END`;
export const CARD_COLUMN_MAP = {
  status_id: "j.value",
  url: cardText("c.url", CARD_URL_LIMIT),
  title: cardText("c.title", CARD_TEXTS.title - 2),
  description: cardText("c.description", CARD_TEXTS.description - 2),
  author_name: cardText("c.author_name", CARD_TEXTS.author_name - 2),
  author_url: cardText("c.author_url", CARD_OPTIONAL_URL_LIMIT),
  provider_name: cardText("c.provider_name", CARD_TEXTS.provider_name - 2),
  provider_url: cardText("c.provider_url", CARD_OPTIONAL_URL_LIMIT),
  language: cardText("c.language", CARD_LANGUAGE_BYTES),
  published_at: isoTimeSql("c.published_at"),
  card_type: storedCountSql("c.card_type", CARD_TYPES.video),
  width: storedCountSql("c.width", CARD_DIMENSION_MAX),
  height: storedCountSql("c.height", CARD_DIMENSION_MAX),
  embed_src: cardText("c.embed_src", CARD_EMBED_SRC_BYTES),
  iframe_width: storedCountSql("c.iframe_width", CARD_DIMENSION_MAX),
  iframe_height: storedCountSql("c.iframe_height", CARD_DIMENSION_MAX),
  // image_url and image_id are never read; the image comes from SHOWN_CARD_JOIN.
  image_description: cardText("c.image_description", CARD_IMAGE_DESCRIPTION_JSON_BYTES - 2),
  image_token: cardText("i.token", CARD_IMAGE_TOKEN_BYTES),
  image_width: storedCountSql("i.width", CARD_IMAGE_EDGE_MAX),
  image_height: storedCountSql("i.height", CARD_IMAGE_EDGE_MAX),
  blurhash: cardText("i.blurhash", BLURHASH_BYTES),
  // The account the card does not credit, by the stored rule (18 digits as TEXT), else NULL.
  unverified_author_account_id: `CASE WHEN NOT (${cardAuthorPastSql("c.unverified_author_account_id")})
		THEN c.unverified_author_account_id END`,
} as const satisfies ColumnMap;

// card_images by its key; none while pending or gone. Shared by the presenter's card query and R's term.
export const SHOWN_CARD_JOIN =
  "CROSS JOIN status_cards c LEFT JOIN card_images i ON i.id = c.image_id AND i.stored_at IS NOT NULL";

// One row at most.
export const SHOWN_CARD_SQL = "c.status_id = j.value AND c.fetched_at IS NOT NULL";

// With the viewer's own votes in its current generation.
export const POLL_COLUMN_MAP = {
  status_id: "p.status_id",
  account_id: "s.account_id",
  options: pollOptionsSql("p.options"),
  tallies: "p.tallies",
  multiple: "p.multiple",
  hide_totals: "p.hide_totals",
  expires_at: "p.expires_at",
  votes_count: "p.votes_count",
  voters_count: "p.voters_count",
} as const satisfies ColumnMap;

const POLL_FROM = `polls p INDEXED BY ${POLLS_STATUS_INDEX}
	CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = p.status_id`;

export const OWN_VOTE_COLUMNS = fixedColumns({ poll_id: "v.poll_id", choice: "v.choice" }, { poll_id: 18, choice: 0 });

// By the vote key's prefix: what presentPolls, R's count and a status search (polls.ts ownVotedSql) read as the
// viewer's own (R27).
export function currentVotesSql(viewer: string): string {
  return `poll_votes v INDEXED BY ${POLL_VOTES_KEY_INDEX}
		ON v.poll_id = p.status_id AND v.generation = p.generation AND v.account_id = ${viewer}`;
}

// For R (statusRowBoundSql). Only the viewer's own votes (R27).
function ownVoteCountSql(status: string, viewer: string): string {
  return `(SELECT count(*) FROM polls p INDEXED BY ${POLLS_STATUS_INDEX} CROSS JOIN ${currentVotesSql(viewer)}
		WHERE p.status_id = ${status})`;
}

export const FILTER_MATCH_COLUMNS = fixedColumns(
  { filter_id: "fs.filter_id", status_id: "fs.status_id" },
  { filter_id: 18, status_id: 18 },
);

// Kind is one letter. A status has at most one of each of the five kinds (a viewer keeps one boost of an original:
// unique index statuses_account_reblogs_kept, which the flag reads).
export const VIEWER_FLAG_COLUMNS = fixedColumns(
  { kind: "f.kind", status_id: "f.status_id" },
  { kind: 1, status_id: 18 },
);
const VIEWER_FLAGS = 5;

// Every query the presenter runs for a chunk, by the map its columns come from (test/status-rows.test.ts fails on a
// query without one, or a column outside it). adminEmail and localEmails: the OAuth admin lookup for the Owner role,
// once per operation.
export function hydrateQueries(): Readonly<Record<HydrateQuery, ColumnMap>> {
  return {
    statuses: STATUS_COLUMN_MAP,
    cachedImages: CACHED_IMAGE_COLUMNS.columns,
    quotes: QUOTE_READ_COLUMNS.columns,
    accounts: ACCOUNT_COLUMN_MAP,
    moved: MOVED_ACCOUNT_COLUMNS.columns,
    media: STATUS_MEDIA_COLUMN_MAP,
    cards: CARD_COLUMN_MAP,
    mentions: MENTION_COLUMN_MAP,
    tags: TAG_COLUMN_MAP,
    flags: VIEWER_FLAG_COLUMNS.columns,
    approvals: QUOTE_APPROVAL_COLUMNS.columns,
    featureApprovals: FEATURE_APPROVAL_COLUMNS.columns,
    polls: POLL_COLUMN_MAP,
    votes: OWN_VOTE_COLUMNS.columns,
    filters: FILTER_MATCH_COLUMNS.columns,
    references: TAG_REFERENCE_COLUMNS.columns,
    collections: TAGGED_COLLECTION_COLUMNS,
    items: ITEM_COLUMNS.columns,
    adminEmail: ADMIN_EMAIL_COLUMNS,
    localEmails: LOCAL_EMAIL_COLUMNS,
    instanceDomain: INSTANCE_DOMAIN_COLUMNS,
  };
}

export type HydrateQuery =
  | "statuses"
  | "cachedImages"
  | "quotes"
  | "accounts"
  | "moved"
  | "media"
  | "cards"
  | "mentions"
  | "tags"
  | "flags"
  | "approvals"
  | "featureApprovals"
  | "polls"
  | "votes"
  | "filters"
  | "references"
  | "collections"
  | "items"
  | "adminEmail"
  | "localEmails"
  | "instanceDomain";

// Each sorts within one stored value, one row at a time (an actor document's attachment entries, at most 2 MiB fetched
// and MAX_REMOTE_FIELDS kept; verification times, at most REMOTE_VERIFIED_SHOWN; a poll's at most MAX_REMOTE_OPTIONS
// choices).
export const PER_ROW_SORTS: readonly { query: HydrateQuery; column: string }[] = [
  { query: "accounts", column: "attachment" },
  { query: "accounts", column: "remote_verified" },
  { query: "polls", column: "options" },
];

// The heap of every row read for the status `x.id`, summed: each hydrateQueries() row by its map (rowHeapSql), or a
// FixedColumns constant times the rows. The author's account and its moved-to account count once per status row (a
// chunk reads them once), available or not. A boost's own attachments, mentions, hashtags, poll, votes and card are not
// read, so they count for another status only. Tagged collections (not read when `tags` is 0): each reference (at most
// MAX_TAGGED_COLLECTIONS, the triggers' bound) counts its collection, owner and MAX_STORED_ITEMS item rows, though a
// chunk reads a shared collection once and only its shown items; a status with any reference counts
// INSTANCE_DOMAIN_COLUMNS once.
function statusRowTerms(viewer: string, filterRows: string, tags: string): string {
  const cachedImage = CACHED_IMAGE_COLUMNS.rowHeap;
  const movedHeap = MOVED_ACCOUNT_COLUMNS.rowHeap + CACHED_IMAGE_KINDS.length * cachedImage;
  const fixed = (columns: FixedColumns, rows: string) => `(${rows}) * ${columns.rowHeap}`;
  const one = (sql: string) => `coalesce((${sql}), 0)`;
  const children = balancedSum([
    one(
      `SELECT sum(${rowHeapSql(STATUS_MEDIA_COLUMN_MAP)}) FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
				WHERE m.id IN (${shownMediaSql("x.id")})`,
    ),
    one(`SELECT sum(${rowHeapSql(MENTION_COLUMN_MAP)}) FROM (SELECT x.id AS value) j
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
			WHERE a.id IN (${SHOWN_MENTIONS_SQL})`),
    one(`SELECT sum(${rowHeapSql(TAG_COLUMN_MAP)}) FROM (SELECT x.id AS value) j CROSS JOIN status_tags t
			WHERE ${SHOWN_TAGS_SQL}`),
    one(`SELECT ${rowHeapSql(POLL_COLUMN_MAP)} FROM ${POLL_FROM} WHERE p.status_id = x.id AND p.removed = 0`),
    one(`SELECT ${rowHeapSql(CARD_COLUMN_MAP)} FROM (SELECT x.id AS value) j ${SHOWN_CARD_JOIN}
			WHERE ${SHOWN_CARD_SQL}`),
    `CASE WHEN ${viewer} IS NULL THEN 0 ELSE ${fixed(OWN_VOTE_COLUMNS, ownVoteCountSql("x.id", viewer))} END`,
    `CASE WHEN ${tags} THEN ${one(
      `SELECT sum(${TAG_REFERENCE_COLUMNS.rowHeap} + ${rowHeapSql(TAGGED_COLLECTION_COLUMNS)}
					+ ${MAX_STORED_ITEMS} * ${ITEM_COLUMNS.rowHeap})
					+ coalesce((SELECT ${rowHeapSql(INSTANCE_DOMAIN_COLUMNS)} FROM ${INSTANCE_DOMAIN_FROM}), 0)
				FROM status_collections r CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = r.collection_id
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
				WHERE r.status_id = x.id`,
    )} ELSE 0 END`,
  ]);
  return balancedSum([
    one(`SELECT ${rowHeapSql(STATUS_COLUMN_MAP)} FROM ${STATUS_FROM} WHERE s.id = x.id`),
    fixed(QUOTE_READ_COLUMNS, "1"),
    // For each remote author and moved-to account, the cached profile images the chunk reads (cachedImagesOf): one row
    // at its caps per image URL it shows (a slot matches only the current URL), every kind for the moved-to account.
    one(`SELECT ${rowHeapSql(ACCOUNT_COLUMN_MAP)}
				+ CASE WHEN a.domain IS NULL OR a.avatar_url IS NULL THEN 0 ELSE ${cachedImage} END
				+ CASE WHEN a.domain IS NULL OR a.header_url IS NULL THEN 0 ELSE ${cachedImage} END
				+ CASE WHEN a.moved_to_account_id IS NULL THEN 0 ELSE ${movedHeap} END
			FROM statuses w INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ${LOCAL_ROW_JOIN} WHERE w.id = x.id`),
    `CASE WHEN (SELECT o.reblog_of_id FROM statuses o WHERE o.id = x.id) IS NULL THEN ${children} ELSE 0 END`,
    fixed(FILTER_MATCH_COLUMNS, filterRows),
    `CASE WHEN ${viewer} IS NULL THEN 0 ELSE ${balancedSum([
      fixed(VIEWER_FLAG_COLUMNS, String(VIEWER_FLAGS)),
      fixed(QUOTE_APPROVAL_COLUMNS, "1"),
      // Counted whether it moved.
      fixed(FEATURE_APPROVAL_COLUMNS, "2"),
    ])} END`,
  ]);
}

let boundSql: string | undefined;

// R of each status of ?1 (a JSON list of top-level ids, one item each), for viewer ?2 (NULL: anonymous), ?3 of whose
// active filters name statuses, ?4 1 unless a page presents them (0: no tagged collection is read or counted). One row
// per position (`k`) with `bytes`. An item reads at most: the status, its boosted original, and the quoted status of
// the status or, for a boost, of its original (a boost has no quote: R35); each counted whether or not shown. Every
// subquery is a search by key or through the presenter's index, except: an item with a local author, or an author moved
// to a local account, counts the OAuth admin lookup whole (OAUTH_ADMIN_HEAP_SQL, a scan of the operator-sized
// local_accounts, evaluated once per statement), which an operation reads at most once.
export function statusRowBoundSql(): string {
  boundSql ??= `WITH t AS (SELECT key AS k, value AS id FROM json_each(?1)),
		x(k, id) AS (SELECT k, id FROM t
			UNION ALL SELECT t.k, b.reblog_of_id FROM t CROSS JOIN statuses b INDEXED BY ${STATUSES_ID_INDEX} ON b.id = t.id
				WHERE b.reblog_of_id IS NOT NULL
			UNION ALL SELECT k, id FROM (SELECT t.k, ${quotedStatusIdSql("coalesce(b.reblog_of_id, b.id)")} AS id
				FROM t CROSS JOIN statuses b INDEXED BY ${STATUSES_ID_INDEX} ON b.id = t.id) WHERE id IS NOT NULL)
		SELECT x.k, sum(${statusRowTerms("?2", "?3", "?4")})
			+ max(CASE WHEN (SELECT a.domain IS NULL OR coalesce((SELECT m.domain IS NULL
						FROM accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE m.id = a.moved_to_account_id), 0)
					FROM statuses w INDEXED BY ${STATUSES_ID_INDEX}
					CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id WHERE w.id = x.id)
				THEN ${OAUTH_ADMIN_HEAP_SQL} ELSE 0 END) AS bytes
		FROM x GROUP BY x.k`;
  return boundSql;
}

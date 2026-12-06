import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX, POLLS_STATUS_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import { type Db, RowCapExceeded, RowMeter } from "../db/sql";
import { AUDIO_DURATION_LIMIT, isEdge, isFrameRate } from "../platform/av-bytes";
import { VIDEO_POSTER } from "../platform/brand-assets";
import { isDocumentDimension, isDocumentDuration } from "../platform/document-dimension";
import { boundedHref } from "../platform/http-url";
import { FILE_TOKEN, mediaUrl } from "../platform/media-files";
import { railsBlank } from "../platform/rails-blank";
import {
  CARD_IMAGE_DESCRIPTION_JSON_BYTES,
  CARD_IMAGE_URL_BYTES,
  CARD_OPTIONAL_URL_LIMIT,
  CARD_TEXTS,
  CARD_TYPES,
  cutCodePoints,
  embedSrcAttribute,
  isAppWebsite,
  isIsoTime,
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MAX_REMOTE_OPTIONS,
  presentedAppName,
  presentedCardText,
  presentedCardUrl,
  presentedContent,
  presentedEmbedSrc,
  presentedSpoiler,
  STATUS_EMOJIS_BYTES,
  storedBlurhash,
} from "../platform/stored-bounds";
import { remotePlainText } from "../security/html";
import { type Account, accountsOf, accountUrl, acctOf, presentFor, type PresentInput, shownHandle } from "./accounts";
import { admit, type Admitted, jsonBytes } from "./answer-budget";
import {
  type ApiQuoteState,
  apiVisibility,
  type ApiVisibility,
  conversationMutedSql,
  type OwnStatusId,
  type QuotePolicyFlag,
  quoteApprovalReads,
  quotePolicyFlags,
  type QuoteRead,
  quoteReads,
  requiresMention,
  type ViewerContext,
  type Visibility,
  type VisibleStatusId,
  visibleSql,
} from "./audience";
import { type Collection, taggedCollectionsOf } from "./collection-presenter";
import { type CustomEmoji, emojiCacheOf, presentEmojis } from "./custom-emojis";
import {
  type ActiveFilters,
  activeFilters,
  applyFilters,
  type FilterResult,
  filterStatusMatches,
  filterTextLevel,
  MAX_FILTER_REQUEST_TEXT,
  MAX_FILTER_TEXT,
} from "./filters";
import { htmlToPlainText } from "./plain-text";
import { type Poll, presentPolls, withStatusEmojis } from "./poll-presenter";
import { cachedImageUrls, cachedMediaUrls } from "./remote-media";
import { MEDIA_URL_JSON_BYTES, MEDIA_URL_LIMIT } from "./status-bounds";
import {
  CARD_COLUMN_MAP,
  MENTION_COLUMN_MAP,
  SHOWN_CARD_JOIN,
  SHOWN_CARD_SQL,
  SHOWN_MENTIONS_SQL,
  SHOWN_TAGS_SQL,
  shownMediaSql,
  STATUS_COLUMN_MAP,
  statusesOfSql,
  STATUS_MEDIA_COLUMN_MAP,
  statusRowBoundSql,
  TAG_COLUMN_MAP,
  VIEWER_FLAG_COLUMNS,
} from "./status-rows";
import { TREND_LANGUAGES } from "./trend-languages";

// The Status entity as Mastodon's REST::StatusSerializer shows it, one presenter for every read path. It takes only
// ids audience.ts made (VisibleStatusId, OwnStatusId); a boost's original goes through the read rule for the same
// viewer. A quote (R35) is shown one level deep, as ShallowStatusSerializer, and a boost has none of its own. For a
// signed-in viewer every status carries `filtered` (CustomFilter.apply_cached_filters); the client decides by context.

type MediaSize = { width: number; height: number; size: string; aspect: number };

// Mastodon's video_metadata: frame_rate as its string ("30/1"), duration in seconds, bitrate in bits per second.
type PlayableFacts = { frame_rate?: string; duration?: number; bitrate?: number };

type MediaMeta = {
  original?: Partial<MediaSize> & PlayableFacts;
  small?: MediaSize;
  focus?: { x: number; y: number };
};

export type MediaAttachment = {
  id: string;
  type: string;
  url: string | null;
  preview_url: string | null;
  remote_url: string | null;
  preview_remote_url: string | null;
  text_url: null;
  meta: MediaMeta | null;
  description: string | null;
  blurhash: string | null;
  // Only in a page's presentation; no API answer has it.
  withheld?: true;
};

type Mention = { id: string; username: string; url: string; acct: string };

type Tag = { name: string; url: string };

// Mastodon's Quote, with the quoted status embedded, and ShallowQuote, with its id.
export type Quote = { state: ApiQuoteState; quoted_status: Status | null };

export type ShallowQuote = { state: ApiQuoteState; quoted_status_id: string | null };

// REST::StatusSerializer#quote_approval. Ice Cubes decodes all three fields, and current_user only as one of these
// four values, or drops the whole status.
type QuoteApproval = {
  automatic: QuotePolicyFlag[];
  manual: QuotePolicyFlag[];
  current_user: "automatic" | "manual" | "unknown" | "denied";
};

// REST::PreviewCardSerializer (v4.5.11); missing_attribution for a signed-in viewer only (Mastodon 4.6,
// preview_card_serializer.rb:18, :32-38). No embed_url ('', which Mastodon's web client never reads).
export type PreviewCard = {
  url: string;
  title: string;
  description: string;
  language: string | null;
  type: "link" | "photo" | "video";
  author_name: string;
  author_url: string;
  provider_name: string;
  provider_url: string;
  html: string;
  width: number;
  height: number;
  image: string | null;
  image_description: string;
  embed_url: "";
  blurhash: string | null;
  published_at: string | null;
  missing_attribution?: boolean;
  authors: { name: string; url: string; account: null }[];
};

// The most JSON a presented card takes (RES-3). A quoted status shows none, where Mastodon's ShallowStatusSerializer
// shows its card (docs/mastodon-deviations.md, "Link previews"), so a status with its quote stays within budget.
export const CARD_JSON_MAX = 9_927;

// Mastodon's REST::StatusSerializer application (ApplicationSerializer): the app a local status was posted through.
type StatusApplication = { name: string; website: string | null };

export type Status = {
  id: string;
  created_at: string;
  in_reply_to_id: string | null;
  in_reply_to_account_id: string | null;
  sensitive: boolean;
  spoiler_text: string;
  visibility: ApiVisibility;
  language: string | null;
  uri: string;
  url: string | null;
  replies_count: number;
  reblogs_count: number;
  favourites_count: number;
  quotes_count: number;
  edited_at: string | null;
  favourited?: boolean;
  reblogged?: boolean;
  muted?: boolean;
  bookmarked?: boolean;
  pinned?: boolean;
  filtered?: FilterResult[];
  content?: string;
  text?: string;
  reblog: Status | null;
  application?: StatusApplication | null;
  account: Account;
  media_attachments: MediaAttachment[];
  mentions: Mention[];
  tags: Tag[];
  emojis: CustomEmoji[];
  // R45; [] on a boost wrapper and on every page.
  tagged_collections: Collection[];
  quote: Quote | ShallowQuote | null;
  quote_approval: QuoteApproval;
  card: PreviewCard | null;
  poll: Poll | null;
};

export type StatusRow = {
  id: string;
  uri: string;
  url: string | null;
  account_id: string;
  reblog_of_id: string | null;
  in_reply_to_id: string | null;
  in_reply_to_account_id: string | null;
  visibility: Visibility;
  spoiler_text: string;
  content: string;
  source_text: string | null;
  sensitive: number;
  language: string | null;
  published_at: string;
  edited_at: string | null;
  replies_count: number;
  reblogs_count: number;
  favourites_count: number;
  quotes_count: number;
  quote_policy: number;
  emojis: string | null;
  emoji_cache: string | null;
  author_uri: string;
  author_username: string;
  author_domain: string | null;
  application_name: string | null;
  application_website: string | null;
  author_media_rejected: number;
};

// A boost's favourited, reblogged and bookmarked are its own (false) by default, as Mastodon's relationship maps are
// keyed by the boost's id; proper: its original's (Account::Interactions reads status.proper); streamed: as
// StatusCacheHydrator#hydrate_reblog_payload overrides them.
export type PresentOptions = PresentInput & { viewer: ViewerContext; proper?: true; streamed?: true };

export type PresentOwnOptions = PresentOptions & {
  // DELETE answers with `text` in place of `content`, for redrafting.
  source?: boolean;
};

export type MediaRow = {
  id: string;
  type: string;
  url: string | null;
  preview_url: string | null;
  description: string;
  meta: string | null;
  focus_x: number | null;
  focus_y: number;
  blurhash: string | null;
  remote: number;
  has_file: number;
  cached: string | null;
  cached_preview: string | null;
  owner_media_rejected?: number | null;
  thumbnail_preview?: string | null;
  thumbnail_meta?: string | null;
  thumbnail_blurhash?: string | null;
};
type MentionRow = {
  status_id: string;
  id: string;
  username: string;
  domain: string | null;
  url: string | null;
  uri: string;
};

// One presentation per answer (RES-3): the filter text level is computed once over the candidates, so an answer
// presented in chunks matches each status as one presented whole would.
export type Presentation = {
  readonly options: PresentOwnOptions;
  readonly filters: ActiveFilters | null;
  readonly level: number;
  readonly quoted: Map<string, FilterResult[]>;
  readonly top: Map<string, FilterResult[]>;
  readonly cuts: Map<string, number>;
  readonly matched: { units: number };
};

export function presentation(db: Db, candidates: readonly VisibleStatusId[], options: PresentOptions): Presentation {
  return presentationOf(db, candidates, options);
}

function presentationOf(db: Db, candidates: readonly string[], options: PresentOwnOptions): Presentation {
  const filters = activeFilters(db, options.viewer);
  const keywords = filters !== null && filters.filters.some((filter) => filter.keywords !== null);
  return {
    options,
    filters,
    level: keywords ? textLevel(db, candidates, options) : Infinity,
    quoted: new Map(),
    top: new Map(),
    cuts: new Map(),
    matched: { units: 0 },
  };
}

// No text reaches the Worker: each figure is read in SQL; work is bounded by the candidate caps, not the budget.
function textLevel(db: Db, ids: readonly string[], options: PresentOwnOptions): number {
  if (3 * ids.length * MAX_FILTER_TEXT <= MAX_FILTER_REQUEST_TEXT) {
    return Infinity;
  }
  const targets = filterTextTargets(db, ids, options);
  if (targets.length * MAX_FILTER_TEXT <= MAX_FILTER_REQUEST_TEXT) {
    return Infinity;
  }
  const units = filterTextUnits(db, [...new Set(targets.flatMap(({ properId }) => properId ?? []))]);
  return filterTextLevel(targets.map(({ properId }) => (properId === undefined ? 0 : (units.get(properId) ?? 0))));
}

type FilterTextTarget = { readonly key: string; readonly properId: string | undefined };

export function filterTextTargets(db: Db, ids: readonly string[], options: PresentOwnOptions): FilterTextTarget[] {
  const { byId, quoted } = statusGraph(db, ids, options, idRows);
  const proper = (id: string): string | undefined => {
    const row = byId.get(id);
    return row?.reblog_of_id == null ? row?.id : byId.get(row.reblog_of_id)?.id;
  };
  return [
    ...ids.map((id) => ({ key: id, properId: proper(id) })),
    ...quoted.map((id) => ({ key: quotedKey(id), properId: proper(id) })),
  ];
}

function filterTextUnits(db: Db, ids: readonly string[]): Map<string, number> {
  return new Map(
    db.all<{ id: string; units: number }>(filterTextUnitsSql(), JSON.stringify(ids)).map((row) => [row.id, row.units]),
  );
}

// coalesce evaluates the bound only for a row without a stored measure.
const UNITS_SQL = `SELECT j.value AS id,
	min(COALESCE(s.filter_text_units, ${filterTextBoundSql("s")}), ${MAX_FILTER_TEXT}) AS units
FROM json_each(?1) j CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = j.value`;
export function filterTextUnitsSql(): string {
  return UNITS_SQL;
}

// An imported row only: every writer stores text. typeof of a bare column loads no value (db/columns.ts).
function filterOddInputsSql(s: string): string {
  return `(typeof(${s}.content) <> 'text' OR typeof(${s}.spoiler_text) <> 'text'
		OR typeof(${s}.source_text) NOT IN ('text', 'null')
		OR EXISTS (SELECT 1 FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
			WHERE m.id IN (${shownMediaSql(`${s}.id`)}) AND typeof(m.description) <> 'text')
		OR EXISTS (SELECT 1 FROM polls p INDEXED BY ${POLLS_STATUS_INDEX} CROSS JOIN json_each(p.options) e
			WHERE p.status_id = ${s}.id AND p.removed = 0 AND e.key < ${MAX_REMOTE_OPTIONS} AND e.type <> 'text'))`;
}

// From stored bytes only (octet_length loads no value): UTF-8 bytes bound the UTF-16 code units they decode to.
export function filterTextBoundSql(s: string): string {
  return `CASE WHEN ${filterOddInputsSql(s)} THEN ${MAX_FILTER_TEXT}
	ELSE octet_length(${s}.spoiler_text) + 2 + octet_length(${s}.content) + COALESCE(octet_length(${s}.source_text), 0)
		+ COALESCE((SELECT 2 + octet_length(p.options) FROM polls p INDEXED BY ${POLLS_STATUS_INDEX}
			WHERE p.status_id = ${s}.id AND p.removed = 0), 0)
		+ 2 + COALESCE((SELECT sum(octet_length(m.description) + 2) FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
			WHERE m.id IN (${shownMediaSql(`${s}.id`)})), 0) END`;
}

// An odd input is judged in SQL before any value is read, so no JavaScript runs on one.
export function storedSearchableText(db: Db, statusId: string, now: string): string | null {
  const json = JSON.stringify([statusId]);
  const judged = db.first<{ odd: number }>(
    `SELECT ${filterOddInputsSql("s")} OR s.reblog_of_id IS NOT NULL AS odd FROM ${statusesOfSql(STATUS_KEYS)}`,
    json,
  );
  if (judged === undefined || judged.odd !== 0) {
    return null;
  }
  const row = db.first<TextRow>(`SELECT ${selectSql(TEXT_COLUMNS)} FROM ${statusesOfSql(STATUS_KEYS)}`, json);
  if (row === undefined) {
    return null;
  }
  return searchableText(
    row,
    presentPolls(db, [statusId], null, now).get(statusId),
    mediaOf(db, json).get(statusId) ?? [],
  );
}

// Every writer of what it measures measures it again in the same operation (RES-2).
export function measureFilterText(db: Db, statusId: string, now: string): void {
  const text = storedSearchableText(db, statusId, now);
  db.run(
    `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET filter_text_units = ?2 WHERE id = ?1`,
    statusId,
    text === null ? null : Math.min(text.length, MAX_FILTER_TEXT),
  );
}

type GraphRow = { id: string; reblog_of_id: string | null };

const STATUS_KEYS = "SELECT DISTINCT value AS id FROM json_each(?1)";

function statusRows(db: Db, keys: string, where: string, ...params: SqlStorageValue[]): StatusRow[] {
  return db.all<StatusRow>(
    `SELECT ${selectSql(STATUS_COLUMN_MAP)} FROM ${statusesOfSql(keys)} WHERE ${where}`,
    ...params,
  );
}

function idRows(db: Db, keys: string, where: string, ...params: SqlStorageValue[]): GraphRow[] {
  return db.all<GraphRow>(`SELECT s.id, s.reblog_of_id FROM ${statusesOfSql(keys)} WHERE ${where}`, ...params);
}

// The originals are looked up apart from `ids`, so the visibility rule applies to them alone.
function statusGraph<R extends GraphRow>(
  db: Db,
  ids: readonly string[],
  options: PresentOwnOptions,
  rows: (db: Db, keys: string, where: string, ...params: SqlStorageValue[]) => R[],
): { byId: Map<string, R>; quotes: Map<string, QuoteRead>; quoted: string[] } {
  const byId = new Map(
    rows(
      db,
      `SELECT DISTINCT value AS id, 1 AS own FROM json_each(?1)
			UNION ALL SELECT DISTINCT value, 0 FROM (SELECT b.reblog_of_id AS value FROM json_each(?1) j
				CROSS JOIN statuses b INDEXED BY ${STATUSES_ID_INDEX} ON b.id = j.value WHERE b.reblog_of_id IS NOT NULL)
			WHERE value NOT IN (SELECT value FROM json_each(?1))`,
      `g.own = 1 OR ${visibleSql("s", "?2")}`,
      JSON.stringify(ids),
      options.viewer.accountId,
    ).map((row) => [row.id, row]),
  );
  // A boost has no quote of its own (R35: its original's is shown in `reblog`), so only other statuses' are read.
  const quoting = (from: Iterable<R>) => [...from].flatMap((row) => (row.reblog_of_id === null ? [row.id] : []));
  const reads = quoteReads(options.viewer);
  const quotes = new Map(
    reads.of(db, quoting(byId.values()), options.source === true ? ids : []).map((quote) => [quote.status_id, quote]),
  );
  const quoted = [...new Set([...quotes.values()].flatMap((quote) => quote.quoted_status_id ?? []))];
  const unread = quoted.filter((id) => !byId.has(id));
  if (unread.length > 0) {
    const added = rows(db, STATUS_KEYS, "true", JSON.stringify(unread));
    for (const row of added) {
      byId.set(row.id, row);
    }
    for (const quote of reads.of(db, quoting(added))) {
      quotes.set(quote.status_id, quote);
    }
  }
  return { byId, quotes, quoted };
}

// "Heap at 8 MiB per answer" in docs/threat-model.md.
export type ChunkPlan = { readonly target: number; readonly cap: number };

// Target and cap are equal: a chunk planned within the target never fires the backstop.
export const PAGE_CHUNKS: ChunkPlan = { target: 392 * 1024, cap: 392 * 1024 };
export const LARGE_ITEM_CHUNKS: ChunkPlan = { target: 1024 * 1024, cap: 1024 * 1024 };

const R_WINDOW = 80;

// RES-3: each status is one atomic item with its boosted original and quoted status.
export function presentStatusesWithin(
  db: Db,
  shared: Presentation,
  ids: readonly VisibleStatusId[],
  budget: number,
  leading: boolean,
  chunks: ChunkPlan | number = PAGE_CHUNKS,
): Admitted<Status> {
  return admit(statusStream(db, shared, ids, chunks), budget, leading);
}

export function* statusStream(
  db: Db,
  shared: Presentation,
  ids: readonly VisibleStatusId[],
  chunks: ChunkPlan | number = PAGE_CHUNKS,
): Generator<Status | undefined, undefined> {
  const planned = typeof chunks === "number" ? fixedChunks(ids, chunks) : plannedChunks(db, shared, ids, chunks.target);
  for (const chunk of planned) {
    let at: ((id: string) => Status | undefined) | null = null;
    if (typeof chunks === "number" || chunk.length === 1) {
      at = hydrate(db, chunk, shared, false);
    } else {
      try {
        at = hydrate(db.metered(new RowMeter(chunks.cap)), chunk, shared, false);
      } catch (error) {
        if (!(error instanceof RowCapExceeded)) {
          throw error;
        }
        console.warn({ event: "kopje.presenter.row-cap-exceeded", ids: chunk });
      }
    }
    for (const id of chunk) {
      yield at === null ? hydrate(db, [id], shared, false)(id) : at(id);
    }
  }
}

function* fixedChunks(ids: readonly string[], size: number): Generator<string[]> {
  for (let next = 0; next < ids.length; next += size) {
    yield ids.slice(next, next + size);
  }
}

function* plannedChunks(db: Db, shared: Presentation, ids: readonly string[], target: number): Generator<string[]> {
  const filterRows = shared.filters?.filters.filter((filter) => filter.hasStatuses).length ?? 0;
  for (let next = 0; next < ids.length; next += R_WINDOW) {
    const window = ids.slice(next, next + R_WINDOW);
    const bounds = statusRowBounds(db, window, shared.options, filterRows);
    let chunk: string[] = [];
    let sum = 0;
    for (const [i, id] of window.entries()) {
      const bytes = bounds[i] ?? 0;
      if (chunk.length > 0 && sum + bytes > target) {
        yield chunk;
        chunk = [];
        sum = 0;
      }
      chunk.push(id);
      sum += bytes;
    }
    if (chunk.length > 0) {
      yield chunk;
    }
  }
}

function statusRowBounds(db: Db, ids: readonly string[], options: PresentOwnOptions, filterRows: number): number[] {
  const bounds = Array.from(ids, () => 0);
  for (const row of db.all<{ k: number; bytes: number }>(
    statusRowBoundSql(),
    JSON.stringify(ids),
    options.viewer.accountId,
    filterRows,
    options.page === true ? 0 : 1,
  )) {
    bounds[row.k] = row.bytes;
  }
  return bounds;
}

// One status, bounded as a unit (RES-3, "Maxima of presented units").
export function presentStatus(db: Db, id: VisibleStatusId, options: PresentOptions): Status | null {
  return present(db, [id], presentationOf(db, [id], options), false)[0] ?? null;
}

// The viewer's own status, for the response to their write; a boost of an original they may not see has reblog: null.
export function presentOwnStatus(db: Db, id: OwnStatusId, options: PresentOwnOptions): Status | null {
  return present(db, [id], presentationOf(db, [id], options), true)[0] ?? null;
}

const STATUS_IDS = "SELECT DISTINCT value FROM json_each(?1)";

function mediaOf(db: Db, ids: string): Map<string, MediaRow[]> {
  const rows = db.all<MediaRow & { status_id: string; position: number }>(
    `SELECT ${selectSql(STATUS_MEDIA_COLUMN_MAP)} FROM media_attachments m INDEXED BY ${MEDIA_ID_INDEX}
		WHERE m.id IN (SELECT x.id FROM (${STATUS_IDS}) j CROSS JOIN media_attachments x ON x.id IN (${shownMediaSql("j.value")}))`,
    ids,
  );
  return groupBy(rows.toSorted((a, b) => a.position - b.position || byCodePoints(a.id, b.id)));
}

type TextRow = Pick<StatusRow, "spoiler_text" | "content" | "source_text" | "author_domain">;

// The columns of searchableText as hydrate reads them, so storedSearchableText measures the same text.
const TEXT_COLUMNS = {
  spoiler_text: STATUS_COLUMN_MAP.spoiler_text,
  content: STATUS_COLUMN_MAP.content,
  source_text: STATUS_COLUMN_MAP.source_text,
  author_domain: STATUS_COLUMN_MAP.author_domain,
};

// Status#searchable_text (SearchConcern).
// A status without a poll has no entry for it (compact), not an empty one.
function searchableText(row: TextRow, poll: Poll | undefined, media: readonly MediaRow[]): string {
  return [
    row.spoiler_text,
    row.author_domain === null ? (row.source_text ?? htmlToPlainText(row.content)) : remotePlainText(row.content),
    ...(poll === undefined ? [] : [poll.options.map((option) => option.title).join("\n\n")]),
    media.map((m) => presentedMediaDescription(m.description) ?? "").join("\n\n"),
  ].join("\n\n");
}

function present(db: Db, ids: readonly string[], shared: Presentation, own: boolean): (Status | undefined)[] {
  if (ids.length === 0) {
    return [];
  }
  const at = hydrate(db, ids, shared, own);
  return ids.map(at);
}

function hydrate(
  db: Db,
  ids: readonly string[],
  shared: Presentation,
  own: boolean,
): (id: string) => Status | undefined {
  const { options, filters } = shared;
  const viewerId = options.viewer.accountId;
  const { byId, quotes, quoted } = statusGraph(db, ids, options, statusRows);
  const all = JSON.stringify([...byId.keys()]);
  // A boost shows none of its own, as Mastodon's reblog wrapper; a legacy boost row may hold some.
  const notBoosts = [...byId.values()].filter((row) => row.reblog_of_id === null).map((row) => row.id);
  const notBoostsJson = JSON.stringify(notBoosts);
  const targets = [
    ...ids.map((id) => ({ key: id, row: byId.get(id), matched: shared.top.has(id) })),
    ...quoted.map((id) => ({ key: quotedKey(id), row: byId.get(id), matched: shared.quoted.has(id) })),
  ];
  const authors = [...new Set([...byId.values()].map((row) => row.account_id))];
  const presented = accountsOf(db, authors, presentFor(options, options.viewer.accountId), Math.max(authors.length, 1));
  const accounts = new Map(authors.flatMap(() => presented.next().value ?? []).map((account) => [account.id, account]));
  // Cut in SQL: a converted row may hold more. A hashtag name past its bound is left out rather than replaced, so a
  // status holding one shows one fewer.
  const media = mediaOf(db, notBoostsJson);
  const mentions = groupBy(
    db
      .all<MentionRow>(
        `SELECT ${selectSql(MENTION_COLUMN_MAP)} FROM (${STATUS_IDS}) j
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE a.id IN (${SHOWN_MENTIONS_SQL})`,
        notBoostsJson,
      )
      .toSorted((a, b) => byCodePoints(a.id, b.id)),
  );
  const carded = new Set(ids.flatMap((id) => [id, byId.get(id)?.reblog_of_id ?? []].flat()));
  const cards = new Map(
    db
      .all<CardRow>(
        `SELECT ${selectSql(CARD_COLUMN_MAP)} FROM (${STATUS_IDS}) j ${SHOWN_CARD_JOIN} WHERE ${SHOWN_CARD_SQL}`,
        JSON.stringify(notBoosts.filter((id) => carded.has(id))),
      )
      .map((card) => [card.status_id, card]),
  );
  const tags = groupBy(
    db
      .all<{ status_id: string; name: string }>(
        `SELECT ${selectSql(TAG_COLUMN_MAP)} FROM (${STATUS_IDS}) j CROSS JOIN status_tags t WHERE ${SHOWN_TAGS_SQL}`,
        notBoostsJson,
      )
      .toSorted((a, b) => byCodePoints(a.name, b.name)),
  );
  const flags = viewerFlags(db, viewerId, all);
  // R36 (a boost answers denied: its original's is shown).
  const approvals = quoteApprovalReads(options.viewer).of(db, [...byId.keys()]);
  const polls = presentPolls(db, notBoosts, viewerId, options.viewer.now);
  const tagged =
    options.page === true
      ? new Map<string, Collection[]>()
      : taggedCollectionsOf(db, notBoosts, viewerId, options.origin);
  const statusMatches =
    filters === null ? new Map<string, Set<string>>() : filterStatusMatches(db, filters, [...byId.keys()]);
  // A key's cut is charged once, after the chunk's reads, so the charges never pass MAX_FILTER_REQUEST_TEXT.
  const texts = new Map<string, { text: string; cut: number }>();
  if (filters !== null && filters.filters.some((filter) => filter.keywords !== null)) {
    targets.forEach(({ key, row, matched }) => {
      if (matched) {
        return;
      }
      const proper = row?.reblog_of_id == null ? row : byId.get(row.reblog_of_id);
      const text = proper === undefined ? "" : searchableText(proper, polls.get(proper.id), media.get(proper.id) ?? []);
      const charged = shared.cuts.get(key);
      // A cut inside a surrogate pair moves back to the pair's start, so the code point after it is whole.
      const limit = Math.min(
        text.length,
        MAX_FILTER_TEXT,
        shared.level,
        MAX_FILTER_REQUEST_TEXT - shared.matched.units,
      );
      const unit = text.charCodeAt(limit);
      const cut = charged ?? (limit > 0 && limit < text.length && unit >= 0xdc00 && unit <= 0xdfff ? limit - 1 : limit);
      if (charged === undefined) {
        shared.cuts.set(key, cut);
        shared.matched.units += cut;
      }
      // The code point after a cut is kept for the boundary after a match, so the cut is not taken for one.
      const next = cut < text.length ? String.fromCodePoint(text.codePointAt(cut) ?? 0) : "";
      texts.set(key, { text: text.slice(0, cut) + next, cut });
    });
  }

  const presentRow = (
    row: StatusRow,
    kind: "top" | "reblog" | "quoted",
    filtered: FilterResult[] = [],
  ): Status | undefined => {
    const account = accounts.get(row.account_id);
    if (account === undefined) {
      return undefined;
    }
    const top = kind === "top";
    let reblog: Status | null = null;
    const cached = kind === "quoted" ? shared.quoted.get(row.id) : top ? shared.top.get(row.id) : undefined;
    if (cached !== undefined) {
      filtered = cached;
    } else if (kind !== "reblog" && filters !== null) {
      const proper = row.reblog_of_id === null ? row : byId.get(row.reblog_of_id);
      if (proper !== undefined) {
        const text = texts.get(top ? row.id : quotedKey(row.id)) ?? { text: "", cut: 0 };
        filtered = applyFilters(filters, statusMatches, {
          ...text,
          ids:
            row.reblog_of_id === null
              ? [row.id]
              : options.streamed === true
                ? [row.reblog_of_id]
                : [row.id, row.reblog_of_id],
        });
      }
      if (kind === "quoted") {
        shared.quoted.set(row.id, filtered);
      } else if (top) {
        shared.top.set(row.id, filtered);
      }
    }
    if (row.reblog_of_id !== null) {
      const original = kind === "quoted" ? undefined : byId.get(row.reblog_of_id);
      if (original !== undefined) {
        reblog = presentRow(original, "reblog", filtered) ?? null;
        if (reblog === null) {
          return undefined;
        }
      } else if (!(top && own)) {
        return undefined;
      }
    }
    const read = quotes.get(row.id);
    let quote: Quote | ShallowQuote | null = null;
    if (read !== undefined) {
      if (kind === "quoted") {
        quote = { state: read.state, quoted_status_id: read.quoted_status_id };
      } else {
        const target = read.quoted_status_id === null ? undefined : byId.get(read.quoted_status_id);
        quote = {
          state: read.state,
          quoted_status: target === undefined ? null : (presentQuoted(target) ?? null),
        };
      }
    }
    // A boost shows its original's policy (Status#proper).
    const proper = (row.reblog_of_id === null ? row : byId.get(row.reblog_of_id)) ?? row;
    const policy = proper.quote_policy;
    const visibility = apiVisibility(row.visibility);
    const streamedBoost = options.streamed === true && row.reblog_of_id !== null;
    const flagged = row.reblog_of_id !== null && (options.proper === true || streamedBoost) ? row.reblog_of_id : row.id;
    const viewer =
      viewerId === null
        ? {}
        : {
            favourited: flags.favourited.has(flagged),
            reblogged: flags.reblogged.has(flagged),
            muted: !streamedBoost && flags.muted.has(row.id),
            bookmarked: !streamedBoost && flags.bookmarked.has(flagged),
            ...(row.account_id === viewerId && row.reblog_of_id === null && !requiresMention(row.visibility)
              ? { pinned: flags.pinned.has(row.id) }
              : streamedBoost && row.account_id === viewerId
                ? { pinned: false }
                : {}),
            filtered,
          };
    const emojis =
      row.author_media_rejected === 1
        ? []
        : presentEmojis(row.emojis, STATUS_EMOJIS_BYTES, emojiCacheOf(row.emoji_cache, options.origin));
    const poll = polls.get(row.id);
    // RES-3. A plain text is never longer than its HTML, but its JSON may be (an entity of a control character).
    const body =
      top && options.source === true
        ? { text: presentedContent(row.source_text ?? htmlToPlainText(presentedContent(row.content))) }
        : { content: presentedContent(row.content) };
    return {
      id: row.id,
      created_at: row.published_at,
      in_reply_to_id: row.in_reply_to_id,
      in_reply_to_account_id: row.in_reply_to_account_id,
      sensitive: row.sensitive === 1,
      spoiler_text: presentedSpoiler(row.spoiler_text),
      visibility,
      language: row.language,
      uri: row.uri,
      url: statusUrl(row),
      replies_count: row.replies_count,
      reblogs_count: row.reblogs_count,
      favourites_count: row.favourites_count,
      quotes_count: row.quotes_count,
      edited_at: row.edited_at,
      ...viewer,
      ...body,
      reblog,
      ...(row.author_domain === null ? { application: presentApplication(row) } : {}),
      account,
      media_attachments: (media.get(row.id) ?? []).map((m) =>
        (m.owner_media_rejected ?? row.author_media_rejected) === 1
          ? withheldMedia(presentMedia(m, null), options.origin, { id: m.id, page: options.page === true })
          : presentMedia(m, options.origin),
      ),
      mentions: (mentions.get(row.id) ?? []).map((m) => {
        const handle = shownHandle(m);
        return { id: m.id, username: handle.username, url: accountUrl(m, options.origin), acct: handle.acct };
      }),
      tags: (tags.get(row.id) ?? []).map((t) => ({
        name: t.name,
        url: `${options.origin}/tags/${encodeURIComponent(t.name)}`,
      })),
      emojis,
      tagged_collections: row.reblog_of_id === null ? (tagged.get(row.id) ?? []) : [],
      quote,
      quote_approval: {
        automatic: quotePolicyFlags(policy, "automatic"),
        manual: quotePolicyFlags(policy, "manual"),
        current_user: approvals.get(proper.id) ?? "denied",
      },
      card:
        row.reblog_of_id === null && kind !== "quoted"
          ? presentCard(row, cards.get(row.id), options.origin, viewerId)
          : null,
      poll: poll === undefined ? null : withStatusEmojis(poll, emojis),
    };
  };
  const embedded = new Map<string, Status | undefined>();
  const presentQuoted = (row: StatusRow): Status | undefined => {
    if (!embedded.has(row.id)) {
      embedded.set(row.id, presentRow(row, "quoted"));
    }
    return embedded.get(row.id);
  };

  return (id) => {
    const row = byId.get(id);
    return row === undefined ? undefined : presentRow(row, "top");
  };
}

// As Mastodon shows it at the default show_application, which Kopje has no setting for (docs/mastodon-deviations.md).
function presentApplication(row: StatusRow): StatusApplication | null {
  const name = presentedAppName(row.application_name);
  const website = row.application_website;
  return name === null ? null : { name, website: website !== null && isAppWebsite(website) ? website : null };
}

export type CardRow = {
  status_id: string;
  url: string | null;
  title: string | null;
  description: string | null;
  author_name: string | null;
  author_url: string | null;
  provider_name: string | null;
  provider_url: string | null;
  language: string | null;
  published_at: string | null;
  card_type: number | null;
  width: number | null;
  height: number | null;
  embed_src: string | null;
  iframe_width: number | null;
  iframe_height: number | null;
  image_description: string | null;
  image_token: string | null;
  image_width: number | null;
  image_height: number | null;
  blurhash: string | null;
  unverified_author_account_id: string | null;
} & { [K in Exclude<keyof typeof CARD_COLUMN_MAP, "status_id">]: unknown };

// HTML-3: a stored token's served file on the instance origin.
function presentedCardImageUrl(origin: string, token: unknown): string | null {
  if (typeof token !== "string" || !FILE_TOKEN.test(token)) {
    return null;
  }
  const url = presentedMediaUrl(mediaUrl(origin, token, "full", "image/webp"));
  return url !== null &&
    ENCODER.encode(url).length <= CARD_IMAGE_URL_BYTES &&
    ENCODER.encode(JSON.stringify(url)).length <= CARD_IMAGE_URL_BYTES + 2
    ? url
    : null;
}

// Mastodon's twitter:player iframe (link_details_extractor.rb:147-149) as MASTODON_OEMBED sanitizing leaves it
// (preview_card_serializer.rb:26-28, sanitize_config.rb:137-155). The one html a card presents (HTML-3).
const CARD_IFRAME_SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";
export function cardIframe(src: string, width: number | null, height: number | null): string {
  const size = `${width === null ? "" : ` width="${width}"`}${height === null ? "" : ` height="${height}"`}`;
  return `<iframe src="${embedSrcAttribute(src)}"${size} allowfullscreen="true" scrolling="no" frameborder="0" sandbox="${CARD_IFRAME_SANDBOX}"></iframe>`;
}

const CARD_TYPE_NAMES = {
  [CARD_TYPES.link]: "link",
  [CARD_TYPES.photo]: "photo",
  [CARD_TYPES.video]: "video",
} as const;

// R43, VIS-32; the Note's Link shares it, so a Note lists a card only where the API shows one.
export function shownCardUrl(visibility: Visibility, url: unknown, title: unknown): string | null {
  if (visibility !== "public" && visibility !== "unlisted") {
    return null;
  }
  const shown = presentedCardUrl(url);
  return shown === null || railsBlank(presentedCardText(title, CARD_TEXTS.title)) ? null : shown;
}

export function presentCard(
  row: Pick<StatusRow, "visibility">,
  card: CardRow | undefined,
  origin: string,
  viewerId: string | null,
): PreviewCard | null {
  if (card === undefined) {
    return null;
  }
  const url = shownCardUrl(row.visibility, card.url, card.title);
  if (url === null) {
    return null;
  }
  const title = presentedCardText(card.title, CARD_TEXTS.title);
  const authorName = presentedCardText(card.author_name, CARD_TEXTS.author_name);
  const authorUrl = presentedCardUrl(card.author_url, CARD_OPTIONAL_URL_LIMIT) ?? "";
  const stored = CARD_TYPE_NAMES[card.card_type as keyof typeof CARD_TYPE_NAMES] ?? "link";
  const src = stored === "video" ? presentedEmbedSrc(card.embed_src) : null;
  const dimension = (value: unknown) => (typeof value === "number" ? value : null);
  const [imageWidth, imageHeight] = [dimension(card.image_width), dimension(card.image_height)];
  const image =
    imageWidth !== null && imageHeight !== null && imageWidth > 0 && imageHeight > 0
      ? presentedCardImageUrl(origin, card.image_token)
      : null;
  const type = stored === "video" && src === null ? "link" : stored;
  // A link card with an image takes the image's size (preview_card.rb:178-189); a photo or video keeps its own.
  const sized = type === "link" && image !== null;
  return {
    url,
    title,
    description: presentedCardText(card.description, CARD_TEXTS.description),
    language: card.language !== null && TREND_LANGUAGES.has(card.language) ? card.language : null,
    type,
    author_name: authorName,
    author_url: authorUrl,
    provider_name: presentedCardText(card.provider_name, CARD_TEXTS.provider_name),
    provider_url: presentedCardUrl(card.provider_url, CARD_OPTIONAL_URL_LIMIT) ?? "",
    html: src === null ? "" : cardIframe(src, dimension(card.iframe_width), dimension(card.iframe_height)),
    width: (sized ? imageWidth : dimension(card.width)) ?? 0,
    height: (sized ? imageHeight : dimension(card.height)) ?? 0,
    image,
    image_description: presentedCardText(card.image_description, CARD_IMAGE_DESCRIPTION_JSON_BYTES),
    embed_url: "",
    blurhash: image === null ? null : storedBlurhash(card.blurhash),
    published_at: card.published_at !== null && isIsoTime(card.published_at) ? card.published_at : null,
    ...(viewerId === null ? {} : { missing_attribution: card.unverified_author_account_id === viewerId }),
    authors:
      railsBlank(authorName) && railsBlank(authorUrl) ? [] : [{ name: authorName, url: authorUrl, account: null }],
  };
}

function quotedKey(id: string): string {
  return `quoted:${id}`;
}

export type StatusLink = { url: string; acct: string };

export function statusLinks(db: Db, ids: readonly VisibleStatusId[]): Map<string, StatusLink> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = db.all<StatusUrlRow & { id: string }>(
    `SELECT ${selectSql(STATUS_LINK_COLUMNS)} FROM ${statusesOfSql(STATUS_KEYS)}`,
    JSON.stringify(ids),
  );
  return new Map(
    rows.map((row) => [
      row.id,
      {
        url: statusUrl(row),
        acct: acctOf({ id: row.account_id, username: row.author_username, domain: row.author_domain }),
      },
    ]),
  );
}

type StatusUrlRow = Pick<
  StatusRow,
  "id" | "uri" | "url" | "reblog_of_id" | "account_id" | "author_uri" | "author_username" | "author_domain"
>;

const STATUS_LINK_COLUMNS = {
  id: STATUS_COLUMN_MAP.id,
  uri: STATUS_COLUMN_MAP.uri,
  url: STATUS_COLUMN_MAP.url,
  reblog_of_id: STATUS_COLUMN_MAP.reblog_of_id,
  account_id: STATUS_COLUMN_MAP.account_id,
  author_uri: STATUS_COLUMN_MAP.author_uri,
  author_username: STATUS_COLUMN_MAP.author_username,
  author_domain: STATUS_COLUMN_MAP.author_domain,
};

function statusUrl(row: StatusUrlRow): string {
  if (row.author_domain !== null) {
    return row.url ?? row.uri;
  }
  if (row.reblog_of_id !== null) {
    return row.uri;
  }
  return `${new URL(row.author_uri).origin}/@${row.author_username}/${row.id}`;
}

// REST::MediaAttachmentSerializer. URLs only when http(s) (HTML-3); a remote attachment's file and icon come from the
// cache when cached (remote-media.ts cachedMediaUrls, cachedImageUrls); text_url is always null (MD-6).
export function presentMedia(row: MediaRow, origin: string | null = null): MediaAttachment {
  return presentMediaOf(row, origin).media;
}

// VIS-30: Mastodon's shape for an attachment received under reject_media (MediaAttachment#needs_redownload?): type
// unknown, so a client loads nothing, and url and preview_url on /media_proxy, which answer 404.
export function withheldMedia(
  media: MediaAttachment,
  origin: string | null,
  options: { id: string | null; page: boolean },
): MediaAttachment {
  const proxy = origin === null || options.id === null ? null : `${origin}/media_proxy/${options.id}`;
  return {
    ...media,
    type: "unknown",
    url: proxy === null ? null : `${proxy}/original`,
    preview_url: proxy === null ? null : `${proxy}/small`,
    ...(options.page ? { withheld: true } : {}),
  };
}

export function presentMediaOf(
  row: MediaRow,
  origin: string | null = null,
): { media: MediaAttachment; thumbnail: boolean } {
  const media = presentOwnMedia(row, origin);
  const thumbnail = thumbnailOverlay(row);
  return thumbnail === null ? { media, thumbnail: false } : { media: withThumbnail(media, thumbnail), thumbnail: true };
}

export function withThumbnail(media: MediaAttachment, thumbnail: ThumbnailFacts): MediaAttachment {
  const { small: _small, ...rest } = media.meta ?? {};
  const meta: MediaMeta = { ...rest, ...(thumbnail.small === null ? {} : { small: thumbnail.small }) };
  return {
    ...media,
    preview_url: thumbnail.preview_url,
    meta: Object.keys(meta).length === 0 ? null : meta,
    blurhash: thumbnail.blurhash,
  };
}

export type ThumbnailFacts = { preview_url: string; small: MediaSize | null; blurhash: string | null };

export function thumbnailOverlay(
  row: Pick<MediaRow, "type" | "url" | "thumbnail_preview" | "thumbnail_meta" | "thumbnail_blurhash">,
): ThumbnailFacts | null {
  if (row.type !== "video" && row.type !== "audio") {
    return null;
  }
  const preview = thumbnailShown(row.thumbnail_preview ?? null, row.url);
  if (preview === null) {
    return null;
  }
  const small = storedMeta(row.thumbnail_meta ?? null).small;
  return {
    preview_url: preview,
    small: isSize(small) ? mediaSize(small) : null,
    blurhash: storedBlurhash(row.thumbnail_blurhash ?? null),
  };
}

// The one decision of whether a thumbnail's stored preview is shown, so no surface shows one another refuses.
export function thumbnailShown(preview: unknown, parentUrl: unknown): string | null {
  return distinct(presentedMediaUrl(preview), presentedMediaUrl(parentUrl), null);
}

function presentOwnMedia(row: MediaRow, origin: string | null): MediaAttachment {
  const remoteUrl = presentedMediaUrl(row.url);
  const remotePreview = presentedMediaUrl(row.preview_url);
  const file = origin === null ? null : cachedMediaUrls(row.cached ?? null, origin);
  const icon = origin === null ? null : cachedImageUrls(row.cached_preview ?? null, origin);
  const url = file?.image ?? remoteUrl;
  // A video's or gifv's own icon, cached or remote, keeps precedence over its named still.
  const preview = isVideo(row.type)
    ? (icon?.image ?? distinct(remotePreview, url, remoteUrl) ?? file?.still ?? null)
    : (icon?.image ?? (file !== null && row.type === "image" ? (file.still ?? file.image) : null) ?? remotePreview);
  const stillShown = isVideo(row.type) && file !== null && preview !== null && preview === file.still;
  const stored = storedMeta(row.meta);
  const sized = isPlayable(row.type) ? isEdgeSize : isSize;
  const original = presentedOriginal(row.type, stored.original, row.remote === 1 && row.has_file === 0);
  const meta: MediaMeta = {
    ...(Object.keys(original).length === 0 ? {} : { original }),
    ...(sized(stored.small) ? { small: mediaSize(stored.small) } : {}),
    ...(row.focus_x === null ? {} : { focus: { x: row.focus_x, y: row.focus_y } }),
  };
  const remote = row.remote === 1;
  return {
    id: row.id,
    type: row.type,
    url,
    // An unknown file has no preview in Mastodon, but clients read one equal to the file as the file itself.
    preview_url: isPlayable(row.type) ? playablePreview(row.type, url, preview, remoteUrl, origin) : (preview ?? url),
    remote_url: remote ? remoteUrl : null,
    preview_remote_url: remote ? remotePreview : null,
    text_url: null,
    meta: Object.keys(meta).length === 0 ? null : meta,
    description: presentedMediaDescription(row.description),
    blurhash: storedBlurhash(row.blurhash) ?? (stillShown ? file.stillBlurhash : null),
  };
}

const isVideo = (type: string) => type === "video" || type === "gifv";

function distinct(preview: string | null, url: string | null, remoteUrl: string | null): string | null {
  return otherFile(preview, url, remoteUrl) ? preview : null;
}

// A fragment names a part of the same file.
function otherFile(preview: string | null, url: string | null, remoteUrl: string | null): preview is string {
  const file = (value: string | null) => value?.split("#", 1)[0];
  return preview !== null && file(preview) !== file(url) && file(preview) !== file(remoteUrl);
}

export function isPlayable(type: string): boolean {
  return type === "video" || type === "gifv" || type === "audio";
}

// Mastodon makes an image from every video and gifv, so one without a preview image gets VIDEO_POSTER; never the
// file itself, which a client would fetch whole as an image.
export function playablePreview(
  type: string,
  url: string | null,
  preview: string | null,
  remoteUrl: string | null,
  origin: string | null,
): string | null {
  if (otherFile(preview, url, remoteUrl)) {
    return preview;
  }
  return type === "audio" || origin === null ? null : `${origin}${VIDEO_POSTER}`;
}

// RES-3.
export function presentedMediaDescription(value: unknown): string | null {
  return typeof value !== "string" || value === "" ? null : cutCodePoints(value, MAX_MEDIA_DESCRIPTION_LENGTH);
}

const ENCODER = new TextEncoder();
// U+FFFD is what a stored value that is not well-formed UTF-8 decodes to.
// oxlint-disable-next-line no-control-regex
const MEDIA_URL_REFUSED = /[\u0000-\u001f\u007f\ufffd]/;

// HTML-3, RES-2.
export function presentedMediaUrl(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > MEDIA_URL_LIMIT ||
    !value.isWellFormed() ||
    MEDIA_URL_REFUSED.test(value) ||
    ENCODER.encode(value).length > MEDIA_URL_LIMIT
  ) {
    return null;
  }
  const href = boundedHref(value, MEDIA_URL_LIMIT);
  return href !== null && jsonBytes(href) <= MEDIA_URL_JSON_BYTES ? href : null;
}

type Size = { width: number; height: number };

function storedMeta(text: string | null): Record<string, unknown> {
  if (text === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isSize(value: unknown): value is Size {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { width, height } = value as Record<string, unknown>;
  const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  return positive(width) && positive(height);
}

function isEdgeSize(value: unknown, edge: (n: unknown) => boolean = isEdge): value is Size {
  return isSize(value) && edge(value.width) && edge(value.height);
}

function mediaSize({ width, height }: Size): MediaSize {
  return { width, height, size: `${width}x${height}`, aspect: width / height };
}

// Each fact only when it is of its kind (an imported meta holds any JSON). A lone stored edge is shown as none:
// Mastodon's web client computes zoom from both (media_modal.tsx, zoomable_image.tsx, v4.7.5).
function presentedOriginal(type: string, original: unknown, declared: boolean): Partial<MediaSize> & PlayableFacts {
  if (typeof original !== "object" || original === null) {
    return {};
  }
  const { frame_rate: frameRate, duration, bitrate } = original as Record<string, unknown>;
  const playable = isPlayable(type);
  const sized = playable ? isEdgeSize(original, declared ? isDocumentDimension : isEdge) : isSize(original);
  const timed = declared ? isDocumentDuration(duration) : playable && isDuration(duration);
  return {
    ...(sized ? mediaSize(original as Size) : {}),
    ...(playable && isFrameRate(frameRate) ? { frame_rate: frameRate } : {}),
    ...(timed ? { duration: duration as number } : {}),
    ...(playable && typeof bitrate === "number" && Number.isSafeInteger(bitrate) && bitrate > 0 ? { bitrate } : {}),
  };
}

const SHORTEST_DURATION = 1 / 48_000;

function isDuration(value: unknown): value is number {
  return typeof value === "number" && value >= SHORTEST_DURATION && value <= AUDIO_DURATION_LIMIT;
}

// ActivityPub::NoteSerializer's MediaAttachmentSerializer (Mastodon v4.7.5, note_serializer.rb:292-330); a duration
// to the millisecond, since Fedify's parse (Temporal) refuses more than nine fractional digits.
export type DocumentFacts = { width?: number; height?: number; duration?: string; focalPoint?: [number, number] };

export function documentFacts(meta: string | null, focusX: number | null, focusY: number): DocumentFacts {
  const original = storedMeta(meta).original;
  const { width, height, duration } =
    typeof original === "object" && original !== null ? (original as Record<string, unknown>) : {};
  return {
    ...(isDocumentDimension(width) ? { width } : {}),
    ...(isDocumentDimension(height) ? { height } : {}),
    ...(isDuration(duration) ? { duration: `PT${isoSeconds(duration)}S` } : {}),
    ...(focusX === null ? {} : { focalPoint: [focusX, focusY] }),
  };
}

// Positive seconds to the millisecond, in decimal (never an exponent), a whole number as Ruby's Float writes it: 8 is
function isoSeconds(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const fraction = String(ms % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${Math.floor(ms / 1000)}.${fraction === "" ? "0" : fraction}`;
}

// Mastodon's not_processed?, the serializer's url nil.
export function processingMedia(
  media: MediaAttachment,
  shown: { thumbnail: boolean } = { thumbnail: false },
): MediaAttachment {
  if (!shown.thumbnail) {
    return { ...media, url: null, preview_url: null, meta: null, blurhash: null };
  }
  const small = media.meta?.small;
  return { ...media, url: null, meta: small === undefined ? null : { small } };
}

type ViewerFlags = Record<"favourited" | "reblogged" | "bookmarked" | "pinned" | "muted", Set<string>>;

// muted reads the status's conversation, as Mastodon's does.
function viewerFlags(db: Db, viewerId: string | null, ids: string): ViewerFlags {
  if (viewerId === null) {
    return { favourited: new Set(), reblogged: new Set(), bookmarked: new Set(), pinned: new Set(), muted: new Set() };
  }
  const rows = db.all<{ kind: string; status_id: string }>(
    `SELECT ${selectSql(VIEWER_FLAG_COLUMNS.columns)} FROM (
			SELECT 'f' AS kind, status_id FROM favourites WHERE account_id = ?1 AND status_id IN (SELECT value FROM json_each(?2))
			UNION ALL
			SELECT 'r', reblog_of_id FROM statuses INDEXED BY statuses_account_reblogs_kept
			WHERE account_id = ?1 AND reblog_of_id IN (SELECT value FROM json_each(?2)) AND reblog_of_id IS NOT NULL
				AND withdrawn = 0
			UNION ALL
			SELECT 'b', status_id FROM bookmarks WHERE account_id = ?1 AND status_id IN (SELECT value FROM json_each(?2))
			UNION ALL
			SELECT 'p', value FROM json_each(?2)
			WHERE EXISTS (SELECT 1 FROM status_pins WHERE account_id = ?1 AND status_id = value)
			UNION ALL
			SELECT 'm', ms.id FROM statuses ms INDEXED BY ${STATUSES_ID_INDEX}
			WHERE ms.id IN (SELECT value FROM json_each(?2)) AND ${conversationMutedSql("?1", "ms.thread")}) f`,
    viewerId,
    ids,
  );
  const of = (kind: string) => new Set(rows.filter((row) => row.kind === kind).map((row) => row.status_id));
  return { favourited: of("f"), reblogged: of("r"), bookmarked: of("b"), pinned: of("p"), muted: of("m") };
}

// SQLite's BINARY order of two strings: their UTF-8 bytes, which is their code points' order (JavaScript's `<`, by
function byCodePoints(a: string, b: string): number {
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) {
      return x - y;
    }
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function groupBy<T extends { status_id: string }>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const list = groups.get(row.status_id);
    if (list === undefined) {
      groups.set(row.status_id, [row]);
    } else {
      list.push(row);
    }
  }
  return groups;
}

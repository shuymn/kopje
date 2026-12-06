import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { hostDomain } from "../platform/domain-name";
import { ACTOR_URI_LIMIT, STATUS_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { iso } from "../platform/iso-time";
import { railsBlank } from "../platform/rails-blank";
import {
  isoTimeSql,
  MAX_UNTRUSTED_COUNT,
  presentedContent,
  presentedSpoiler,
  spoilerReadSql,
  STATUS_EMOJIS_BYTES,
  statusPublishedSql,
  storedBlurhash,
  storedMediaDescription,
  storedText,
} from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { jsonStringBytes, SPOILER_BYTES, STATUS_CONTENT_BYTES } from "../security/html";
import {
  type Account,
  type AccountAdmission,
  accountPage,
  accountUrl,
  type Page,
  type PageQuery,
  type Present,
  presentAccountById,
  presentAccountsWithin,
  presentFor,
  type PresentInput,
  resolveApiId,
} from "./accounts";
import {
  announceActivity,
  boostAnnounce,
  type AnnounceInput,
  createActivity,
  type DeletedStatus,
  deleteActivity,
  likeActivity,
  mainKeyId,
  type OutboundEnvelope,
  quoteRequestActivity,
  recordOutbound,
  revocationRejectActivity,
  deleteSigning,
  signedAs,
  signedDeleteEnvelope,
  stampDeleteActivity,
  stampUri,
  statusFacts,
  statusReach,
  undoAnnounceActivity,
  undoLikeActivity,
  updateActivity,
} from "./activities";
import { accountKey, type StoredKey } from "./actors";
import {
  admit,
  type Admitted,
  admittedPage,
  ANSWER_BYTES,
  ARRAY_ANSWER_BYTES,
  jsonBytes,
  STATUS_ANSWER_BYTES,
  STATUS_ARRAY_ANSWER_BYTES,
} from "./answer-budget";
import { DELIVERY_BYTES } from "./answer-bytes";
import {
  type ApiVisibility,
  apiVisibility,
  blockedSql,
  blocksSql,
  canView,
  DISTRIBUTABLE_SQL,
  isDistributable,
  listedForSql,
  mayQuoteSql,
  mentionableBySql,
  MENTION_STATUS_COLUMNS,
  mentionStatusSql,
  ownStatusId,
  type QuotePolicyName,
  REACHES_FOLLOWERS_SQL,
  requiresMention,
  statusReads,
  storedQuotePolicy,
  tagPublicSql,
  type ViewerContext,
  type Visibility,
  type VisibleStatusId,
  viewableStatusId,
  removalBegunSql,
  presentedMediaRejectedSql,
} from "./audience";
import {
  optionalUserReadOperation,
  type UserContext,
  type UserViewer,
  userMediaDeleteOperation,
  userReadOperation,
  userWriteOperation,
} from "./auth";
import { linkedCollections, writeTaggedCollections } from "./collections";
import { addToConversation } from "./conversations";
import { type CustomEmoji, localEmojiSnapshot, presentEmojis } from "./custom-emojis";
import { beginRetraction, deliveredBytes, supersedeEarlier } from "./deliveries";
import { countFeaturedTags, featuredOfStatus } from "./featured-tags";
import { allocateLocalId, requestedId, storedIdOf } from "./ids";
import { countStatus } from "./instance-activity";
import { deleteCard, enqueueCard, localCardLink } from "./link-cards";
import { DETACHED_GRACE_MS, liveMediaSql } from "./media";
import { DOOMED_AT, gcAtSet } from "./media-gc";
import {
  mentionGateOperation,
  type MentionGateInput,
  type ResolvedAddress,
  selectAddresses,
  storeMentioned,
} from "./mention-addresses";
import { notify } from "./notifications";
import { editPoll, type PollInput, pollOptionsJson, writePoll } from "./polls";
import { actorUriSql, usernameSql } from "./profile-bounds";
import {
  acceptedQuoteWindow,
  answeredRequests,
  ensureQuotedAccess,
  fanOutQuoteChange,
  localQuoteOf,
  noteQuote,
  type QuotedForPost,
  type QuoteState,
  recordLocalQuote,
  retireQuoteOf,
  revocableQuote,
  revokeQuoteRow,
} from "./quotes";
import { type Doorbell, withDoorbell } from "./remote-actors";
import { type Refresh, refreshDue, runningRefresh } from "./reply-walk-reads";
import { normalizeSearchText } from "./search-text";
import { editMediaSql, MAX_STATUS_MENTION_ROWS, MAX_STATUS_TAGS, pollOptionsSql, statusUriSql } from "./status-bounds";
import {
  isPlayable,
  type MediaAttachment,
  type MediaRow,
  measureFilterText,
  playablePreview,
  presentedMediaDescription,
  presentedMediaUrl,
  presentMedia,
  presentOwnStatus,
  type PresentOwnOptions,
  presentation,
  presentStatus,
  presentStatusesWithin,
  type Status,
  statusStream,
  withheldMedia,
} from "./status-presenter";
import { MEDIA_COLUMN_MAP, ownerMediaRejectedSql, shownMediaSql } from "./status-rows";
import {
  blankText,
  exceedsRawLength,
  linksAny,
  MAX_STATUS_CHARACTERS,
  mentionKey,
  type MentionRef,
  parseStatusText,
  quoteFallbackHtml,
  renderStatusHtml,
  statusLength,
} from "./status-text";
import { journalStatusUpdate } from "./stream-journal";
import { streamDelete } from "./streaming";
import { forgetStatusTrend } from "./trends";
import { notifyEdited } from "./update-fan-out";
import { edgeRangeSql, readWindow, singleWindow, statusCursor, windowJson, windowPage } from "./windows";

// Statuses: posting, editing and deleting local statuses, the per-status reads, and favourite, reblog and bookmark.
// A delete and an unboost subtract 1 from the counters on purpose, giving what the recount would after the hide
// without reading the rows.

export type Viewed<T> = { status: "ok"; value: T } | { status: "not_found" };

export type Acted<T> = Viewed<T> | { status: "forbidden" } | { status: "invalid"; error: string };

// StatusLengthValidator's error. The Store counts a blank text's length (its warning may become the text) and
// re-checks the raw bound, so no caller can make it parse more.
export const TOO_LONG = `Validation failed: Text character limit of ${MAX_STATUS_CHARACTERS} exceeded`;

// RES-2. Text within MAX_RAW_LENGTH renders past STATUS_CONTENT_BYTES only through hundreds of long mentions; such a
// post is refused as too long.
function exceedsStatusBounds(content: string, spoilerText: string): boolean {
  return jsonStringBytes(content) > STATUS_CONTENT_BYTES || jsonStringBytes(spoilerText) > SPOILER_BYTES;
}

export function resolveStatusId(db: Db, id: string): string | null {
  return resolveApiId(db, "statuses", id);
}

function viewed<T>(value: T | null): Viewed<T> {
  return value === null ? { status: "not_found" } : { status: "ok", value };
}

function presentOwn(db: Db, viewerId: string, id: string, options: PresentOwnOptions): Status | null {
  const own = ownStatusId(db, viewerId, id);
  return own === null ? null : presentOwnStatus(db, own, options);
}

type Author = {
  id: string;
  uri: string;
  username: string;
  default_visibility: ApiVisibility;
  default_sensitive: number;
  default_language: string | null;
  default_quote_policy: QuotePolicyName;
};

// RES-7.
const STATUS_AUTHOR = `statuses s INDEXED BY ${STATUSES_ID_INDEX}
	CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id`;

function localAuthor(db: Db, accountId: string): Author {
  const author = db.first<Author>(
    `SELECT a.id, a.uri, a.username, l.default_visibility, l.default_sensitive, l.default_language,
			l.default_quote_policy
		FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id WHERE a.id = ?`,
    accountId,
  );
  if (author === undefined) {
    throw new Error("authorized viewer has no local account");
  }
  return author;
}

type ResolvedMention = { id: string; uri: string; url: string | null; username: string; domain: string | null };

// Nothing is fetched here: an unknown address was resolved and stored before (mention-addresses.ts). Accounts the
// author may not mention stay text, as Mastodon's ProcessMentionsService drops them (RES-7 for each handle).
function resolveMentions(
  db: Db,
  refs: readonly MentionRef[],
  localHost: string,
  authorId: string,
): Map<string, ResolvedMention> {
  if (refs.length === 0) {
    return new Map();
  }
  const wanted = refs.map((ref) => ({
    key: mentionKey(ref),
    u: ref.username.toLowerCase(),
    d: ref.domain === null || ref.domain === localHost ? null : ref.domain,
  }));
  const rows = db.all<ResolvedMention & { key: string }>(
    `SELECT json_extract(j.value, '$.key') AS key, a.id, ${actorUriSql("a.uri")} AS uri, a.url, ${usernameSql("a.username")} AS username, a.domain
		FROM json_each(?1) j
		CROSS JOIN accounts a INDEXED BY accounts_domain_username
			ON a.domain IS json_extract(j.value, '$.d') AND lower(a.username) = json_extract(j.value, '$.u')
		WHERE ${mentionableBySql("a.id", "?2")}`,
    JSON.stringify(wanted),
    authorId,
  );
  return new Map(rows.map(({ key, ...row }) => [key, row]));
}

type Composed = {
  content: string;
  source: string;
  mentions: ResolvedMention[];
  tags: string[];
};

// TextFormatter#add_quote_fallback's RE: line, which may link the url or the uri.
type QuoteLink = { url: string; uri: string };

// Links are on the author's origin, never the request's: the content is stored and federated (ID-5).
function compose(db: Db, text: string, author: Author, quoted: QuoteLink | null = null): Composed {
  const parsed = parseStatusText(text);
  const { host: localHost, origin } = new URL(author.uri);
  const resolved = resolveMentions(db, parsed.mentions, localHost, author.id);
  const rendered = renderStatusHtml(parsed.segments, {
    mention: (ref) => {
      const account = resolved.get(mentionKey(ref));
      return account === undefined ? undefined : { url: accountUrl(account, origin), username: account.username };
    },
    tagUrl: (name) => `${origin}/tags/${encodeURIComponent(name)}`,
  });
  const content =
    quoted === null || linksAny(parsed.segments, [quoted.url, quoted.uri])
      ? rendered
      : quoteFallbackHtml(quoted.url) + rendered;
  const unique = new Map([...resolved.values()].map((account) => [account.id, account]));
  return { content, source: text, mentions: [...unique.values()], tags: parsed.tags };
}

// Mastodon's url_for.
function quoteLink(db: Db, id: string): QuoteLink | null {
  const row = db.first<{
    uri: string;
    url: string | null;
    username: string;
    domain: string | null;
    author_uri: string;
  }>(
    `SELECT ${statusUriSql("s.uri")} AS uri, s.url, ${usernameSql("a.username")} AS username,
			a.domain, ${actorUriSql("a.uri")} AS author_uri
		FROM ${STATUS_AUTHOR} WHERE s.id = ?`,
    id,
  );
  if (row === undefined) {
    return null;
  }
  const url = row.domain === null ? `${new URL(row.author_uri).origin}/@${row.username}/${id}` : (row.url ?? row.uri);
  return { url, uri: row.uri };
}

// Mastodon's media_attachments.validations (PostStatusService and UpdateStatusService#validate_media!).
const IMAGES_AND_VIDEO = "Cannot attach a video to a post that already contains images";
const NOT_READY = "Cannot attach files that have not finished processing. Try again in a moment!";

// MEDIA-1, with one message for every reason as PostStatusService#validate_media! has. A set that is not new keeps the
// earlier rules, so a status the cutover converted with a video among images is edited and published as before.
export function mediaToAttach(
  db: Db,
  accountId: string,
  mediaIds: readonly string[],
  statusId: string | null,
  storeNow: number,
  scheduledId: string | null = null,
): string[] | { status: "invalid"; error: string } {
  if (mediaIds.length === 0) {
    return [];
  }
  const requested = mediaIds.map(requestedId);
  const rows = db.all<{ i: number; id: string | null; type: string | null; ready: number | null }>(
    `SELECT j.key AS i, m.id, m.type, m.processed AS ready FROM json_each(?1) j
		LEFT JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = j.value AND m.account_id = ?2
			AND (m.status_id = ?3
			OR (m.status_id IS NULL AND m.scheduled_status_id IS ?5 AND (${liveMediaSql("m", "?4")}
				OR (?6 AND m.processed = 0 AND m.gc_at IS NOT ?7 AND EXISTS (SELECT 1 FROM media_processing p
					WHERE p.media_id = m.id AND p.state <> 'staging')))))
		ORDER BY j.key`,
    JSON.stringify(requested.map(storedIdOf)),
    accountId,
    statusId,
    iso(storeNow),
    scheduledId,
    scheduledId === null ? 1 : 0,
    DOOMED_AT,
  );
  const missing = rows.filter((row) => row.id === null).map((row) => requested[row.i] ?? "");
  if (missing.length > 0) {
    return { status: "invalid", error: `Media ${missing.join(", ")} not found or already attached to another post` };
  }
  const ids = [...new Set(rows.map((row) => row.id ?? ""))];
  if (scheduledId !== null || (statusId !== null && showsUnchanged(db, statusId, ids))) {
    return ids;
  }
  if (ids.length > 1 && rows.some((row) => row.type === "video" || row.type === "audio")) {
    return { status: "invalid", error: IMAGES_AND_VIDEO };
  }
  if (rows.some((row) => row.ready === 0)) {
    return { status: "invalid", error: NOT_READY };
  }
  return ids;
}

// The presenter's set (status-rows.ts shownMediaSql), so a status the cutover left with more shown rows keeps the ones
// its readers see.
function showsUnchanged(db: Db, statusId: string, ids: readonly string[]): boolean {
  const shown = db.all<{ id: string }>(shownMediaSql("?"), statusId);
  return shown.length === ids.length && shown.every((row) => ids.includes(row.id));
}

// Media the status stops using stays attached but no longer shown, as Mastodon leaves it out of
// ordered_media_attachment_ids: earlier versions still show it (RES-7 for each upload).
function attachMedia(db: Db, statusId: string, mediaIds: readonly string[]): void {
  db.run(
    `UPDATE media_attachments SET shown = 0
		WHERE status_id = ?1 AND shown = 1 AND id NOT IN (SELECT value FROM json_each(?2))`,
    statusId,
    JSON.stringify(mediaIds),
  );
  db.run(
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX}
		SET status_id = ?1, scheduled_status_id = NULL, ${gcAtSet("NULL")}, shown = 1,
			position = (SELECT j.key FROM json_each(?2) j WHERE j.value = media_attachments.id)
		WHERE id IN (SELECT value FROM json_each(?2))`,
    statusId,
    JSON.stringify(mediaIds),
  );
}

// What Mastodon counts: everything but direct (and limited) statuses, boosts included.
export function recountStatuses(db: Db, accountId: string): void {
  db.run(
    `UPDATE accounts SET statuses_count = (SELECT COUNT(*) FROM statuses
			WHERE account_id = ?1 AND visibility IN ${REACHES_FOLLOWERS_SQL})
		WHERE id = ?1 AND domain IS NULL`,
    accountId,
  );
}

// Mastodon's increment_count! and decrement_count! (status.rb:324-341), clamped as StatusStat's save. An own count that
// is not an integer (an import's) moves it by nothing, since how far it moved is unknown.
function movedUntrustedSql(untrusted: string, own: string, counted: string): string {
  return `CASE WHEN typeof(${own}) <> 'integer' THEN ${untrusted}
		ELSE min(max(${untrusted} + ${counted} - ${own}, 0), ${MAX_UNTRUSTED_COUNT}) END`;
}

// As Mastodon counts. reblogs_count reads statuses_reblog: the withdrawal filter would let stale statistics walk the
// kept boosts' index whole (RES-7). One assignment of the row, so each SET term reads the row as it was.
export function recountStatus(db: Db, statusId: string | null): void {
  if (statusId === null) {
    return;
  }
  db.run(
    `UPDATE statuses SET (replies_count, reblogs_count, favourites_count, untrusted_reblogs_count,
				untrusted_favourites_count) = (SELECT c.replies, c.reblogs, c.favourites,
				${movedUntrustedSql("statuses.untrusted_reblogs_count", "statuses.reblogs_count", "c.reblogs")},
				${movedUntrustedSql("statuses.untrusted_favourites_count", "statuses.favourites_count", "c.favourites")}
			FROM (SELECT
				(SELECT COUNT(*) FROM statuses r WHERE r.in_reply_to_id = ?1 AND r.visibility IN ${DISTRIBUTABLE_SQL}) AS replies,
				(SELECT COUNT(*) FROM statuses r INDEXED BY statuses_reblog
					WHERE r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0) AS reblogs,
				(SELECT COUNT(*) FROM favourites f WHERE f.status_id = ?1) AS favourites) c)
		WHERE id = ?1`,
    statusId,
  );
}

function searchText(text: string, spoilerText: string): string {
  return normalizeSearchText(`${spoilerText} ${text}`);
}

export type MediaAttributes = {
  id: string;
  description?: string | undefined;
  focus?: { x: number; y: number } | undefined;
};

export type CreateStatusInput = {
  text: string;
  visibility?: ApiVisibility | undefined;
  spoilerText: string;
  sensitive?: boolean | undefined;
  inReplyToId?: string | undefined;
  language?: string | undefined;
  mediaIds: string[];
  poll?: PollInput;
  quotePolicy?: QuotePolicyName | undefined;
  quotedStatusId?: string | undefined;
  allowedMentions?: string[] | undefined;
  idempotencyKey?: string | undefined;
  objectId: string;
  now: number;
  present: PresentInput;
};

export type CreateStatusResult =
  | { status: "ok"; value: Status }
  | { status: "reply_not_found" }
  | { status: "quote_not_found" }
  | { status: "invalid"; error: string }
  | { status: "unexpected_mentions"; accounts: Account[] };

export type PostInput = Omit<CreateStatusInput, "present" | "idempotencyKey" | "objectId">;

export type PreparedPost = {
  author: Author;
  parent: ReplyParent | null;
  media: string[];
  visibility: ApiVisibility;
  quoted: Quotable | null;
};

export type Prepared =
  | PreparedPost
  | { status: "reply_not_found" }
  | { status: "quote_not_found" }
  | { status: "invalid"; error: string }
  | { status: "unexpected_mentions"; accountIds: string[] };

const QUOTED_USER_NOT_MENTIONED = "Validation failed: Cannot quote a non-mentioned user in a Private Mention post.";

// Status#prepare_contents, stripped as Ruby's String#strip strips it.
export function preparedText(value: string): string {
  return rubyStrip(storedText(value));
}

// PostStatusService#preprocess_attributes!, after the RES-1 raw bound (Mastodon computes @sensitive before the move).
// Applied when a post is made or scheduled, never at publication, so an earlier release's scheduled post publishes as
// stored.
export function convertedPost<T extends Pick<PostInput, "text" | "spoilerText" | "quotedStatusId">>(
  input: T,
): T | null {
  const text = storedText(input.text);
  const spoilerText = storedText(input.spoilerText);
  if (exceedsRawLength(text, spoilerText)) {
    return null;
  }
  if (!blankText(text)) {
    return input;
  }
  const post =
    !blankText(spoilerText) && input.quotedStatusId === undefined
      ? { ...input, text: spoilerText, spoilerText: "", sensitive: true }
      : { ...input, text, spoilerText };
  return statusLength(rubyStrip(post.text), rubyStrip(post.spoilerText)) > MAX_STATUS_CHARACTERS ? null : post;
}

// PostStatusService's checks. R36 is checked in the writing transaction at posting, scheduling and publication. The
// accounts `resolved` are stored before the mentions are counted and kept when a later check refuses, as Mastodon
// keeps them.
export function preparePost(
  db: Db,
  accountId: string,
  input: PostInput,
  scheduledId: string | null,
  storeNow: number,
  resolved: readonly ResolvedAddress[] = [],
  doorbell: Doorbell = { syncWaiting: false },
): Prepared {
  if (exceedsRawLength(storedText(input.text), storedText(input.spoilerText))) {
    return { status: "invalid", error: TOO_LONG };
  }
  const text = preparedText(input.text);
  const spoilerText = preparedText(input.spoilerText);
  const author = localAuthor(db, accountId);
  let targets = postTargetRows(db, accountId, input);
  if ("status" in targets) {
    return targets;
  }
  const media = mediaToAttach(db, accountId, input.mediaIds, null, storeNow, scheduledId);
  if (!Array.isArray(media)) {
    return media;
  }
  storeMentioned(db, text, resolved, new URL(author.uri).origin, storeNow, doorbell);
  // A stored actor may have taken another handle or domain, so the targets are judged again (canView, R36).
  if (resolved.length > 0) {
    targets = postTargetRows(db, accountId, input);
    if ("status" in targets) {
      return targets;
    }
  }
  const { parent, quoted } = targets;
  const requested = input.visibility ?? author.default_visibility;
  // PostStatusService#preprocess_attributes!: a quote of a private status (the poster's own: R36) is private.
  const visibility =
    quoted?.visibility === "private" && (requested === "public" || requested === "unlisted") ? "private" : requested;
  const mentioned = mentionedIds(db, text, author);
  // PostStatusService#safeguard_mentions!, both sides read as Ruby's to_i (an imported id keeps leading zeros).
  if (input.allowedMentions !== undefined) {
    const allowed = new Set(input.allowedMentions.map(requestedId));
    const unexpected = mentioned.filter((id) => !allowed.has(requestedId(id)));
    if (unexpected.length > 0) {
      return { status: "unexpected_mentions", accountIds: unexpected };
    }
  }
  // PostStatusService#safeguard_private_mention_quote!.
  if (
    quoted !== null &&
    visibility === "direct" &&
    quoted.account_id !== accountId &&
    !mentioned.includes(quoted.account_id)
  ) {
    return { status: "invalid", error: QUOTED_USER_NOT_MENTIONED };
  }
  if (blankText(text) && media.length === 0 && quoted === null) {
    return { status: "invalid", error: "Validation failed: Text can't be blank" };
  }
  const composed = compose(db, text, author, quoted === null ? null : quoteLink(db, quoted.id));
  if (exceedsStatusBounds(composed.content, spoilerText)) {
    return { status: "invalid", error: TOO_LONG };
  }
  return { author, parent, media, visibility, quoted };
}

type PostTargets = { inReplyToId?: string | undefined; quotedStatusId?: string | undefined };

type PostTargetsFound = "ok" | "reply_not_found" | "quote_not_found";

function postTargetRows(
  db: Db,
  accountId: string,
  input: PostTargets,
): { parent: ReplyParent | null; quoted: Quotable | null } | { status: Exclude<PostTargetsFound, "ok"> } {
  const parent = input.inReplyToId === undefined ? null : replyParent(db, accountId, input.inReplyToId);
  if (input.inReplyToId !== undefined && parent === null) {
    return { status: "reply_not_found" };
  }
  const quoted = input.quotedStatusId === undefined ? null : quotable(db, accountId, input.quotedStatusId);
  if (input.quotedStatusId !== undefined && quoted === null) {
    return { status: "quote_not_found" };
  }
  return { parent, quoted };
}

// StatusesController#set_thread then #set_quoted_status answer 404 before the create action validates anything and
// before PostStatusService looks up the Idempotency-Key. preparePost rechecks both where it writes and alone
// authorizes.
export function postTargetsOf(db: Db, accountId: string, input: PostTargets): PostTargetsFound {
  const targets = postTargetRows(db, accountId, input);
  return "status" in targets ? targets.status : "ok";
}

// A read, so its 404 comes before the Worker's 422, also in readonly maintenance.
export const postTargets = userReadOperation<PostTargets, PostTargetsFound>((db, input, { accountId }) =>
  postTargetsOf(db, accountId, input),
);

type Quotable = QuotedForPost & { visibility: Visibility };

// Status#proper; refused as a status that does not exist (R36).
function quotable(db: Db, accountId: string, id: string): Quotable | null {
  const resolved = resolveStatusId(db, id);
  if (resolved === null) {
    return null;
  }
  return (
    db.first<Quotable>(
      `SELECT t.id, t.uri, t.account_id, t.visibility, a.domain IS NULL AS local
			FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN statuses t INDEXED BY ${STATUSES_ID_INDEX} ON t.id = IFNULL(s.reblog_of_id, s.id)
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = t.account_id
			WHERE s.id = ?1 AND ${mayQuoteSql("t", "?2")}`,
      resolved,
      accountId,
    ) ?? null
  );
}

function mentionedIds(db: Db, text: string, author: Author): string[] {
  const refs = parseStatusText(text).mentions;
  const resolved = resolveMentions(db, refs, new URL(author.uri).host, author.id);
  const ids = refs.flatMap((ref) => {
    const account = resolved.get(mentionKey(ref));
    return account === undefined ? [] : [account.id];
  });
  return [...new Set(ids)];
}

export function isPrepared(prepared: Prepared): prepared is PreparedPost {
  return "author" in prepared;
}

// Mastodon's Status#emojis (app/models/status.rb:279-286).
function emojiTexts(spoilerText: string, source: string, poll: PollInput | undefined): string[] {
  return [spoilerText, source, ...(poll?.options ?? [])];
}

type WritePostInput = PostInput & {
  idempotencyKey?: string | undefined;
  objectId: string;
  applicationId: string | null;
};

type NoteRows = { id: string; composed: Composed; language: string | null; replyTarget: string | null };

// writePost and a scheduled status's trial both write these, so the two build the same Note.
function writeNoteRows(
  db: Db,
  accountId: string,
  input: WritePostInput,
  { author, parent, media, visibility, quoted }: PreparedPost,
): NoteRows {
  const origin = new URL(author.uri).origin;
  const text = preparedText(input.text);
  const spoilerText = preparedText(input.spoilerText);
  const composed = compose(db, text, author, quoted === null ? null : quoteLink(db, quoted.id));
  // PostStatusService#preprocess_attributes!: a warning present as sent (Rails' present?) marks the post sensitive.
  const sensitive = (input.sensitive ?? author.default_sensitive === 1) || !railsBlank(input.spoilerText);
  const language = input.language ?? author.default_language;
  const quotePolicy = storedQuotePolicy(input.quotePolicy ?? author.default_quote_policy, visibility);
  // Status#carried_over_reply_to_account_id.
  const replyTarget =
    parent === null
      ? null
      : parent.account_id === accountId && parent.in_reply_to_uri !== null
        ? parent.in_reply_to_account_id
        : parent.account_id;
  const id = allocateLocalId(db, input.now);
  db.run(
    `INSERT INTO statuses (id, uri, account_id, in_reply_to_uri, in_reply_to_id, visibility, spoiler_text, content,
			source_text, sensitive, language, published_at, client_key, search_text, in_reply_to_account_id, created_at,
			quote_policy, emojis, application_id)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?12, ?16, ?17, ?18)`,
    id,
    `${origin}/ap/o/${input.objectId}`,
    accountId,
    parent?.uri ?? null,
    parent?.id ?? null,
    visibility,
    spoilerText,
    composed.content,
    composed.source,
    sensitive ? 1 : 0,
    language,
    iso(input.now),
    input.idempotencyKey ?? null,
    searchText(composed.source, spoilerText),
    replyTarget,
    quotePolicy,
    localEmojiSnapshot(db, emojiTexts(spoilerText, composed.source, input.poll), STATUS_EMOJIS_BYTES),
    input.applicationId,
  );
  writeMentions(db, id, composed.mentions);
  if (quoted !== null) {
    writeQuote(db, { id, uri: `${origin}/ap/o/${input.objectId}`, authorId: accountId }, quoted, input.now);
  }
  writeTags(db, id, composed.tags);
  attachMedia(db, id, media);
  if (input.poll !== undefined) {
    writePoll(db, id, input.poll, input.now);
  }
  // ProcessLinksService, before the Create reads them.
  writeTaggedCollections(db, id, linkedCollections(db, composed.source));
  return { id, composed, language, replyTarget };
}

// PostStatusService#postprocess_status!.
function postActivities(db: Db, id: string, quoted: Quotable | null): OutboundEnvelope[] {
  const facts = statusFacts(db, id, noteQuote);
  if (facts === null) {
    return [];
  }
  const create = createActivity(facts);
  return quoted === null || quoted.local === 1
    ? [create]
    : [create, quoteRequestActivity(facts, { uri: quoted.uri, authorId: quoted.account_id })];
}

// RES-3.
function withinDeliveryBound(envelope: OutboundEnvelope): boolean {
  return deliveredBytes(envelope.activity, envelope.immutable === true) <= DELIVERY_BYTES;
}

class PastDeliveryBound extends Error {}

class TrialOutcome extends Error {
  constructor(readonly within: boolean) {
    super("trial");
  }
}

// RES-3's admission of a scheduled post (AC1), in a savepoint that always rolls back. What changes after it is not
// judged again: the publication is best effort.
export function trialPost(db: Db, accountId: string, input: WritePostInput, prepared: PreparedPost): boolean {
  try {
    return db.savepoint<never>(() => {
      const { id } = writeNoteRows(db, accountId, input, prepared);
      throw new TrialOutcome(postActivities(db, id, prepared.quoted).every(withinDeliveryBound));
    });
  } catch (outcome) {
    if (outcome instanceof TrialOutcome) {
      return outcome.within;
    }
    throw outcome;
  }
}

// A scheduled status's publication records its activities whatever their size: no author is present to be told.
// applicationId is never from the request body (AUTH-6).
export function writePost(
  db: Db,
  accountId: string,
  input: WritePostInput,
  prepared: PreparedPost,
): { id: string; activities: OutboundEnvelope[] } {
  const { author, parent, visibility, quoted } = prepared;
  const { id, composed, language, replyTarget } = writeNoteRows(db, accountId, input, prepared);
  countStatus(db, visibility, input.now);
  measureFilterText(db, id, iso(input.now));
  // PostStatusService#postprocess_status!'s LinkCrawlWorker.
  enqueueCard(db, id, localCardLink(composed.source, new URL(author.uri).host), input.now);
  recountStatuses(db, accountId);
  recountStatus(db, parent?.id ?? null);
  for (const mention of composed.mentions) {
    notify(db, { recipientId: mention.id, type: "mention", fromId: accountId, statusId: id, now: input.now });
  }
  // FanOutOnWriteService#deliver_to_conversation!.
  addToConversation(db, accountId, id);
  // FeedInsertWorker#notify?.
  if (parent === null || replyTarget === accountId) {
    const subscribers = db.all<{ account_id: string }>(
      `SELECT account_id FROM follows INDEXED BY follows_target
				WHERE target_account_id = ?1 AND state = 'accepted' AND notify = 1
				AND (languages IS NULL OR ?2 IS NULL OR ?2 IN (SELECT value FROM json_each(languages)))`,
      accountId,
      language,
    );
    for (const subscriber of subscribers) {
      notify(db, {
        recipientId: subscriber.account_id,
        type: "status",
        fromId: accountId,
        statusId: id,
        now: input.now,
      });
    }
  }
  return { id, activities: postActivities(db, id, quoted) };
}

// PostStatusService#attach_quote! and FanOutOnWriteService#notify_quoted_account!.
function writeQuote(
  db: Db,
  quoting: { id: string; uri: string; authorId: string },
  quoted: Quotable,
  now: number,
): void {
  if (quoted.account_id !== quoting.authorId) {
    ensureQuotedAccess(db, quoting.id, quoted.account_id);
  }
  const state = recordLocalQuote(db, quoting, quoted, now);
  if (state === "accepted" && quoted.account_id !== quoting.authorId) {
    notify(db, { recipientId: quoted.account_id, type: "quote", fromId: quoting.authorId, statusId: quoting.id, now });
  }
}

// PostStatusService: `redis.setex(key, 3_600, ...)`.
const IDEMPOTENCY_MS = 60 * 60 * 1000;

// An imported time that is not Kopje's ISO form, SQLite's 'now' included, has expired.
export function keyFreshSql(createdAt: string, cutoff: string): string {
  return `${isoTimeSql(createdAt)} > ${cutoff}`;
}

export function keyCutoff(now: number): string {
  return iso(now - IDEMPOTENCY_MS);
}

export function ownStatusByKey(
  db: Db,
  viewer: UserContext,
  key: string,
  present: PresentInput,
  now: number,
): Status | null {
  const id = keyedStatusId(db, viewer.accountId, key, now);
  return id === null ? null : presentOwn(db, viewer.accountId, id, { ...present, viewer });
}

// Unless withdrawn, which ownStatusByKey cannot present (R2).
export function keyedStatusId(db: Db, accountId: string, key: string, now: number): string | null {
  return (
    db.first<{ id: string }>(
      `SELECT id FROM statuses WHERE account_id = ?1 AND client_key = ?2 AND ${keyFreshSql("created_at", "?3")}
				AND withdrawn = 0`,
      accountId,
      key,
      keyCutoff(now),
    )?.id ?? null
  );
}

// StatusesController#create's UnexpectedMentionsError, within ANSWER_BYTES (docs/response-inventory.md).
export function refusedPost(
  db: Db,
  refused: Exclude<Prepared, PreparedPost>,
  present: Present,
): Exclude<CreateStatusResult, { status: "ok" }> {
  if (refused.status !== "unexpected_mentions") {
    return refused;
  }
  const frame = jsonBytes({ error: UNEXPECTED_MENTIONS, unexpected_accounts: [] });
  const accounts = presentAccountsWithin(db, refused.accountIds, present, ANSWER_BYTES - frame, true);
  return { status: "unexpected_mentions", accounts: accounts.items };
}

export const UNEXPECTED_MENTIONS = "Post would be sent to unexpected accounts";

export function postNow(
  db: Db,
  viewer: UserContext,
  input: CreateStatusInput,
  applicationId: string | null,
  storeNow: number,
  resolved: readonly ResolvedAddress[],
  doorbell: Doorbell,
): CreateStatusResult {
  const { accountId } = viewer;
  const prepared = preparePost(db, accountId, input, null, storeNow, resolved, doorbell);
  if (!isPrepared(prepared)) {
    return refusedPost(db, prepared, presentFor(input.present, accountId));
  }
  let id: string;
  try {
    // RES-3: every activity is measured before any is recorded.
    id = db.savepoint(() => {
      const post = writePost(db, accountId, { ...input, applicationId }, prepared);
      if (!post.activities.every(withinDeliveryBound)) {
        throw new PastDeliveryBound();
      }
      for (const activity of post.activities) {
        recordOutbound(db, accountId, activity, input.now);
      }
      return post.id;
    });
  } catch (error) {
    if (error instanceof PastDeliveryBound) {
      return { status: "invalid", error: TOO_LONG };
    }
    throw error;
  }
  const status = presentOwn(db, accountId, id, { ...input.present, viewer });
  if (status === null) {
    throw new Error("created status cannot be presented");
  }
  return { status: "ok", value: status };
}

type ReplyParent = {
  id: string;
  uri: string;
  account_id: string;
  in_reply_to_uri: string | null;
  in_reply_to_account_id: string | null;
};

function replyParent(db: Db, viewerId: string, id: string): ReplyParent | null {
  const resolved = resolveStatusId(db, id);
  if (resolved === null || !canView(db, viewerId, resolved)) {
    return null;
  }
  return (
    db.first<ReplyParent>(
      `SELECT o.id, o.uri, o.account_id, o.in_reply_to_uri, o.in_reply_to_account_id
			FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN statuses o INDEXED BY ${STATUSES_ID_INDEX} ON o.id = IFNULL(s.reblog_of_id, s.id) WHERE s.id = ?`,
      resolved,
    ) ?? null
  );
}

// Mentions that disappear from the text stay silent, as Mastodon's ProcessMentionsService: whoever could see the
// status keeps seeing it.
function writeMentions(db: Db, statusId: string, mentions: readonly ResolvedMention[]): void {
  const current = JSON.stringify(mentions.map((m) => m.id));
  db.run(
    `UPDATE status_mentions SET silent = 1 WHERE status_id = ?1 AND account_id NOT IN (SELECT value FROM json_each(?2))`,
    statusId,
    current,
  );
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		SELECT ?1, value, 0, ${mentionStatusSql("?1")} FROM json_each(?2) WHERE true
		ON CONFLICT (status_id, account_id) DO UPDATE SET silent = 0`,
    statusId,
    current,
  );
}

export function writeTags(db: Db, statusId: string, tags: readonly string[]): void {
  const featured = featuredOfStatus(db, statusId);
  db.run("DELETE FROM status_tags WHERE status_id = ?", statusId);
  db.run(
    `INSERT INTO status_tags (status_id, name, public)
		SELECT ?1, value, ${tagPublicSql("?1")} FROM json_each(?2) WHERE true ON CONFLICT DO NOTHING`,
    statusId,
    JSON.stringify(tags),
  );
  countFeaturedTags(db, statusId, featured);
}

export type EditStatusInput = {
  id: string;
  text: string;
  spoilerText: string;
  sensitive?: boolean | undefined;
  language?: string | undefined;
  mediaIds: string[];
  // As UpdateStatusService applies them; entries for media the edit does not attach are ignored.
  mediaAttributes: MediaAttributes[];
  poll?: PollInput;
  quotePolicy?: QuotePolicyName | undefined;
  resolved?: ResolvedAddress[] | undefined;
  now: number;
  present: PresentInput;
};

// Mastodon has no limit; this one keeps /history bounded (RES-3).
export const MAX_STATUS_EDITS = 100;

type OwnStatus = {
  id: string;
  account_id: string;
  reblog_of_id: string | null;
  in_reply_to_id: string | null;
  visibility: Visibility;
  content: string;
  source_text: string | null;
  spoiler_text: string;
  sensitive: number;
  language: string | null;
  published_at: string;
};

// R2: a withdrawn status is not its author's any more. An edit that keeps the warning copies the stored value in SQL.
function ownStatus(db: Db, accountId: string, id: string): OwnStatus | null {
  const resolved = resolveStatusId(db, id);
  if (resolved === null) {
    return null;
  }
  return (
    db.first<OwnStatus>(
      `SELECT id, account_id, reblog_of_id, in_reply_to_id, visibility, content, source_text,
				${spoilerReadSql("spoiler_text")} AS spoiler_text, sensitive, language,
				${statusPublishedSql("statuses")} AS published_at
			FROM statuses WHERE id = ? AND account_id = ? AND withdrawn = 0`,
      resolved,
      accountId,
    ) ?? null
  );
}

// An imported snapshot may hold any text, so each part is judged again as decoded. A withheld entry (#1560: a domain
// block's reject_media rules its owner) is decided by the current attachment only for an id kept whole (proxy_id 1);
// a cut id may name one it is not. proxy_id is never presented.
function snapshotMedia(
  json: string,
  origin: string | null,
  verdicts: { authorRejected: boolean; owners: ReadonlyMap<string, number | null> },
  page: string | null,
): MediaAttachment[] {
  const own = origin ?? page;
  const instanceDomain = own === null ? null : hostDomain(own);
  return (JSON.parse(json) as (MediaAttachment & { proxy_id?: number })[]).map((entry) => {
    const { proxy_id: proxyId, ...media } = entry;
    const url = presentedMediaUrl(media.url);
    const remoteUrl = presentedMediaUrl(media.remote_url);
    const preview = presentedMediaUrl(media.preview_url);
    const shown = {
      ...media,
      url,
      preview_url: isPlayable(media.type) ? playablePreview(media.type, url, preview, remoteUrl, origin) : preview,
      remote_url: remoteUrl,
      preview_remote_url: presentedMediaUrl(media.preview_remote_url),
      description: presentedMediaDescription(media.description),
      blurhash: storedBlurhash(media.blurhash),
    };
    const id = proxyId === 1 && typeof media.id === "string" ? media.id : null;
    const owner = id === null ? null : (verdicts.owners.get(id) ?? null);
    if (!(owner === 1 || (owner === null && verdicts.authorRejected))) {
      return shown;
    }
    const fallback =
      remoteUrl === null && url !== null && instanceDomain !== null && hostDomain(url) !== instanceDomain ? url : null;
    return withheldMedia({ ...shown, remote_url: remoteUrl ?? fallback }, origin, { id, page: page !== null });
  });
}

function mediaSnapshot(db: Db, statusId: string): MediaAttachment[] {
  return db
    .all<MediaRow>(
      `SELECT ${selectSql(MEDIA_COLUMN_MAP)} FROM media_attachments m WHERE m.status_id = ? AND m.shown = 1 ORDER BY m.position, m.id`,
      statusId,
    )
    .map((row) => presentMedia(row));
}

export function recordEdit(db: Db, statusId: string, at: string): string {
  // Copied inside SQLite: a lone surrogate an earlier version stored would come back as three U+FFFD (RES-2).
  const row = db.all<{ id: string }>(
    `INSERT INTO status_edits (status_id, content, spoiler_text, sensitive, media_json, poll_options, created_at, emojis)
		SELECT id, content, spoiler_text, sensitive, ?2,
			(SELECT ${pollOptionsSql("p.options")} FROM polls p WHERE p.status_id = ?1 AND p.removed = 0), ?3, emojis
		FROM statuses WHERE id = ?1
		RETURNING CAST(id AS TEXT) AS id`,
    statusId,
    JSON.stringify(mediaSnapshot(db, statusId)),
    at,
  )[0];
  if (row === undefined) {
    throw new Error("edited status disappeared");
  }
  return row.id;
}

// Api::V1::StatusesController#update finds the status among the caller's own before UpdateStatusService validates
// anything: a read, so its 404 comes before the Worker's 422. editStatus alone authorizes.
export const editTarget = userReadOperation<{ id: string }, "ok" | "not_found">((db, { id }, { accountId }) =>
  ownStatus(db, accountId, id) === null ? "not_found" : "ok",
);

// As Mastodon's UpdateStatusService, but for two departures. A policy change alone is stored as the interaction policy
// endpoint stores it (setQuotePolicy), with no history entry, yet notifies and streams as an edit. The audience of a
// private, direct or limited status never widens: a mention an edit adds is linked but reaches no one new.
export const editStatus = userWriteOperation.atStoreTime("storeNow")<
  EditStatusInput & { storeNow: number },
  Acted<Status> & { jobsPending?: true }
>(withDoorbell(edited));

function edited(
  doorbell: Doorbell,
  db: Db,
  input: EditStatusInput & { storeNow: number },
  { accountId }: UserViewer,
  viewer: UserContext,
): Acted<Status> {
  const options = { ...input.present, viewer };
  const checked = checkedEdit(db, accountId, input, input.storeNow);
  if ("status" in checked) {
    return checked;
  }
  const { current, media, pair } = checked;
  const { quote, keepsWarning, assignedText, assignedSpoiler, text, spoilerText } = pair;
  // UpdateStatusService#update_immediate_attributes!: the warning as sent, by Rails' present?.
  const sensitive = (input.sensitive ?? false) || (!keepsWarning && !railsBlank(input.spoilerText));
  const language = input.language ?? current.language;
  const currentMedia = db.all<{ id: string; description: string; focus_x: number | null; focus_y: number }>(
    `SELECT m.id, m.description, ${MEDIA_COLUMN_MAP.focus_x} AS focus_x, m.focus_y FROM media_attachments m
			WHERE m.status_id = ? AND m.shown = 1 ORDER BY m.position, m.id`,
    current.id,
  );
  const attributes = input.mediaAttributes.filter((a) => media.includes(a.id));
  const before = new Map(currentMedia.map((m) => [m.id, m]));
  const changesMedia = (a: MediaAttributes): boolean => {
    const old = before.get(a.id);
    return (
      old === undefined ||
      (a.description !== undefined && a.description !== old.description) ||
      // A focus given where none is shown changes the attachment's meta, 0,0 included (file_meta_previously_changed?).
      (a.focus !== undefined && (a.focus.x !== old.focus_x || a.focus.y !== old.focus_y))
    );
  };
  const unchanged =
    assignedText === (current.source_text ?? "") &&
    assignedSpoiler === current.spoiler_text &&
    (sensitive ? 1 : 0) === current.sensitive &&
    language === current.language &&
    JSON.stringify(media) === JSON.stringify(currentMedia.map((m) => m.id)) &&
    !attributes.some(changesMedia) &&
    // A poll sent always moves its end (expires_in counts from the edit).
    input.poll === undefined &&
    pollOptionsJson(db, current.id) === null;
  const status = (): Acted<Status> => {
    return viewed(presentOwn(db, accountId, current.id, options));
  };
  const policy = input.quotePolicy === undefined ? null : storedQuotePolicy(input.quotePolicy, current.visibility);
  if (unchanged) {
    // UpdateStatusService counts a changed policy as a change (update_status_service.rb:121, :174-176, v4.7.5), so the
    // edit broadcasts (:37, :143-146); the edited_at trigger does not journal `status.update` here.
    if (policy !== null && setQuotePolicy(db, accountId, current.id, policy, input.now)) {
      notifyEdited(db, current.id, accountId, input.now);
      journalStatusUpdate(db, current.id, input.now, { mentions: true });
    }
    return status();
  }
  const versions = editCount(db, current.id);
  if (editLimitReached(versions)) {
    return { status: "invalid", error: "Validation failed: This status has been edited too many times" };
  }
  const author = localAuthor(db, accountId);
  storeMentioned(db, text, input.resolved ?? [], new URL(author.uri).origin, input.storeNow, doorbell);
  const quotedId = quote?.quotedStatusId ?? null;
  const composed = compose(db, text, author, quotedId === null ? null : quoteLink(db, quotedId));
  if (exceedsStatusBounds(composed.content, spoilerText)) {
    return { status: "invalid", error: TOO_LONG };
  }
  const editedAt = iso(input.now);
  // RES-3; the accounts the request resolved stay stored.
  try {
    db.savepoint(() => {
      if (versions === 0) {
        recordEdit(db, current.id, current.published_at);
      }
      editPoll(db, current.id, input.poll ?? null, input.now);
      db.run(
        `UPDATE statuses SET content = ?, source_text = ?, spoiler_text = COALESCE(?, spoiler_text), sensitive = ?,
			language = ?, edited_at = ?, search_text = ?, quote_policy = COALESCE(?, quote_policy), emojis = ?,
			filter_text_units = NULL
		WHERE id = ?`,
        composed.content,
        composed.source,
        keepsWarning ? null : spoilerText,
        sensitive ? 1 : 0,
        language,
        editedAt,
        searchText(composed.source, spoilerText),
        policy,
        localEmojiSnapshot(db, emojiTexts(spoilerText, composed.source, input.poll), STATUS_EMOJIS_BYTES),
        current.id,
      );
      const previous = db
        .all<{ account_id: string }>("SELECT account_id FROM status_mentions WHERE status_id = ?", current.id)
        .map((row) => row.account_id);
      const mentions = isDistributable(current.visibility)
        ? composed.mentions
        : composed.mentions.filter((mention) => previous.includes(mention.id));
      writeMentions(db, current.id, mentions);
      // A mention of an account the author has blocked since goes, rather than staying silent (ProcessMentionsService).
      db.run(
        `DELETE FROM status_mentions WHERE status_id = ?1 AND ${blockedSql("?2", "status_mentions.account_id")}`,
        current.id,
        accountId,
      );
      writeTags(db, current.id, composed.tags);
      attachMedia(db, current.id, media);
      for (const a of attributes) {
        db.run(
          `UPDATE media_attachments SET description = COALESCE(?, description), focus_x = COALESCE(?, focus_x),
				focus_y = COALESCE(?, focus_y), focus_given = COALESCE(?, focus_given)
			WHERE id = ? AND account_id = ? AND status_id = ?`,
          a.description === undefined ? null : storedMediaDescription(a.description),
          a.focus?.x ?? null,
          a.focus?.y ?? null,
          a.focus === undefined ? null : 1,
          a.id,
          accountId,
          current.id,
        );
      }
      measureFilterText(db, current.id, editedAt);
      // UpdateStatusService#reset_preview_card!: only when the text changed.
      if (text !== (current.source_text ?? "")) {
        enqueueCard(db, current.id, localCardLink(composed.source, new URL(author.uri).host), input.now);
      }
      // ProcessLinksService again, before the Update reads it.
      writeTaggedCollections(db, current.id, linkedCollections(db, composed.source));
      const editId = recordEdit(db, current.id, editedAt);
      // UpdateStatusService#broadcast_updates!.
      notifyEdited(db, current.id, accountId, input.now);
      const facts = statusFacts(db, current.id, noteQuote);
      if (facts !== null) {
        const update = updateActivity(facts, editId);
        if (!withinDeliveryBound(update)) {
          throw new PastDeliveryBound();
        }
        recordOutbound(db, accountId, update, input.now);
      }
    });
  } catch (error) {
    if (error instanceof PastDeliveryBound) {
      return { status: "invalid", error: TOO_LONG };
    }
    throw error;
  }
  return status();
}

// UpdateStatusService#update_immediate_attributes!: a blank text quoting nothing takes the warning sent as its text,
// and the warning sent is not applied. significant_changes? judges the pair as assigned (`assigned*`); the pair
// written is stripped, as Status#prepare_contents strips it only on save.
type EditedPair = {
  quote: ReturnType<typeof localQuoteOf>;
  keepsWarning: boolean;
  assignedText: string;
  assignedSpoiler: string;
  text: string;
  spoilerText: string;
};

function editedPair(
  db: Db,
  current: Pick<OwnStatus, "id" | "spoiler_text">,
  sentText: string,
  sentSpoiler: string,
  mediaCount: number,
): EditedPair | { status: "invalid"; error: string } {
  const quote = localQuoteOf(db, current.id);
  const blankSent = blankText(sentText);
  const keepsWarning = blankSent && quote === undefined;
  const assignedText = keepsWarning ? sentSpoiler : sentText;
  const assignedSpoiler = keepsWarning ? current.spoiler_text : sentSpoiler;
  const text = rubyStrip(assignedText);
  const spoilerText = keepsWarning ? current.spoiler_text : rubyStrip(sentSpoiler);
  // RES-1.
  if (blankSent && (exceedsRawLength(text, spoilerText) || statusLength(text, spoilerText) > MAX_STATUS_CHARACTERS)) {
    return { status: "invalid", error: TOO_LONG };
  }
  if (blankText(text) && mediaCount === 0 && quote === undefined) {
    return { status: "invalid", error: "Validation failed: Text can't be blank" };
  }
  return { quote, keepsWarning, assignedText, assignedSpoiler, text, spoilerText };
}

type EditRefusal = { status: "not_found" } | { status: "invalid"; error: string };

// In UpdateStatusService's order: the media are validated before NoChangesSubmittedError.
function checkedEdit(
  db: Db,
  accountId: string,
  input: { id: string; text: string; spoilerText: string; mediaIds: string[] },
  now: number,
): { current: OwnStatus; media: string[]; pair: EditedPair } | EditRefusal {
  const current = ownStatus(db, accountId, input.id);
  if (current === null || current.reblog_of_id !== null) {
    return { status: "not_found" };
  }
  const sentText = storedText(input.text);
  const sentSpoiler = storedText(input.spoilerText);
  if (exceedsRawLength(sentText, sentSpoiler)) {
    return { status: "invalid", error: TOO_LONG };
  }
  const media = mediaToAttach(db, accountId, input.mediaIds, current.id, now);
  if (!Array.isArray(media)) {
    return media;
  }
  const pair = editedPair(db, current, sentText, sentSpoiler, media.length);
  return "status" in pair ? pair : { current, media, pair };
}

function editCount(db: Db, statusId: string): number {
  return db.first<{ n: number }>("SELECT COUNT(*) AS n FROM status_edits WHERE status_id = ?", statusId)?.n ?? 0;
}

function editLimitReached(versions: number): boolean {
  return versions + (versions === 0 ? 2 : 1) > MAX_STATUS_EDITS;
}

// Advisory: editStatus judges again where it writes, so an unchanged edit may fetch and store nothing
// (docs/mastodon-deviations.md, Posting).
export const editMentionGate = mentionGateOperation<
  MentionGateInput & { id: string; text: string; spoilerText: string; mediaIds: string[] }
>((db, input, { accountId }, domain) => {
  const checked = checkedEdit(db, accountId, input, input.now);
  if ("status" in checked || editLimitReached(editCount(db, checked.current.id))) {
    return null;
  }
  return selectAddresses(db, checked.pair.text, accountId, domain);
});

// Receivers apply a policy-only Update as an implicit update (Notes carry the policy).
function setQuotePolicy(db: Db, accountId: string, id: string, policy: number, now: number): boolean {
  if (db.run("UPDATE statuses SET quote_policy = ?1 WHERE id = ?2 AND quote_policy <> ?1", policy, id) === 0) {
    return false;
  }
  const facts = statusFacts(db, id, noteQuote);
  if (facts !== null) {
    recordOutbound(db, accountId, updateActivity(facts, `quote-policy-${crypto.randomUUID()}`), now);
  }
  return true;
}

export type InteractionPolicyInput = {
  id: string;
  quotePolicy?: QuotePolicyName | "invalid" | undefined;
  present: PresentInput;
};

// Statuses::InteractionPoliciesController#update: R3, else not found; the viewer's own, else forbidden. A boost has no
// policy of its own and is answered unchanged. The controller broadcasts with skip_notifications
// (interaction_policies_controller.rb:13, :24-26, v4.7.5).
export const updateInteractionPolicy = userWriteOperation<InteractionPolicyInput, Acted<Status>>(
  (db, input, { accountId }, viewer) => {
    const visible = viewable(db, accountId, input.id);
    if (visible === null) {
      return { status: "not_found" };
    }
    const row = db.first<{ account_id: string; reblog_of_id: string | null; visibility: Visibility }>(
      "SELECT account_id, reblog_of_id, visibility FROM statuses WHERE id = ?",
      visible,
    );
    if (row === undefined) {
      return { status: "not_found" };
    }
    if (row.account_id !== accountId) {
      return { status: "forbidden" };
    }
    if (input.quotePolicy === "invalid") {
      return { status: "invalid", error: "Record invalid" };
    }
    if (row.reblog_of_id === null) {
      const name = input.quotePolicy ?? localAuthor(db, accountId).default_quote_policy;
      const now = Date.parse(viewer.now);
      if (setQuotePolicy(db, accountId, visible, storedQuotePolicy(name, row.visibility), now)) {
        journalStatusUpdate(db, visible, now, { mentions: false });
      }
    }
    return viewed(presentStatus(db, visible, { ...input.present, viewer, proper: true }));
  },
);

// Whatever their flag, so an imported status's non-public hashtags cost the window only (RES-7).
export const UNTAG_WINDOW_SQL = `UPDATE status_tags SET public = 0 WHERE status_id = ?1 AND public = 1
	AND name IN (SELECT name FROM status_tags WHERE status_id = ?1 ORDER BY name LIMIT ?2)`;

export const DELETE_SUPERSEDES = 32;

export const MAX_DELETE_NAMED = MAX_STATUS_MENTION_ROWS;

type Deleted = { status: "ok"; value: Status; jobsPending: boolean } | { status: "not_found" };

type DeleteResult = Deleted | { status: "stale" };

export type DeletePreparation =
  | { sign: { activity: Record<string, unknown>; keyId: string; key: StoredKey } | null }
  | { sign: null; unsignable: true };

function deletable(db: Db, accountId: string, id: string): OwnStatus | null {
  const current = ownStatus(db, accountId, id);
  if (current === null || (current.reblog_of_id !== null && unboostableId(db, current.id) === null)) {
    return null;
  }
  return current;
}

// Signing once, before recording, keeps the Store free of keys (DATA-1) and gives every destination one body.
export const prepareDelete = userReadOperation<{ id: string }, Acted<DeletePreparation>>(
  (db, { id }, { accountId }) => {
    const current = deletable(db, accountId, id);
    if (current === null) {
      return { status: "not_found" };
    }
    const identity = current.reblog_of_id === null ? deletedIdentity(db, current) : null;
    const signing = identity === null ? null : deleteSigning(identity);
    if (identity === null || signing?.kind !== "signed") {
      return { status: "ok", value: { sign: null } };
    }
    const key = accountKey(db, accountId);
    return {
      status: "ok",
      value:
        key === null
          ? { sign: null, unsignable: true }
          : { sign: { activity: signing.activity, keyId: mainKeyId(identity.actorUri), key } },
    };
  },
);

// StatusesController#destroy and RemoveStatusService, each write bounded (RES-6); its job (inbox.ts deleteStatusBatch)
// removes the rest. The media the answer shows is detached, as Mastodon nullifies it, so a redraft can attach it again.
export const deleteStatus = userMediaDeleteOperation.atStoreTime("storeNow")<
  {
    id: string;
    deleteMedia: boolean;
    signed: Record<string, unknown> | null;
    now: number;
    storeNow: number;
    present: PresentInput;
  },
  DeleteResult
>((db, input, { accountId }, viewer) => {
  // A boost of an original whose removal has begun is not found: its Undo is that removal's.
  const current = deletable(db, accountId, input.id);
  if (current === null) {
    return { status: "not_found" };
  }
  const value = presentOwn(db, accountId, current.id, { ...input.present, viewer, source: true, proper: true });
  if (value === null) {
    return { status: "not_found" };
  }
  const deleted = current.reblog_of_id === null ? deletedStatus(db, current) : null;
  const signing = deleted === null ? null : deleteSigning(deleted);
  // Checked before anything is written: a returned answer does not roll the transaction back.
  if (
    signing?.kind !== "signed"
      ? input.signed !== null
      : input.signed === null || !signedAs(input.signed, signing.activity, mainKeyId(deleted!.actorUri))
  ) {
    return { status: "stale" };
  }
  // R32: captured before anything changes the status's audience.
  streamDelete(db, current.id, input.now);
  if (current.reblog_of_id !== null) {
    removeReblog(db, accountId, current.id, current.reblog_of_id, input.now);
    return { status: "ok", value, jobsPending: true };
  }
  // Accepted gap (VIS-3): a reach row removed before the job stages the Delete is not reached unless other evidence
  // names its inbox. Mastodon's RemovalWorker computes its reach late too, over a narrower race.
  if (deleted !== null) {
    supersedeEarlier(db, accountId, deleted.uri, DELETE_SUPERSEDES);
    // DATA-5: the reason alone, no identity.
    if (signing?.kind === "identity") {
      console.warn({ event: "kopje.delivery.delete_unsigned", reason: signing.reason });
    }
    const envelope = input.signed === null ? deleteActivity(deleted) : signedDeleteEnvelope(deleted, input.signed);
    beginRetraction(db, accountId, envelope, input.now, 1, "bounded");
  }
  const hidden = db.run(
    `UPDATE statuses SET withdrawn = 1, visibility = 'direct', content = '', spoiler_text = '', source_text = NULL,
			search_text = NULL, filter_text_units = NULL
		WHERE id = ? AND account_id = ? AND withdrawn = 0`,
    current.id,
    accountId,
  );
  if (hidden === 0) {
    throw new Error("a status withdrawn was found by its own delete");
  }
  deleteCard(db, current.id);
  forgetStatusTrend(db, current.id);
  db.run("DELETE FROM status_pins WHERE status_id = ? AND account_id = ?", current.id, accountId);
  db.run("UPDATE polls SET ended = 1, update_due_at = NULL WHERE status_id = ?", current.id);
  retireQuoteOf(db, current.id, input.now, true);
  db.run(UNTAG_WINDOW_SQL, current.id, MAX_STATUS_TAGS);
  // A stored media time, so it is the Store's.
  const bound = input.deleteMedia ? DOOMED_AT : iso(input.storeNow + DETACHED_GRACE_MS);
  db.run(
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX} SET status_id = NULL, position = 0, shown = 1, ${gcAtSet("?3")}
		WHERE id IN (SELECT value FROM json_each(?2)) AND status_id = ?1`,
    current.id,
    JSON.stringify(value.media_attachments.map((media) => media.id)),
    bound,
  );
  if (!requiresMention(current.visibility)) {
    db.run("UPDATE accounts SET statuses_count = max(statuses_count - 1, 0) WHERE id = ?", accountId);
  }
  if (current.in_reply_to_id !== null && isDistributable(current.visibility)) {
    db.run("UPDATE statuses SET replies_count = max(replies_count - 1, 0) WHERE id = ?", current.in_reply_to_id);
  }
  db.run(
    "INSERT INTO inbound_jobs (kind, key, actor_uri, bound, created_at) VALUES ('delete', ?, ?, ?, ?)",
    current.id,
    viewerUri(db, accountId),
    bound,
    input.now,
  );
  return { status: "ok", value, jobsPending: true };
});

// Null past an identity bound (an import may hold one): no Delete is recorded, so the envelope stays within its bound,
// and a server that received the status under such an id keeps it (VIS-3).
function deletedStatus(db: Db, current: OwnStatus): DeletedStatus | null {
  const identity = deletedIdentity(db, current);
  if (identity === null) {
    return null;
  }
  const named = db
    .all<{ uri: string }>(
      `SELECT ${actorUriSql("a.uri")} AS uri FROM status_mentions m INDEXED BY status_mentions_shown
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = m.account_id
			WHERE m.status_id = ?1 AND m.silent = 0 ORDER BY m.account_id LIMIT ${MAX_DELETE_NAMED}`,
      current.id,
    )
    .map((m) => m.uri)
    .filter((uri) => usableIdentity(uri, ACTOR_URI_LIMIT));
  return { ...identity, named };
}

function usableIdentity(value: string, limit: number): boolean {
  return value !== "" && withinIdentityBound(value, limit);
}

function deletedIdentity(db: Db, current: OwnStatus): Omit<DeletedStatus, "named"> | null {
  const row = db.first<{ uri: string; actor_uri: string; poll: number }>(
    `SELECT ${statusUriSql("s.uri")} AS uri, ${actorUriSql("a.uri")} AS actor_uri,
			EXISTS (SELECT 1 FROM polls p WHERE p.status_id = s.id) AS poll
		FROM ${STATUS_AUTHOR} WHERE s.id = ?`,
    current.id,
  );
  if (
    row === undefined ||
    !usableIdentity(row.uri, STATUS_URI_LIMIT) ||
    !usableIdentity(row.actor_uri, ACTOR_URI_LIMIT)
  ) {
    return null;
  }
  return {
    id: current.id,
    uri: row.uri,
    actorUri: row.actor_uri,
    visibility: current.visibility,
    poll: row.poll === 1,
  };
}

export function viewable(db: Db, viewerId: string | null, id: string) {
  const resolved = resolveStatusId(db, id);
  return resolved === null ? null : viewableStatusId(db, viewerId, resolved);
}

export const getStatus = optionalUserReadOperation<{ id: string; present: PresentInput }, Viewed<Status>>(
  (db, { id, present }, viewer) => {
    const resolved = viewable(db, viewer.accountId, id);
    return viewed(resolved === null ? null : presentStatus(db, resolved, { ...present, viewer, proper: true }));
  },
);

// Api::V1::StatusesController#check_statuses_limit, DEFAULT_STATUSES_LIMIT.
export const MAX_STATUSES_BY_ID = 20;

// StatusesController#index, Status.permitted_statuses_from_ids (R8), within STATUS_ANSWER_BYTES (RES-3).
export const getStatuses = optionalUserReadOperation<{ ids: readonly string[]; present: PresentInput }, Status[]>(
  (db, { ids, present }, viewer) => {
    const resolved = [...new Set(ids.slice(0, MAX_STATUSES_BY_ID).flatMap((id) => resolveStatusId(db, id) ?? []))];
    if (resolved.length === 0) {
      return [];
    }
    const order = new Map(resolved.map((id, i) => [id, i]));
    const rows = statusReads(viewer, { viewer: "?1", now: "?3" }).select(
      db,
      "listable",
      { from: "json_each(?2) c CROSS JOIN", join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.value` },
      viewer.accountId,
      JSON.stringify(resolved),
      viewer.now,
    );
    const visible = rows.map((row) => row.id).toSorted((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const options = { ...present, viewer, proper: true as const };
    return presentStatusesWithin(db, presentation(db, visible, options), visible, STATUS_ARRAY_ANSWER_BYTES, true)
      .items;
  },
);

// traversal bounds the reply-tree rows read before the list rule applies, not only the rows returned.
const CONTEXT_LIMITS = {
  anonymous: { ancestors: 40, descendants: 60, depth: 20, traversal: 240 },
  user: { ancestors: 4096, descendants: 4096, depth: 4096, traversal: 8192 },
};

type Context = { ancestors: Status[]; descendants: Status[] };

// Mastodon's add_async_refresh_header. refreshDue is advisory: the start decides again.
export type ContextRead = Context & { refresh: Refresh | null; refreshDue: boolean };

const CONTEXT_FRAME_BYTES = jsonBytes({ ancestors: [], descendants: [] } satisfies Context);

// RES-3: no paging, as Mastodon's context has none. Each member is sought by id from the traversal (RES-7).
export const statusContext = optionalUserReadOperation<{ id: string; present: PresentInput }, Viewed<ContextRead>>(
  (db, { id, present }, viewer) => {
    const { accountId: viewerId, now } = viewer;
    const resolved = viewable(db, viewerId, id);
    if (resolved === null) {
      return { status: "not_found" };
    }
    const limits = viewerId === null ? CONTEXT_LIMITS.anonymous : CONTEXT_LIMITS.user;
    const read = statusReads(viewer, { viewer: "?1", now: "?4" });
    const up = contextAncestors(db, viewer, resolved);
    const tree = descendantTree(db, resolved, limits.depth, limits.traversal);
    const descendants = read.select(
      db,
      "listable",
      {
        from: "json_each(?2) j CROSS JOIN",
        join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = j.value`,
        tail: "ORDER BY j.key LIMIT ?3",
      },
      viewerId,
      JSON.stringify(tree),
      limits.descendants,
      now,
    );
    const down = descendants.map((row) => row.id);
    const shared = presentation(db, [...up, ...down], { ...present, viewer });
    const budget = STATUS_ANSWER_BYTES - CONTEXT_FRAME_BYTES;
    const near = presentStatusesWithin(db, shared, up.toReversed(), Math.floor(budget / 2), true);
    const after = presentStatusesWithin(db, shared, down, budget - near.bytes, near.items.length === 0);
    const at = Date.parse(now);
    return {
      status: "ok",
      value: {
        ancestors: near.items.toReversed(),
        descendants: after.items,
        refresh: runningRefresh(db, resolved, at),
        refreshDue: viewerId !== null && refreshDue(db, resolved, at),
      },
    };
  },
);

// Mastodon's StatusFilter.
export function contextAncestors(db: Db, viewer: ViewerContext, id: VisibleStatusId) {
  const limit = viewer.accountId === null ? CONTEXT_LIMITS.anonymous.ancestors : CONTEXT_LIMITS.user.ancestors;
  return statusReads(viewer, { viewer: "?1", now: "?4" })
    .select(
      db,
      "listable",
      {
        with: `WITH RECURSIVE up (id, depth) AS (
					SELECT in_reply_to_id, 1 FROM statuses WHERE id = ?2 AND in_reply_to_id IS NOT NULL
					UNION ALL
					SELECT s.in_reply_to_id, up.depth + 1 FROM up CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = up.id
					WHERE s.in_reply_to_id IS NOT NULL AND up.depth < ?3
				)`,
        from: "up CROSS JOIN",
        join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = up.id`,
        tail: "ORDER BY up.depth DESC",
      },
      viewer.accountId,
      id,
      limit,
      viewer.now,
    )
    .map((row) => row.id);
}

// Level by level with a LIMIT of the remaining budget: a recursive CTE would queue every child before its LIMIT
// applies. A cycle in remote data is cut at the first repeat.
function descendantTree(db: Db, rootId: string, maxDepth: number, budget: number): string[] {
  const children = new Map<string, string[]>();
  const seen = new Set([rootId]);
  let frontier = [rootId];
  let remaining = budget;
  for (let depth = 0; depth < maxDepth && frontier.length > 0 && remaining > 0; depth++) {
    const rows = db.all<{ id: string; parent: string }>(
      `SELECT s.id, s.in_reply_to_id AS parent FROM json_each(?1) f CROSS JOIN statuses s
			WHERE s.in_reply_to_id = f.value LIMIT ?2`,
      JSON.stringify(frontier),
      remaining,
    );
    remaining -= rows.length;
    frontier = [];
    for (const row of rows) {
      if (seen.has(row.id)) {
        continue;
      }
      seen.add(row.id);
      frontier.push(row.id);
      const siblings = children.get(row.parent);
      if (siblings === undefined) {
        children.set(row.parent, [row.id]);
      } else {
        siblings.push(row.id);
      }
    }
  }
  const ordered: string[] = [];
  const visit = (id: string): void => {
    for (const child of (children.get(id) ?? []).toSorted()) {
      ordered.push(child);
      visit(child);
    }
  };
  visit(rootId);
  return ordered;
}

export type StatusEdit = {
  content: string;
  spoiler_text: string;
  sensitive: boolean;
  created_at: string;
  account: Account;
  poll: { options: { title: string }[] } | null;
  media_attachments: MediaAttachment[];
  emojis: CustomEmoji[];
};

// REST::StatusEditSerializer.
function editPollOf(options: string | null): StatusEdit["poll"] {
  return options === null ? null : { options: (JSON.parse(options) as string[]).map((title) => ({ title })) };
}

// A converted history is as long as it was carried, past MAX_STATUS_EDITS, so the walk reads EDIT_ID_CHUNK ids at a
// time.
export type EditVersion = Omit<StatusEdit, "account">;

const EDIT_ID_CHUNK = 16;

const EDIT_COUNT_SQL = "SELECT COUNT(*) AS n FROM status_edits INDEXED BY status_edits_status WHERE status_id = ?1";
// Ordered by the column e.id, not the text alias, which would sort '999' after '9989'.
const NEWEST_EDIT_IDS_SQL = `SELECT CAST(e.id AS TEXT) AS id FROM status_edits e INDEXED BY status_edits_status
	WHERE e.status_id = ?1 ORDER BY e.id DESC LIMIT ?2`;
const OLDER_EDIT_IDS_SQL = `SELECT CAST(e.id AS TEXT) AS id FROM status_edits e INDEXED BY status_edits_status
	WHERE e.status_id = ?1 AND e.id < CAST(?3 AS INTEGER) ORDER BY e.id DESC LIMIT ?2`;

const AUTHOR_MEDIA_REJECTED_SQL = `SELECT ${presentedMediaRejectedSql("au")} AS rejected
	FROM statuses s INDEXED BY ${STATUSES_ID_INDEX} CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX}
		ON au.id = s.account_id
	WHERE s.id = ?1`;

export function editVersions(
  db: Db,
  statusId: string,
  origin: string | null,
  page: string | null = null,
): { count: number; newestFirst: Iterable<EditVersion | undefined> } {
  const count = db.first<{ n: number }>(EDIT_COUNT_SQL, statusId)?.n ?? 0;
  const authorRejected =
    count > 0 && db.first<{ rejected: number }>(AUTHOR_MEDIA_REJECTED_SQL, statusId)?.rejected === 1;
  function* ids(): Generator<string> {
    let last: string | null = null;
    for (;;) {
      const chunk: { id: string }[] =
        last === null
          ? db.all<{ id: string }>(NEWEST_EDIT_IDS_SQL, statusId, EDIT_ID_CHUNK)
          : db.all<{ id: string }>(OLDER_EDIT_IDS_SQL, statusId, EDIT_ID_CHUNK, last);
      for (const { id } of chunk) {
        yield id;
      }
      if (chunk.length < EDIT_ID_CHUNK) {
        return;
      }
      last = chunk.at(-1)!.id;
    }
  }
  function* newestFirst(): Generator<EditVersion | undefined> {
    for (const editId of ids()) {
      const edit = db.first<{
        content: string;
        spoiler_text: string;
        sensitive: number;
        media_json: string;
        poll_options: string | null;
        created_at: string;
        emojis: string | null;
        owners: string;
      }>(
        `WITH x AS MATERIALIZED (SELECT content, ${spoilerReadSql("spoiler_text")} AS spoiler_text, sensitive,
					${editMediaSql("media_json")} AS media_json, poll_options, created_at, emojis
				FROM status_edits WHERE id = CAST(?1 AS INTEGER))
				SELECT x.content, x.spoiler_text, x.sensitive, x.media_json, x.poll_options, x.created_at, x.emojis,
					(SELECT json_group_array(json_array(m.id, ${ownerMediaRejectedSql("m")}))
						FROM json_each(x.media_json) e
						CROSS JOIN media_attachments m INDEXED BY ${MEDIA_ID_INDEX} ON m.id = e.value ->> '$.id'
						WHERE m.status_id = ?2) AS owners
				FROM x`,
        editId,
        statusId,
      );
      yield edit === undefined
        ? undefined
        : {
            content: presentedContent(edit.content),
            spoiler_text: presentedSpoiler(edit.spoiler_text),
            sensitive: edit.sensitive === 1,
            created_at: edit.created_at,
            poll: editPollOf(edit.poll_options),
            media_attachments: snapshotMedia(
              edit.media_json,
              origin,
              {
                authorRejected,
                owners: new Map(JSON.parse(edit.owners) as [string, number | null][]),
              },
              page,
            ),
            emojis: authorRejected ? [] : presentEmojis(edit.emojis, STATUS_EMOJIS_BYTES),
          };
    }
  }
  return { count, newestFirst: newestFirst() };
}

// RES-3.
export const statusHistory = optionalUserReadOperation<{ id: string; present: PresentInput }, Viewed<StatusEdit[]>>(
  (db, { id, present }, viewer) => {
    const { accountId: viewerId } = viewer;
    const resolved = viewable(db, viewerId, id);
    const status = resolved === null ? null : presentStatus(db, resolved, { ...present, viewer });
    if (resolved === null || status === null) {
      return { status: "not_found" };
    }
    const versions = editVersions(db, resolved, present.origin);
    if (versions.count === 0) {
      return {
        status: "ok",
        value: [
          {
            content: status.content ?? "",
            spoiler_text: status.spoiler_text,
            sensitive: status.sensitive,
            created_at: status.created_at,
            account: status.account,
            poll: status.poll === null ? null : { options: status.poll.options.map(({ title }) => ({ title })) },
            media_attachments: status.media_attachments,
            emojis: status.emojis,
          },
        ],
      };
    }
    const { account } = status;
    function* withAccount(): Generator<StatusEdit | undefined> {
      for (const version of versions.newestFirst) {
        yield version === undefined
          ? undefined
          : {
              content: version.content,
              spoiler_text: version.spoiler_text,
              sensitive: version.sensitive,
              created_at: version.created_at,
              account,
              poll: version.poll,
              media_attachments: version.media_attachments,
              emojis: version.emojis,
            };
      }
    }
    return { status: "ok", value: admit(withAccount(), ARRAY_ANSWER_BYTES, true).items.toReversed() };
  },
);

export type StatusSource = { id: string; text: string; spoiler_text: string };

// Mastodon authorizes /source with StatusPolicy#update?.
export const statusSource = userReadOperation<{ id: string }, Viewed<StatusSource>>((db, { id }, { accountId }) => {
  const resolved = resolveStatusId(db, id);
  const row =
    resolved === null
      ? undefined
      : db.first<{ id: string; source_text: string | null; content: string; spoiler_text: string }>(
          `SELECT id, source_text, content, ${spoilerReadSql("spoiler_text")} AS spoiler_text
					FROM statuses WHERE id = ? AND account_id = ? AND reblog_of_id IS NULL AND withdrawn = 0`,
          resolved,
          accountId,
        );
  if (row === undefined) {
    return { status: "not_found" };
  }
  return {
    status: "ok",
    value: {
      id: row.id,
      text: presentedContent(row.source_text ?? row.content),
      spoiler_text: presentedSpoiler(row.spoiler_text),
    },
  };
});

type Target = { id: string; uri: string; account_id: string; visibility: Visibility; author_uri: string };

function actionTarget(db: Db, viewerId: string, id: string): Target | null {
  const resolved = viewable(db, viewerId, id);
  if (resolved === null) {
    return null;
  }
  const row = db.first<Target>(
    `SELECT o.id, o.uri, o.account_id, o.visibility, a.uri AS author_uri
		FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN statuses o INDEXED BY ${STATUSES_ID_INDEX} ON o.id = IFNULL(s.reblog_of_id, s.id)
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = o.account_id
		WHERE s.id = ?`,
    resolved,
  );
  return row ?? null;
}

// A withdrawn boost stands for nothing, as Mastodon's discarded reblog: an unboost retried by its id cannot reach a
// newer boost of the same original (ID-7).
function originalId(db: Db, id: string): string | null {
  const resolved = resolveStatusId(db, id);
  if (resolved === null) {
    return null;
  }
  return (
    db.first<{ id: string }>(
      `SELECT IFNULL(reblog_of_id, id) AS id FROM statuses INDEXED BY ${STATUSES_ID_INDEX}
			WHERE id = ? AND (reblog_of_id IS NULL OR withdrawn = 0)`,
      resolved,
    )?.id ?? null
  );
}

const KEPT_BOOST_SQL = `SELECT id FROM statuses INDEXED BY statuses_account_reblogs_kept
	WHERE account_id = ?1 AND reblog_of_id = ?2 AND reblog_of_id IS NOT NULL AND withdrawn = 0`;

function keptBoost(db: Db, accountId: string, originalId: string): string | null {
  return db.first<{ id: string }>(KEPT_BOOST_SQL, accountId, originalId)?.id ?? null;
}

// As Mastodon's unreblog finds no discarded status, so no unboost records a second Undo of a boost (ID-7).
function unboostableId(db: Db, id: string): string | null {
  const original = originalId(db, id);
  if (original === null) {
    return null;
  }
  return (
    db.first<{ id: string }>(
      `SELECT o.id FROM statuses o INDEXED BY ${STATUSES_ID_INDEX}
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = o.account_id
			WHERE o.id = ? AND NOT ${removalBegunSql("o", "a")}`,
      original,
    )?.id ?? null
  );
}

function blocksAuthor(db: Db, viewerId: string, authorId: string): boolean {
  return db.first(`SELECT 1 AS yes WHERE ${blocksSql("?1", "?2")}`, viewerId, authorId) !== undefined;
}

function viewerUri(db: Db, accountId: string): string {
  return localAuthor(db, accountId).uri;
}

export function presented(db: Db, id: string, viewer: UserContext, present: PresentInput): Viewed<Status> {
  const visible = viewableStatusId(db, viewer.accountId, id);
  return viewed(visible === null ? null : presentStatus(db, visible, { ...present, viewer }));
}

type ActionInput = { id: string; now: number; present: PresentInput };

// StatusPolicy#favourite?.
export const favourite = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const target = actionTarget(db, accountId, input.id);
  if (target === null) {
    return { status: "not_found" };
  }
  if (blocksAuthor(db, accountId, target.account_id)) {
    return { status: "forbidden" };
  }
  const inserted = db.all<{ id: string }>(
    `INSERT INTO favourites (account_id, status_id, created_at) VALUES (?, ?, ?)
		ON CONFLICT DO NOTHING RETURNING CAST(id AS TEXT) AS id`,
    accountId,
    target.id,
    iso(input.now),
  )[0];
  if (inserted !== undefined) {
    const actorUri = viewerUri(db, accountId);
    const likeUri = `${actorUri}#likes/${inserted.id}`;
    // docs/dump-format.md.
    db.run("UPDATE favourites SET uri = ? WHERE id = CAST(? AS INTEGER)", likeUri, inserted.id);
    recountStatus(db, target.id);
    notify(db, {
      recipientId: target.account_id,
      type: "favourite",
      fromId: accountId,
      statusId: target.id,
      now: input.now,
    });
    recordOutbound(
      db,
      accountId,
      likeActivity({ likeUri, actorUri, objectUri: target.uri, authorId: target.account_id }),
      input.now,
    );
  }
  return presented(db, target.id, viewer, input.present);
});

export const unfavourite = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const id = originalId(db, input.id);
  if (id === null) {
    return { status: "not_found" };
  }
  const removed = db.all<{ uri: string | null; author_id: string; author_uri: string; object_uri: string }>(
    `DELETE FROM favourites WHERE account_id = ?1 AND status_id = ?2
		RETURNING uri, (SELECT account_id FROM statuses WHERE id = ?2) AS author_id,
			(SELECT a.uri FROM ${STATUS_AUTHOR}
				WHERE s.id = ?2) AS author_uri,
			(SELECT uri FROM statuses WHERE id = ?2) AS object_uri`,
    accountId,
    id,
  )[0];
  if (removed !== undefined) {
    recountStatus(db, id);
    db.run(
      `DELETE FROM notifications INDEXED BY notifications_natural
			WHERE account_id = ?1 AND type = 'favourite' AND from_account_id = ?2 AND IFNULL(status_id, '') = ?3`,
      removed.author_id,
      accountId,
      id,
    );
    if (removed.uri !== null) {
      recordOutbound(
        db,
        accountId,
        undoLikeActivity({
          likeUri: removed.uri,
          actorUri: viewerUri(db, accountId),
          objectUri: removed.object_uri,
          authorId: removed.author_id,
        }),
        input.now,
      );
    }
  }
  return presented(db, id, viewer, input.present);
});

export const bookmark = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const target = actionTarget(db, accountId, input.id);
  if (target === null) {
    return { status: "not_found" };
  }
  db.run(
    "INSERT INTO bookmarks (account_id, status_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    accountId,
    target.id,
    iso(input.now),
  );
  return presented(db, target.id, viewer, input.present);
});

export const unbookmark = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const id = originalId(db, input.id);
  if (id === null) {
    return { status: "not_found" };
  }
  db.run("DELETE FROM bookmarks WHERE account_id = ? AND status_id = ?", accountId, id);
  return presented(db, id, viewer, input.present);
});

export type ReblogInput = ActionInput & { visibility?: ApiVisibility | undefined; objectId: string };

// StatusPolicy#reblog?.
export const reblog = userWriteOperation<ReblogInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const target = actionTarget(db, accountId, input.id);
  if (target === null) {
    return { status: "not_found" };
  }
  if (
    requiresMention(target.visibility) ||
    (target.visibility === "private" && target.account_id !== accountId) ||
    blocksAuthor(db, accountId, target.account_id)
  ) {
    return { status: "forbidden" };
  }
  const options = { ...input.present, viewer, proper: true as const };
  const existing = keptBoost(db, accountId, target.id);
  if (existing !== null) {
    return viewed(presentOwn(db, accountId, existing, options));
  }
  const author = localAuthor(db, accountId);
  const requested = input.visibility ?? author.default_visibility;
  const visibility: Visibility =
    target.visibility === "private" ? "private" : requested === "direct" ? "private" : requested;
  const id = allocateLocalId(db, input.now);
  const uri = `${new URL(author.uri).origin}/ap/o/${input.objectId}`;
  const publishedAt = iso(input.now);
  db.run(
    `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at, created_at)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    id,
    uri,
    accountId,
    target.id,
    visibility,
    publishedAt,
  );
  countStatus(db, visibility, input.now);
  recountStatuses(db, accountId);
  recountStatus(db, target.id);
  notify(db, {
    recipientId: target.account_id,
    type: "reblog",
    fromId: accountId,
    statusId: target.id,
    now: input.now,
  });
  recordOutbound(
    db,
    accountId,
    announceActivity(announceOf(db, accountId, author.uri, uri, visibility, publishedAt, target, "content")),
    input.now,
  );
  return viewed(presentOwn(db, accountId, id, options));
});

function announceOf(
  db: Db,
  boosterId: string,
  actorUri: string,
  uri: string,
  visibility: Visibility,
  publishedAt: string,
  target: Target,
  kind: "content" | "retraction",
): AnnounceInput {
  return boostAnnounce(
    db,
    boosterId,
    { announceUri: uri, actorUri, visibility, publishedAt, objectUri: target.uri },
    { id: target.account_id, uri: target.author_uri },
    kind,
  );
}

// Records only the intent; the purge then stages its targets before it deletes the receipts.
export function withdrawLocalBoost(db: Db, boostId: string, now: number, maxRows: number): boolean {
  const boost = db.first<{
    account_id: string;
    uri: string;
    visibility: Visibility;
    published_at: string;
    original: string;
  }>(
    `SELECT r.account_id, r.uri, r.visibility, ${statusPublishedSql("r")} AS published_at, r.reblog_of_id AS original
		FROM statuses r
		JOIN local_accounts l ON l.account_id = r.account_id WHERE r.id = ? AND r.reblog_of_id IS NOT NULL`,
    boostId,
  );
  const target =
    boost === undefined
      ? undefined
      : db.first<Target>(
          `SELECT o.id, o.uri, o.account_id, o.visibility, a.uri AS author_uri
					FROM statuses o JOIN accounts a ON a.id = o.account_id WHERE o.id = ?`,
          boost.original,
        );
  if (boost === undefined || target === undefined) {
    return true;
  }
  const announce = announceOf(
    db,
    boost.account_id,
    viewerUri(db, boost.account_id),
    boost.uri,
    boost.visibility,
    boost.published_at,
    target,
    "retraction",
  );
  return beginRetraction(db, boost.account_id, undoAnnounceActivity(announce), now, maxRows) !== null;
}

const REBLOG_NOTIFICATION_SQL = `SELECT CAST(id AS TEXT) AS id FROM notifications INDEXED BY notifications_natural
	WHERE account_id = ?1 AND type = 'reblog' AND from_account_id = ?2 AND IFNULL(status_id, '') = ?3
		AND IFNULL(report_id, 0) = 0 AND IFNULL(account_warning_id, 0) = 0`;

// ReblogsController#destroy and RemoveStatusService. RES-6: test/unboost.test.ts BOOST_REQUEST_ROWS pins the rows.
function removeReblog(db: Db, accountId: string, reblogId: string, originalId: string, now: number): void {
  const row = db.first<{ uri: string; visibility: Visibility; published_at: string }>(
    `SELECT uri, visibility, ${statusPublishedSql("statuses")} AS published_at FROM statuses INDEXED BY ${STATUSES_ID_INDEX}
		WHERE id = ? AND withdrawn = 0`,
    reblogId,
  );
  const target = db.first<Target>(
    `SELECT o.id, o.uri, o.account_id, o.visibility, a.uri AS author_uri
		FROM statuses o INDEXED BY ${STATUSES_ID_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
			ON a.id = o.account_id
		WHERE o.id = ?`,
    originalId,
  );
  if (row === undefined || target === undefined) {
    throw new Error("a kept boost was not found by its own unboost");
  }
  const actorUri = viewerUri(db, accountId);
  supersedeEarlier(db, accountId, row.uri, DELETE_SUPERSEDES);
  beginRetraction(
    db,
    accountId,
    undoAnnounceActivity(
      announceOf(db, accountId, actorUri, row.uri, row.visibility, row.published_at, target, "retraction"),
    ),
    now,
    1,
    "bounded",
  );
  const hidden = db.run(
    `UPDATE statuses SET withdrawn = 1, visibility = 'direct'
		WHERE id = ? AND account_id = ? AND reblog_of_id IS NOT NULL AND withdrawn = 0`,
    reblogId,
    accountId,
  );
  if (hidden === 0) {
    throw new Error("a boost withdrawn was found by its own unboost");
  }
  if (!requiresMention(row.visibility)) {
    db.run("UPDATE accounts SET statuses_count = max(statuses_count - 1, 0) WHERE id = ?", accountId);
  }
  // As Mastodon's decrement_count! (status.rb:324-341).
  db.run(
    `UPDATE statuses SET reblogs_count = max(reblogs_count - 1, 0),
			untrusted_reblogs_count = max(untrusted_reblogs_count - 1, 0)
		WHERE id = ?`,
    originalId,
  );
  const notification = db.first<{ id: string }>(REBLOG_NOTIFICATION_SQL, target.account_id, accountId, originalId);
  if (notification !== undefined) {
    db.run("DELETE FROM push_deliveries WHERE notification_id = CAST(? AS INTEGER)", notification.id);
    db.run("DELETE FROM notifications WHERE id = CAST(? AS INTEGER)", notification.id);
  }
  db.run(
    "INSERT INTO inbound_jobs (kind, key, actor_uri, bound, created_at) VALUES ('delete', ?, ?, ?, ?)",
    reblogId,
    actorUri,
    iso(now),
    now,
  );
}

// Answered as Mastodon's attributes_map answers: reblogged false, the count one lower.
export const unreblog = userWriteOperation<ActionInput, Deleted>((db, input, { accountId }, viewer) => {
  const id = unboostableId(db, input.id);
  if (id === null) {
    return { status: "not_found" };
  }
  const own = keptBoost(db, accountId, id);
  if (own !== null) {
    // R32: captured before it changes.
    streamDelete(db, own, input.now);
    removeReblog(db, accountId, own, id, input.now);
  }
  const answer = presented(db, id, viewer, input.present);
  return answer.status === "ok" ? { ...answer, jobsPending: own !== null } : answer;
});

export type InteractorsInput = {
  id: string;
  kind: "favourited_by" | "reblogged_by";
  page: PageQuery;
  present: PresentInput;
};

// Only kept public and unlisted boosts are listed (RebloggedByAccountsController); reblogs_count still counts every
// boost, as Mastodon's does.
export const interactors = optionalUserReadOperation<InteractorsInput, Viewed<Page<Account>>>(
  (db, { id, kind, page, present }, viewer) => {
    const resolved = viewable(db, viewer.accountId, id);
    const target = resolved === null ? null : originalId(db, resolved);
    if (target === null) {
      return { status: "not_found" };
    }
    return { status: "ok", value: interactorsWithin(db, { id: target, kind, page, present }, viewer).page };
  },
);

export type InteractorList = { page: Page<Account>; more: boolean };

// R12. A withdrawn boost is gone for everyone (R2, VIS-6) and never becomes a cursor (docs/visibility.md
// "Read bounds").
export function interactorsWithin(
  db: Db,
  { id, kind, page, present }: InteractorsInput,
  { accountId: viewerId, now }: ViewerContext,
  admission?: AccountAdmission,
): InteractorList {
  const ascending = page.minId !== undefined;
  const order = ascending ? "ASC" : "DESC";
  const lower = page.minId ?? page.sinceId ?? null;
  const size = readWindow(page.limit);
  const window =
    kind === "favourited_by"
      ? singleWindow(
          db,
          `SELECT CAST(f.id AS TEXT) AS id FROM favourites f WHERE f.status_id = ?1 AND ${edgeRangeSql("f.id", "?2", "?3")}
						AND NOT ${blocksSql("f.account_id", "?5")}
					ORDER BY f.id ${order} LIMIT ?4`,
          size,
          id,
          page.maxId ?? null,
          lower,
          size,
          viewerId,
        )
      : singleWindow(
          db,
          `SELECT r.id FROM statuses r INDEXED BY statuses_reblogged_by
					WHERE r.reblog_of_id = ?1 AND r.visibility IN ${DISTRIBUTABLE_SQL} AND r.withdrawn = 0
						AND r.id < ?2 AND r.id > ?3 AND NOT ${blocksSql("r.account_id", "?5")}
					ORDER BY r.id ${order} LIMIT ?4`,
          size,
          id,
          statusCursor(page.maxId) ?? ":",
          statusCursor(lower ?? undefined) ?? "",
          size,
          viewerId,
        );
  const author =
    kind === "favourited_by"
      ? `(SELECT e.account_id FROM favourites e WHERE e.id = CAST(json_extract(c.value, '$.id') AS INTEGER))`
      : `(SELECT e.account_id FROM statuses e INDEXED BY ${STATUSES_ID_INDEX}
				WHERE e.id = json_extract(c.value, '$.id'))`;
  const rows =
    window.candidates.length === 0
      ? []
      : db.all<{ cursor: string; id: string }>(
          `SELECT json_extract(c.value, '$.id') AS cursor, a.id
					FROM json_each(?3) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = ${author}
					WHERE ${listedForSql("a.id", "?1", "?2")}`,
          viewerId,
          now,
          windowJson(window),
        );
  const shown = windowPage(window, rows, (row) => row.cursor, page.limit, ascending);
  const presented = accountPage(db, shown, ascending, (row) => row.cursor, presentFor(present, viewerId), admission);
  return { page: presented, more: shown.more || presented.cut === true };
}

export type StatusQuotesInput = { id: string; page: PageQuery; present: PresentInput };

// `candidates`: the API offers its next page when the window was full, whatever the rule left of it.
export type QuotesPage = Page<Status> & { candidates: number; more: boolean };

// Api::V1::Statuses::QuotesController#index (R35): app tokens read as anonymous, as Mastodon requires no user.
export const statusQuotes = optionalUserReadOperation<StatusQuotesInput, Viewed<QuotesPage>>(
  (db, { id, page, present }, viewer) => {
    const { accountId } = viewer;
    const resolved = viewable(db, accountId, id);
    const quoted =
      resolved === null
        ? undefined
        : db.first<{ account_id: string }>("SELECT account_id FROM statuses WHERE id = ?", resolved);
    if (resolved === null || quoted === undefined) {
      return { status: "not_found" };
    }
    const own = accountId !== null && quoted.account_id === accountId;
    return { status: "ok", value: statusQuotesWithin(db, { id: resolved, page, present }, viewer, own) };
  },
);

// Paged by the quoting status's id, not Mastodon's quote id. R8, or R2 for the quoted author (Mastodon skips
// StatusFilter for them). Stricter than Mastodon's QuotesController: a quoting status hidden from the viewer is never
// a candidate, so never a cursor.
export function statusQuotesWithin(
  db: Db,
  { id, page, present }: StatusQuotesInput,
  viewer: ViewerContext,
  own: boolean,
  admission: (entries: Iterable<Status | undefined>) => Admitted<Status> = (entries) =>
    admit(entries, STATUS_ARRAY_ANSWER_BYTES, true),
): QuotesPage {
  const { accountId } = viewer;
  const ascending = page.minId !== undefined;
  const read = acceptedQuoteWindow(
    db,
    id,
    { max: statusCursor(page.maxId), min: statusCursor(page.minId ?? page.sinceId), ascending },
    page.limit + 1,
    ...(own ? [] : [accountId]),
  );
  const window = read.slice(0, page.limit);
  if (ascending) {
    window.reverse();
  }
  const select = { where: "s.id IN (SELECT value FROM json_each(?2))", tail: "ORDER BY s.id DESC" };
  const rows = own
    ? statusReads(viewer, { viewer: "?1" }).select(db, "visible", select, accountId, JSON.stringify(window))
    : statusReads(viewer, { viewer: "?1", now: "?3" }).select(
        db,
        "listable",
        select,
        accountId,
        JSON.stringify(window),
        viewer.now,
      );
  const shared = presentation(
    db,
    rows.map((row) => row.id),
    { ...present, viewer },
  );
  const shown = admittedPage(
    { rows, newest: window[0] ?? null, oldest: window.at(-1) ?? null },
    ascending,
    (row) => row.id,
    (traversal) =>
      admission(
        statusStream(
          db,
          shared,
          traversal.map((row) => row.id),
        ),
      ),
  );
  return {
    ...shown,
    candidates: shown.cut === true ? page.limit : window.length,
    more: read.length > page.limit || shown.cut === true,
  };
}

// Api::V1::Statuses::QuotesController#revoke, RevokeQuoteService (VIS-28).

export type RevokeTarget = { id: string; quotingId: string };

export type RevokePreparation = {
  authorization: string | null;
  sign: { activity: Record<string, unknown>; keyId: string; key: StoredKey } | null;
};

// As QuotesController checks them.
function ownQuote(db: Db, accountId: string, target: RevokeTarget) {
  const visible = viewable(db, accountId, target.id);
  const quote = visible === null ? undefined : revocableQuote(db, visible, target.quotingId);
  if (visible === null || quote === undefined) {
    return { status: "not_found" } as const;
  }
  const author = db.first<{ account_id: string; uri: string }>(
    `SELECT s.account_id, a.uri FROM ${STATUS_AUTHOR} WHERE s.id = ?`,
    visible,
  );
  if (author === undefined || author.account_id !== accountId) {
    return { status: "forbidden" } as const;
  }
  return { status: "ok", quoted: visible, authorUri: author.uri, quote } as const;
}

// Signing once, before recording, keeps the Store free of keys (DATA-1) and gives every destination one body.
export const prepareRevoke = userReadOperation<RevokeTarget, Acted<RevokePreparation>>((db, target, { accountId }) => {
  const own = ownQuote(db, accountId, target);
  if (own.status !== "ok") {
    return own;
  }
  const authorization = own.quote.state === "accepted" ? own.quote.authorizationId : null;
  const key = authorization === null ? null : accountKey(db, accountId);
  return {
    status: "ok",
    value: {
      authorization,
      sign:
        authorization === null || key === null
          ? null
          : {
              activity: stampDeleteActivity(own.authorUri, stampUri(own.authorUri, authorization)),
              keyId: `${own.authorUri}#main-key`,
              key,
            },
    },
  };
});

// For a revoker who may not see the quoting status: only what they were already shown, with every field Android's
// Status.postprocess requires present.
export type RedactedStatus = Omit<Status, "quote_approval" | "quote"> & {
  quote: { state: QuoteState; quoted_status: null };
  quote_approval: null;
};

function redactedStatus(db: Db, quotingId: string, state: QuoteState, present: Present): RedactedStatus | null {
  const row = db.first<{ id: string; uri: string; account_id: string; visibility: Visibility; published_at: string }>(
    `SELECT id, ${statusUriSql("uri")} AS uri, account_id, visibility, ${statusPublishedSql("statuses")} AS published_at
		FROM statuses WHERE id = ?`,
    quotingId,
  );
  const account = row === undefined ? undefined : presentAccountById(db, row.account_id, present);
  if (row === undefined || account === undefined) {
    return null;
  }
  return {
    id: row.id,
    created_at: row.published_at,
    in_reply_to_id: null,
    in_reply_to_account_id: null,
    sensitive: false,
    spoiler_text: "",
    visibility: apiVisibility(row.visibility),
    language: null,
    uri: row.uri,
    url: row.uri,
    replies_count: 0,
    reblogs_count: 0,
    favourites_count: 0,
    quotes_count: 0,
    edited_at: null,
    favourited: false,
    reblogged: false,
    muted: false,
    bookmarked: false,
    filtered: [],
    content: "",
    reblog: null,
    account,
    media_attachments: [],
    mentions: [],
    tags: [],
    emojis: [],
    tagged_collections: [],
    quote: { state, quoted_status: null },
    quote_approval: null,
    card: null,
    poll: null,
  };
}

export type RevokeInput = RevokeTarget & {
  expected: string | null;
  signed: Record<string, unknown> | null;
  now: number;
  present: PresentInput;
};

export type RevokeResult = Acted<Status | RedactedStatus> | { status: "stale" };

// Quote#reject!: of two concurrent revokes one changes the quote and the other answers as a repeat. The Rejects follow
// the Delete in the same lane, so a receiver applying the Delete before an earlier Accept still ends rejected.
export const revokeQuote = userWriteOperation<RevokeInput, RevokeResult>((db, input, { accountId }, viewer) => {
  const own = ownQuote(db, accountId, input);
  if (own.status !== "ok") {
    return own;
  }
  const { quote, quoted, authorUri } = own;
  let state = quote.state;
  const revocable = quote.state === "accepted" || quote.state === "pending";
  if (revocable && quote.authorizationId !== input.expected) {
    return { status: "stale" };
  }
  if (revocable) {
    const stamp = input.expected === null ? null : stampUri(authorUri, input.expected);
    const signed = input.signed;
    if (
      stamp !== null &&
      (signed === null ||
        signed.type !== "Delete" ||
        signed.id !== `${stamp}#delete` ||
        signed.actor !== authorUri ||
        signed.object !== stamp)
    ) {
      return { status: "invalid", error: "The revocation could not be signed" };
    }
    const moved = revokeQuoteRow(db, input.quotingId, quoted, input.expected, input.now);
    if (moved !== null) {
      // RevokeQuoteService#distribute_update (revoke_quote_service.rb:17-21, v4.7.5).
      fanOutQuoteChange(db, input.quotingId, input.now);
      state = moved;
    }
    if (signed !== null) {
      const reach = [statusReach(db, quoted, noteQuote), statusReach(db, input.quotingId, noteQuote)].filter(
        (r) => r !== null,
      );
      recordOutbound(
        db,
        accountId,
        {
          activity: signed,
          audience: { followers: false, accounts: [quote.quotingAuthorId] },
          immutable: true,
          reachOf: reach,
        },
        input.now,
      );
    }
    for (const request of answeredRequests(db, quote.quotingUri, quoted, quote.quotingAuthorUri, input.now)) {
      recordOutbound(
        db,
        accountId,
        revocationRejectActivity(authorUri, { id: request, actorId: quote.quotingAuthorId }),
        input.now,
        { withdraws: true },
      );
    }
  }
  const visible = viewableStatusId(db, accountId, input.quotingId);
  const value =
    visible === null
      ? redactedStatus(db, input.quotingId, state, presentFor(input.present, accountId))
      : presentStatus(db, visible, { ...input.present, viewer });
  return viewed<Status | RedactedStatus>(value);
});

import {
  ACCOUNTS_ID_INDEX,
  ACCOUNTS_URI_INDEX,
  LOCAL_ACCOUNTS_ID_INDEX,
  POLLS_STATUS_INDEX,
  STATUSES_ID_INDEX,
  STATUSES_URI_INDEX,
} from "../db/indexes";
import type { Db } from "../db/sql";
import { normalizeDomain, parseAddress } from "../platform/domain-name";
import { httpUrl, isHttpUrlText, sameOrigin } from "../platform/http-url";
import { iso } from "../platform/iso-time";
import { STATUS_EMOJIS_BYTES, storedMediaMeta, storedTime, withinUntrustedCount } from "../platform/stored-bounds";
import { type Account, accountIdByAddress, presentAccountById, presentFor, type PresentInput } from "./accounts";
import { instanceDomainOf } from "./actors";
import {
  availableSql,
  domainBlocksSql,
  findableBySql,
  interpretAddressing,
  isDistributable,
  QUOTE_POLICY_FLAGS,
  MENTION_STATUS_COLUMNS,
  mentionStatusSql,
  type StatusMention,
  viewableStatusId,
  type Visibility,
} from "./audience";
import { userWriteOperation } from "./auth";
import type { Collection } from "./collection-presenter";
import { markCollectionsChanged } from "./collection-requests";
import { shownCollection, taggedCollections, writeTaggedCollections } from "./collections";
import { emojiSnapshot } from "./custom-emojis";
import { insertWithFreshId, remoteId } from "./ids";
import { enqueueCard, remoteCardLink } from "./link-cards";
import { notify } from "./notifications";
import { type Poll, presentPoll } from "./poll-presenter";
import { isLocalPoll, markPollFetched, receiveVote, remotePollChanges, storeRemotePoll } from "./polls";
import { linkQuotes, promoteQuote, QUOTE_HOPS, quoteArrival, quoteDue, recordQuote, refreshQuote } from "./quotes";
import { withinRealTimeWindow } from "./real-time-window";
import {
  type DocumentRevision,
  type Doorbell,
  remoteAccount,
  type RemoteActorInput,
  type RemoteRow,
  subpolicyReader,
  upsertRemoteActor,
  webfingerUrl,
  withDoorbell,
} from "./remote-actors";
import {
  applyFeaturedCollection,
  type FeaturedCollectionInput,
  ownCollectionByUri,
} from "./remote-featured-collections";
import { dropAttachmentFiles, noteStatusEmoji, syncAttachmentFiles } from "./remote-media";
import {
  type RemoteQuotePolicyInput,
  type RemoteMediaInput,
  type RemoteStatusInput,
  statusByUri,
  followersUri,
  type StoredStatus,
} from "./remote-status-reads";
import { recordCreateWalk } from "./reply-walk-create";
import { isDeleted } from "./retractions";
import { normalizeSearchText } from "./search-text";
import { MAX_STATUS_MEDIA, MAX_STATUS_MENTION_ROWS, MAX_STATUS_TAGS, MAX_TAG_LENGTH } from "./status-bounds";
import { measureFilterText, presentStatus, type Status } from "./status-presenter";
import { MAX_STATUS_EDITS, recordEdit, recountStatus, resolveStatusId, writeTags } from "./statuses";
import { notifyEdited } from "./update-fan-out";

// Remote statuses: Create, Update and the originals of boosts and search results, stored as Mastodon 4.7.5's
// ActivityPub::Activity::Create and ProcessStatusUpdateService store them. The Worker has parsed, sanitized and cut the
// object (HTML-1, HTML-3, RES-2, RES-4); here it is authorized against the stored state (ID-3, ID-6, ID-7) and written.
// Addressing is audience.ts interpretAddressing (VIS-2); unknown mentioned or addressed accounts are not fetched.

// RES-4, as Mastodon caps it where it has a cap (Status::MEDIA_ATTACHMENTS_LIMIT, MAX_DESCRIPTION_HARD_LENGTH_LIMIT);
// the rest are Kopje's.
export { MAX_STATUS_MEDIA, MAX_STATUS_MENTION_ROWS, MAX_STATUS_TAGS, MAX_TAG_LENGTH };
// Public is detected before the cut.
export const MAX_STATUS_MENTION_TAGS = 100;
export const MAX_STATUS_AUDIENCE = 1000;
export const MAX_SPOILER_LENGTH = 10_000;
export const MAX_LINKED_REPLIES = 100;
// Mastodon's OBJECT_AGE_THRESHOLD.
const UPDATE_CREATES_WITHIN_MS = 24 * 60 * 60 * 1000;

export type StoreContext = {
  now: number;
  origin: string;
  deliveredTo: string | null;
  // Mastodon's fetch?: no relation to a local account needed, and notifies only within the real-time window.
  fetched: boolean;
  quoteHops?: number;
  // Never set by a walk, quote verification or a collection sync, so nothing a walk causes starts another.
  readReplies?: { storeNow: number };
};

export type UpdateContext = StoreContext & { storeNow: number };

export type StatusOutcome = { applied: boolean; reason: string; statusId?: string };

type Author = { id: string; uri: string };

// Never in the future: a future time would pin the status to the top of feeds.
function remoteTime(value: string | null, now: number): number {
  const parsed = value === null ? NaN : Date.parse(value);
  return parsed > now || storedTime(parsed) === null ? now : parsed;
}

const VERSION_SKEW_MS = 5 * 60 * 1000;

// Unclamped, so versions compare by their own order whenever they arrive. Infinity when too far ahead: it is ignored
// until the clock catches up, so a far-future version cannot be accepted again and again as the clock moves.
function versionOf(value: string | null, now: number): number {
  const parsed = value === null ? NaN : Date.parse(value);
  return parsed > now + VERSION_SKEW_MS ? Infinity : parsed;
}

// StatusParser#quote_policy (status_parser.rb:179-196). Stored at a first store and on every Update, never from a
// Create of a status already stored, so a replayed Create cannot bring an older policy back. Advisory (FEP-044f): it
// decides only whether a local user may ask (R36).
function remoteQuotePolicy(db: Db, author: Author, policy: RemoteQuotePolicyInput | null | undefined): number {
  if (policy === null || policy === undefined) {
    return 0;
  }
  const read = subpolicyReader(db, author, QUOTE_POLICY_FLAGS);
  return (read(policy.automatic).flags << 16) | read(policy.manual).flags;
}

type Known = { byUri: Map<string, string>; local: Set<string> };

// ID-5, RES-7.
function knownAccounts(db: Db, uris: readonly string[]): Known {
  const rows = db.all<{ id: string; uri: string; local: number }>(
    `SELECT id, uri, domain IS NULL AS local FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX}
		WHERE uri IN (SELECT value FROM json_each(?))`,
    JSON.stringify([...new Set(uris)]),
  );
  return {
    byUri: new Map(rows.map((row) => [row.uri, row.id])),
    local: new Set(rows.filter((row) => row.local === 1).map((row) => row.id)),
  };
}

// RES-7.
export function hasLocalFollowers(db: Db, accountId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM follows f INDEXED BY follows_target CROSS JOIN local_accounts l ON l.account_id = f.account_id
			WHERE f.target_account_id = ? AND f.state = 'accepted' LIMIT 1`,
      accountId,
    ) !== undefined
  );
}

type Parent = { id: string; account_id: string; in_reply_to_uri: string | null; in_reply_to_account_id: string | null };

// A withdrawn parent (its removal under way) is none: the reply keeps only in_reply_to_uri.
function parentOf(db: Db, uri: string | null): Parent | undefined {
  return uri === null
    ? undefined
    : db.first<Parent>(
        `SELECT id, account_id, in_reply_to_uri, in_reply_to_account_id FROM statuses
				WHERE uri = ? AND reblog_of_id IS NULL AND withdrawn = 0`,
        uri,
      );
}

// Local accounts first: they are who the audience rule serves.
function boundedMentions(mentions: readonly StatusMention[], local: ReadonlySet<string>): StatusMention[] {
  const rank = (m: StatusMention) => (local.has(m.accountId) ? 0 : m.silent ? 2 : 1);
  return [...mentions].toSorted((a, b) => rank(a) - rank(b)).slice(0, MAX_STATUS_MENTION_ROWS);
}

// Mastodon's Create#related_to_local_activity?.
function relatedToLocal(
  db: Db,
  author: Author,
  visibility: Visibility,
  addressesLocal: boolean,
  parent: Parent | undefined,
): boolean {
  if (addressesLocal) {
    return true;
  }
  if (visibility === "direct" || visibility === "limited") {
    return false;
  }
  if (hasLocalFollowers(db, author.id)) {
    return true;
  }
  if (visibility === "private" || parent === undefined) {
    return false;
  }
  const parentLocal =
    db.first("SELECT 1 AS x FROM local_accounts WHERE account_id = ?", parent.account_id) !== undefined;
  return parentLocal || hasLocalFollowers(db, parent.account_id);
}

// At most 81 bytes, within MEDIA_META_BYTES.
function mediaMeta({ width, height, duration }: RemoteMediaInput): string | null {
  if (width === null && height === null && duration === null) {
    return null;
  }
  const original = { width: width ?? undefined, height: height ?? undefined, duration: duration ?? undefined };
  return storedMediaMeta(JSON.stringify({ original }));
}

function writeMedia(db: Db, statusId: string, author: Author, media: readonly RemoteMediaInput[], ctx: StoreContext) {
  const current = db.all<{ id: string; url: string }>(
    "SELECT id, url FROM media_attachments WHERE status_id = ? AND file_token IS NULL",
    statusId,
  );
  const kept = new Set<string>();
  media.slice(0, MAX_STATUS_MEDIA).forEach((m, position) => {
    const values = [position, m.type, m.url, m.previewUrl, m.description, mediaMeta(m), m.blurhash] as const;
    // An update without a focalPoint keeps the stored focus, as ProcessStatusUpdateService's `focus = nil` changes
    // nothing (MediaAttachment#focus=).
    const focus = m.focus === null ? [null, null, null] : [m.focus.x, m.focus.y, 1];
    const existing = current.find((row) => row.url === m.url && !kept.has(row.id));
    if (existing !== undefined) {
      kept.add(existing.id);
      db.run(
        `UPDATE media_attachments SET position = ?, type = ?, url = ?, preview_url = ?, description = ?, meta = ?,
					blurhash = ?, focus_x = COALESCE(?, focus_x), focus_y = COALESCE(?, focus_y),
					focus_given = COALESCE(?, focus_given) WHERE id = ?`,
        ...values,
        ...focus,
        existing.id,
      );
      syncAttachmentFiles(db, existing.id, ctx.now);
      return;
    }
    const inserted = insertWithFreshId(
      "media_attachments",
      () => remoteId("", ctx.now),
      (id) => {
        db.run(
          `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, preview_url, description,
						meta, blurhash, focus_x, focus_y, focus_given, processed, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 0), coalesce(?, 0), coalesce(?, 0), 1, ?)`,
          id,
          author.id,
          statusId,
          ...values,
          ...focus,
          iso(ctx.now),
        );
        return id;
      },
    );
    syncAttachmentFiles(db, inserted, ctx.now);
  });
  for (const row of current) {
    if (!kept.has(row.id)) {
      // Its cached files first, so no slot outlives the row.
      dropAttachmentFiles(db, row.id, ctx.now);
      db.run("DELETE FROM media_attachments WHERE id = ? AND file_token IS NULL", row.id);
    }
  }
}

function statusEmojis(input: RemoteStatusInput): string | null {
  const texts = [input.spoilerText, input.text, ...(input.poll?.options ?? [])];
  return emojiSnapshot(input.emojiTags, texts, STATUS_EMOJIS_BYTES);
}

function searchText(input: RemoteStatusInput): string {
  return normalizeSearchText(`${input.spoilerText} ${input.text}`);
}

function otherAtomUri(input: RemoteStatusInput): string | null {
  return input.atomUri === undefined || input.atomUri === input.uri ? null : input.atomUri;
}

// Mastodon's update_counts! and Create#attach_counts (process_status_update_service.rb:393-405): a flag apart from the
// value, never COALESCE, since a NULL given clears the count and one not given keeps it.
const UNTRUSTED_COUNTS_SET = `untrusted_favourites_count = CASE WHEN ? THEN ? ELSE untrusted_favourites_count END,
			untrusted_reblogs_count = CASE WHEN ? THEN ? ELSE untrusted_reblogs_count END`;

function untrustedCounts(input: RemoteStatusInput): [number, number | null, number, number | null] {
  const given = (value: unknown): [number, number | null] => (withinUntrustedCount(value) ? [1, value] : [0, null]);
  return [...given(input.untrustedFavourites), ...given(input.untrustedReblogs)];
}

// ID-7.
function isDeletedUnder(db: Db, authorUri: string, uri: string, atomUri: string | null, now: number): boolean {
  return isDeleted(db, authorUri, uri, now) || (atomUri !== null && isDeleted(db, authorUri, atomUri, now));
}

// Mastodon's Create#create_status, finding a stored status as Create#find_existing_status does (by id, else atomUri),
// so the outcome's statusId may not be the document's own id.
export function storeRemoteStatus(db: Db, author: Author, input: RemoteStatusInput, ctx: StoreContext): StatusOutcome {
  // ID-6, ID-3.
  if (!sameOrigin(input.uri, author.uri)) {
    return { applied: false, reason: "foreign-object" };
  }
  if (input.attributedTo !== null && input.attributedTo !== author.uri) {
    return { applied: false, reason: "not-author" };
  }
  const atomUri = otherAtomUri(input);
  // ID-7, ID-6: under its id or under another id naming it by atomUri.
  if (isDeletedUnder(db, author.uri, input.uri, atomUri, ctx.now)) {
    return { applied: false, reason: "retracted" };
  }
  // R38, VIS-30, as Mastodon's FetchRemoteStatusService refuses a suspended author.
  if (db.first(`SELECT 1 AS x WHERE ${availableSql("?1")}`, author.id) === undefined) {
    return { applied: false, reason: "author-unavailable" };
  }
  // Create#poll_vote?: never stored as a status.
  const votedIn = input.name === null || input.name === undefined ? undefined : parentOf(db, input.inReplyTo);
  if (input.name !== null && input.name !== undefined && votedIn !== undefined && isLocalPoll(db, votedIn.id)) {
    const counted = receiveVote(db, {
      voterId: author.id,
      statusId: votedIn.id,
      name: input.name,
      uri: input.uri,
      now: ctx.now,
    });
    return { applied: counted, reason: counted ? "vote" : "vote-refused" };
  }
  // ID-3, ID-6: an atomUri match only for the author's own (mastodon#39916).
  const byId = statusByUri(db, input.uri);
  const existing = byId ?? (atomUri === null ? undefined : statusByUri(db, atomUri));
  if (existing !== undefined) {
    if (existing.account_id !== author.id) {
      return { applied: false, reason: "not-author" };
    }
    if (byId === undefined) {
      linkMatchedReplies(db, author, input.uri, atomUri);
    }
    promoteQuote(db, existing.id, arrivalOf(db, author, ctx), ctx.now);
    return extendAudience(db, existing, ctx.deliveredTo);
  }
  const to = input.to.slice(0, MAX_STATUS_AUDIENCE);
  const cc = input.cc.slice(0, MAX_STATUS_AUDIENCE);
  const mentionUris = input.mentions.slice(0, MAX_STATUS_MENTION_TAGS);
  const known = knownAccounts(db, [...to, ...cc, ...mentionUris]);
  const deliveredTo = ctx.deliveredTo;
  const { visibility, mentions } = interpretAddressing({
    to,
    cc,
    followersUri: followersUri(db, author.id),
    mentionUris,
    known: known.byUri,
    deliveredTo,
  });
  // Mastodon's accounts_in_audience.
  const addressed = new Set(
    [...to, ...cc].flatMap((uri) => {
      const id = known.byUri.get(uri);
      return id === undefined ? [] : [id];
    }),
  );
  const audience = deliveredTo === null ? addressed : new Set([...addressed, deliveredTo]);
  const parent = parentOf(db, input.inReplyTo);
  const addressesLocal = [...audience].some((id) => known.local.has(id) || id === deliveredTo);
  if (!ctx.fetched && !relatedToLocal(db, author, visibility, addressesLocal, parent)) {
    return { applied: false, reason: "unrelated" };
  }
  // `Status.create!` raises on a sensitive of nil (NOT NULL), so nothing is stored.
  if (input.sensitive === null) {
    return { applied: false, reason: "sensitive-nil" };
  }
  const published = remoteTime(input.published, ctx.now);
  const updated = input.updated === null ? null : remoteTime(input.updated, ctx.now);
  const quotePolicy = remoteQuotePolicy(db, author, input.quotePolicy);
  const declared = versionOf(input.updated ?? input.published, ctx.now);
  const version = Number.isFinite(declared) ? declared : published;
  // Status#carried_over_reply_to_account_id.
  const replyTarget =
    parent === undefined
      ? null
      : parent.account_id === author.id && parent.in_reply_to_uri !== null
        ? parent.in_reply_to_account_id
        : parent.account_id;
  const [, favourites, , reblogs] = untrustedCounts(input);
  // ActivityPub::Activity::Create#conversation_from_uri, else the trigger of migration 0009.
  const id = insertWithFreshId(
    "statuses",
    () => remoteId(iso(published), ctx.now),
    (candidate) => {
      db.run(
        `INSERT INTO statuses (id, uri, url, account_id, in_reply_to_uri, in_reply_to_id, in_reply_to_account_id,
					visibility, spoiler_text, content, sensitive, language, published_at, edited_at, remote_version, raw,
					search_text, created_at, thread, quote_policy, emojis, untrusted_favourites_count, untrusted_reblogs_count)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
					COALESCE((SELECT p.thread FROM statuses p WHERE p.id = ?6), ?), ?, ?, ?, ?)`,
        candidate,
        input.uri,
        input.url,
        author.id,
        input.inReplyTo,
        parent?.id ?? null,
        replyTarget,
        visibility,
        input.spoilerText,
        input.content,
        input.sensitive ? 1 : 0,
        input.language,
        iso(published),
        updated !== null && updated !== published ? iso(updated) : null,
        iso(version),
        input.raw,
        searchText(input),
        iso(ctx.now),
        input.conversation ?? null,
        quotePolicy,
        statusEmojis(input),
        // Create#attach_counts: a count not given is none, as is a NULL given.
        favourites,
        reblogs,
      );
      return candidate;
    },
  );
  const rows = boundedMentions(mentions, known.local);
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		SELECT ?1, json_extract(value, '$.accountId'), json_extract(value, '$.silent'), ${mentionStatusSql("?1")}
		FROM json_each(?2) WHERE true
		ON CONFLICT DO NOTHING`,
    id,
    JSON.stringify(rows.map((m) => ({ accountId: m.accountId, silent: m.silent ? 1 : 0 }))),
  );
  writeTags(db, id, input.tags.slice(0, MAX_STATUS_TAGS));
  // Create#process_tags' FeaturedCollection tags.
  writeTaggedCollections(db, id, taggedCollections(db, input.collectionTags ?? []));
  writeMedia(db, id, author, input.media, ctx);
  noteStatusEmoji(db, id, ctx.now);
  if (input.poll !== null && input.poll !== undefined) {
    storeRemotePoll(db, id, input.poll, true, ctx.now);
  }
  measureFilterText(db, id, iso(ctx.now));
  recountStatus(db, parent?.id ?? null);
  const isReply = input.inReplyTo !== null;
  linkReplies(db, { id, uri: input.uri, accountId: author.id, replyTarget, isReply });
  if (input.quote !== undefined && input.quote !== null) {
    recordQuote(db, { id, uri: input.uri, author }, input.quote, arrivalOf(db, author, ctx), ctx, storeRemoteStatus);
  }
  linkQuotes(db, { id, uri: input.uri }, ctx.now);
  // Create#process_status's LinkCrawlWorker, for every status stored (a fetched one included).
  enqueueCard(db, id, remoteCardLink(db, id, input.cardCandidates, new URL(ctx.origin).host, input.cardLink), ctx.now);
  // create.rb:92 (v4.7.5). A fetch has no delivered_to_account_id (FetchRemoteStatusService), so a fetched status's
  // limited condition counts to and cc alone.
  if (!ctx.fetched || withinRealTimeWindow(db, id)) {
    notifyCreated(db, {
      id,
      author,
      rows,
      local: known.local,
      audience: ctx.fetched ? addressed : audience,
      language: input.language,
      replyTarget,
      isReply,
      now: ctx.now,
    });
  }
  if (ctx.readReplies !== undefined) {
    recordCreateWalk(db, { id, uri: input.uri, visibility }, input.replies, ctx.readReplies.storeNow);
  }
  return { applied: true, reason: "created", statusId: id };
}

function arrivalOf(db: Db, author: Author, ctx: StoreContext) {
  return quoteArrival(db, author.id, ctx.deliveredTo, ctx.quoteHops ?? QUOTE_HOPS);
}

// ThreadResolveWorker.
function linkMatchedReplies(db: Db, author: Author, objectId: string, matchedUri: string | null): void {
  const found = parentOf(db, matchedUri);
  if (found !== undefined) {
    linkReplies(db, {
      id: found.id,
      uri: objectId,
      accountId: author.id,
      replyTarget: found.in_reply_to_account_id,
      isReply: found.in_reply_to_uri !== null,
    });
  }
}

function linkReplies(
  db: Db,
  status: { id: string; uri: string; accountId: string; replyTarget: string | null; isReply: boolean },
): void {
  const changed = db.run(
    `UPDATE statuses INDEXED BY ${STATUSES_ID_INDEX} SET in_reply_to_id = ?1,
			in_reply_to_account_id = CASE WHEN account_id = ?2 AND ?3 THEN ?4 ELSE ?2 END
		WHERE id IN (SELECT id FROM statuses INDEXED BY statuses_unresolved_reply
			WHERE in_reply_to_uri = ?5 AND in_reply_to_uri IS NOT NULL AND in_reply_to_id IS NULL LIMIT ?6)`,
    status.id,
    status.accountId,
    status.isReply ? 1 : 0,
    status.replyTarget,
    status.uri,
    MAX_LINKED_REPLIES,
  );
  if (changed > 0) {
    recountStatus(db, status.id);
  }
}

// FanOutOnWriteService#notify_mentioned_accounts! (fan_out_on_write_service.rb:68-75, v4.7.5): an account tagged but
// not addressed is marked `limited` (Create#process_audience's silenced_account_ids, create.rb:155). And
// FeedInsertWorker#notify? for followers who asked to hear of the author's posts.
function notifyCreated(
  db: Db,
  created: {
    id: string;
    author: Author;
    rows: readonly StatusMention[];
    local: ReadonlySet<string>;
    audience: ReadonlySet<string>;
    language: string | null;
    replyTarget: string | null;
    isReply: boolean;
    now: number;
  },
): void {
  const { id, author, now } = created;
  for (const mention of created.rows) {
    if (!mention.silent && created.local.has(mention.accountId)) {
      notify(db, {
        recipientId: mention.accountId,
        type: "mention",
        fromId: author.id,
        statusId: id,
        now,
        limited: !created.audience.has(mention.accountId),
      });
    }
  }
  // FeedInsertWorker#notify?.
  if (created.isReply && created.replyTarget !== author.id) {
    return;
  }
  // The local accounts drive, so the author's other followers (an import may hold any number) are never read.
  const subscribers = db.all<{ account_id: string }>(
    `SELECT f.account_id FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
		CROSS JOIN follows f INDEXED BY follows_accepted ON f.account_id = l.account_id AND f.target_account_id = ?1
		WHERE f.state = 'accepted' AND f.notify = 1
			AND (f.languages IS NULL OR ?2 IS NULL OR ?2 IN (SELECT value FROM json_each(f.languages)))`,
    author.id,
    created.language,
  );
  for (const subscriber of subscribers) {
    notify(db, { recipientId: subscriber.account_id, type: "status", fromId: author.id, statusId: id, now });
  }
}

// Create#postprocess_audience_and_deliver. Nothing else changes (ID-7).
function extendAudience(db: Db, existing: StoredStatus, deliveredTo: string | null): StatusOutcome {
  if (
    deliveredTo === null ||
    existing.reblog_of_id !== null ||
    db.first("SELECT 1 AS x FROM status_mentions WHERE status_id = ? AND account_id = ?", existing.id, deliveredTo) !==
      undefined
  ) {
    return { applied: false, reason: "duplicate", statusId: existing.id };
  }
  // RES-4: a local recipient takes the place of a remote silent one, else of a remote mention.
  const count = db.first<{ n: number }>("SELECT count(*) AS n FROM status_mentions WHERE status_id = ?", existing.id);
  if ((count?.n ?? 0) >= MAX_STATUS_MENTION_ROWS) {
    const evicted = db.run(
      `DELETE FROM status_mentions WHERE status_id = ?1 AND account_id = (SELECT m.account_id FROM status_mentions m
				LEFT JOIN local_accounts l ON l.account_id = m.account_id
				WHERE m.status_id = ?1 AND l.account_id IS NULL ORDER BY m.silent DESC LIMIT 1)`,
      existing.id,
    );
    if (evicted === 0) {
      return { applied: false, reason: "mention-cap", statusId: existing.id };
    }
  }
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		VALUES (?1, ?2, 1, ${mentionStatusSql("?1")}) ON CONFLICT DO NOTHING`,
    existing.id,
    deliveredTo,
  );
  db.run("UPDATE statuses SET visibility = 'limited' WHERE id = ? AND visibility = 'direct'", existing.id);
  return { applied: true, reason: "audience-extended", statusId: existing.id };
}

// Mastodon's Update#update_status and ProcessStatusUpdateService (ID-3, ID-6, ID-7). The visibility never changes, and
// a non-public audience never widens, as an outbound edit; public and unlisted statuses take new mentions, as Mastodon
// does. An Update of an unknown status reaches Create#create_status, which may find it by atomUri.
export function updateRemoteStatus(
  db: Db,
  author: Author,
  input: RemoteStatusInput,
  ctx: UpdateContext,
): StatusOutcome {
  if (!sameOrigin(input.uri, author.uri)) {
    return { applied: false, reason: "foreign-object" };
  }
  if (input.attributedTo !== null && input.attributedTo !== author.uri) {
    return { applied: false, reason: "not-author" };
  }
  const atomUri = otherAtomUri(input);
  // ID-7: under its id or under another id naming it by atomUri.
  if (isDeletedUnder(db, author.uri, input.uri, atomUri, ctx.now)) {
    return { applied: false, reason: "retracted" };
  }
  const version = versionOf(input.updated, ctx.now);
  if (version === Infinity) {
    return { applied: false, reason: "future" };
  }
  let existing = statusByUri(db, input.uri);
  // An atomUri match keeps the stored status's own uri, under which its quote is recorded.
  let uri = input.uri;
  if (existing === undefined) {
    const published = input.published === null ? NaN : Date.parse(input.published);
    if (!Number.isNaN(published) && published < ctx.now - UPDATE_CREATES_WITHIN_MS) {
      return { applied: false, reason: "unknown-object" };
    }
    const matched = atomUri === null ? undefined : statusByUri(db, atomUri);
    if (atomUri === null || matched === undefined) {
      return storeRemoteStatus(db, author, input, ctx);
    }
    existing = matched;
    uri = atomUri;
  }
  // ID-3, ID-6.
  if (existing.account_id !== author.id || existing.reblog_of_id !== null) {
    return { applied: false, reason: "not-author" };
  }
  // As Create: postprocess_audience_and_deliver and the replies waiting on the id, before the edit applies or not.
  if (uri !== input.uri) {
    extendAudience(db, existing, ctx.deliveredTo);
    linkMatchedReplies(db, author, input.uri, uri);
  }
  const stored = Date.parse(existing.watermark ?? "");
  // already_updated_more_recently? (process_status_update_service.rb:32-34, v4.7.5): such as a peer's cached copy from
  // before the edit (ID-7).
  if (version < stored || (Number.isNaN(version) && existing.edited_at !== null)) {
    return { applied: false, reason: "stale" };
  }
  const arrival = arrivalOf(db, author, ctx);
  if (Number.isNaN(version) || version === stored) {
    // handle_implicit_update!: the quoted status itself changes only with a newer version.
    const reset = refreshQuote(
      db,
      { id: existing.id, uri, author },
      input.quote,
      { ...arrival, broadcast: true, version: "same" },
      ctx,
      storeRemoteStatus,
    );
    const policyChanged =
      db.run(
        "UPDATE statuses SET quote_policy = ?1 WHERE id = ?2 AND quote_policy <> ?1",
        remoteQuotePolicy(db, author, input.quotePolicy),
        existing.id,
      ) > 0;
    const poll = input.poll === undefined ? undefined : storeRemotePoll(db, existing.id, input.poll, false, ctx.now);
    if (poll !== undefined) {
      markPollFetched(db, existing.id, poll, ctx.storeNow);
    }
    // update_counts! (:79), whatever the Update's sensitive; a change of the counts alone broadcasts nothing (:82).
    const counts = untrustedCounts(input);
    if (counts[0] === 1 || counts[2] === 1) {
      db.run(`UPDATE statuses SET ${UNTRUSTED_COUNTS_SET} WHERE id = ?`, ...counts, existing.id);
    }
    const pollUpdated = poll === "written";
    // It broadcasts when it moved the quote's state (:82, v4.7.5); a move its verification makes notifies at that
    // work's decision.
    if (reset) {
      notifyEdited(db, existing.id, author.id, ctx.now);
    }
    return pollUpdated
      ? { applied: true, reason: "poll-updated", statusId: existing.id }
      : policyChanged
        ? { applied: true, reason: "policy-updated", statusId: existing.id }
        : { applied: false, reason: "stale", statusId: existing.id };
  }
  // update_immediate_attributes! assigns sensitive under NOT NULL, which refuses nil: the edit changes nothing.
  if (input.sensitive === null) {
    return { applied: false, reason: "sensitive-nil" };
  }
  const editedAt = storedTime(Math.min(version, ctx.now)) ?? iso(ctx.now);
  const media = input.media.slice(0, MAX_STATUS_MEDIA);
  // MediaAttachmentParser#significantly_changes?: a blurhash alone records no edit, as in Mastodon.
  const currentMedia = db.all<{ url: string; preview_url: string | null; description: string }>(
    "SELECT url, preview_url, description FROM media_attachments WHERE status_id = ? ORDER BY position, id",
    existing.id,
  );
  const mediaChanged =
    JSON.stringify(currentMedia.map((m) => [m.url, m.preview_url, m.description])) !==
    JSON.stringify(media.map((m) => [m.url, m.previewUrl, m.description]));
  const significant =
    input.content !== existing.content ||
    input.spoilerText !== existing.spoiler_text ||
    mediaChanged ||
    remotePollChanges(db, existing.id, input.poll ?? null);
  const versions = significant
    ? (db.first<{ n: number }>("SELECT COUNT(*) AS n FROM status_edits WHERE status_id = ?", existing.id)?.n ?? 0)
    : 0;
  if (significant && versions === 0) {
    recordEdit(db, existing.id, existing.published_at);
  }
  markPollFetched(db, existing.id, storeRemotePoll(db, existing.id, input.poll ?? null, true, ctx.now), ctx.storeNow);
  // update_counts! within handle_explicit_update!'s transaction (:56).
  db.run(
    `UPDATE statuses SET content = ?, spoiler_text = ?, sensitive = ?, language = ?, raw = ?, search_text = ?,
			remote_version = ?, edited_at = CASE WHEN ? THEN ? ELSE edited_at END, quote_policy = ?, emojis = ?,
			filter_text_units = NULL, ${UNTRUSTED_COUNTS_SET}
		WHERE id = ?`,
    input.content,
    input.spoilerText,
    input.sensitive ? 1 : 0,
    input.language,
    input.raw,
    searchText(input),
    iso(version),
    significant ? 1 : 0,
    editedAt,
    remoteQuotePolicy(db, author, input.quotePolicy),
    statusEmojis(input),
    ...untrustedCounts(input),
    existing.id,
  );
  // update_mentions! makes every tagged account an active mention (process_status_update_service.rb:299, v4.7.5).
  const audience = knownAccounts(db, [...input.to, ...input.cc].slice(0, MAX_STATUS_AUDIENCE));
  const addressed = new Set([...audience.local, ...(ctx.deliveredTo === null ? [] : [ctx.deliveredTo])]);
  updateMentions(db, existing, input, addressed);
  writeTags(db, existing.id, input.tags.slice(0, MAX_STATUS_TAGS));
  // update_tags!'s FeaturedCollection tags, significant or not; undefined from an earlier build leaves them.
  if (input.collectionTags !== undefined) {
    writeTaggedCollections(db, existing.id, taggedCollections(db, input.collectionTags));
  }
  writeMedia(db, existing.id, author, media, ctx);
  measureFilterText(db, existing.id, iso(ctx.now));
  noteStatusEmoji(db, existing.id, ctx.now);
  recordQuote(
    db,
    { id: existing.id, uri, author },
    input.quote,
    { ...arrival, version: "newer" },
    ctx,
    storeRemoteStatus,
  );
  if (significant) {
    // reset_preview_card! (:447-450). A change of the Links alone is not significant (:187), nor here a quote's.
    enqueueCard(
      db,
      existing.id,
      remoteCardLink(db, existing.id, input.cardCandidates, new URL(ctx.origin).host, input.cardLink),
      ctx.now,
    );
    if (versions + (versions === 0 ? 2 : 1) > MAX_STATUS_EDITS) {
      db.run("DELETE FROM status_edits WHERE id = (SELECT max(id) FROM status_edits WHERE status_id = ?)", existing.id);
    }
    recordEdit(db, existing.id, editedAt);
    // Only a significant change broadcasts (:64, :452-454), and without silenced ids (:453), so each mention is
    // notified as an ordinary one.
    notifyEdited(db, existing.id, author.id, ctx.now);
  }
  return { applied: true, reason: significant ? "edited" : "updated", statusId: existing.id };
}

// ActivityPub::FetchRemoteStatusService#call (fetch_remote_status_service.rb:44-48, v4.7.5). An update that stops
// before its quote step still has the status arrive again as a root (promoteQuote).
export function storeFetchedStatus(
  db: Db,
  author: Author,
  input: RemoteStatusInput,
  ctx: UpdateContext,
): StatusOutcome {
  if (db.first(`SELECT 1 AS x WHERE ${availableSql("?1")}`, author.id) === undefined) {
    return { applied: false, reason: "author-unavailable" };
  }
  const stored = statusByUri(db, input.uri);
  if (stored === undefined || stored.account_id !== author.id || stored.reblog_of_id !== null) {
    return storeRemoteStatus(db, author, input, ctx);
  }
  const outcome = updateRemoteStatus(db, author, input, ctx);
  if (outcome.statusId === undefined && (outcome.reason === "stale" || outcome.reason === "future")) {
    promoteQuote(db, stored.id, arrivalOf(db, author, ctx), ctx.now);
    return { ...outcome, statusId: stored.id };
  }
  return outcome;
}

// Mastodon 4.7.5's FetchRemotePollService. The revision is TEXT (DATA-6).
export type PollRefreshInput = {
  statusId: string;
  revision: string;
  status: RemoteStatusInput;
  now: number;
  storeNow: number;
  origin: string;
  present: PresentInput;
};

export type PollRefreshResult = { poll: Poll | null; quotesDue: boolean };

// Applied only while the reader may see the status (R3) and the poll's revision is still the reservation's, so a
// refresh never overwrites a state committed during its fetch (ID-7).
export const refreshPoll = userWriteOperation.atStoreTime("storeNow")<PollRefreshInput, PollRefreshResult>((
  db,
  input,
  { accountId },
  { now },
) => {
  const { statusId } = input;
  const current =
    viewableStatusId(db, accountId, statusId) === null
      ? undefined
      : db.first<{ author_id: string; author_uri: string }>(
          `SELECT s.account_id AS author_id, a.uri AS author_uri
					FROM polls p INDEXED BY ${POLLS_STATUS_INDEX}
					CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = p.status_id
					CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
				WHERE p.status_id = ?1 AND p.revision = CAST(?2 AS INTEGER) AND s.uri = ?3`,
          statusId,
          input.revision,
          input.status.uri,
        );
  if (current !== undefined) {
    storeFetchedStatus(db, { id: current.author_id, uri: current.author_uri }, input.status, {
      now: input.now,
      storeNow: input.storeNow,
      origin: input.origin,
      deliveredTo: null,
      fetched: true,
    });
  }
  const visible = viewableStatusId(db, accountId, statusId);
  return {
    poll: visible === null ? null : presentPoll(db, visible, accountId, now, input.present.origin),
    quotesDue: current !== undefined && quoteDue(db, statusId, input.now),
  };
});

// ProcessStatusUpdateService#update_mentions!, with a non-public audience kept frozen.
function updateMentions(
  db: Db,
  existing: StoredStatus,
  input: RemoteStatusInput,
  addressed: ReadonlySet<string>,
): void {
  const hrefs = input.mentions.slice(0, MAX_STATUS_MENTION_TAGS);
  const known = knownAccounts(db, hrefs);
  const rows = db.all<{ account_id: string; silent: number }>(
    "SELECT account_id, silent FROM status_mentions WHERE status_id = ?",
    existing.id,
  );
  const present = new Set(rows.map((row) => row.account_id));
  let room = Math.max(MAX_STATUS_MENTION_ROWS - present.size, 0);
  const current = [...new Set(hrefs.flatMap((uri) => known.byUri.get(uri) ?? []))];
  const added = current.filter((id) => !present.has(id));
  const distributable = isDistributable(existing.visibility);
  const local = added.filter((id) => known.local.has(id) && addressed.has(id));
  const ordered = [...local, ...added.filter((id) => !local.includes(id))];
  if (distributable && local.length > room) {
    room += db.run(
      `DELETE FROM status_mentions WHERE status_id = ?1 AND account_id IN (SELECT m.account_id FROM status_mentions m
				LEFT JOIN local_accounts l ON l.account_id = m.account_id
				WHERE m.status_id = ?1 AND l.account_id IS NULL AND m.account_id NOT IN (SELECT value FROM json_each(?2))
				ORDER BY m.silent DESC LIMIT ?3)`,
      existing.id,
      JSON.stringify(current),
      local.length - room,
    );
  }
  const allowed = [...current.filter((id) => present.has(id)), ...(distributable ? ordered.slice(0, room) : [])];
  db.run(
    `UPDATE status_mentions SET silent = 1 WHERE status_id = ?1 AND account_id NOT IN (SELECT value FROM json_each(?2))`,
    existing.id,
    JSON.stringify(allowed),
  );
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		SELECT ?1, value, 0, ${mentionStatusSql("?1")} FROM json_each(?2) WHERE true
		ON CONFLICT (status_id, account_id) DO UPDATE SET silent = 0`,
    existing.id,
    JSON.stringify(allowed),
  );
}

// `last` is Mastodon's FetchResourceService#response_code of the URL's own fetches, null when none answered.
export type Resolved =
  | { kind: "account"; actor: RemoteActorInput; revision: DocumentRevision }
  | { kind: "status"; status: RemoteStatusInput; author: RemoteActorInput; revision: DocumentRevision }
  | { kind: "collection"; collection: FeaturedCollectionInput }
  | { kind: "local" }
  | { kind: "none"; last: number | null };

// Mastodon's SearchService#url_query? and AccountSearchService's address forms.
export function isUrlQuery(query: string): boolean {
  return isHttpUrlText(query);
}

export { webfingerUrl };

export type FetchTarget = { kind: "address"; username: string; domain: string } | { kind: "url"; href: string };
export type ResolutionTarget = FetchTarget | { kind: "local" };

export function resolutionTarget(query: string, domain: string): ResolutionTarget | null {
  const address = parseAddress(query);
  if (address !== null) {
    return address.domain === domain ? { kind: "local" } : { kind: "address", ...address };
  }
  let url: URL;
  try {
    url = new URL(query);
  } catch {
    return null;
  }
  return url.host === domain ? { kind: "local" } : { kind: "url", href: url.href };
}

export function firstRequestOf(target: FetchTarget): string {
  return target.kind === "address" ? webfingerUrl(target.username, target.domain) : target.href;
}

export type ResolveInput = {
  query: string;
  resolved: Resolved;
  now: number;
  storeNow: number;
  origin: string;
  present: PresentInput;
};

export type ResolveResult = {
  accounts: Account[];
  statuses: Status[];
  collections: Collection[];
  jobsPending?: boolean;
};

export type StoredResolution = (
  | { kind: "account" | "status"; id: string | undefined }
  | { kind: "collection"; id: string }
  | { kind: "none" }
) & { jobsPending?: boolean };

// Mastodon 4.7.5's ResolveURLService::USERNAME_STATUS_RE (case-insensitive, which Ruby's case folding extends to U+017F
// and U+212A; `\Z` matches before a final newline too). URI_PARTS splits as Addressable::URI.parse (RFC 3986, app. B).
const USERNAME_CHAR = "[a-zA-Z0-9_\\u017F\\u212A]";
const USERNAME_STATUS_RE = new RegExp(
  `/@(${USERNAME_CHAR}+(?:[.-]+${USERNAME_CHAR}+)*)/(?:statuses/)?([0-9a-zA-Z]+)(?=\\n?$)`,
);
const URI_PARTS = /^((?:[^:/?#]+:)?(?:\/\/[^/?#]*)?)([^?#]*)([\s\S]*)$/;

// process_url_from_db's guess (resolve_url_service.rb:50-54).
export function guessedStatusUri(url: string): string | null {
  const parts = URI_PARTS.exec(url);
  const matched = parts === null ? null : USERNAME_STATUS_RE.exec(parts[2] ?? "");
  if (parts === null || matched === null) {
    return null;
  }
  return `${parts[1] ?? ""}/users/${matched[1] ?? ""}/statuses/${matched[2] ?? ""}${parts[3] ?? ""}`;
}

// resolve_url_service.rb:39, :44.
const ACCOUNT_AFTER: ReadonlySet<number | null> = new Set([500, 502, 503, 504, null]);
const STATUS_AFTER: ReadonlySet<number | null> = new Set([401, 403, 404]);

function storedAccount(db: Db, uri: string): StoredResolution | null {
  const row = db.first<{ id: string }>(`SELECT id FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX} WHERE uri = ?1`, uri);
  return row === undefined ? null : { kind: "account", id: row.id };
}

// Mastodon's scope.first: the lower id of two (ids are 18 digits, so text order is numeric).
function storedStatus(db: Db, uri: string, guessed: string | null, now: number): StoredResolution | null {
  const row = db.first<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM statuses INDEXED BY ${STATUSES_URI_INDEX} WHERE uri = ?1 AND reblog_of_id IS NULL
		UNION ALL SELECT id, account_id FROM statuses INDEXED BY ${STATUSES_URI_INDEX}
			WHERE uri = ?2 AND url = ?1 AND reblog_of_id IS NULL
		ORDER BY id LIMIT 1`,
    uri,
    guessed,
  );
  if (row === undefined) {
    return null;
  }
  promoteQuote(db, row.id, quoteArrival(db, row.account_id, null), now);
  return { kind: "status", id: row.id, jobsPending: quoteDue(db, row.id, now) };
}

// The one ingestion of search resolution and of /authorize_interaction (ID-3, ID-7, HTML-1, HTML-3, RES-4). A URL that
// resolved nothing is answered from stored data as process_url_from_db (resolve_url_service.rb:38-63), the status
// lookup for a viewer only (Mastodon's on_behalf_of). Nothing stored is removed on any branch (ID-7).
export const storeResolved = withDoorbell(storeResolution);

function storeResolution(
  doorbell: Doorbell,
  db: Db,
  { query, resolved, now, storeNow, origin }: Pick<ResolveInput, "query" | "resolved" | "now" | "storeNow" | "origin">,
  viewer: boolean,
): StoredResolution {
  const storedActor = (actor: RemoteActorInput, revision: DocumentRevision): RemoteRow | undefined => {
    const stored = upsertRemoteActor(db, actor, origin, now, revision);
    if (stored === "superseded") {
      return remoteAccount(db, actor.uri);
    }
    doorbell.syncWaiting ||= stored?.syncWaiting === true;
    return stored;
  };
  switch (resolved.kind) {
    case "account": {
      const stored = storedActor(resolved.actor, resolved.revision);
      return { kind: "account", id: stored?.id };
    }
    case "status": {
      const author = storedActor(resolved.author, resolved.revision);
      if (author === undefined) {
        return { kind: "none" };
      }
      const stored = storeFetchedStatus(db, author, resolved.status, {
        now,
        storeNow,
        origin,
        deliveredTo: null,
        fetched: true,
        readReplies: { storeNow },
      });
      return {
        kind: "status",
        id: stored.statusId,
        jobsPending: stored.statusId !== undefined && quoteDue(db, stored.statusId, now),
      };
    }
    case "collection": {
      // ActivityPub::FetchRemoteFeaturedCollectionService.
      const { collection } = resolved;
      const owner = collection.attributedTo === null ? undefined : remoteAccount(db, collection.attributedTo);
      if (owner === undefined) {
        return { kind: "none" };
      }
      let id = ownCollectionByUri(db, owner.id, collection.id)?.id ?? null;
      let queued = false;
      if (id === null) {
        ({ collection: id, queued } = applyFeaturedCollection(db, owner, collection, origin, now, { kind: "push" }));
        if (id !== null) {
          markCollectionsChanged(db, owner.id);
        }
      }
      return id === null ? { kind: "none" } : { kind: "collection", id, jobsPending: queued };
    }
    case "local":
      return storedStatus(db, query, null, now) ?? storedAccount(db, query) ?? { kind: "none" };
    case "none": {
      const { last } = resolved;
      if (!isUrlQuery(query)) {
        return { kind: "none" };
      }
      const account = ACCOUNT_AFTER.has(last) ? storedAccount(db, query) : null;
      const status = viewer && STATUS_AFTER.has(last) ? storedStatus(db, query, guessedStatusUri(query), now) : null;
      return account ?? status ?? { kind: "none" };
    }
  }
}

// ResolveURLService#process_local_url (resolve_url_service.rb:93-123) through Rails 8.1.3.1's recognize_path, which
// matches the path as written against routes anchored at both ends, so a trailing `/` or a dot segment matches none.
const FORMAT = "(?:\\.[^/.]+)?";
const LOCAL_PROFILE = new RegExp(
  `^/@([^@/.]+)(?:/(?:featured|collections|with_replies|media|tagged/[^/.]+))?${FORMAT}$`,
);
const LOCAL_ACTOR = new RegExp(`^/ap/users/([^/.]+)${FORMAT}$`);
const LOCAL_STATUS_SHOW = new RegExp(`^/@[^@/.]+/([^/.]+)${FORMAT}$`);
const LOCAL_OBJECT = new RegExp(`^/ap/o/([^/.]+)${FORMAT}$`);
const LOCAL_ADDRESS = /^\/@([^/]+)$/;
const LOCAL_STATUS_PAGE = /^\/@[^/]+\/([^/]+)$/;

// Rack's env_for parse (URI::Parser, RFC 3986 on Ruby 4.0.9); Mastodon raises on any other URL
// (docs/mastodon-deviations.md, Search).
const PCHAR = "(?:[A-Za-z0-9\\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})";
const RFC3986_URL = new RegExp(
  "^https?://(?:(?=[^/?#]*@)(?:[A-Za-z0-9\\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*@)?" +
    "(?:[A-Za-z0-9\\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*(?::[0-9]*)?" +
    `((?:/${PCHAR}*)*)(?:\\?(?:${PCHAR}|[/?])*)?(?:#(?:${PCHAR}|[/?])*)?$`,
  "i",
);

// Journey decodes each %HH once (journey/router.rb) and recognize_path once more (routing/route_set.rb), on bytes.
const ESCAPED = /%([0-9A-Fa-f]{2})/g;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function routeParam(segment: string | undefined): string | null {
  const unescape = (bytes: string) =>
    bytes.replace(ESCAPED, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const bytes = unescape(unescape(segment ?? ""));
  try {
    return UTF8.decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

// Account.find_local and find_remote (:105, :113, :116); /@<user>@<this domain> finds the local account where
// Mastodon finds none, and a status page reads the id alone (:100, :110) (docs/mastodon-deviations.md, Search).
function localSearchTarget(db: Db, query: string, now: number): StoredResolution {
  const none: StoredResolution = { kind: "none" };
  const domain = instanceDomainOf(db);
  const url = domain === null ? null : httpUrl(query);
  const path = url === null ? undefined : RFC3986_URL.exec(query)?.[1];
  if (domain === null || url === null || url.host !== domain || path === undefined) {
    return none;
  }
  const account = (username: string | null, at: string | null): StoredResolution => {
    if (username === null || username === "" || at === "") {
      return none;
    }
    const remote = at === null || at.toLowerCase() === domain ? null : (normalizeDomain(at) ?? at.toLowerCase());
    const id = accountIdByAddress(db, username, remote);
    return id === undefined ? none : { kind: "account", id };
  };
  const profile = LOCAL_PROFILE.exec(path) ?? LOCAL_ACTOR.exec(path);
  if (profile !== null) {
    return account(routeParam(profile[1]), null);
  }
  const object = LOCAL_OBJECT.exec(path);
  if (object !== null) {
    const id = routeParam(object[1]);
    return id === null ? none : (storedStatus(db, `https://${domain}/ap/o/${id}`, null, now) ?? none);
  }
  const address = LOCAL_ADDRESS.exec(path);
  const handle = address === null ? null : routeParam(address[1]);
  if (handle !== null) {
    const fields = handle.replace(/^@/, "").split("@");
    return account(fields[0] ?? null, fields[1] ?? "");
  }
  const page = LOCAL_STATUS_SHOW.exec(path) ?? LOCAL_STATUS_PAGE.exec(path);
  const raw = page === null ? null : routeParam(page[1]);
  const id = raw === null ? null : resolveStatusId(db, raw);
  const original =
    id !== null &&
    db.first(
      `SELECT 1 AS x FROM statuses INDEXED BY ${STATUSES_ID_INDEX} WHERE id = ?1 AND reblog_of_id IS NULL`,
      id,
    ) !== undefined;
  return original ? { kind: "status", id } : none;
}

// VIS-1: an account by findableBySql (R14), a moved one included; a status by R3, as Mastodon's ResolveURLService
// authorizes show?; a remote collection by R45 (CollectionPolicy#show?).
export const resolveSearch = userWriteOperation.atStoreTime("storeNow")<ResolveInput, ResolveResult>((
  db,
  input,
  { accountId },
  viewer,
) => {
  const options = { ...input.present, viewer };
  const account = (id: string | undefined): ResolveResult => {
    const findable =
      id !== undefined && db.first(`SELECT 1 AS found WHERE ${findableBySql("?2", "?1")}`, accountId, id) !== undefined;
    const found = findable ? presentAccountById(db, id, presentFor(input.present, accountId)) : undefined;
    return { accounts: found === undefined ? [] : [found], statuses: [], collections: [] };
  };
  const status = (id: string | undefined): ResolveResult => {
    const blocked =
      id === undefined ||
      db.first(
        `SELECT 1 AS blocked FROM statuses s WHERE s.id = ?2 AND ${domainBlocksSql("?1", "s.account_id")}`,
        accountId,
        id,
      ) !== undefined;
    const visible = blocked ? null : viewableStatusId(db, accountId, id);
    const found = visible === null ? null : presentStatus(db, visible, options);
    return { accounts: [], statuses: found === null ? [] : [found], collections: [] };
  };
  const fetched = storeResolved(db, input, true);
  const stored =
    fetched.kind === "none" && input.resolved.kind === "local"
      ? localSearchTarget(db, input.query, input.now)
      : fetched;
  switch (stored.kind) {
    case "account":
      return { ...account(stored.id), jobsPending: stored.jobsPending === true };
    case "status":
      return { ...status(stored.id), jobsPending: stored.jobsPending === true };
    case "collection": {
      const shown = shownCollection(db, stored.id, accountId, input.present.origin);
      return {
        accounts: [],
        statuses: [],
        collections: shown === null ? [] : [shown],
        jobsPending: stored.jobsPending === true,
      };
    }
    case "none":
      return { accounts: [], statuses: [], collections: [] };
  }
});

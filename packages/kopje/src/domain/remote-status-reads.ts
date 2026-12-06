import type { Db } from "../db/sql";
import { spoilerReadSql, statusEditedSql, statusPublishedSql } from "../platform/stored-bounds";
import { isPublicCollection, type Visibility } from "./audience";
import { collectionSql, collectionUri } from "./collection-requests";
import { type EmojiCandidate } from "./custom-emojis";
import { type CardCandidate, type CardLink } from "./link-cards";
import { type RemotePollInput } from "./polls";

// A received status as the federation layer hands it over, and the reads of stored remote statuses that quotes.ts
// shares with remote-statuses.ts. Imports only leaves.

export type RemoteMediaInput = {
  type: "image" | "video" | "audio" | "unknown";
  url: string;
  previewUrl: string | null;
  description: string;
  focus: { x: number; y: number } | null;
  // As declared (platform/document-dimension.ts); null for none. Required: an input from another build never reaches
  // the Store, which refuses a Worker of another build and whose queue replays the request's bytes for this build to
  // parse (OPS-1).
  width: number | null;
  height: number | null;
  duration: number | null;
  // As stored (stored-bounds.ts storedBlurhash).
  blurhash: string | null;
};

// A remote Note (or a converted Article, Page, Image, Audio, Video or Event).
export type RemoteStatusInput = {
  uri: string;
  // Read as its id is (federation/remote-status.ts statusIdentity); a stored status of that uri is this one when none
  // has the id (remote-statuses.ts storeRemoteStatus).
  atomUri?: string | null;
  url: string | null;
  attributedTo: string | null;
  // Sanitized HTML (HTML-1), and its text for search.
  content: string;
  text: string;
  spoilerText: string;
  // As Mastodon's boolean column casts it; null for "", which that column's NOT NULL refuses wherever Mastodon assigns
  // it, so a status is neither created nor edited with it.
  sensitive: boolean | null;
  language: string | null;
  published: string | null;
  updated: string | null;
  inReplyTo: string | null;
  // Mastodon's `conversation`.
  conversation?: string | null;
  to: string[];
  cc: string[];
  mentions: string[];
  tags: string[];
  // FeaturedCollection tag ids in tag order; undefined from an earlier build, which leaves a stored status's references
  // as they are.
  collectionTags?: string[];
  // The emoji snapshot is chosen when the status is written.
  emojiTags: EmojiCandidate[];
  media: RemoteMediaInput[];
  // A vote names its choice.
  name?: string | null;
  poll?: RemotePollInput | null;
  // quote, _misskey_quote, quoteUrl or quoteUri.
  quote?: RemoteQuoteInput | null;
  // interactionPolicy.canQuote, or null when it states nothing.
  quotePolicy?: RemoteQuotePolicyInput | null;
  // From FEP-8967 Link attachments (federation/remote-status.ts cardLinkOf); undefined from an earlier build. The
  // anchors decide only without one (link-cards.ts remoteCardLink).
  cardLink?: CardLink | null;
  // At most CARD_CANDIDATES, in document order.
  cardCandidates?: CardCandidate[];
  // Undefined from an earlier build.
  replies?: RemoteRepliesInput | null;
  // likes and shares totalItems as Mastodon stores them (platform/untrusted-count.ts): undefined (not given, or an
  // earlier build) leaves a stored count as it is, null stores none. Never read with `??`: undefined and null differ.
  untrustedFavourites?: number | null | undefined;
  untrustedReblogs?: number | null | undefined;
  raw: string;
};

// As Mastodon's Create#fetch_replies reads them: the first ids of the embedded first page on the status's origin, or
// the URI of its collection or first page on that origin, to fetch.
export type RemoteRepliesInput = { items: string[] } | { stage: "collection" | "page"; uri: string };

// As StatusParser reads it: uri is null only for a Tombstone without an id; legacy when the Note had no `quote`
// property (Misskey's _misskey_quote or quoteUrl, Fedibird's quoteUri); a Tombstone means the quoted status is gone.
export type RemoteQuoteInput = {
  uri: string | null;
  legacy: boolean;
  tombstone: boolean;
  approvalUri: string | null;
  // One level, never trusted beyond what recordQuote checks.
  embedded?: RemoteStatusInput | null;
};

// interactionPolicy.canQuote: each half's strings as listed ("" included, any length), null for a non-string entry.
export type RemoteQuotePolicyInput = { automatic: (string | null)[]; manual: (string | null)[] };

export type StoredStatus = {
  id: string;
  account_id: string;
  reblog_of_id: string | null;
  visibility: Visibility;
  content: string;
  spoiler_text: string;
  sensitive: number;
  language: string | null;
  // What an edit's snapshot copies (statusPublishedSql, statusEditedSql).
  published_at: string;
  edited_at: string | null;
  // The last accepted version: remote_version, else edited_at, else published_at, read as text (a number as its text, a
  // BLOB as none), which the Update watermark parses.
  watermark: string | null;
};

export function statusByUri(db: Db, uri: string): StoredStatus | undefined {
  return db.first<StoredStatus>(
    `SELECT id, account_id, reblog_of_id, visibility, content, ${spoilerReadSql("spoiler_text")} AS spoiler_text,
			sensitive, language,
			${statusPublishedSql("statuses")} AS published_at, ${statusEditedSql("statuses")} AS edited_at,
			CASE WHEN typeof(coalesce(remote_version, edited_at, published_at)) <> 'blob'
				THEN CAST(coalesce(remote_version, edited_at, published_at) AS TEXT) END AS watermark
		FROM statuses WHERE uri = ?`,
    uri,
  );
}

// As its stored document names it (collection-requests.ts collectionUri): '' for none, as Mastodon stores it, and null
// for an unreadable one, which no addressing names.
export function followersUri(db: Db, accountId: string): string | null {
  const row = db.first<{ followers: string | null }>(
    `SELECT ${collectionSql("raw", "followers")} AS followers FROM accounts WHERE id = ?`,
    accountId,
  );
  return collectionUri(row?.followers ?? null);
}

// StatusParser#visibility, before silent mentions, for VIS-6's check before anything is stored.
export function visibilityOf(input: RemoteStatusInput, followersUri: string | null): Visibility {
  if (input.to.some(isPublicCollection)) {
    return "public";
  }
  if (input.cc.some(isPublicCollection)) {
    return "unlisted";
  }
  return followersUri !== null && input.to.includes(followersUri) ? "private" : "direct";
}

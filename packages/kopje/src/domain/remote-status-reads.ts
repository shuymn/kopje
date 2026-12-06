import type { Db } from "../db/sql";
import { spoilerReadSql, statusEditedSql, statusPublishedSql } from "../platform/stored-bounds";
import { isPublicCollection, type Visibility } from "./audience";
import { collectionSql, collectionUri } from "./collection-requests";
import { type EmojiCandidate } from "./custom-emojis";
import { type CardCandidate, type CardLink } from "./link-cards";
import { type RemotePollInput } from "./polls";

// A received status as the federation layer hands it over, and the reads quotes.ts shares with remote-statuses.ts.

export type RemoteMediaInput = {
  type: "image" | "video" | "audio" | "unknown";
  url: string;
  previewUrl: string | null;
  description: string;
  focus: { x: number; y: number } | null;
  // Required: the Store refuses a Worker of another build (OPS-1).
  width: number | null;
  height: number | null;
  duration: number | null;
  blurhash: string | null;
};

export type RemoteStatusInput = {
  uri: string;
  atomUri?: string | null;
  url: string | null;
  attributedTo: string | null;
  // Sanitized HTML (HTML-1), and its text for search.
  content: string;
  text: string;
  spoilerText: string;
  // Mastodon's boolean column casts "" to null, which its NOT NULL refuses, so a status is neither created nor edited
  // with it.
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
  emojiTags: EmojiCandidate[];
  media: RemoteMediaInput[];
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
  // platform/untrusted-count.ts. Never read with `??`: undefined leaves a stored count, null stores none.
  untrustedFavourites?: number | null | undefined;
  untrustedReblogs?: number | null | undefined;
  raw: string;
};

// Mastodon's Create#fetch_replies
export type RemoteRepliesInput = { items: string[] } | { stage: "collection" | "page"; uri: string };

// StatusParser
export type RemoteQuoteInput = {
  uri: string | null;
  legacy: boolean;
  tombstone: boolean;
  approvalUri: string | null;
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
  published_at: string;
  edited_at: string | null;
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

// '' for none, as Mastodon stores it.
export function followersUri(db: Db, accountId: string): string | null {
  const row = db.first<{ followers: string | null }>(
    `SELECT ${collectionSql("raw", "followers")} AS followers FROM accounts WHERE id = ?`,
    accountId,
  );
  return collectionUri(row?.followers ?? null);
}

// StatusParser#visibility, before silent mentions (VIS-6).
export function visibilityOf(input: RemoteStatusInput, followersUri: string | null): Visibility {
  if (input.to.some(isPublicCollection)) {
    return "public";
  }
  if (input.cc.some(isPublicCollection)) {
    return "unlisted";
  }
  return followersUri !== null && input.to.includes(followersUri) ? "private" : "direct";
}

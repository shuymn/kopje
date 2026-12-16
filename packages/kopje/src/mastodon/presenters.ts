import { escapeUTF8 } from "entities/escape";

import type { AccountState } from "../core/account-state";
import type { ConversationRecord, MediaRow, NotificationRecord, StatusRecord, StoredAccount } from "../core/model";
import { isExpired, pollOf } from "../core/poll";
import type { RelationLink } from "../core/relations";
import { normalizeTag, type StoredMention } from "../core/stored";
import { isDistributable } from "../core/visibility";
import { DEFAULT_AVATAR, DEFAULT_HEADER, VIDEO_POSTER } from "../platform/brand-assets";
import { mediaUrl } from "../platform/media-files";
import { profileFieldHtml } from "../security/html";
import {
  type Account,
  type AccountField,
  type ApiQuoteState,
  type Conversation,
  type CredentialAccount,
  type CustomEmoji,
  type EditVersion,
  type FeaturedTag,
  type MediaAttachment,
  type MediaMeta,
  type Mention,
  type Notification,
  OWNER_ROLE,
  type Poll,
  type PreviewCard,
  type Quote,
  type QuoteApproval,
  type QuotePolicyFlag,
  type QuotePolicyName,
  type Relationship,
  type Role,
  type ShallowQuote,
  type Status,
  type StatusApplication,
  type StatusEdit,
  type Tag,
  type Visibility,
} from "./types";

// Mastodon JSON from normalized CoreStore rows. Pure: the Worker reads the rows, then presents them here.

const isoOf = (time: number) => new Date(time).toISOString();

const USER_ROLE: Role = { id: "-99", name: "", permissions: "0", color: "", highlighted: false };

// Plain text as HTML: a paragraph per blank-line-separated block, its line breaks kept.
export function textHtml(text: string): string {
  const blocks = text.split(/\n{2,}/).filter((block) => block.trim() !== "");
  return blocks.map((block) => `<p>${escapeUTF8(block.trim()).replaceAll("\n", "<br>")}</p>`).join("");
}

// An account's address as Mastodon writes it: the username alone for a local account.
export function acctOf(account: { username: string; domain: string | null }): string {
  return account.domain === null ? account.username : `${account.username}@${account.domain}`;
}

export function presentAccount(row: StoredAccount, domain: string): Account {
  const avatar = mediaUrl(domain, row.avatar_key) ?? row.avatar_remote_url ?? `https://${domain}${DEFAULT_AVATAR}`;
  const header = mediaUrl(domain, row.header_key) ?? row.header_remote_url ?? `https://${domain}${DEFAULT_HEADER}`;
  const fields = JSON.parse(row.fields_json) as AccountField[];
  return {
    id: row.id,
    username: row.username,
    acct: acctOf(row),
    display_name: row.display_name,
    locked: row.locked === 1,
    bot: row.bot === 1,
    discoverable: row.discoverable === 1,
    indexable: row.indexable === 1,
    group: false,
    created_at: new Date(row.created_at).toISOString(),
    note: row.bio_html,
    url: row.url,
    uri: row.uri,
    avatar,
    avatar_static: avatar,
    avatar_description: row.avatar_description,
    header,
    header_static: header,
    header_description: row.header_description,
    followers_count: row.followers_count,
    following_count: row.following_count,
    statuses_count: row.statuses_count,
    last_status_at: row.last_status_at === null ? null : isoOf(row.last_status_at).slice(0, 10),
    hide_collections: row.hide_collections === 1,
    show_media: true,
    show_media_replies: true,
    show_featured: true,
    emojis: JSON.parse(row.emojis_json) as CustomEmoji[],
    fields: row.domain === null ? fields.map((field) => ({ ...field, value: profileFieldHtml(field.value) })) : fields,
    ...(row.moved === null ? {} : { moved: presentAccount(row.moved, domain) }),
  };
}

export function presentCredentialAccount(row: StoredAccount, domain: string): CredentialAccount {
  return {
    ...presentAccount(row, domain),
    source: {
      privacy: row.default_privacy as Visibility,
      sensitive: row.default_sensitive === 1,
      language: row.default_language || null,
      note: row.bio_raw,
      fields: JSON.parse(row.fields_json) as AccountField[],
      follow_requests_count: row.follow_requests_count,
      hide_collections: row.hide_collections === 1,
      discoverable: row.discoverable === 1,
      indexable: row.indexable === 1,
      attribution_domains: JSON.parse(row.attribution_domains_json) as string[],
      quote_policy: row.quote_policy as QuotePolicyName,
    },
    role: row.role === "owner" ? OWNER_ROLE : USER_ROLE,
  };
}

export function presentRelationship(link: RelationLink): Relationship {
  const following = link.following === "accepted";
  return {
    id: link.id,
    following,
    showing_reblogs: following,
    notifying: false,
    languages: null,
    followed_by: link.followedBy === "accepted",
    blocking: link.blocking,
    blocked_by: link.blockedBy,
    muting: link.muting,
    muting_notifications: link.mutingNotifications,
    requested: link.following === "pending",
    requested_by: link.followedBy === "pending",
    domain_blocking: link.domainBlocking,
    endorsed: link.endorsed,
    note: link.note,
  };
}

function quoteApproval(record: StatusRecord): QuoteApproval {
  const policy = record.quote_policy as QuotePolicyFlag | "nobody";
  return {
    automatic: !isDistributable(record.visibility) || policy === "nobody" ? [] : [policy],
    manual: [],
    current_user: record.quotable ? "automatic" : "denied",
  };
}

function quoteStateOf(record: StatusRecord): ApiQuoteState | null {
  if (record.quote_state !== "accepted") {
    return record.quote_state;
  }
  if (record.quote_id === null) {
    return "deleted";
  }
  return record.quotedReadable ? "accepted" : "unauthorized";
}

function presentQuote(
  record: StatusRecord,
  domain: string,
  viewerId: string | null,
  depth: number,
): Quote | ShallowQuote | null {
  const state = quoteStateOf(record);
  if (state === null) {
    return null;
  }
  const shown = state === "accepted";
  if (depth > 0) {
    return { state, quoted_status_id: shown ? record.quote_id : null };
  }
  const quoted = shown ? record.quoted : null;
  return { state, quoted_status: quoted === null ? null : presentStatus(quoted, domain, viewerId, depth + 1) };
}

// An image without a preview of its own is its own preview; a video without one gets the plain poster, since some
// clients drop a video whose preview_url is null.
export function presentMedia(row: MediaRow, domain: string): MediaAttachment {
  const url = mediaUrl(domain, row.storage_key) ?? row.remote_url;
  const fallback = row.type === "video" || row.type === "gifv" ? `https://${domain}${VIDEO_POSTER}` : null;
  return {
    id: row.id,
    type: row.type,
    url,
    preview_url: mediaUrl(domain, row.preview_key) ?? row.preview_remote_url ?? (row.type === "image" ? url : fallback),
    remote_url: row.storage_key === null ? row.remote_url : null,
    preview_remote_url: row.preview_remote_url,
    text_url: null,
    meta: JSON.parse(row.meta_json) as MediaMeta,
    description: row.description === "" ? null : row.description,
    blurhash: row.blurhash,
  };
}

function presentMentions(mentionsJson: string): Mention[] {
  const stored = JSON.parse(mentionsJson) as StoredMention[];
  return stored.map(({ id, username, url, acct }) => ({ id, username, url, acct }));
}

// A status's poll, whose id is the status's; null for a status without one. A poll that hides its totals shows each
// choice's count to its author alone until it ends. `voted` is said of the author too, who may not vote.
export function presentPoll(record: StatusRecord, viewerId: string | null): Poll | null {
  const poll = pollOf(record);
  if (poll === null) {
    return null;
  }
  const expired = isExpired(poll, Date.now());
  const counted = expired || !poll.hide_totals || record.account_id === viewerId;
  const own = viewerId === null ? undefined : poll.votes[viewerId];
  return {
    id: record.id,
    expires_at: poll.expires_at === null ? null : isoOf(poll.expires_at),
    expired,
    multiple: poll.multiple,
    votes_count: poll.options.reduce((sum, option) => sum + option.votes_count, 0),
    voters_count: poll.voters_count,
    options: poll.options.map(({ title, votes_count }) => ({ title, votes_count: counted ? votes_count : null })),
    emojis: poll.emojis,
    ...(viewerId === null ? {} : { voted: own !== undefined || record.account_id === viewerId, own_votes: own ?? [] }),
  };
}

// `viewerId` is null for an anonymous viewer, who gets no viewer-relative fields. A boost is the booster's empty
// status around its original, and says of the viewer what the original does. A quoted status is embedded one hop
// deep (`depth` 0); the quote of a quoted status is named by its id alone.
export function presentStatus(record: StatusRecord, domain: string, viewerId: string | null, depth = 0): Status {
  const proper = record.reblog ?? record;
  const status: Status = {
    id: record.id,
    created_at: isoOf(record.created_at),
    in_reply_to_id: record.in_reply_to_id,
    in_reply_to_account_id: record.in_reply_to_account_id,
    sensitive: record.sensitive === 1,
    spoiler_text: record.spoiler_text,
    visibility: record.visibility,
    language: record.language,
    uri: record.uri,
    url: record.url,
    replies_count: record.replies_count,
    reblogs_count: record.reblogs_count,
    favourites_count: record.favourites_count,
    quotes_count: record.quotes_count,
    edited_at: record.edited_at === null ? null : isoOf(record.edited_at),
    content: record.content_html,
    reblog: record.reblog === null ? null : presentStatus(record.reblog, domain, viewerId, depth),
    application: record.application_json === null ? null : (JSON.parse(record.application_json) as StatusApplication),
    account: presentAccount(record.account, domain),
    media_attachments: record.media.map((media) => presentMedia(media, domain)),
    mentions: presentMentions(record.mentions_json),
    tags: JSON.parse(record.tags_json) as Tag[],
    emojis: JSON.parse(record.emojis_json) as CustomEmoji[],
    quote: presentQuote(record, domain, viewerId, depth),
    quote_approval: quoteApproval(record),
    card: record.card_json === null ? null : (JSON.parse(record.card_json) as PreviewCard),
    poll: presentPoll(record, viewerId),
  };
  if (viewerId === null) {
    return status;
  }
  const { favourited, reblogged, muted, bookmarked, pinned } = proper;
  return {
    ...status,
    favourited,
    reblogged,
    muted,
    bookmarked,
    ...(proper.account_id === viewerId ? { pinned } : {}),
  };
}

// `status` is the notification's status as its reader is shown it (mastodon/screening.ts).
export function presentNotification(record: NotificationRecord, domain: string, status: Status | null): Notification {
  return {
    id: record.id,
    type: record.type,
    created_at: isoOf(record.created_at),
    account: presentAccount(record.account, domain),
    ...(status === null ? {} : { status }),
  };
}

export function presentConversation(record: ConversationRecord, domain: string, viewerId: string): Conversation {
  return {
    id: record.id,
    unread: record.unread,
    accounts: record.accounts.map((account) => presentAccount(account, domain)),
    last_status: record.lastStatus === null ? null : presentStatus(record.lastStatus, domain, viewerId),
  };
}

// A status's versions, oldest first. edits_json keeps each version's attachments as the rows they were.
export function statusVersions(record: StatusRecord, domain: string): EditVersion[] {
  const stored = JSON.parse(record.edits_json) as (Omit<EditVersion, "media_attachments"> & {
    media_attachments: MediaRow[];
  })[];
  return stored.map((version) => ({
    ...version,
    media_attachments: version.media_attachments.map((media) => presentMedia(media, domain)),
  }));
}

export function presentHistory(record: StatusRecord, domain: string): StatusEdit[] {
  const account = presentAccount(record.account, domain);
  return statusVersions(record, domain).map((version) => ({ ...version, account }));
}

// A hashtag by the name status_tags indexes it under. `following` is said to a viewer only.
export function presentTag(name: string, domain: string, following?: boolean) {
  const tag = { name, url: `https://${domain}/tags/${encodeURIComponent(name)}`, history: [] };
  return following === undefined ? tag : { ...tag, following };
}

// An account's featured hashtags, each with the name status_tags indexes it under. `state` is read with its tag use.
export function presentFeaturedTags(
  state: AccountState,
  username: string,
  domain: string,
): { key: string; featured: FeaturedTag }[] {
  return state.featuredTags.map(({ id, name }) => {
    const key = normalizeTag(name);
    const use = state.tagUse?.featured[key];
    const lastStatusAt = use?.lastStatusAt ?? null;
    const featured = {
      id,
      name,
      url: `https://${domain}/@${username}/tagged/${encodeURIComponent(key)}`,
      statuses_count: String(use?.statuses ?? 0),
      last_status_at: lastStatusAt === null ? null : isoOf(lastStatusAt).slice(0, 10),
    };
    return { key, featured };
  });
}

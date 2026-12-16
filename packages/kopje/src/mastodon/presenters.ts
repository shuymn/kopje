import { escapeUTF8 } from "entities/escape";

import type { StatusRecord, StoredAccount } from "../core/model";
import { isDistributable } from "../core/visibility";
import { DEFAULT_AVATAR, DEFAULT_HEADER } from "../platform/brand-assets";
import {
  type Account,
  type AccountField,
  type CredentialAccount,
  type CustomEmoji,
  type EditVersion,
  type Mention,
  OWNER_ROLE,
  type QuoteApproval,
  type QuotePolicyName,
  type Role,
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

function fieldHtml(value: string): string {
  const text = escapeUTF8(value);
  return /^https?:\/\/\S+$/.test(value)
    ? `<a href="${text}" rel="me nofollow noopener" target="_blank">${text}</a>`
    : text;
}

// An account's address as Mastodon writes it: the username alone for a local account.
export function acctOf(account: { username: string; domain: string | null }): string {
  return account.domain === null ? account.username : `${account.username}@${account.domain}`;
}

export function presentAccount(row: StoredAccount, domain: string): Account {
  const avatar = row.avatar_remote_url ?? `https://${domain}${DEFAULT_AVATAR}`;
  const header = row.header_remote_url ?? `https://${domain}${DEFAULT_HEADER}`;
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
    fields: row.domain === null ? fields.map((field) => ({ ...field, value: fieldHtml(field.value) })) : fields,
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
      follow_requests_count: 0,
      hide_collections: row.hide_collections === 1,
      discoverable: row.discoverable === 1,
      indexable: row.indexable === 1,
      attribution_domains: JSON.parse(row.attribution_domains_json) as string[],
      quote_policy: row.quote_policy as QuotePolicyName,
    },
    role: row.role === "owner" ? OWNER_ROLE : USER_ROLE,
  };
}

// Who may quote the status: its author always, and others when it is public or unlisted and the author's policy lets
// everyone. A followers-only policy admits nobody else until follows exist (M2).
function quoteApproval(record: StatusRecord, viewerId: string | null): QuoteApproval {
  const policy = record.account.quote_policy as QuotePolicyName;
  const open = isDistributable(record.visibility);
  const author = viewerId === record.account_id && record.visibility !== "direct";
  return {
    automatic: !open || policy === "nobody" ? [] : [policy],
    manual: [],
    current_user: author || (viewerId !== null && open && policy === "public") ? "automatic" : "denied",
  };
}

// `viewerId` is null for an anonymous viewer, who gets no viewer-relative fields.
export function presentStatus(record: StatusRecord, domain: string, viewerId: string | null): Status {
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
    reblog: null,
    application: record.application_json === null ? null : (JSON.parse(record.application_json) as StatusApplication),
    account: presentAccount(record.account, domain),
    media_attachments: [],
    mentions: JSON.parse(record.mentions_json) as Mention[],
    tags: JSON.parse(record.tags_json) as Tag[],
    emojis: JSON.parse(record.emojis_json) as CustomEmoji[],
    quote: null,
    quote_approval: quoteApproval(record, viewerId),
    card: null,
    poll: null,
  };
  return viewerId === null
    ? status
    : { ...status, favourited: false, reblogged: false, muted: false, bookmarked: false };
}

// A status's versions, oldest first.
export function statusVersions(record: StatusRecord): EditVersion[] {
  return JSON.parse(record.edits_json) as EditVersion[];
}

export function presentHistory(record: StatusRecord, domain: string): StatusEdit[] {
  const account = presentAccount(record.account, domain);
  return statusVersions(record).map((version) => ({ ...version, account }));
}

// The entry edits_json keeps for a local status's text as written at `at`.
export function statusVersion(content: { html: string; spoilerText: string; sensitive: boolean }, at: number) {
  const version: EditVersion = {
    content: content.html,
    spoiler_text: content.spoilerText,
    sensitive: content.sensitive,
    created_at: isoOf(at),
    poll: null,
    media_attachments: [],
    emojis: [],
  };
  return JSON.stringify(version);
}

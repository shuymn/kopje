import { escapeUTF8 } from "entities/escape";

import type { StoredAccount } from "../core/model";
import { DEFAULT_AVATAR, DEFAULT_HEADER } from "../platform/brand-assets";
import {
  type Account,
  type AccountField,
  type CredentialAccount,
  type CustomEmoji,
  OWNER_ROLE,
  type QuotePolicyName,
  type Role,
  type Visibility,
} from "./types";

// Mastodon JSON from normalized CoreStore rows. Pure: the Worker reads the rows, then presents them here.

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

export function presentAccount(row: StoredAccount, domain: string): Account {
  const avatar = row.avatar_remote_url ?? `https://${domain}${DEFAULT_AVATAR}`;
  const header = row.header_remote_url ?? `https://${domain}${DEFAULT_HEADER}`;
  const fields = JSON.parse(row.fields_json) as AccountField[];
  return {
    id: row.id,
    username: row.username,
    acct: row.domain === null ? row.username : `${row.username}@${row.domain}`,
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
    last_status_at: null,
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

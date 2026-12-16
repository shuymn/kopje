import type { Account, CustomEmoji, MediaAttachment, Status } from "../../src/mastodon/types";
import { ORIGIN } from "../pages";

export const CREATED = "2026-10-20T09:30:00.000Z";

export function customEmoji(shortcode: string, url: string): CustomEmoji {
  return { shortcode, url, static_url: url, visible_in_picker: true };
}

export function account(fields: Partial<Account> = {}): Account {
  return {
    id: "1",
    username: "alice",
    acct: "alice",
    display_name: "Alice",
    locked: false,
    bot: false,
    discoverable: true,
    indexable: false,
    group: false,
    created_at: CREATED,
    note: "",
    url: `${ORIGIN}/@alice`,
    uri: `${ORIGIN}/users/alice`,
    avatar: `${ORIGIN}/assets/avatar.jpg`,
    avatar_static: `${ORIGIN}/assets/avatar.jpg`,
    avatar_description: "",
    header: `${ORIGIN}/assets/header.jpg`,
    header_static: `${ORIGIN}/assets/header.jpg`,
    header_description: "",
    followers_count: 0,
    following_count: 0,
    statuses_count: 0,
    last_status_at: "2026-10-20",
    hide_collections: false,
    show_media: true,
    show_media_replies: true,
    show_featured: true,
    emojis: [],
    fields: [],
    ...fields,
  };
}

export function status(id: string, fields: Partial<Status> = {}): Status {
  return {
    id,
    created_at: CREATED,
    in_reply_to_id: null,
    in_reply_to_account_id: null,
    sensitive: false,
    spoiler_text: "",
    visibility: "public",
    language: "en",
    uri: `${ORIGIN}/users/alice/statuses/${id}`,
    url: `${ORIGIN}/@alice/${id}`,
    replies_count: 0,
    reblogs_count: 0,
    favourites_count: 0,
    quotes_count: 0,
    edited_at: null,
    content: "<p>A post.</p>",
    reblog: null,
    account: account(),
    media_attachments: [],
    mentions: [],
    tags: [],
    emojis: [],
    quote: null,
    quote_approval: { automatic: ["public"], manual: [], current_user: "unknown" },
    card: null,
    poll: null,
    ...fields,
  };
}

export function media(id: string, fields: Partial<MediaAttachment> = {}): MediaAttachment {
  return {
    id,
    type: "image",
    url: `${ORIGIN}/media/${id}/full.png`,
    preview_url: `${ORIGIN}/media/${id}/small.png`,
    remote_url: null,
    preview_remote_url: null,
    text_url: null,
    meta: { small: { width: 640, height: 360, size: "640x360", aspect: 640 / 360 } },
    description: `Attachment ${id}`,
    blurhash: null,
    ...fields,
  };
}

import type { FilterAction } from "../core/filters";
import { MAX_PINNED_STATUSES, type NotificationType } from "../core/model";
import type { PushPolicy } from "../core/push";
import type { Visibility } from "../core/visibility";

// Canonical Mastodon REST API entity types and input limits shared by Worker presenters, REST handlers, and Web SSR.

export type { Visibility };
export { EMOJI_SHORTCODE, isEmojiUrl } from "../core/stored";

export const MAX_DISPLAY_NAME = 40;
export const MAX_RAW_LENGTH = 10_000;
export const MAX_FIELDS = 4;
export const MAX_FIELD_NAME = 255;
export const MAX_FIELD_VALUE = 255;
export const MAX_NOTE_LENGTH = 500;
export const PROFILE_DESCRIPTION_LIMIT = 150;
export const APP_NAME_LIMIT = 60;

// configuration.accounts of /api/v1/instance and /api/v2/instance.
export const ACCOUNT_LIMITS = {
  max_featured_tags: 10,
  max_pinned_statuses: MAX_PINNED_STATUSES,
  max_profile_fields: MAX_FIELDS,
  profile_field_name_limit: MAX_FIELD_NAME,
  profile_field_value_limit: MAX_FIELD_VALUE,
  max_display_name_length: MAX_DISPLAY_NAME,
  max_note_length: MAX_NOTE_LENGTH,
};
// configuration.polls of both instance documents: a poll's choices, and its duration in seconds.
export const POLL_LIMITS = {
  max_options: 4,
  max_characters_per_option: 50,
  min_expiration: 300,
  max_expiration: 2_629_746,
};
export const APP_WEBSITE_LIMIT = 2000;
export const LOCAL_USERNAME_BYTES = 64;
// What /setup and an invitation accept for a new local account.
export const NEW_USERNAME = /^[A-Za-z0-9_]{1,30}$/;
export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;

export type CustomEmoji = {
  shortcode: string;
  url: string;
  static_url: string;
  visible_in_picker: boolean;
  category?: string;
};

export type AccountField = {
  name: string;
  value: string;
  verified_at: string | null;
};

export type AccountRole = {
  id: string;
  name: string;
  color: string;
};

export type Role = {
  id: string;
  name: string;
  permissions: string;
  color: string;
  highlighted: boolean;
};

export const OWNER_ROLE: Role = {
  id: "3",
  name: "Owner",
  permissions: "0",
  color: "",
  highlighted: true,
};

export type QuotePolicyName = "public" | "followers" | "nobody";
export type QuotePolicyFlag = "public" | "followers" | "following";
export type ApiQuoteState = "pending" | "accepted" | "rejected" | "revoked" | "deleted" | "unauthorized";

export type Account = {
  id: string;
  username: string;
  acct: string;
  display_name: string;
  locked: boolean;
  bot: boolean;
  discoverable: boolean | null;
  indexable: boolean;
  group: boolean;
  created_at: string;
  note: string;
  url: string;
  uri: string;
  avatar: string;
  avatar_static: string;
  avatar_description: string;
  header: string;
  header_static: string;
  header_description: string;
  followers_count: number;
  following_count: number;
  statuses_count: number;
  last_status_at: string | null;
  hide_collections: boolean | null;
  show_media: boolean;
  show_media_replies: boolean;
  show_featured: boolean;
  emojis: CustomEmoji[];
  fields: AccountField[];
  noindex?: boolean;
  moved?: Account;
  roles?: AccountRole[];
  suspended?: true;
};

export type CredentialAccount = Account & {
  source: {
    privacy: Visibility;
    sensitive: boolean;
    language: string | null;
    note: string;
    fields: AccountField[];
    follow_requests_count: number;
    hide_collections: boolean;
    discoverable: boolean | null;
    indexable: boolean;
    attribution_domains: string[];
    quote_policy: QuotePolicyName;
  };
  role: Role;
};

export type MediaSize = { width: number; height: number; size: string; aspect: number };

export type PlayableFacts = { frame_rate?: string; duration?: number; bitrate?: number };

export type MediaMeta = {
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
  withheld?: true;
};

export type Mention = { id: string; username: string; url: string; acct: string };

export type Tag = { name: string; url: string };

export type Relationship = {
  id: string;
  following: boolean;
  showing_reblogs: boolean;
  notifying: boolean;
  languages: string[] | null;
  followed_by: boolean;
  blocking: boolean;
  blocked_by: boolean;
  muting: boolean;
  muting_notifications: boolean;
  requested: boolean;
  requested_by: boolean;
  domain_blocking: boolean;
  endorsed: boolean;
  note: string;
};

export type Poll = {
  id: string;
  expires_at: string | null;
  expired: boolean;
  multiple: boolean;
  votes_count: number;
  voters_count: number | null;
  options: { title: string; votes_count: number | null }[];
  emojis: CustomEmoji[];
  voted?: boolean;
  own_votes?: number[];
};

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
  authors: { name: string; url: string; account: null }[];
};

export type QuoteApproval = {
  automatic: QuotePolicyFlag[];
  manual: QuotePolicyFlag[];
  current_user: "automatic" | "manual" | "unknown" | "denied";
};

export type Quote = { state: ApiQuoteState; quoted_status: Status | null };
export type ShallowQuote = { state: ApiQuoteState; quoted_status_id: string | null };

export type FilterResult = {
  filter: {
    id: string;
    title: string;
    context: string[];
    expires_at: string | null;
    filter_action: FilterAction;
  };
  keyword_matches: string[] | null;
  status_matches: string[] | null;
};

export type StatusApplication = { name: string; website: string | null };

export type Status = {
  id: string;
  created_at: string;
  in_reply_to_id: string | null;
  in_reply_to_account_id: string | null;
  sensitive: boolean;
  spoiler_text: string;
  visibility: Visibility;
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
  quote: Quote | ShallowQuote | null;
  quote_approval: QuoteApproval;
  card: PreviewCard | null;
  poll: Poll | null;
};

export type Conversation = { id: string; unread: boolean; accounts: Account[]; last_status: Status | null };

// An account on the token's list of mutes.
export type MutedAccount = Account & { mute_expires_at: string | null };

export type Notification = {
  id: string;
  type: NotificationType;
  created_at: string;
  account: Account;
  status?: Status;
};

export type PartialAccount = Pick<Account, "id" | "acct" | "url" | "avatar" | "avatar_static" | "locked" | "bot">;

// Mastodon sends the page_* fields only for a group listed in a page, not for one read by its key.
export type NotificationGroup = {
  group_key: string;
  notifications_count: number;
  type: NotificationType;
  most_recent_notification_id: string;
  page_min_id?: string;
  page_max_id?: string;
  latest_page_notification_at?: string;
  sample_account_ids: string[];
  status_id?: string;
};

export type GroupedNotifications = {
  accounts: Account[];
  partial_accounts?: PartialAccount[];
  statuses: Status[];
  notification_groups: NotificationGroup[];
};

export type WebPushSubscription = {
  id: string;
  endpoint: string;
  standard: boolean;
  alerts: Record<string, boolean>;
  policy: PushPolicy;
  server_key: string;
};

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

export type EditVersion = Omit<StatusEdit, "account">;

export type FeaturedTag = {
  id: string;
  name: string;
  url: string;
  statuses_count: string;
  last_status_at: string | null;
};

export type InstanceRule = {
  id: string;
  text: string;
  hint: string;
  translations: Record<string, { text: string; hint: string }>;
};

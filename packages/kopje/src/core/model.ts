import type { StoredFilter } from "./filters";
import type { NewPoll } from "./poll";
import type { QuoteAnswer, QuoteClaim, QuotePolicy, QuoteState, RemoteQuote } from "./quotes";
import type { FollowActivity, FollowState } from "./reducers/follow";
import type { Visibility } from "./visibility";

// Normalized CoreStore rows as the Worker reads them (migrations/0001_init.sql). Booleans are 0 | 1, times are epoch ms.

export type AccountRow = {
  id: string;
  is_local: number;
  username: string;
  domain: string | null;
  uri: string;
  url: string;
  inbox_uri: string | null;
  shared_inbox_uri: string | null;
  outbox_uri: string | null;
  followers_uri: string | null;
  following_uri: string | null;
  public_key_id: string | null;
  public_key_pem: string | null;
  display_name: string;
  bio_raw: string;
  bio_html: string;
  avatar_key: string | null;
  avatar_remote_url: string | null;
  avatar_description: string;
  header_key: string | null;
  header_remote_url: string | null;
  header_description: string;
  fields_json: string;
  emojis_json: string;
  attribution_domains_json: string;
  locked: number;
  bot: number;
  discoverable: number;
  indexable: number;
  hide_collections: number;
  default_privacy: string;
  default_sensitive: number;
  default_language: string | null;
  quote_policy: string;
  moved_to_uri: string | null;
  also_known_as_json: string;
  followers_count: number;
  following_count: number;
  statuses_count: number;
  created_at: number;
  updated_at: number;
};

// An account with its local credentials (null for a remote account), the time of its latest public or unlisted
// status, the follow requests waiting for its answer, and the account moved_to_uri names when CoreStore holds it
// (whose own `moved` is not followed further).
export type StoredAccount = AccountRow & {
  email: string | null;
  role: string | null;
  domain_blocks_json: string | null;
  last_status_at: number | null;
  follow_requests_count: number;
  moved: StoredAccount | null;
};

export type InstanceRow = {
  domain: string | null;
  title: string;
  short_description: string;
  extended_description: string;
  contact_email: string;
  privacy_policy_html: string;
  privacy_updated_at: number | null;
  terms_html: string;
  terms_updated_at: number | null;
  terms_effective_date: string | null;
  rules_json: string;
  custom_emojis_json: string;
  admin_account_id: string | null;
  access_team_domain: string | null;
  access_account_id: string | null;
  access_login_aud: string | null;
  access_admin_aud: string | null;
  service_token_client_id: string | null;
  setup_draft_json: string | null;
  last_cron_at: number | null;
  last_queue_probe_at: number | null;
  last_gc_at: number | null;
  instance_wrapped_privkey: string | null;
  instance_pubkey_pem: string | null;
};

// `statuses` counts the local accounts' statuses.
export type InstanceState = { config: InstanceRow; admin: StoredAccount | null; members: string[]; statuses: number };

// A local account's signing key as local_credentials keeps it: the private key wrapped under USER_KEK.
export type NewKey = { wrapped_privkey: string; pubkey_pem: string };

export type NewLocalAccount = NewKey & { username: string; email: string };

export type OAuthAppRow = {
  client_id: string;
  client_secret_hash: string;
  name: string;
  website: string | null;
  redirect_uris_json: string;
  scopes: string;
  created_at: number;
};

export type OAuthCodeRow = {
  code_hash: string;
  client_id: string;
  account_id: string;
  redirect_uri: string;
  scopes: string;
  code_challenge: string | null;
  created_at: number;
  expires_at: number;
};

export type OAuthTokenRow = {
  token_hash: string;
  client_id: string;
  account_id: string | null;
  scopes: string;
  created_at: number;
};

// Who a web session or a Bearer token acts as; an app token (client_credentials) has no account.
export type Principal = { account: StoredAccount | null; scopes: string; app: OAuthAppRow | null };

export type Revocation =
  | { tokenHash: string; clientId: string }
  | { accountId: string; clientId: string }
  | { accountId: string; sessionHash: string; others: boolean };

export type Invitation = { email: string; username: string; created_at: number };

export type StatusRow = {
  id: string;
  uri: string;
  url: string | null;
  account_id: string;
  is_local: number;
  in_reply_to_id: string | null;
  in_reply_to_account_id: string | null;
  in_reply_to_uri: string | null;
  replies_uri: string | null;
  reblog_of_id: string | null;
  quote_id: string | null;
  quote_uri: string | null;
  quote_state: QuoteState | null;
  quote_policy: string;
  quote_approval_uri: string | null;
  quote_request_uri: string | null;
  content_raw: string;
  content_html: string;
  spoiler_text: string;
  visibility: Visibility;
  sensitive: number;
  language: string | null;
  mentions_json: string;
  tags_json: string;
  emojis_json: string;
  edits_json: string;
  poll_json: string | null;
  card_json: string | null;
  application_json: string | null;
  replies_count: number;
  reblogs_count: number;
  favourites_count: number;
  quotes_count: number;
  created_at: number;
  edited_at: number | null;
  fetched_at: number | null;
};

// A status's attachment, or an upload not on a status yet. A local upload names its R2 objects in storage_key and
// preview_key (`<token>/<full|small>.<ext>`); another server's names its remote_url.
export type MediaRow = {
  id: string;
  account_id: string;
  status_id: string | null;
  position: number;
  type: string;
  mime_type: string;
  storage_key: string | null;
  preview_key: string | null;
  remote_url: string | null;
  preview_remote_url: string | null;
  state: string;
  description: string;
  blurhash: string | null;
  meta_json: string;
  created_at: number;
};

// A local upload as the Worker stored it in R2.
export type NewMedia = Pick<
  MediaRow,
  "account_id" | "type" | "mime_type" | "storage_key" | "preview_key" | "description" | "blurhash" | "meta_json"
>;

export type MediaPatch = Partial<Pick<MediaRow, "description" | "preview_key" | "meta_json">>;

// An attachment of another server's note, which stays on that server.
export type RemoteMedia = Pick<
  MediaRow,
  "type" | "mime_type" | "remote_url" | "description" | "blurhash" | "meta_json"
>;

// The status a reply answers, given only when the viewer may read it.
export type ParentRef = { url: string | null; username: string; domain: string | null };

// What accounts marked a status with: the viewer's bookmark, its author's pin, and the viewer's mute of its thread.
export type StatusMarks = { bookmarked: boolean; pinned: boolean; muted: boolean };

// A boost carries its original in `reblog`, read only with it. `favourited`, `reblogged`, `bookmarked` and `muted`
// are the viewer's own and false for an anonymous one. `media` is in the order the status shows it.
export type StatusRecord = StatusRow &
  StatusMarks & {
    account: StoredAccount;
    media: MediaRow[];
    parent: ParentRef | null;
    reblog: StatusRecord | null;
    quoted: StatusRecord | null;
    quotedReadable: boolean;
    quotable: boolean;
    favourited: boolean;
    reblogged: boolean;
  };

export type StatusContext = { ancestors: StatusRecord[]; descendants: StatusRecord[] };

// A local status's text as the Worker validated and rendered it. `tags` are the lowercase names status_tags indexes,
// and `version` is this text's entry in edits_json, written at `at`. `mediaIds` are the author's uploads the status
// shows, in order; CoreStore adds them to the version as it attaches them. A status has a poll or media, never both.
export type StatusDraft = {
  mediaIds: string[];
  poll: NewPoll | null;
  quotePolicy: QuotePolicy | null;
  content: Pick<
    StatusRow,
    | "content_raw"
    | "content_html"
    | "spoiler_text"
    | "sensitive"
    | "language"
    | "mentions_json"
    | "tags_json"
    | "emojis_json"
  >;
  tags: string[];
  version: string;
  at: number;
};

export type NewStatus = StatusDraft & {
  accountId: string;
  visibility: Visibility;
  inReplyToId: string | null;
  quotedStatusId: string | null;
  applicationJson: string | null;
  idempotencyHash: string | null;
};

// "missing" also when the account may not read the status; "forbidden" when it may but is not the author.
export type StatusRefusal = "missing" | "forbidden";

// A media id that names no upload of the author's, or one already on another status or kept by a scheduled one.
export type MediaRefusal = "media";

export type AccountHandle = { username: string; domain: string | null };

export type RemoteAccount = Pick<
  AccountRow,
  | "uri"
  | "url"
  | "username"
  | "inbox_uri"
  | "shared_inbox_uri"
  | "outbox_uri"
  | "followers_uri"
  | "following_uri"
  | "public_key_id"
  | "public_key_pem"
  | "display_name"
  | "bio_html"
  | "avatar_remote_url"
  | "header_remote_url"
  | "fields_json"
  | "emojis_json"
  | "locked"
  | "bot"
  | "discoverable"
  | "indexable"
  | "moved_to_uri"
  | "also_known_as_json"
  | "created_at"
  | "updated_at"
> & { domain: string };

export type RemoteStatus = Pick<
  StatusRow,
  | "uri"
  | "url"
  | "in_reply_to_uri"
  | "replies_uri"
  | "content_html"
  | "spoiler_text"
  | "visibility"
  | "sensitive"
  | "language"
  | "tags_json"
  | "emojis_json"
  | "poll_json"
  | "created_at"
  | "edited_at"
>;

// A note as another server wrote it. `tags` are the lowercase names status_tags indexes, `mentionUris` the actors its
// Mention tags name, and `version` this text's entry in edits_json.
export type RemoteNote = {
  status: RemoteStatus;
  tags: string[];
  mentionUris: string[];
  media: RemoteMedia[];
  quote: RemoteQuote;
  version: string;
};

export type RemoteObject = { account: RemoteAccount; status: RemoteNote | null };

export type CachedRemote = { account: StoredAccount | null; status: StatusRecord | null };

export type SigningKey = { keyId: string; wrappedPrivkey: string };

export type FollowAction = {
  kind: "request" | "unfollow" | "authorize" | "refuse";
  followerId: string;
  targetId: string;
};

export type FollowOutcome = {
  follower: StoredAccount;
  target: StoredAccount;
  state: FollowState | null;
  changed: boolean;
  sends: { activity: FollowActivity; followUri: string }[];
};

// "forbidden" for a follow one of the two accounts' blocks rules out.
export type FollowRefusal = "forbidden";

// `objectUri` is the Follow an Accept or a Reject answers, and the Follow, Like, Announce or Block an Undo takes
// back. A Move's `target` is the account its actor says it moved to, as that account's server describes it now. A
// note's `choice` is its name, which makes it a vote when the note answers a local poll that has that choice.
export type InboundActivity = { id: string; actorUri: string } & (
  | { kind: "follow"; targetUri: string }
  | { kind: "accept" | "reject"; objectUri: string; resultUri: string | null }
  | { kind: "quote-request"; targetUri: string; note: RemoteNote }
  | { kind: "undo"; objectUri: string }
  | { kind: "update"; account: RemoteAccount }
  | { kind: "delete"; targetUri: string }
  | { kind: "note"; change: "create" | "update"; note: RemoteNote; choice: string | null }
  | { kind: "like"; targetUri: string }
  | { kind: "announce"; targetUri: string; visibility: "public" | "unlisted" }
  | { kind: "block"; targetUri: string }
  | { kind: "move"; target: RemoteAccount }
);

// What an inbound activity's commit asks to send: the answers to the follows it changed, and the local poll a vote
// was counted in, whose audience learns the new tally. `stored` is the remote account or note it wrote.
export type InboundOutcome = {
  follows: FollowOutcome[];
  tallied: StatusRecord | null;
  stored: CachedRemote;
  quoteAnswer: QuoteAnswer | null;
  quoteClaim: QuoteClaim | null;
};

// A page of a list that orders by id, newest first: below max_id, or above since_id or min_id.
export type PageBounds = { maxId: string | null; sinceId: string | null; minId: string | null; limit: number };

// The accounts a local account blocks, mutes for now, or endorses on its profile.
export type RelationList = "blocks" | "mutes" | "endorsements";

// `listId` asks for the members of that list of the account's.
export type FollowListQuery = PageBounds & {
  accountId: string;
  list: "followers" | "following" | "requests" | RelationList | { listId: string };
};

// The accounts that boosted or favourited a status, as `viewerId` may read it.
export type InteractorsQuery = PageBounds & {
  statusId: string;
  list: "reblogs" | "favourites";
  viewerId: string | null;
};

export type AccountPage = { accounts: StoredAccount[]; more: boolean };

export type SearchQuery = { text: string; tag: string; viewerId: string | null; limit: number };

export type SearchHits = { accounts: StoredAccount[]; statuses: StatusRecord[]; hashtags: string[] };

export const MAX_PINNED_STATUSES = 5;

// A mark set on a status or taken off it. A mute marks the whole thread the status is in.
export type FlagAction = "bookmark" | "unbookmark" | "pin" | "unpin" | "mute" | "unmute";

// A pin of a status that is not the account's own public or unlisted one, or one past MAX_PINNED_STATUSES.
export type FlagRefusal = "unpinnable" | "pin-limit";

// A boost's id stands for its original. `visibility` is the one asked for a boost, null for the account's default;
// a vote's `choices` are indices of the poll's options.
export type InteractionAction = { accountId: string; statusId: string } & (
  | { kind: "favourite" | "unfavourite" | "reblog" | "unreblog" | FlagAction; visibility: Visibility | null }
  | { kind: "vote"; choices: number[] }
);

// `status` is what the endpoint answers with: the boost after a reblog, otherwise `target`, the status acted on.
// `likeUri` and `boost` name the Like or the Announce the action made or took back; both are null when it changed
// nothing.
export type InteractionOutcome = {
  status: StatusRecord;
  target: StatusRecord;
  likeUri: string | null;
  boost: Pick<StatusRow, "uri" | "visibility" | "created_at"> | null;
};

// Who an activity is delivered to; a local account among them receives nothing.
export type Audience = {
  // The local account whose accepted followers on other servers receive it, each server once at its shared inbox.
  followersOf: string | null;
  // Accounts reached at their server's shared inbox when it has one.
  shared: string[];
  // Accounts reached at their own inbox only.
  personal: string[];
};

// A `poll` notification tells a poll's author and its voters that it ended; its actor is the author.
export type NotificationType =
  | "mention"
  | "status"
  | "reblog"
  | "favourite"
  | "follow"
  | "follow_request"
  | "update"
  | "poll"
  | "quote"
  | "quoted_update";

export type NotificationRecord = {
  id: string;
  type: NotificationType;
  created_at: number;
  account: StoredAccount;
  status: StatusRecord | null;
};

// `id` asks for that one notification; `types` null for every type.
export type NotificationQuery = PageBounds & {
  accountId: string;
  id: string | null;
  types: string[] | null;
  excludeTypes: string[];
  fromAccountId: string | null;
};

export type NotificationPage = { notifications: NotificationRecord[]; more: boolean };

// A local account's conversation: the other accounts its direct statuses are exchanged with (itself when there is
// none) and the latest of those statuses the account may still read. `cursor` is what a list of them is paged by.
export type ConversationRecord = {
  id: string;
  unread: boolean;
  accounts: StoredAccount[];
  lastStatus: StatusRecord | null;
  cursor: string;
};

// What the streams tell one local account: a status as that account reads it, new or edited, a deleted status as it
// was, a notification, or a conversation a direct status moved. `home` says the status belongs on the account's
// home timeline and `lists` names the lists of the account's whose timelines it belongs on. `filters` are the
// account's own, for the Worker to apply.
export type LiveEvent =
  | {
      event: "update" | "status.update";
      accountId: string;
      home: boolean;
      lists: string[];
      filters: StoredFilter[];
      status: StatusRecord;
    }
  | { event: "delete"; accountId: string; home: boolean; lists: string[]; status: StatusRow }
  | { event: "notification"; accountId: string; filters: StoredFilter[]; notification: NotificationRecord }
  | { event: "conversation"; accountId: string; conversation: ConversationRecord };

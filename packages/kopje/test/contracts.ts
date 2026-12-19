import * as v from "valibot";

import { MARKER_TIMELINES } from "../src/core/account-state";
import { FILTER_ACTIONS, FILTER_CONTEXTS, type StoredFilter } from "../src/core/filters";
import { REPLIES_POLICIES } from "../src/core/lists";
import type { NotificationType } from "../src/core/model";
import { PUSH_POLICIES } from "../src/core/push";
import { API_VISIBILITIES } from "../src/core/visibility";
import type * as Entity from "../src/mastodon/types";

// Executable wire contracts for the Mastodon REST API: what a strict client decoder may rely on in every 200 JSON
// answer of /api/v1 and /api/v2. Every object is strict, so a key no contract names fails as loudly as a missing one.
// Each entity schema `satisfies` its type in src/mastodon/types.ts: a schema may promise more than the type does
// (the presenters never answer null where the type merely allows it), never something the type contradicts.

type SchemaOf<T> = v.GenericSchema<unknown, T>;

const id = v.pipe(v.string(), v.regex(/^[0-9]+$/, "is not a numeric id"));
const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const httpUrl = v.pipe(v.string(), v.regex(/^https?:\/\//, "is not an http(s) URL"));
const isoTime = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "is not an ISO 8601 time in UTC"),
);
const isoDate = v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/, "is not an ISO 8601 date"));
const empty = v.strictObject({});
const emptyList = v.pipe(v.array(v.unknown()), v.length(0));

const customEmoji = v.strictObject({
  shortcode: v.string(),
  url: v.string(),
  static_url: v.string(),
  visible_in_picker: v.boolean(),
  category: v.exactOptional(v.string()),
}) satisfies SchemaOf<Entity.CustomEmoji>;

const accountField = v.strictObject({
  name: v.string(),
  value: v.string(),
  verified_at: v.nullable(v.string()),
}) satisfies SchemaOf<Entity.AccountField>;

const accountEntries = {
  id,
  username: v.string(),
  acct: v.string(),
  display_name: v.string(),
  locked: v.boolean(),
  bot: v.boolean(),
  discoverable: v.boolean(),
  indexable: v.boolean(),
  group: v.boolean(),
  created_at: isoTime,
  note: v.string(),
  url: httpUrl,
  uri: httpUrl,
  avatar: httpUrl,
  avatar_static: httpUrl,
  avatar_description: v.string(),
  header: httpUrl,
  header_static: httpUrl,
  header_description: v.string(),
  followers_count: count,
  following_count: count,
  statuses_count: count,
  last_status_at: v.nullable(isoDate),
  hide_collections: v.boolean(),
  show_media: v.boolean(),
  show_media_replies: v.boolean(),
  show_featured: v.boolean(),
  emojis: v.array(customEmoji),
  fields: v.array(accountField),
};

// The account `moved` names is told without the one it moved to in turn.
const account = v.strictObject({
  ...accountEntries,
  moved: v.exactOptional(v.strictObject(accountEntries)),
}) satisfies SchemaOf<Entity.Account>;

const role = v.strictObject({
  id: v.string(),
  name: v.string(),
  permissions: v.string(),
  color: v.string(),
  highlighted: v.boolean(),
}) satisfies SchemaOf<Entity.Role>;

const visibility = v.picklist(API_VISIBILITIES);

const credentialAccount = v.strictObject({
  ...account.entries,
  source: v.strictObject({
    privacy: visibility,
    sensitive: v.boolean(),
    language: v.nullable(v.string()),
    note: v.string(),
    fields: v.array(accountField),
    follow_requests_count: count,
    hide_collections: v.boolean(),
    discoverable: v.boolean(),
    indexable: v.boolean(),
    attribution_domains: v.array(v.string()),
    quote_policy: v.picklist(["public", "followers", "nobody"]),
  }),
  role,
}) satisfies SchemaOf<Entity.CredentialAccount>;

const mutedAccount = v.strictObject({
  ...account.entries,
  mute_expires_at: v.nullable(isoTime),
}) satisfies SchemaOf<Entity.MutedAccount>;

const mediaSize = v.strictObject({ width: v.number(), height: v.number(), size: v.string(), aspect: v.number() });

const mediaAttachment = v.strictObject({
  id,
  type: v.picklist(["image", "video", "gifv", "audio", "unknown"]),
  url: v.nullable(httpUrl),
  preview_url: v.nullable(httpUrl),
  remote_url: v.nullable(httpUrl),
  preview_remote_url: v.nullable(httpUrl),
  text_url: v.null(),
  meta: v.strictObject({
    original: v.exactOptional(
      v.strictObject({
        width: v.exactOptional(v.number()),
        height: v.exactOptional(v.number()),
        size: v.exactOptional(v.string()),
        aspect: v.exactOptional(v.number()),
        frame_rate: v.exactOptional(v.string()),
        duration: v.exactOptional(v.number()),
        bitrate: v.exactOptional(v.number()),
      }),
    ),
    small: v.exactOptional(mediaSize),
    focus: v.exactOptional(v.strictObject({ x: v.number(), y: v.number() })),
  }),
  description: v.nullable(v.string()),
  blurhash: v.nullable(v.string()),
}) satisfies SchemaOf<Entity.MediaAttachment>;

const relationship = v.strictObject({
  id,
  following: v.boolean(),
  showing_reblogs: v.boolean(),
  notifying: v.boolean(),
  languages: v.nullable(v.array(v.string())),
  followed_by: v.boolean(),
  blocking: v.boolean(),
  blocked_by: v.boolean(),
  muting: v.boolean(),
  muting_notifications: v.boolean(),
  requested: v.boolean(),
  requested_by: v.boolean(),
  domain_blocking: v.boolean(),
  endorsed: v.boolean(),
  note: v.string(),
}) satisfies SchemaOf<Entity.Relationship>;

const poll = v.strictObject({
  id,
  expires_at: v.nullable(isoTime),
  expired: v.boolean(),
  multiple: v.boolean(),
  votes_count: count,
  voters_count: v.nullable(count),
  options: v.array(v.strictObject({ title: v.string(), votes_count: v.nullable(count) })),
  emojis: v.array(customEmoji),
  voted: v.exactOptional(v.boolean()),
  own_votes: v.exactOptional(v.array(count)),
}) satisfies SchemaOf<Entity.Poll>;

const previewCard = v.strictObject({
  url: httpUrl,
  title: v.string(),
  description: v.string(),
  language: v.nullable(v.string()),
  type: v.picklist(["link", "photo", "video"]),
  author_name: v.string(),
  author_url: v.string(),
  provider_name: v.string(),
  provider_url: v.string(),
  html: v.string(),
  width: count,
  height: count,
  image: v.nullable(httpUrl),
  image_description: v.string(),
  embed_url: v.literal(""),
  blurhash: v.nullable(v.string()),
  published_at: v.nullable(v.string()),
  authors: v.array(v.strictObject({ name: v.string(), url: v.string(), account: v.null() })),
}) satisfies SchemaOf<Entity.PreviewCard>;

const quotePolicyFlag = v.picklist(["public", "followers", "following"]);

const quoteApproval = v.strictObject({
  automatic: v.array(quotePolicyFlag),
  manual: v.array(quotePolicyFlag),
  current_user: v.picklist(["automatic", "manual", "unknown", "denied"]),
}) satisfies SchemaOf<Entity.QuoteApproval>;

const quoteState = v.picklist(["pending", "accepted", "rejected", "revoked", "deleted", "unauthorized"]);

const shallowQuote = v.strictObject({
  state: quoteState,
  quoted_status_id: v.nullable(id),
}) satisfies SchemaOf<Entity.ShallowQuote>;

const filterContext = v.picklist(FILTER_CONTEXTS);
const filterAction = v.picklist(FILTER_ACTIONS);

const filterResult = v.strictObject({
  filter: v.strictObject({
    id: v.string(),
    title: v.string(),
    context: v.array(filterContext),
    expires_at: v.nullable(isoTime),
    filter_action: filterAction,
  }),
  keyword_matches: v.nullable(v.array(v.string())),
  status_matches: v.nullable(v.array(v.string())),
}) satisfies SchemaOf<Entity.FilterResult>;

const statusEntries = {
  id,
  created_at: isoTime,
  in_reply_to_id: v.nullable(id),
  in_reply_to_account_id: v.nullable(id),
  sensitive: v.boolean(),
  spoiler_text: v.string(),
  visibility,
  language: v.nullable(v.string()),
  uri: httpUrl,
  url: v.nullable(v.string()),
  replies_count: count,
  reblogs_count: count,
  favourites_count: count,
  quotes_count: count,
  edited_at: v.nullable(isoTime),
  favourited: v.exactOptional(v.boolean()),
  reblogged: v.exactOptional(v.boolean()),
  muted: v.exactOptional(v.boolean()),
  bookmarked: v.exactOptional(v.boolean()),
  pinned: v.exactOptional(v.boolean()),
  filtered: v.exactOptional(v.array(filterResult)),
  content: v.exactOptional(v.string()),
  text: v.exactOptional(v.string()),
  application: v.nullable(v.strictObject({ name: v.string(), website: v.nullable(v.string()) })),
  account,
  media_attachments: v.array(mediaAttachment),
  mentions: v.array(v.strictObject({ id, username: v.string(), url: httpUrl, acct: v.string() })),
  tags: v.array(v.strictObject({ name: v.string(), url: httpUrl })),
  emojis: v.array(customEmoji),
  quote_approval: quoteApproval,
  card: v.nullable(previewCard),
  poll: v.nullable(poll),
};

type StatusShape = Pick<Entity.Status, "url" | "reblog" | "media_attachments" | "poll" | "content" | "text">;

// What strict client decoders rely on beyond each field's type. A client such as Pachli reads `url` of every status
// that is not a boost as present, and a boost as an empty wrapper around its original.
function coherent<Status extends StatusShape>(schema: v.GenericSchema<unknown, Status>) {
  return v.pipe(
    schema,
    v.check(
      (status) => (status.reblog === null) === (status.url !== null && /^https?:\/\//.test(status.url)),
      "A status carries an http(s) url exactly when it is not a boost",
    ),
    v.check(
      (status) => status.reblog === null || (status.media_attachments.length === 0 && status.poll === null),
      "A boost carries no media and no poll of its own",
    ),
    v.check(
      (status) => (status.content === undefined) !== (status.text === undefined),
      "A status carries either its content or, once deleted, its text",
    ),
  );
}

// A quoted status is embedded one hop deep: the quote it carries in turn is named by its id alone.
const quotedStatus = coherent(
  v.strictObject({ ...statusEntries, reblog: v.null(), quote: v.nullable(shallowQuote) }),
) satisfies SchemaOf<Entity.Status>;

const quote = v.strictObject({
  state: quoteState,
  quoted_status: v.nullable(quotedStatus),
}) satisfies SchemaOf<Entity.Quote>;

const originalStatus = coherent(
  v.strictObject({ ...statusEntries, reblog: v.null(), quote: v.nullable(quote) }),
) satisfies SchemaOf<Entity.Status>;

const status = coherent(
  v.strictObject({ ...statusEntries, reblog: v.nullable(originalStatus), quote: v.nullable(quote) }),
) satisfies SchemaOf<Entity.Status>;

const statusContext = v.strictObject({ ancestors: v.array(status), descendants: v.array(status) });

const NOTIFICATION_TYPES = [
  "mention",
  "status",
  "reblog",
  "favourite",
  "follow",
  "follow_request",
  "update",
  "poll",
  "quote",
  "quoted_update",
] as const satisfies readonly NotificationType[];

const notificationType = v.picklist(NOTIFICATION_TYPES);

const notification = v.strictObject({
  id,
  type: notificationType,
  created_at: isoTime,
  account,
  status: v.exactOptional(status),
}) satisfies SchemaOf<Entity.Notification>;

const partialAccount = v.strictObject({
  id,
  acct: v.string(),
  url: httpUrl,
  avatar: httpUrl,
  avatar_static: httpUrl,
  locked: v.boolean(),
  bot: v.boolean(),
}) satisfies SchemaOf<Entity.PartialAccount>;

const notificationGroup = v.strictObject({
  group_key: v.string(),
  notifications_count: count,
  type: notificationType,
  most_recent_notification_id: id,
  page_min_id: v.exactOptional(id),
  page_max_id: v.exactOptional(id),
  latest_page_notification_at: v.exactOptional(isoTime),
  sample_account_ids: v.array(id),
  status_id: v.exactOptional(id),
}) satisfies SchemaOf<Entity.NotificationGroup>;

const groupedNotifications = v.strictObject({
  accounts: v.array(account),
  partial_accounts: v.exactOptional(v.array(partialAccount)),
  statuses: v.array(status),
  notification_groups: v.array(notificationGroup),
}) satisfies SchemaOf<Entity.GroupedNotifications>;

const conversation = v.strictObject({
  id,
  unread: v.boolean(),
  accounts: v.array(account),
  last_status: v.nullable(status),
}) satisfies SchemaOf<Entity.Conversation>;

const statusEdit = v.strictObject({
  content: v.string(),
  spoiler_text: v.string(),
  sensitive: v.boolean(),
  created_at: isoTime,
  account,
  poll: v.nullable(v.strictObject({ options: v.array(v.strictObject({ title: v.string() })) })),
  media_attachments: v.array(mediaAttachment),
  emojis: v.array(customEmoji),
}) satisfies SchemaOf<Entity.StatusEdit>;

const featuredTag = v.strictObject({
  id: v.string(),
  name: v.string(),
  url: httpUrl,
  statuses_count: v.pipe(v.string(), v.regex(/^[0-9]+$/)),
  last_status_at: v.nullable(isoDate),
}) satisfies SchemaOf<Entity.FeaturedTag>;

const webPushSubscription = v.strictObject({
  id: v.string(),
  endpoint: httpUrl,
  standard: v.boolean(),
  alerts: v.record(v.string(), v.boolean()),
  policy: v.picklist(PUSH_POLICIES),
  server_key: v.string(),
}) satisfies SchemaOf<Entity.WebPushSubscription>;

const instanceRule = v.strictObject({
  id: v.string(),
  text: v.string(),
  hint: v.string(),
  translations: v.record(v.string(), v.strictObject({ text: v.string(), hint: v.string() })),
}) satisfies SchemaOf<Entity.InstanceRule>;

const list = v.strictObject({
  id,
  title: v.string(),
  replies_policy: v.picklist(REPLIES_POLICIES),
  exclusive: v.boolean(),
});

const filterKeyword = v.strictObject({ id: v.string(), keyword: v.string(), whole_word: v.boolean() });
const filterStatus = v.strictObject({ id: v.string(), status_id: id });

const filter = v.strictObject({
  id: v.string(),
  title: v.string(),
  context: v.array(filterContext),
  filter_action: filterAction,
  expires_at: v.nullable(isoTime),
  keywords: v.array(filterKeyword),
  statuses: v.array(filterStatus),
}) satisfies SchemaOf<Omit<StoredFilter, "expires_at"> & { expires_at: string | null }>;

const legacyFilter = v.strictObject({
  id: v.string(),
  phrase: v.string(),
  context: v.array(filterContext),
  whole_word: v.boolean(),
  expires_at: v.nullable(isoTime),
  irreversible: v.boolean(),
});

// `following` is said to a token's account only.
const hashtag = v.strictObject({
  name: v.string(),
  url: httpUrl,
  history: emptyList,
  following: v.exactOptional(v.boolean()),
});

const marker = v.strictObject({ last_read_id: id, version: count, updated_at: isoTime });
const markers = v.strictObject(Object.fromEntries(MARKER_TIMELINES.map((name) => [name, v.exactOptional(marker)])));

const scheduledStatus = v.strictObject({
  id,
  scheduled_at: isoTime,
  params: v.strictObject({
    text: v.string(),
    spoiler_text: v.string(),
    sensitive: v.boolean(),
    visibility,
    language: v.nullable(v.string()),
    in_reply_to_id: v.nullable(id),
    quoted_status_id: v.nullable(id),
    quote_approval_policy: v.nullable(v.string()),
    media_ids: v.array(id),
    poll: v.nullable(
      v.strictObject({
        options: v.array(v.string()),
        expires_in: count,
        multiple: v.boolean(),
        hide_totals: v.boolean(),
      }),
    ),
    idempotency: v.nullable(v.string()),
  }),
  media_attachments: v.array(mediaAttachment),
});

const application = v.strictObject({
  id: v.string(),
  name: v.string(),
  website: v.nullable(v.string()),
  scopes: v.array(v.string()),
  redirect_uris: v.array(v.string()),
  redirect_uri: v.string(),
  vapid_key: v.exactOptional(v.string()),
});

const registeredApplication = v.strictObject({
  ...application.entries,
  client_id: v.string(),
  client_secret: v.string(),
});

const preferences = v.objectWithRest(
  {
    "posting:default:visibility": visibility,
    "posting:default:sensitive": v.boolean(),
    "posting:default:language": v.nullable(v.string()),
    "reading:expand:media": v.string(),
    "reading:expand:spoilers": v.boolean(),
  },
  v.nullable(v.union([v.string(), v.number(), v.boolean()])),
);

const instanceLimits = {
  accounts: v.strictObject({
    max_featured_tags: count,
    max_pinned_statuses: count,
    max_profile_fields: count,
    profile_field_name_limit: count,
    profile_field_value_limit: count,
    max_display_name_length: count,
    max_note_length: count,
  }),
  statuses: v.strictObject({
    max_characters: count,
    max_media_attachments: count,
    characters_reserved_per_url: count,
  }),
  media_attachments: v.strictObject({
    supported_mime_types: v.array(v.string()),
    image_size_limit: count,
    video_size_limit: count,
  }),
  polls: v.strictObject({
    max_options: count,
    max_characters_per_option: count,
    min_expiration: count,
    max_expiration: count,
  }),
};

const instanceV1 = v.strictObject({
  uri: v.string(),
  title: v.string(),
  short_description: v.string(),
  description: v.string(),
  email: v.string(),
  version: v.string(),
  urls: v.strictObject({ streaming_api: v.pipe(v.string(), v.startsWith("wss://")) }),
  stats: v.strictObject({ user_count: count, status_count: count, domain_count: count }),
  thumbnail: httpUrl,
  languages: v.array(v.string()),
  registrations: v.boolean(),
  approval_required: v.boolean(),
  invites_enabled: v.boolean(),
  configuration: v.strictObject(instanceLimits),
  contact_account: v.nullable(account),
  rules: v.array(instanceRule),
});

const instanceV2 = v.strictObject({
  domain: v.string(),
  title: v.string(),
  version: v.string(),
  source_url: httpUrl,
  description: v.string(),
  usage: v.strictObject({ users: v.strictObject({ active_month: count }) }),
  thumbnail: v.strictObject({
    url: httpUrl,
    blurhash: v.nullable(v.string()),
    versions: v.strictObject({}),
    description: v.string(),
  }),
  icon: v.array(v.strictObject({ src: httpUrl, size: v.string() })),
  languages: v.array(v.string()),
  configuration: v.strictObject({
    urls: v.strictObject({ streaming: v.pipe(v.string(), v.startsWith("wss://")), about: httpUrl }),
    vapid: v.exactOptional(v.strictObject({ public_key: v.string() })),
    ...instanceLimits,
  }),
  registrations: v.strictObject({ enabled: v.boolean(), approval_required: v.boolean(), message: v.null() }),
  api_versions: v.strictObject({ mastodon: count }),
  contact: v.strictObject({ email: v.string(), account: v.nullable(account) }),
  rules: v.array(instanceRule),
});

const search = (hashtags: v.GenericSchema) =>
  v.strictObject({ accounts: v.array(account), statuses: v.array(status), hashtags: v.array(hashtags) });

// POST /api/v1/statuses answers with the status it made, or with the scheduled status it kept for later.
const createdStatus = v.lazy((answer) =>
  typeof answer === "object" && answer !== null && "scheduled_at" in answer ? scheduledStatus : status,
);

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Route = { methods: readonly Method[]; path: RegExp; schema: v.GenericSchema };

// `:id` stands for a numeric id and `:name` for any one segment; `*` for the rest of the path.
function route(methods: Method | readonly Method[], pattern: string, schema: v.GenericSchema): Route {
  const source = pattern.replaceAll(":id", "[0-9]+").replaceAll(":name", "[^/]+").replaceAll("/*", "(?:/.*)?");
  return { methods: typeof methods === "string" ? [methods] : methods, path: new RegExp(`^${source}$`), schema };
}

const STATUS_ACTIONS = "(?:favourite|unfavourite|reblog|unreblog|bookmark|unbookmark|pin|unpin|mute|unmute)";
const ACCOUNT_ACTIONS = "(?:follow|unfollow|block|unblock|mute|unmute|pin|unpin|note)";
const ANY: readonly Method[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

// The first route a request matches names its contract, so a fixed path stands before the pattern that would take it.
const ROUTES: readonly Route[] = [
  route("GET", "/api/v1/instance", instanceV1),
  route("GET", "/api/v2/instance", instanceV2),
  route("GET", "/api/v1/custom_emojis", v.array(customEmoji)),
  route("POST", "/api/v1/apps", registeredApplication),
  route("GET", "/api/v1/apps/verify_credentials", application),

  route("GET", "/api/v1/accounts/verify_credentials", credentialAccount),
  route("PATCH", "/api/v1/accounts/update_credentials", credentialAccount),
  route("GET", "/api/v1/accounts/lookup", account),
  route("GET", "/api/v1/accounts/relationships", v.array(relationship)),
  route("GET", "/api/v1/accounts/:id", account),
  route("GET", "/api/v1/accounts/:id/statuses", v.array(status)),
  route("GET", "/api/v1/accounts/:id/(?:followers|following)", v.array(account)),
  route("GET", "/api/v1/accounts/:id/featured_tags", v.array(featuredTag)),
  route("GET", "/api/v1/accounts/:id/lists", v.array(list)),
  route("POST", `/api/v1/accounts/:id/${ACCOUNT_ACTIONS}`, relationship),
  route("GET", "/api/v1/follow_requests", v.array(account)),
  route("POST", "/api/v1/follow_requests/:id/(?:authorize|reject)", relationship),
  route("GET", "/api/v1/(?:blocks|endorsements)", v.array(account)),
  route("GET", "/api/v1/mutes", v.array(mutedAccount)),
  route("GET", "/api/v1/domain_blocks", v.array(v.string())),
  route(["POST", "DELETE"], "/api/v1/domain_blocks", empty),
  route("GET", "/api/v1/preferences", preferences),
  route("GET", "/api/v1/featured_tags", v.array(featuredTag)),
  route("GET", "/api/v1/featured_tags/suggestions", v.array(hashtag)),
  route("POST", "/api/v1/featured_tags", featuredTag),
  route("DELETE", "/api/v1/featured_tags/:id", empty),

  route("POST", "/api/v1/statuses", createdStatus),
  route(["GET", "PUT", "DELETE"], "/api/v1/statuses/:id", status),
  route("GET", "/api/v1/statuses/:id/context", statusContext),
  route("GET", "/api/v1/statuses/:id/history", v.array(statusEdit)),
  route("GET", "/api/v1/statuses/:id/source", v.strictObject({ id, text: v.string(), spoiler_text: v.string() })),
  route("POST", `/api/v1/statuses/:id/${STATUS_ACTIONS}`, status),
  route("GET", "/api/v1/statuses/:id/(?:favourited_by|reblogged_by)", v.array(account)),
  route(["PUT", "PATCH"], "/api/v1/statuses/:id/interaction_policy", status),
  route("GET", "/api/v1/statuses/:id/quotes", v.array(status)),
  route("POST", "/api/v1/statuses/:id/quotes/:id/revoke", status),
  route("GET", "/api/v1/scheduled_statuses", v.array(scheduledStatus)),
  route(["GET", "PUT"], "/api/v1/scheduled_statuses/:id", scheduledStatus),
  route("DELETE", "/api/v1/scheduled_statuses/:id", empty),
  route("GET", "/api/v1/polls/:id", poll),
  route("POST", "/api/v1/polls/:id/votes", poll),

  route("POST", "/api/v[12]/media", mediaAttachment),
  route(["GET", "PUT"], "/api/v1/media/:id", mediaAttachment),
  route("DELETE", "/api/v1/media/:id", empty),

  route("GET", "/api/v1/timelines/(?:home|public)", v.array(status)),
  route("GET", "/api/v1/timelines/list/:id", v.array(status)),
  route("GET", "/api/v1/timelines/tag/:name", v.array(status)),
  route("GET", "/api/v1/(?:favourites|bookmarks)", v.array(status)),
  route("GET", "/api/v1/tags/:name", hashtag),
  route("POST", "/api/v1/tags/:name/(?:follow|unfollow)", hashtag),
  route("GET", "/api/v1/followed_tags", v.array(hashtag)),
  route(["GET", "POST"], "/api/v1/markers", markers),
  route("GET", "/api/v2/search", search(hashtag)),
  route("GET", "/api/v1/search", search(v.string())),

  route("GET", "/api/v1/notifications", v.array(notification)),
  route("GET", "/api/v[12]/notifications/unread_count", v.strictObject({ count })),
  route("POST", "/api/v[12]/notifications/clear", empty),
  route("GET", "/api/v1/notifications/:id", notification),
  route("POST", "/api/v1/notifications/:id/dismiss", empty),
  route("GET", "/api/v2/notifications", groupedNotifications),
  route("GET", "/api/v2/notifications/:name", groupedNotifications),
  route("GET", "/api/v2/notifications/:name/accounts", v.array(account)),
  route("POST", "/api/v2/notifications/:name/dismiss", empty),
  route(["GET", "POST", "PUT"], "/api/v1/push/subscription", webPushSubscription),
  route("DELETE", "/api/v1/push/subscription", empty),

  route("GET", "/api/v1/conversations", v.array(conversation)),
  route("POST", "/api/v1/conversations/:id/read", conversation),
  route("DELETE", "/api/v1/conversations/:id", empty),

  route("GET", "/api/v1/lists", v.array(list)),
  route("POST", "/api/v1/lists", list),
  route(["GET", "PUT"], "/api/v1/lists/:id", list),
  route("DELETE", "/api/v1/lists/:id", empty),
  route("GET", "/api/v1/lists/:id/accounts", v.array(account)),
  route(["POST", "DELETE"], "/api/v1/lists/:id/accounts", empty),

  route("GET", "/api/v2/filters", v.array(filter)),
  route("POST", "/api/v2/filters", filter),
  route(["GET", "PUT"], "/api/v2/filters/:id", filter),
  route("DELETE", "/api/v2/filters/:id", empty),
  route("GET", "/api/v2/filters/:id/keywords", v.array(filterKeyword)),
  route("POST", "/api/v2/filters/:id/keywords", filterKeyword),
  route(["GET", "PUT"], "/api/v2/filters/keywords/:id", filterKeyword),
  route("DELETE", "/api/v2/filters/keywords/:id", empty),
  route("GET", "/api/v2/filters/:id/statuses", v.array(filterStatus)),
  route("POST", "/api/v2/filters/:id/statuses", filterStatus),
  route("GET", "/api/v2/filters/statuses/:id", filterStatus),
  route("DELETE", "/api/v2/filters/statuses/:id", empty),
  route("GET", "/api/v1/filters", v.array(legacyFilter)),
  route("POST", "/api/v1/filters", legacyFilter),
  route(["GET", "PUT"], "/api/v1/filters/:id", legacyFilter),
  route("DELETE", "/api/v1/filters/:id", empty),

  // Kopje's negative space answers the lists some clients ask for with nothing in them.
  route(ANY, "/api/v1/(?:trends|announcements|directory|suggestions)/*", emptyList),
  route(ANY, "/api/v2/suggestions", emptyList),
];

function issueLine(issue: v.BaseIssue<unknown>): string {
  const at = v.getDotPath(issue) ?? "(the answer itself)";
  return `  ${at}: ${issue.message}`;
}

// Holds a 200 JSON answer of /api/v1 or /api/v2 to its route's contract; any other answer passes unread. An API
// route without a contract fails too, so a new endpoint cannot ship unchecked.
export function validateApiResponse(path: string, method: string, status: number, body: unknown): void {
  const pathname = path.replace(/[?#].*$/, "");
  if (status !== 200 || !/^\/api\/v[12]\//.test(pathname)) {
    return;
  }
  const verb = method.toUpperCase();
  const matched = ROUTES.find(
    (candidate) => candidate.methods.includes(verb as Method) && candidate.path.test(pathname),
  );
  if (matched === undefined) {
    throw new Error(
      `${verb} ${pathname} answered 200 JSON without a wire contract. Desirable state: name the route and the schema of its answer in ROUTES (test/contracts.ts).`,
    );
  }
  const parsed = v.safeParse(matched.schema, body);
  if (!parsed.success) {
    const issues = parsed.issues.map(issueLine).join("\n");
    throw new Error(
      `${verb} ${pathname} broke its wire contract:\n${issues}\nDesirable state: the presenter answers what test/contracts.ts and src/mastodon/types.ts promise clients, or all three change together.`,
    );
  }
}

const statusId = v.pipe(v.string(), v.nonEmpty("names no status"), v.regex(/^[0-9]+$/, "is not a numeric id"));

// What the `payload` of each streaming event decodes to. A status, a notification and a conversation travel as JSON
// text inside the frame, a deleted status as its id, and `filters_changed` tells no more than its name.
const STREAM_PAYLOADS: Readonly<Record<string, v.GenericSchema>> = {
  update: status,
  "status.update": status,
  notification,
  conversation,
};

const STREAM_DESIRABLE =
  "Desirable state: src/mastodon/streaming.ts sends what test/contracts.ts and src/mastodon/types.ts promise clients, or all three change together.";

function decodedPayload(event: string, payload: unknown): unknown {
  if (typeof payload !== "string") {
    throw new TypeError(`The streaming event "${event}" carries no JSON text as its payload. ${STREAM_DESIRABLE}`);
  }
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    throw new Error(`The payload of the streaming event "${event}" is not JSON. ${STREAM_DESIRABLE}`);
  }
}

function streamPayload(event: string, payload: unknown): { schema: v.GenericSchema; value: unknown } {
  if (event === "delete") {
    return { schema: statusId, value: payload };
  }
  if (event === "filters_changed") {
    return { schema: v.undefined(), value: payload };
  }
  const schema = STREAM_PAYLOADS[event];
  if (schema === undefined) {
    throw new Error(
      `The streaming event "${event}" has no wire contract. Desirable state: name the event and the schema of its payload in STREAM_PAYLOADS (test/contracts.ts).`,
    );
  }
  return { schema, value: decodedPayload(event, payload) };
}

const streamFrame = v.strictObject({
  stream: v.pipe(v.array(v.string()), v.minLength(1)),
  event: v.string(),
  payload: v.exactOptional(v.string()),
});

// Holds a frame of the streaming API to its event's contract, as `validateApiResponse` holds a REST answer. An event
// without a contract fails too, so a new one cannot ship unchecked. A refusal (`error`) is no event and is not read
// here.
export function validateStreamFrame(frame: unknown): void {
  const framed = v.safeParse(streamFrame, frame);
  if (!framed.success) {
    throw new Error(
      `A streaming frame broke its wire contract:\n${framed.issues.map(issueLine).join("\n")}\n${STREAM_DESIRABLE}`,
    );
  }
  const { event, payload } = framed.output;
  const { schema, value } = streamPayload(event, payload);
  const parsed = v.safeParse(schema, value);
  if (!parsed.success) {
    const issues = parsed.issues.map(issueLine).join("\n");
    throw new Error(`The streaming event "${event}" broke its wire contract:\n${issues}\n${STREAM_DESIRABLE}`);
  }
}

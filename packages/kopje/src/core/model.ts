import type { Visibility } from "./visibility";

// Normalized CoreStore rows as the Worker reads them (migrations/0001_init.sql). Booleans are 0 | 1, times are epoch ms.

export type AccountRow = {
  id: string;
  username: string;
  domain: string | null;
  uri: string;
  url: string;
  display_name: string;
  bio_raw: string;
  bio_html: string;
  avatar_remote_url: string | null;
  avatar_description: string;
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
  followers_count: number;
  following_count: number;
  statuses_count: number;
  created_at: number;
};

// An account with its local credentials (both null for a remote account) and the time of its latest public or
// unlisted status.
export type StoredAccount = AccountRow & { email: string | null; role: string | null; last_status_at: number | null };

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
  admin_account_id: string | null;
  access_team_domain: string | null;
  access_account_id: string | null;
  access_login_aud: string | null;
  access_admin_aud: string | null;
  service_token_client_id: string | null;
  setup_draft_json: string | null;
  last_cron_at: number | null;
  last_queue_probe_at: number | null;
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
  quote_state: string | null;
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
  application_json: string | null;
  replies_count: number;
  reblogs_count: number;
  favourites_count: number;
  quotes_count: number;
  created_at: number;
  edited_at: number | null;
  fetched_at: number | null;
};

// The status a reply answers, given only when the viewer may read it.
export type ParentRef = { url: string | null; username: string; domain: string | null };

export type StatusRecord = StatusRow & { account: StoredAccount; parent: ParentRef | null };

export type StatusContext = { ancestors: StatusRecord[]; descendants: StatusRecord[] };

// A local status's text as the Worker validated and rendered it. `tags` are the lowercase names status_tags indexes,
// and `version` is this text's entry in edits_json, written at `at`.
export type StatusDraft = {
  content: Pick<
    StatusRow,
    "content_raw" | "content_html" | "spoiler_text" | "sensitive" | "language" | "mentions_json" | "tags_json"
  >;
  tags: string[];
  version: string;
  at: number;
};

export type NewStatus = StatusDraft & {
  accountId: string;
  visibility: Visibility;
  inReplyToId: string | null;
  applicationJson: string | null;
  idempotencyHash: string | null;
};

// "missing" also when the account may not read the status; "forbidden" when it may but is not the author.
export type StatusRefusal = "missing" | "forbidden";

export type AccountHandle = { username: string; domain: string | null };

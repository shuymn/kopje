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

// An account with its local credentials; both are null for a remote account.
export type StoredAccount = AccountRow & { email: string | null; role: string | null };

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

export type InstanceState = { config: InstanceRow; admin: StoredAccount | null; members: string[] };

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

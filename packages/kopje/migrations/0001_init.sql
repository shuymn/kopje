-- Kopje v0.11.0 baseline schema (single migration file until v0.11.0 GA).
-- Rules: every table is STRICT, uses standard FOREIGN KEY ... ON DELETE CASCADE,
-- defines zero CREATE TRIGGER statements, and contains zero custom job-polling tables.

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  is_local INTEGER NOT NULL,
  username TEXT NOT NULL,
  domain TEXT,
  uri TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  inbox_uri TEXT,
  shared_inbox_uri TEXT,
  outbox_uri TEXT,
  followers_uri TEXT,
  following_uri TEXT,
  public_key_id TEXT,
  public_key_pem TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  bio_raw TEXT NOT NULL DEFAULT '',
  bio_html TEXT NOT NULL DEFAULT '',
  avatar_key TEXT,
  avatar_remote_url TEXT,
  avatar_description TEXT NOT NULL DEFAULT '',
  header_key TEXT,
  header_remote_url TEXT,
  header_description TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '[]',
  emojis_json TEXT NOT NULL DEFAULT '[]',
  attribution_domains_json TEXT NOT NULL DEFAULT '[]',
  locked INTEGER NOT NULL DEFAULT 0,
  bot INTEGER NOT NULL DEFAULT 0,
  discoverable INTEGER NOT NULL DEFAULT 1,
  indexable INTEGER NOT NULL DEFAULT 1,
  hide_collections INTEGER NOT NULL DEFAULT 0,
  default_privacy TEXT NOT NULL DEFAULT 'public',
  default_sensitive INTEGER NOT NULL DEFAULT 0,
  default_language TEXT,
  quote_policy TEXT NOT NULL DEFAULT 'public',
  moved_to_uri TEXT,
  followers_count INTEGER NOT NULL DEFAULT 0,
  following_count INTEGER NOT NULL DEFAULT 0,
  statuses_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  fetched_at INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS accounts_acct ON accounts (lower(username), COALESCE(lower(domain), ''));

CREATE TABLE IF NOT EXISTS instance_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  domain TEXT,
  title TEXT NOT NULL DEFAULT 'Kopje',
  short_description TEXT NOT NULL DEFAULT '',
  extended_description TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  privacy_policy_html TEXT NOT NULL DEFAULT '',
  privacy_updated_at INTEGER,
  terms_html TEXT NOT NULL DEFAULT '',
  terms_updated_at INTEGER,
  terms_effective_date TEXT,
  rules_json TEXT NOT NULL DEFAULT '[]',
  admin_account_id TEXT REFERENCES accounts(id),
  access_team_domain TEXT,
  access_account_id TEXT,
  access_login_aud TEXT,
  access_admin_aud TEXT,
  service_token_client_id TEXT,
  setup_draft_json TEXT,
  last_cron_at INTEGER,
  last_queue_probe_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
) STRICT;

INSERT OR IGNORE INTO instance_config (id) VALUES (1);

CREATE TABLE IF NOT EXISTS local_credentials (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  wrapped_privkey TEXT NOT NULL,
  pubkey_pem TEXT NOT NULL,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  markers_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE TABLE IF NOT EXISTS invitations (
  email TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_apps (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  website TEXT,
  redirect_uris_json TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_apps(client_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  code_challenge TEXT,
  code_challenge_method TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_apps(client_id) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS oauth_tokens_account ON oauth_tokens (account_id, client_id);

CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

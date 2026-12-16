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
  also_known_as_json TEXT NOT NULL DEFAULT '[]',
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
  custom_emojis_json TEXT NOT NULL DEFAULT '[]',
  admin_account_id TEXT REFERENCES accounts(id),
  access_team_domain TEXT,
  access_account_id TEXT,
  access_login_aud TEXT,
  access_admin_aud TEXT,
  service_token_client_id TEXT,
  setup_draft_json TEXT,
  last_cron_at INTEGER,
  last_queue_probe_at INTEGER,
  last_gc_at INTEGER,
  instance_wrapped_privkey TEXT,
  instance_pubkey_pem TEXT,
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
  markers_json TEXT NOT NULL DEFAULT '{}',
  domain_blocks_json TEXT NOT NULL DEFAULT '[]',
  followed_tags_json TEXT NOT NULL DEFAULT '[]',
  featured_tags_json TEXT NOT NULL DEFAULT '[]',
  filters_json TEXT NOT NULL DEFAULT '[]'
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

-- push_json holds the token's one Web Push subscription (StoredPush), which goes with the token when it is revoked.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_apps(client_id) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  push_json TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS oauth_tokens_account ON oauth_tokens (account_id, client_id);

CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

-- A status, local or remote. in_reply_to_uri and replies_uri keep the thread seam even when a parent is unfetched;
-- edits_json holds every version (EditVersion), oldest first. poll_json holds the status's poll (StoredPoll) with
-- its tallies and each voter's choices, so a poll's id is its status's.
CREATE TABLE IF NOT EXISTS statuses (
  id TEXT PRIMARY KEY,
  uri TEXT NOT NULL UNIQUE,
  url TEXT,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  is_local INTEGER NOT NULL,
  in_reply_to_id TEXT REFERENCES statuses(id) ON DELETE SET NULL,
  in_reply_to_account_id TEXT,
  in_reply_to_uri TEXT,
  replies_uri TEXT,
  reblog_of_id TEXT REFERENCES statuses(id) ON DELETE CASCADE,
  quote_id TEXT REFERENCES statuses(id) ON DELETE SET NULL,
  quote_uri TEXT,
  quote_state TEXT,
  quote_policy TEXT NOT NULL DEFAULT 'public',
  quote_approval_uri TEXT,
  quote_request_uri TEXT,
  content_raw TEXT NOT NULL DEFAULT '',
  content_html TEXT NOT NULL DEFAULT '',
  spoiler_text TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL,
  sensitive INTEGER NOT NULL DEFAULT 0,
  language TEXT,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  emojis_json TEXT NOT NULL DEFAULT '[]',
  edits_json TEXT NOT NULL DEFAULT '[]',
  poll_json TEXT,
  card_json TEXT,
  application_json TEXT,
  replies_count INTEGER NOT NULL DEFAULT 0,
  reblogs_count INTEGER NOT NULL DEFAULT 0,
  favourites_count INTEGER NOT NULL DEFAULT 0,
  quotes_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  fetched_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS statuses_account ON statuses (account_id, id DESC);
CREATE INDEX IF NOT EXISTS statuses_public ON statuses (visibility, is_local, id DESC);
CREATE INDEX IF NOT EXISTS statuses_replies ON statuses (in_reply_to_id, id ASC);
-- A boost is a status row of its own: reblog_of_id names the original and its text stays empty.
CREATE UNIQUE INDEX IF NOT EXISTS statuses_reblog_unique ON statuses (account_id, reblog_of_id)
  WHERE reblog_of_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS statuses_reblogs_of ON statuses (reblog_of_id, id DESC);
CREATE INDEX IF NOT EXISTS statuses_quotes ON statuses (quote_id, id DESC) WHERE quote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS statuses_quote_approval ON statuses (quote_approval_uri)
  WHERE quote_approval_uri IS NOT NULL;
-- The polls whose end their author and voters here are yet to be told of.
CREATE INDEX IF NOT EXISTS statuses_polls_untold ON statuses (json_extract(poll_json, '$.expires_at'))
  WHERE json_extract(poll_json, '$.told') = 0;

-- A status's hashtags, lowercase, for the hashtag timelines.
CREATE TABLE IF NOT EXISTS status_tags (
  tag TEXT NOT NULL,
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  PRIMARY KEY (tag, status_id)
) STRICT;

CREATE INDEX IF NOT EXISTS status_tags_status ON status_tags (status_id);

-- POST /api/v1/statuses' Idempotency-Key, kept for an hour.
CREATE TABLE IF NOT EXISTS status_idempotency (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, key_hash)
) STRICT;

-- An inbound activity's id, kept so a redelivery changes nothing; pruned by received_at.
CREATE TABLE IF NOT EXISTS activity_dedup (
  activity_uri TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS activity_dedup_received ON activity_dedup (received_at);

-- A remote actor or object its owner deleted. Until expires_at nothing brings the URI back.
CREATE TABLE IF NOT EXISTS tombstones (
  target_uri TEXT PRIMARY KEY,
  actor_uri TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS tombstones_expires ON tombstones (expires_at);

-- follower_id follows target_id once state is 'accepted'; 'pending' awaits the target's answer. follow_uri is the id
-- of the Follow activity that made this generation of the relation.
CREATE TABLE IF NOT EXISTS follows (
  follower_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  follow_uri TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (follower_id, target_id)
) STRICT;

CREATE INDEX IF NOT EXISTS follows_following ON follows (follower_id, state, target_id);
CREATE INDEX IF NOT EXISTS follows_followers ON follows (target_id, state, follower_id);

-- account_id favourited status_id; activity_uri is the id of the Like that says so.
CREATE TABLE IF NOT EXISTS favourites (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  activity_uri TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, status_id)
) STRICT;

CREATE INDEX IF NOT EXISTS favourites_account ON favourites (account_id, id DESC);
CREATE INDEX IF NOT EXISTS favourites_status ON favourites (status_id, id DESC);

-- What a local account (account_id) is told of: actor_id did `type`, to status_id when the type has one. dedup_key
-- keeps one notification per event however often it is delivered.
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status_id TEXT REFERENCES statuses(id) ON DELETE CASCADE,
  dedup_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, dedup_key)
) STRICT;

CREATE INDEX IF NOT EXISTS notifications_account ON notifications (account_id, id DESC);

-- A status's media, or an upload not on a status yet (status_id NULL). A local upload names its R2 objects
-- (storage_key, preview_key: `<token>/<full|small>.<ext>` under /media/); another server's attachment names its
-- remote_url and is never copied here. meta_json holds MediaMeta; `state` keeps room for asynchronous processing.
CREATE TABLE IF NOT EXISTS media_attachments (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status_id TEXT REFERENCES statuses(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  storage_key TEXT,
  preview_key TEXT,
  remote_url TEXT,
  preview_remote_url TEXT,
  state TEXT NOT NULL DEFAULT 'ready',
  description TEXT NOT NULL DEFAULT '',
  blurhash TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS media_attachments_status ON media_attachments (status_id, position ASC);
CREATE INDEX IF NOT EXISTS media_attachments_account ON media_attachments (account_id, created_at DESC);

-- What a local account marked a status with: a bookmark, a pin on its own profile, or a mute of the thread the status
-- starts (status_id is then the thread's first status).
CREATE TABLE IF NOT EXISTS status_flags (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('bookmark', 'pin', 'mute')),
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, kind, status_id)
) STRICT;

CREATE INDEX IF NOT EXISTS status_flags_list ON status_flags (account_id, kind, id DESC);
CREATE INDEX IF NOT EXISTS status_flags_status ON status_flags (status_id, kind);

-- What account_id set against target_id: a block (block_uri is the id of the Block activity that says so; a remote
-- account's block of a local one is a row too), a mute until mute_expires_at (NULL: until it is lifted), an
-- endorsement on its profile, and a private note.
CREATE TABLE IF NOT EXISTS account_relations (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  blocking INTEGER NOT NULL DEFAULT 0,
  block_uri TEXT,
  muting INTEGER NOT NULL DEFAULT 0,
  mute_notifications INTEGER NOT NULL DEFAULT 0,
  mute_expires_at INTEGER,
  endorsed INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, target_id)
) STRICT;

CREATE INDEX IF NOT EXISTS account_relations_target ON account_relations (target_id, account_id);

-- A local account's (account_id) view of the direct statuses it exchanges with one set of other accounts:
-- participant_ids_json lists them sorted, scope_key is that list as text, and last_status_id the latest status.
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  participant_ids_json TEXT NOT NULL,
  last_status_id TEXT REFERENCES statuses(id) ON DELETE SET NULL,
  unread INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, scope_key)
) STRICT;

CREATE INDEX IF NOT EXISTS conversations_account ON conversations (account_id, last_status_id DESC);

-- A local account's (account_id) list of accounts it follows: member_ids_json names them, and an account leaves it
-- when the follow ends. replies_policy says which replies the list's timeline shows, and an exclusive list keeps its
-- members out of the home timeline.
CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  replies_policy TEXT NOT NULL DEFAULT 'list' CHECK (replies_policy IN ('followed', 'list', 'none')),
  exclusive INTEGER NOT NULL DEFAULT 0,
  member_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS lists_account ON lists (account_id, id);

-- A status its author wrote to be published at scheduled_at. params_json holds the status as it will be created
-- (ScheduledParams), and media_ids_json the uploads it keeps for itself until then.
CREATE TABLE IF NOT EXISTS scheduled_statuses (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scheduled_at INTEGER NOT NULL,
  params_json TEXT NOT NULL,
  media_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS scheduled_statuses_account ON scheduled_statuses (account_id, scheduled_at ASC);
CREATE INDEX IF NOT EXISTS scheduled_statuses_due ON scheduled_statuses (scheduled_at ASC);

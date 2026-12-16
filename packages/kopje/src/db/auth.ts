import type {
  InstanceRow,
  InstanceState,
  Invitation,
  NewKey,
  NewLocalAccount,
  OAuthAppRow,
  OAuthCodeRow,
  OAuthTokenRow,
  Principal,
  Revocation,
  SigningKey,
} from "../core/model";
import { type LocalEmoji, localEmojis } from "../core/stored";
import { findAccount } from "./accounts";
import { all, insert, one, update } from "./sql";

export type EmojiChange = { add: LocalEmoji } | { remove: string };

// Instance configuration, local account bootstrap & sign-in, OAuth 2.0 persistence, and signing key retrieval.

function createLocalAccount(
  sql: SqlStorage,
  nextId: () => string,
  { username, ...credentials }: NewLocalAccount,
  role: "owner" | "user",
  domain: string,
): string {
  const id = nextId();
  const now = Date.now();
  const uri = `https://${domain}/ap/users/${username}`;
  insert(sql, "accounts", {
    id,
    is_local: 1,
    username,
    uri,
    url: `https://${domain}/@${username}`,
    public_key_id: `${uri}#main-key`,
    public_key_pem: credentials.pubkey_pem,
    created_at: now,
    updated_at: now,
  });
  insert(sql, "local_credentials", { account_id: id, role, ...credentials });
  return id;
}

export function readInstance(sql: SqlStorage): InstanceState {
  const config = one<InstanceRow>(sql, "SELECT * FROM instance_config WHERE id = 1")!;
  const admin = config.admin_account_id === null ? null : findAccount(sql, "id", config.admin_account_id);
  const members = all<{ email: string }>(sql, "SELECT email FROM local_credentials ORDER BY account_id");
  const posted = one<{ n: number }>(
    sql,
    "SELECT COALESCE(sum(statuses_count), 0) AS n FROM accounts WHERE is_local = 1",
  );
  return { config, admin, members: members.map((row) => row.email), statuses: posted?.n ?? 0 };
}

// Returns the added or removed emoji's storage_key when `emoji` changed custom_emojis_json, or null otherwise.
export function saveInstance(sql: SqlStorage, patch: Partial<InstanceRow>, emoji?: EmojiChange): string | null {
  let changedKey: string | null = null;
  let custom_emojis_json = patch.custom_emojis_json;
  if (emoji !== undefined) {
    const emojis = localEmojis(readInstance(sql).config);
    if ("add" in emoji) {
      if (emojis.some((item) => item.shortcode === emoji.add.shortcode)) {
        return null;
      }
      changedKey = emoji.add.storage_key;
      custom_emojis_json = JSON.stringify([...emojis, emoji.add]);
    } else {
      const removed = emojis.find((item) => item.shortcode === emoji.remove);
      if (removed === undefined) {
        return null;
      }
      changedKey = removed.storage_key;
      custom_emojis_json = JSON.stringify(emojis.filter((item) => item !== removed));
    }
  }
  const next = custom_emojis_json === undefined ? patch : { ...patch, custom_emojis_json };
  if (Object.keys(next).length > 0) {
    update(sql, "instance_config", { ...next, updated_at: Date.now() }, "id = 1");
  }
  return changedKey;
}

export function bootstrapInstance(
  sql: SqlStorage,
  nextId: () => string,
  domain: string,
  access: Partial<InstanceRow>,
  owner: NewLocalAccount,
): boolean {
  if (readInstance(sql).config.admin_account_id !== null) {
    return false;
  }
  const id = createLocalAccount(sql, nextId, owner, "owner", domain);
  saveInstance(sql, { ...access, domain, admin_account_id: id, setup_draft_json: null });
  return true;
}

export function signInAccount(
  sql: SqlStorage,
  nextId: () => string,
  email: string,
  session: { token_hash: string; expires_at: number },
  key?: NewKey,
): boolean {
  let accountId = findAccount(sql, "email", email)?.id;
  if (accountId === undefined) {
    const domain = readInstance(sql).config.domain;
    if (domain === null || key === undefined) {
      return false;
    }
    const invited = one<Invitation>(sql, "DELETE FROM invitations WHERE email = ? RETURNING *", email);
    if (invited === null) {
      return false;
    }
    accountId = createLocalAccount(sql, nextId, { ...key, email, username: invited.username }, "user", domain);
  }
  insert(sql, "web_sessions", { ...session, account_id: accountId, created_at: Date.now() });
  return true;
}

export function readOAuthApp(sql: SqlStorage, clientId: string): OAuthAppRow | null {
  return one<OAuthAppRow>(sql, "SELECT * FROM oauth_apps WHERE client_id = ?", clientId);
}

export function authenticatePrincipal(sql: SqlStorage, kind: "session" | "token", hash: string): Principal | null {
  const row = one<{ account_id: string | null; scopes: string; client_id: string | null }>(
    sql,
    kind === "session"
      ? "SELECT account_id, '' AS scopes, NULL AS client_id FROM web_sessions WHERE token_hash = ? AND expires_at > ?"
      : "SELECT account_id, scopes, client_id FROM oauth_tokens WHERE token_hash = ? AND ? > 0",
    hash,
    Date.now(),
  );
  return row === null
    ? null
    : {
        account: row.account_id === null ? null : findAccount(sql, "id", row.account_id),
        scopes: row.scopes,
        app: row.client_id === null ? null : readOAuthApp(sql, row.client_id),
      };
}

export function createOAuthApp(sql: SqlStorage, row: OAuthAppRow): void {
  insert(sql, "oauth_apps", row);
}

export function createOAuthCode(sql: SqlStorage, row: OAuthCodeRow): void {
  insert(sql, "oauth_codes", { ...row, code_challenge_method: row.code_challenge === null ? null : "S256" });
}

export function createOAuthToken(sql: SqlStorage, row: OAuthTokenRow): void {
  insert(sql, "oauth_tokens", row);
}

export function redeemOAuthCode(
  sql: SqlStorage,
  input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    challenge: string | null;
    tokenHash: string;
  },
): OAuthTokenRow | null {
  const code = one<OAuthCodeRow>(sql, "DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *", input.codeHash);
  if (
    code === null ||
    code.client_id !== input.clientId ||
    code.redirect_uri !== input.redirectUri ||
    code.expires_at <= Date.now() ||
    (code.code_challenge !== null && code.code_challenge !== input.challenge)
  ) {
    return null;
  }
  const { client_id, account_id, scopes } = code;
  const token = { token_hash: input.tokenHash, client_id, account_id, scopes, created_at: Date.now() };
  createOAuthToken(sql, token);
  return token;
}

export function revokeGrant(sql: SqlStorage, by: Revocation): void {
  if ("tokenHash" in by) {
    sql.exec("DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ?", by.tokenHash, by.clientId);
  } else if ("clientId" in by) {
    for (const table of ["oauth_tokens", "oauth_codes"]) {
      sql.exec(`DELETE FROM ${table} WHERE account_id = ? AND client_id = ?`, by.accountId, by.clientId);
    }
  } else {
    const sessions = `DELETE FROM web_sessions WHERE account_id = ? AND token_hash ${by.others ? "<>" : "="} ?`;
    sql.exec(sessions, by.accountId, by.sessionHash);
  }
}

export function readAuthorizations(sql: SqlStorage, accountId: string, sessionHash: string) {
  const apps = all<Pick<OAuthAppRow, "client_id" | "name" | "website" | "scopes"> & { authorized_at: number }>(
    sql,
    `SELECT a.client_id, a.name, a.website, group_concat(t.scopes, ' ') AS scopes, min(t.created_at) AS authorized_at
     FROM oauth_tokens t JOIN oauth_apps a USING (client_id)
     WHERE t.account_id = ? GROUP BY a.client_id ORDER BY authorized_at DESC`,
    accountId,
  );
  const others = one<{ n: number }>(
    sql,
    "SELECT count(*) AS n FROM web_sessions WHERE account_id = ? AND token_hash <> ? AND expires_at > ?",
    accountId,
    sessionHash,
    Date.now(),
  );
  return { apps, otherSessions: others?.n ?? 0 };
}

export function mutateInvitations(
  sql: SqlStorage,
  change?: { add: Pick<Invitation, "email" | "username"> } | { remove: string },
) {
  let ok = true;
  if (change !== undefined && "remove" in change) {
    sql.exec("DELETE FROM invitations WHERE email = ?", change.remove);
  } else if (change !== undefined) {
    const { email, username } = change.add;
    ok =
      findAccount(sql, "email", email) === null &&
      findAccount(sql, "username", username) === null &&
      one(sql, "SELECT email FROM invitations WHERE email = ? OR username = ?", email, username) === null;
    if (ok) {
      insert(sql, "invitations", { email, username, created_at: Date.now() });
    }
  }
  const invitations = all<Invitation>(sql, "SELECT * FROM invitations ORDER BY created_at, email");
  return { ok, invitations };
}

export function readSigningKey(sql: SqlStorage, accountId: string | null, fresh: NewKey | null): SigningKey | null {
  if (accountId !== null) {
    const account = findAccount(sql, "id", accountId);
    const key = one<{ wrapped_privkey: string }>(
      sql,
      "SELECT wrapped_privkey FROM local_credentials WHERE account_id = ?",
      accountId,
    );
    return account === null || key === null
      ? null
      : { keyId: `${account.uri}#main-key`, wrappedPrivkey: key.wrapped_privkey };
  }
  const { config } = readInstance(sql);
  const stored = config.instance_wrapped_privkey ?? fresh?.wrapped_privkey ?? null;
  if (config.domain === null || stored === null) {
    return null;
  }
  if (config.instance_wrapped_privkey === null && fresh !== null) {
    saveInstance(sql, { instance_wrapped_privkey: fresh.wrapped_privkey, instance_pubkey_pem: fresh.pubkey_pem });
  }
  return { keyId: `https://${config.domain}/ap/actor#main-key`, wrappedPrivkey: stored };
}

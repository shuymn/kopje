import { ACCOUNTS_ID_INDEX, OAUTH_CLIENTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { loginEmailMatchSql } from "../platform/login-email";
import { withinScopes } from "../security/scopes";
import { constantTimeEqual } from "../security/tokens";
import {
  type Authorized,
  authorize,
  type Credential,
  CREDENTIAL_EPOCH_SQL,
  refuseSuspended,
  type Suspended,
} from "./auth";
import { readOperation, sessionOperation, writeOperation } from "./operation";
import { sweepWebState } from "./web-state";

// OAuth state (AUTH-7): codes and tokens are stored as the sha256 the Worker computes. Login writes are session
// operations, so they still work while the Store is readonly.

export const OOB_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";

const CODE_LIFETIME_MS = 10 * 60 * 1000;

export type Client = { id: string; name: string; website: string | null; redirectUris: string[]; scopes: string[] };

type ClientRow = {
  id: string;
  secret: string;
  name: string;
  redirect_uris: string;
  website: string | null;
  scopes: string;
};

function toClient(row: ClientRow): Client {
  return {
    id: row.id,
    name: row.name,
    website: row.website,
    redirectUris: row.redirect_uris.split("\n").filter((uri) => uri !== ""),
    scopes: row.scopes.split(" ").filter((scope) => scope !== ""),
  };
}

function clientRow(db: Db, clientId: string): ClientRow | undefined {
  return db.first<ClientRow>(
    "SELECT id, secret, name, redirect_uris, website, scopes FROM oauth_clients WHERE id = ?",
    clientId,
  );
}

function authenticateClient(db: Db, clientId: string, secret: string): ClientRow | undefined {
  const row = clientRow(db, clientId);
  return row !== undefined && constantTimeEqual(row.secret, secret) ? row : undefined;
}

export type RegisterAppInput = {
  clientId: string;
  secret: string;
  name: string;
  redirectUris: string[];
  website: string | null;
  scopes: string[];
  now: number;
  // AUTH-2: a suspended owner is refused before any write.
  credential: Credential | null;
};

// RES-6. Mastodon v4.7.5 removes no application (vacuum_scheduler.rb), so an authorized app is never removed; pending
// ones are evicted past MAX_PENDING_APPS, app tokens and all, since anyone can get an app token without a user.
export const MAX_PENDING_APPS = 500;
export const UNUSED_APP_TTL_MS = 24 * 60 * 60 * 1000;
export const EVICTION_GRACE_MS = 60 * 60 * 1000;

export const OAUTH_SWEEP_BATCH = 500;

export const PENDING_READ_CAP = MAX_PENDING_APPS + OAUTH_SWEEP_BATCH;

export const WEB_CLIENT_SETTING = "web_client_id";

export function webClientId(db: Db): string | null {
  return (
    db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = ?", WEB_CLIENT_SETTING)?.value ?? null
  );
}

function pendingAppsSql(extra = ""): string {
  return `FROM oauth_clients c INDEXED BY oauth_clients_pending
		WHERE c.authorized = 0
			AND c.id IS NOT (SELECT value FROM instance_settings WHERE name = '${WEB_CLIENT_SETTING}')
			${extra}`;
}

// The cap counts raw candidates, before the token check.
const UNUSED_PASS_SQL = `FROM (SELECT c.id, c.created_at ${pendingAppsSql("AND c.created_at < ?1")}
		ORDER BY c.created_at, c.id LIMIT ?3) c
	WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens u INDEXED BY oauth_tokens_client WHERE u.client_id = c.id) ORDER BY c.created_at, c.id LIMIT ?2`;

// RES-6: every user token is exchanged from a code, so none exists without one; an app token never marks.
function markAuthorized(db: Db, clientId: string): void {
  db.run(
    `UPDATE oauth_clients INDEXED BY ${OAUTH_CLIENTS_ID_INDEX} SET authorized = 1 WHERE id = ? AND authorized = 0`,
    clientId,
  );
}

function deleteClients(db: Db, where: string, ...params: SqlStorageValue[]): number {
  return db.all(
    `DELETE FROM oauth_clients INDEXED BY ${OAUTH_CLIENTS_ID_INDEX} WHERE id IN (SELECT c.id ${where}) RETURNING id`,
    ...params,
  ).length;
}

function pendingApps(db: Db): number {
  const row = db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (SELECT 1 ${pendingAppsSql()} LIMIT ?)`,
    PENDING_READ_CAP,
  );
  return row?.n ?? 0;
}

export type Registered = { status: "ok"; client: Client } | { status: "over_budget" };

export const registerApp = sessionOperation<RegisterAppInput, Registered | Suspended>((db, input) => {
  const refused = refuseSuspended(db, input.credential);
  if (refused !== null) {
    return refused;
  }
  let excess = pendingApps(db) - MAX_PENDING_APPS + 1;
  if (excess > 0) {
    const unused = deleteClients(
      db,
      UNUSED_PASS_SQL,
      iso(input.now - UNUSED_APP_TTL_MS),
      Math.min(excess, OAUTH_SWEEP_BATCH),
      PENDING_READ_CAP,
    );
    excess = pendingApps(db) - MAX_PENDING_APPS + 1;
    const budget = OAUTH_SWEEP_BATCH - unused;
    if (excess > 0 && budget > 0) {
      deleteClients(
        db,
        `${pendingAppsSql("AND c.created_at < ?1")} ORDER BY c.created_at, c.id LIMIT ?2`,
        iso(input.now - EVICTION_GRACE_MS),
        Math.min(excess, budget),
      );
    }
    if (excess > 0 && pendingApps(db) >= MAX_PENDING_APPS) {
      return { status: "over_budget" };
    }
  }
  db.run(
    "INSERT INTO oauth_clients (id, secret, name, redirect_uris, website, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    input.clientId,
    input.secret,
    input.name,
    input.redirectUris.join("\n"),
    input.website,
    input.scopes.join(" "),
    iso(input.now),
  );
  return { status: "ok", client: toClient(clientRow(db, input.clientId)!) };
});

export const appOfCredential = readOperation<Credential, Authorized<Client>>((db, credential) => {
  const auth = authorize(db, credential);
  return auth.status === "ok" ? { status: "ok", value: toClient(clientRow(db, auth.viewer.client.id)!) } : auth;
});

export type TokenDetails = {
  clientId: string;
  accountId: string | null;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
};

// AUTH-1: authorize() alone decides validity.
function inspect(db: Db, tokenHash: string, now: number): TokenDetails | null {
  const auth = authorize(db, { tokenHash, scope: null, now });
  if (auth.status !== "ok") {
    return null;
  }
  const row = db.first<{ created_at: string; expires_at: string | null }>(
    "SELECT created_at, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'",
    tokenHash,
  )!;
  return {
    clientId: auth.viewer.client.id,
    accountId: auth.viewer.accountId,
    scopes: auth.viewer.scopes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export const inspectToken = readOperation<{ tokenHash: string; now: number }, TokenDetails | null>(
  (db, { tokenHash, now }) => inspect(db, tokenHash, now),
);

export type IntrospectionCaller =
  | { kind: "client"; clientId: string; clientSecret: string }
  | { kind: "bearer"; tokenHash: string };

// Doorkeeper: a bearer caller whose token has no row is no caller (400).
export type Introspection =
  | { status: "invalid_client" }
  | { status: "unauthorized" }
  | { status: "invalid_token"; expired: boolean }
  | { status: "ok"; token: TokenDetails | null };

// RFC 7662 under Doorkeeper's default allow_token_introspection: a client learns only of its own tokens, a bearer
// caller never of the token it presents (RFC 7662 §2.1).
export const introspectToken = readOperation<
  { targetHash: string | null; now: number; caller: IntrospectionCaller },
  Introspection
>((db, { targetHash, now, caller }) => {
  if (caller.kind === "client") {
    if (authenticateClient(db, caller.clientId, caller.clientSecret) === undefined) {
      return { status: "invalid_client" };
    }
    const token = targetHash === null ? null : inspect(db, targetHash, now);
    return { status: "ok", token: token?.clientId === caller.clientId ? token : null };
  }
  const auth = authorize(db, { tokenHash: caller.tokenHash, scope: null, now });
  if (auth.status !== "ok") {
    const row = db.first<{ kind: string; expires_at: string | null }>(
      "SELECT kind, expires_at FROM oauth_tokens WHERE token_hash = ?",
      caller.tokenHash,
    );
    if (row === undefined) {
      return { status: "unauthorized" };
    }
    return {
      status: "invalid_token",
      expired: row.kind === "access" && row.expires_at !== null && row.expires_at <= iso(now),
    };
  }
  if (targetHash === null || targetHash === caller.tokenHash) {
    return { status: "invalid_token", expired: false };
  }
  const owner = db.first<{ client_id: string }>(
    "SELECT client_id FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'",
    targetHash,
  );
  if (owner?.client_id !== auth.viewer.client.id) {
    return { status: "invalid_token", expired: false };
  }
  return { status: "ok", token: inspect(db, targetHash, now) };
});

// It removes no app (RES-6).
export const sweepOAuth = writeOperation<{ now: number }, { tokens: number; webState: number }>((db, { now }) => {
  const tokens = db.all(
    `DELETE FROM oauth_tokens WHERE token_hash IN (SELECT token_hash FROM oauth_tokens
			WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?) RETURNING token_hash`,
    iso(now),
    OAUTH_SWEEP_BATCH,
  ).length;
  return { tokens, webState: sweepWebState(db, now, OAUTH_SWEEP_BATCH) };
});

export const ACCESS_TEAM_DOMAIN = "access_team_domain";
const ACCESS_AUD = "access_aud";
const INSTANCE_DOMAIN = "domain";

export const authorizeContext = readOperation<
  { clientId: string },
  {
    domain: string | null;
    access: { teamDomain: string; aud: string } | null;
    client: Client | null;
    firstParty: boolean;
  }
>((db, { clientId }) => {
  const settings = new Map(
    db
      .all<{
        name: string;
        value: string;
      }>(
        "SELECT name, value FROM instance_settings WHERE name IN (?, ?, ?)",
        INSTANCE_DOMAIN,
        ACCESS_TEAM_DOMAIN,
        ACCESS_AUD,
      )
      .map((row) => [row.name, row.value]),
  );
  const domain = settings.get(INSTANCE_DOMAIN);
  const teamDomain = settings.get(ACCESS_TEAM_DOMAIN);
  const aud = settings.get(ACCESS_AUD);
  const client = clientRow(db, clientId);
  return {
    domain: domain ?? null,
    access: teamDomain === undefined || aud === undefined ? null : { teamDomain, aud },
    client: client === undefined ? null : toClient(client),
    firstParty: client !== undefined && client.id === webClientId(db),
  };
});

// local_accounts.email is unique only byte for byte, so an import can hold two that differ in ASCII case (VIS-29).
export type LoginAccount =
  | { status: "ok"; accountId: string; username: string }
  | { status: "no_account" }
  | { status: "suspended" }
  | { status: "ambiguous" };

// RES-7: no index serves lower(email), so local accounts only, at most two matches.
export function loginAccount(db: Db, email: string): LoginAccount {
  const rows = db.all<{ account_id: string; username: string; suspended_at: string | null }>(
    `SELECT l.account_id, a.username, l.suspended_at
		FROM local_accounts l CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id
		WHERE ${loginEmailMatchSql("l.email")} LIMIT 2`,
    email,
  );
  const [row] = rows;
  if (row === undefined) {
    return { status: "no_account" };
  }
  if (rows.length > 1) {
    return { status: "ambiguous" };
  }
  return row.suspended_at === null
    ? { status: "ok", accountId: row.account_id, username: row.username }
    : { status: "suspended" };
}

type AuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge: string | null;
};

export type IssueCodeInput = AuthorizationRequest & { email: string; codeHash: string; now: number };

export type IssueCodeResult =
  | { status: "ok" }
  | { status: "invalid_request" }
  | Exclude<LoginAccount, { status: "ok" }>;

// Issues an authorization code after consent. Everything the consent page showed is checked again here, in the
export const issueCode = sessionOperation<IssueCodeInput, IssueCodeResult>((db, input) => {
  const row = clientRow(db, input.clientId);
  const client = row === undefined ? undefined : toClient(row);
  if (
    client === undefined ||
    !client.redirectUris.includes(input.redirectUri) ||
    !withinScopes(input.scopes, client.scopes)
  ) {
    return { status: "invalid_request" };
  }
  const account = loginAccount(db, input.email);
  if (account.status !== "ok") {
    return account;
  }
  db.run(
    `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, redirect_uri, code_challenge,
			expires_at, created_at, epoch)
		VALUES (?, 'code', ?, ?, ?, ?, ?, ?, ?, ${CREDENTIAL_EPOCH_SQL})`,
    input.codeHash,
    input.clientId,
    account.accountId,
    input.scopes.join(" "),
    input.redirectUri,
    input.codeChallenge,
    new Date(input.now + CODE_LIFETIME_MS).toISOString(),
    new Date(input.now).toISOString(),
    account.accountId,
  );
  markAuthorized(db, input.clientId);
  return { status: "ok" };
});

export type TokenResult =
  | { status: "ok"; scopes: string[] }
  | { status: "invalid_client" }
  | { status: "invalid_grant" }
  | { status: "invalid_scope" };

export type ExchangeCodeInput = {
  codeHash: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  verifierChallenge: string | null;
  tokenHash: string;
  now: number;
};

// Exchanges a code for an access token. A failed check is returned, not thrown, so consumeCode's deletion commits.
export const exchangeCode = sessionOperation<ExchangeCodeInput, TokenResult>((db, input) => {
  if (authenticateClient(db, input.clientId, input.clientSecret) === undefined) {
    return { status: "invalid_client" };
  }
  const code = consumeCode(db, input);
  if (code === null) {
    return { status: "invalid_grant" };
  }
  insertAccessToken(db, input.tokenHash, input.clientId, code.accountId, code.scopes, iso(input.now), null);
  return { status: "ok", scopes: code.scopes.split(" ") };
});

export type CodeInput = Pick<ExchangeCodeInput, "codeHash" | "clientId" | "redirectUri" | "verifierChallenge" | "now">;

export function consumeCode(db: Db, input: CodeInput): { accountId: string; scopes: string } | null {
  const code = db.first<{
    client_id: string;
    account_id: string;
    scopes: string;
    redirect_uri: string;
    code_challenge: string | null;
    expires_at: string;
    epoch: string;
  }>(
    `DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'code'
		RETURNING client_id, account_id, scopes, redirect_uri, code_challenge, expires_at, CAST(epoch AS TEXT) AS epoch`,
    input.codeHash,
  );
  const nowIso = new Date(input.now).toISOString();
  if (
    code === undefined ||
    code.client_id !== input.clientId ||
    code.expires_at <= nowIso ||
    code.redirect_uri !== input.redirectUri ||
    // PKCE: a code bound to a challenge needs the matching verifier; a verifier for an unbound code is refused
    (code.code_challenge === null) !== (input.verifierChallenge === null) ||
    (code.code_challenge !== null && !constantTimeEqual(code.code_challenge, input.verifierChallenge ?? ""))
  ) {
    return null;
  }
  // Epochs are compared in SQL (DATA-6).
  const account = db.first<{ suspended_at: string | null; current: number }>(
    "SELECT suspended_at, credential_epoch = CAST(?2 AS INTEGER) AS current FROM local_accounts WHERE account_id = ?1",
    code.account_id,
    code.epoch,
  );
  return account?.suspended_at === null && account.current === 1
    ? { accountId: code.account_id, scopes: code.scopes }
    : null;
}

export type AppTokenInput = {
  clientId: string;
  clientSecret: string;
  scopes: string[];
  tokenHash: string;
  now: number;
};

export const issueAppToken = sessionOperation<AppTokenInput, TokenResult>((db, input) => {
  const row = authenticateClient(db, input.clientId, input.clientSecret);
  if (row === undefined) {
    return { status: "invalid_client" };
  }
  if (!withinScopes(input.scopes, toClient(row).scopes)) {
    return { status: "invalid_scope" };
  }
  insertAccessToken(db, input.tokenHash, input.clientId, null, input.scopes.join(" "), iso(input.now), null);
  return { status: "ok", scopes: input.scopes };
});

export function insertAccessToken(
  db: Db,
  tokenHash: string,
  clientId: string,
  accountId: string | null,
  scopes: string,
  createdAt: string,
  expiresAt: string | null,
): void {
  db.run(
    `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, expires_at, created_at, epoch)
		VALUES (?, 'access', ?, ?, ?, ?, ?, ${CREDENTIAL_EPOCH_SQL})`,
    tokenHash,
    clientId,
    accountId,
    scopes,
    expiresAt,
    createdAt,
    accountId,
  );
}

// RFC 7009: revoking an unknown token, or one of another client, succeeds without effect. Push subscriptions of the
export const revokeToken = sessionOperation<
  { tokenHash: string; clientId: string; clientSecret: string },
  { status: "ok" } | { status: "invalid_client" }
>((db, input) => {
  if (authenticateClient(db, input.clientId, input.clientSecret) === undefined) {
    return { status: "invalid_client" };
  }
  db.run(
    "DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ? AND kind = 'access'",
    input.tokenHash,
    input.clientId,
  );
  return { status: "ok" };
});

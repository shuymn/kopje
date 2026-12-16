import { DurableObject } from "cloudflare:workers";

import initSql from "../../migrations/0001_init.sql";
import type {
  AccountRow,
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
  StoredAccount,
} from "../core/model";
import { PACKAGE_VERSION } from "../platform/package-version";

// CoreStore: the single SQLite-backed Durable Object for relational persistence and synchronous transactions.
// Responsibilities: schema initialization in blockConcurrencyWhile and fast normalized-row transactions.
// Non-responsibilities: NO WebSockets, NO Mastodon JSON presentation, NO outbound HTTP fetch, NO job polling loops.

const MIGRATIONS: readonly { readonly name: string; readonly sql: string }[] = [{ name: "0001_init", sql: initSql }];

export type StoreHealth = {
  readonly ok: true;
  readonly version: string;
  readonly schema: {
    readonly status: "current";
    readonly applied: string[];
  };
  readonly databaseSize: number;
};

type Row = Record<string, string | number | null>;

const ACCOUNT =
  "SELECT a.*, c.email, c.role FROM accounts a LEFT JOIN local_credentials c ON c.account_id = a.id WHERE";
const ACCOUNT_BY = {
  id: "a.id = ?",
  username: "lower(a.username) = lower(?) AND a.domain IS NULL",
  email: "c.email = ?",
};

// Column names come from typed rows only; anything else is dropped rather than written into a statement.
const columns = (row: Row) => Object.keys(row).map((key) => key.replace(/[^a-z_]/g, ""));

export class CoreStore extends DurableObject<Env> {
  readonly #sql: SqlStorage;
  #lastId = 0n;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(() => {
      this.#migrate();
      return Promise.resolve();
    });
  }

  #migrate(): void {
    this.#sql.exec("PRAGMA foreign_keys = ON");
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      ) STRICT
    `);
    const applied = new Set(
      this.#sql
        .exec<{ name: string }>("SELECT name FROM _migrations ORDER BY name")
        .toArray()
        .map((row) => row.name),
    );
    const now = Date.now();
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.name)) {
        continue;
      }
      this.ctx.storage.transactionSync(() => {
        this.#sql.exec(migration.sql);
        this.#sql.exec("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)", migration.name, now);
      });
    }
    const maxAccount = this.#one<{ id: string }>("SELECT id FROM accounts ORDER BY length(id) DESC, id DESC LIMIT 1");
    if (maxAccount !== null && /^[0-9]+$/.test(maxAccount.id)) {
      const restored = BigInt(maxAccount.id);
      if (restored > this.#lastId) {
        this.#lastId = restored;
      }
    }
  }

  protected tx<T>(fn: (sql: SqlStorage) => T): T {
    return this.ctx.storage.transactionSync(() => fn(this.#sql));
  }

  health(): StoreHealth {
    const applied = this.#sql
      .exec<{ name: string }>("SELECT name FROM _migrations ORDER BY name")
      .toArray()
      .map((row) => row.name);
    return {
      ok: true,
      version: PACKAGE_VERSION,
      schema: { status: "current", applied },
      databaseSize: this.#sql.databaseSize,
    };
  }

  version(): { version: string } {
    return { version: PACKAGE_VERSION };
  }

  // Time-sortable and strictly increasing, so max_id / since_id pagination orders ids as text.
  #nextId(): string {
    const floor = BigInt(Date.now()) << 16n;
    this.#lastId = floor > this.#lastId ? floor : this.#lastId + 1n;
    return this.#lastId.toString();
  }

  #one<T extends Record<string, SqlStorageValue>>(query: string, ...args: (string | number | null)[]): T | null {
    return this.#sql.exec<T>(query, ...args).toArray()[0] ?? null;
  }

  #insert(table: string, row: Row): void {
    const keys = columns(row);
    const marks = keys.map(() => "?").join(", ");
    this.#sql.exec(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${marks})`, ...Object.values(row));
  }

  #update(table: string, patch: Row, where: string, ...args: string[]): void {
    const sets = columns(patch).map((key) => `${key} = ?`);
    this.#sql.exec(`UPDATE ${table} SET ${sets.join(", ")} WHERE ${where}`, ...Object.values(patch), ...args);
  }

  #createLocal({ username, ...credentials }: NewLocalAccount, role: "owner" | "user", domain: string): string {
    const id = this.#nextId();
    const now = Date.now();
    const uri = `https://${domain}/ap/users/${username}`;
    this.#insert("accounts", {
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
    this.#insert("local_credentials", { account_id: id, role, ...credentials });
    return id;
  }

  instance(): InstanceState {
    const config = this.#one<InstanceRow>("SELECT * FROM instance_config WHERE id = 1")!;
    const admin = config.admin_account_id === null ? null : this.account("id", config.admin_account_id);
    const members = this.#sql.exec<{ email: string }>("SELECT email FROM local_credentials ORDER BY account_id");
    return { config, admin, members: members.toArray().map((row) => row.email) };
  }

  saveInstance(patch: Partial<InstanceRow>): void {
    this.#update("instance_config", { ...patch, updated_at: Date.now() }, "id = 1");
  }

  // Fixes the domain and the owner for good; false once an owner exists.
  bootstrap(domain: string, access: Partial<InstanceRow>, owner: NewLocalAccount): boolean {
    return this.tx(() => {
      if (this.instance().config.admin_account_id !== null) {
        return false;
      }
      const id = this.#createLocal(owner, "owner", domain);
      this.saveInstance({ ...access, domain, admin_account_id: id, setup_draft_json: null });
      return true;
    });
  }

  account(by: keyof typeof ACCOUNT_BY, value: string): StoredAccount | null {
    return this.#one<StoredAccount>(`${ACCOUNT} ${ACCOUNT_BY[by]}`, value);
  }

  updateProfile(accountId: string, patch: Partial<AccountRow>): StoredAccount | null {
    this.#update("accounts", { ...patch, updated_at: Date.now() }, "id = ? AND is_local = 1", accountId);
    return this.account("id", accountId);
  }

  // Opens a web session for the account of this email. An invited email becomes an account here, its invitation
  // consumed in the same transaction, with the wrapped key the Worker made for it.
  signIn(email: string, session: { token_hash: string; expires_at: number }, key?: NewKey): boolean {
    return this.tx(() => {
      let accountId = this.account("email", email)?.id;
      if (accountId === undefined) {
        const domain = this.instance().config.domain;
        if (domain === null || key === undefined) {
          return false;
        }
        const invited = this.#one<Invitation>("DELETE FROM invitations WHERE email = ? RETURNING *", email);
        if (invited === null) {
          return false;
        }
        accountId = this.#createLocal({ ...key, email, username: invited.username }, "user", domain);
      }
      this.#insert("web_sessions", { ...session, account_id: accountId, created_at: Date.now() });
      return true;
    });
  }

  authenticate(kind: "session" | "token", hash: string): Principal | null {
    const row = this.#one<{ account_id: string | null; scopes: string; client_id: string | null }>(
      kind === "session"
        ? "SELECT account_id, '' AS scopes, NULL AS client_id FROM web_sessions WHERE token_hash = ? AND expires_at > ?"
        : "SELECT account_id, scopes, client_id FROM oauth_tokens WHERE token_hash = ? AND ? > 0",
      hash,
      Date.now(),
    );
    return row === null
      ? null
      : {
          account: row.account_id === null ? null : this.account("id", row.account_id),
          scopes: row.scopes,
          app: row.client_id === null ? null : this.oauthApp(row.client_id),
        };
  }

  oauthApp(clientId: string): OAuthAppRow | null {
    return this.#one<OAuthAppRow>("SELECT * FROM oauth_apps WHERE client_id = ?", clientId);
  }

  createApp(row: OAuthAppRow): void {
    this.#insert("oauth_apps", row);
  }

  createCode(row: OAuthCodeRow): void {
    this.#insert("oauth_codes", { ...row, code_challenge_method: row.code_challenge === null ? null : "S256" });
  }

  createToken(row: OAuthTokenRow): void {
    this.#insert("oauth_tokens", row);
  }

  // A code is spent by its first use, whether or not that use is granted a token.
  redeemCode(input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    challenge: string | null;
    tokenHash: string;
  }): OAuthTokenRow | null {
    return this.tx(() => {
      const code = this.#one<OAuthCodeRow>("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *", input.codeHash);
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
      this.createToken(token);
      return token;
    });
  }

  revoke(by: Revocation): void {
    if ("tokenHash" in by) {
      this.#sql.exec("DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ?", by.tokenHash, by.clientId);
    } else if ("clientId" in by) {
      for (const table of ["oauth_tokens", "oauth_codes"]) {
        this.#sql.exec(`DELETE FROM ${table} WHERE account_id = ? AND client_id = ?`, by.accountId, by.clientId);
      }
    } else {
      const sessions = `DELETE FROM web_sessions WHERE account_id = ? AND token_hash ${by.others ? "<>" : "="} ?`;
      this.#sql.exec(sessions, by.accountId, by.sessionHash);
    }
  }

  authorizations(accountId: string, sessionHash: string) {
    const apps = this.#sql.exec<
      Pick<OAuthAppRow, "client_id" | "name" | "website" | "scopes"> & { authorized_at: number }
    >(
      `SELECT a.client_id, a.name, a.website, group_concat(t.scopes, ' ') AS scopes, min(t.created_at) AS authorized_at
       FROM oauth_tokens t JOIN oauth_apps a USING (client_id)
       WHERE t.account_id = ? GROUP BY a.client_id ORDER BY authorized_at DESC`,
      accountId,
    );
    const others = this.#one<{ n: number }>(
      "SELECT count(*) AS n FROM web_sessions WHERE account_id = ? AND token_hash <> ? AND expires_at > ?",
      accountId,
      sessionHash,
      Date.now(),
    );
    return { apps: apps.toArray(), otherSessions: others?.n ?? 0 };
  }

  // Lists the invitations after an optional change; `ok` is false when the email or username is already taken.
  invitations(change?: { add: Pick<Invitation, "email" | "username"> } | { remove: string }) {
    return this.tx(() => {
      let ok = true;
      if (change !== undefined && "remove" in change) {
        this.#sql.exec("DELETE FROM invitations WHERE email = ?", change.remove);
      } else if (change !== undefined) {
        const { email, username } = change.add;
        ok =
          this.account("email", email) === null &&
          this.account("username", username) === null &&
          this.#one("SELECT email FROM invitations WHERE email = ? OR username = ?", email, username) === null;
        if (ok) {
          this.#insert("invitations", { email, username, created_at: Date.now() });
        }
      }
      const invitations = this.#sql.exec<Invitation>("SELECT * FROM invitations ORDER BY created_at, email");
      return { ok, invitations: invitations.toArray() };
    });
  }
}

// The single CoreStore Durable Object stub of an install, addressed by its fixed name.
export function coreStore(env: Pick<Env, "STORE">) {
  return env.STORE.getByName("store");
}

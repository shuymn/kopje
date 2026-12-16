import { DurableObject } from "cloudflare:workers";

import type {
  AccountHandle,
  AccountPage,
  AccountRow,
  CachedRemote,
  FollowAction,
  FollowLink,
  FollowListQuery,
  FollowOutcome,
  InboundActivity,
  InstanceRow,
  InstanceState,
  Invitation,
  NewKey,
  NewLocalAccount,
  NewStatus,
  OAuthAppRow,
  OAuthCodeRow,
  OAuthTokenRow,
  Principal,
  RemoteObject,
  Revocation,
  SearchHits,
  SearchQuery,
  SigningKey,
  StatusContext,
  StatusDraft,
  StatusRecord,
  StatusRefusal,
  StoredAccount,
} from "../core/model";
import type { TimelinePage, TimelineQuery } from "../core/timeline";
import { PACKAGE_VERSION } from "../platform/package-version";
import { ACCOUNT_BY, accountsNamed, findAccount } from "./accounts";
import { commitFollow, followList, relationships } from "./follows";
import { appliedMigrations, migrate } from "./migrate";
import { cacheRemote, commitInbound } from "./remote";
import { search } from "./search";
import { all, insert, one, update } from "./sql";
import { createStatus, deleteStatus, editStatus, readStatus, statusContext } from "./statuses";
import { readTimeline } from "./timelines";

// CoreStore: the single SQLite-backed Durable Object for relational persistence and synchronous transactions.
// Responsibilities: schema initialization in blockConcurrencyWhile and fast normalized-row transactions.
// Non-responsibilities: NO WebSockets, NO Mastodon JSON presentation, NO outbound HTTP fetch, NO job polling loops.

export type StoreHealth = {
  readonly ok: true;
  readonly version: string;
  readonly schema: {
    readonly status: "current";
    readonly applied: string[];
  };
  readonly databaseSize: number;
};

export class CoreStore extends DurableObject<Env> {
  readonly #sql: SqlStorage;
  #lastId = 0n;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(() => {
      this.#lastId = migrate(ctx.storage);
      return Promise.resolve();
    });
  }

  protected tx<T>(fn: (sql: SqlStorage) => T): T {
    return this.ctx.storage.transactionSync(() => fn(this.#sql));
  }

  health(): StoreHealth {
    return {
      ok: true,
      version: PACKAGE_VERSION,
      schema: { status: "current", applied: appliedMigrations(this.#sql) },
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

  #createLocal({ username, ...credentials }: NewLocalAccount, role: "owner" | "user", domain: string): string {
    const id = this.#nextId();
    const now = Date.now();
    const uri = `https://${domain}/ap/users/${username}`;
    insert(this.#sql, "accounts", {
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
    insert(this.#sql, "local_credentials", { account_id: id, role, ...credentials });
    return id;
  }

  instance(): InstanceState {
    const config = one<InstanceRow>(this.#sql, "SELECT * FROM instance_config WHERE id = 1")!;
    const admin = config.admin_account_id === null ? null : this.account("id", config.admin_account_id);
    const members = all<{ email: string }>(this.#sql, "SELECT email FROM local_credentials ORDER BY account_id");
    const posted = one<{ n: number }>(
      this.#sql,
      "SELECT COALESCE(sum(statuses_count), 0) AS n FROM accounts WHERE is_local = 1",
    );
    return { config, admin, members: members.map((row) => row.email), statuses: posted?.n ?? 0 };
  }

  saveInstance(patch: Partial<InstanceRow>): void {
    update(this.#sql, "instance_config", { ...patch, updated_at: Date.now() }, "id = 1");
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
    return findAccount(this.#sql, by, value);
  }

  accountsNamed(handles: AccountHandle[]): StoredAccount[] {
    return accountsNamed(this.#sql, handles);
  }

  updateProfile(accountId: string, patch: Partial<AccountRow>): StoredAccount | null {
    update(this.#sql, "accounts", { ...patch, updated_at: Date.now() }, "id = ? AND is_local = 1", accountId);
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
        const invited = one<Invitation>(this.#sql, "DELETE FROM invitations WHERE email = ? RETURNING *", email);
        if (invited === null) {
          return false;
        }
        accountId = this.#createLocal({ ...key, email, username: invited.username }, "user", domain);
      }
      insert(this.#sql, "web_sessions", { ...session, account_id: accountId, created_at: Date.now() });
      return true;
    });
  }

  authenticate(kind: "session" | "token", hash: string): Principal | null {
    const row = one<{ account_id: string | null; scopes: string; client_id: string | null }>(
      this.#sql,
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
    return one<OAuthAppRow>(this.#sql, "SELECT * FROM oauth_apps WHERE client_id = ?", clientId);
  }

  createApp(row: OAuthAppRow): void {
    insert(this.#sql, "oauth_apps", row);
  }

  createCode(row: OAuthCodeRow): void {
    insert(this.#sql, "oauth_codes", { ...row, code_challenge_method: row.code_challenge === null ? null : "S256" });
  }

  createToken(row: OAuthTokenRow): void {
    insert(this.#sql, "oauth_tokens", row);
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
      const code = one<OAuthCodeRow>(
        this.#sql,
        "DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *",
        input.codeHash,
      );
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
    const apps = all<Pick<OAuthAppRow, "client_id" | "name" | "website" | "scopes"> & { authorized_at: number }>(
      this.#sql,
      `SELECT a.client_id, a.name, a.website, group_concat(t.scopes, ' ') AS scopes, min(t.created_at) AS authorized_at
       FROM oauth_tokens t JOIN oauth_apps a USING (client_id)
       WHERE t.account_id = ? GROUP BY a.client_id ORDER BY authorized_at DESC`,
      accountId,
    );
    const others = one<{ n: number }>(
      this.#sql,
      "SELECT count(*) AS n FROM web_sessions WHERE account_id = ? AND token_hash <> ? AND expires_at > ?",
      accountId,
      sessionHash,
      Date.now(),
    );
    return { apps, otherSessions: others?.n ?? 0 };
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
          one(this.#sql, "SELECT email FROM invitations WHERE email = ? OR username = ?", email, username) === null;
        if (ok) {
          insert(this.#sql, "invitations", { email, username, created_at: Date.now() });
        }
      }
      const invitations = all<Invitation>(this.#sql, "SELECT * FROM invitations ORDER BY created_at, email");
      return { ok, invitations };
    });
  }

  createStatus(input: NewStatus): StatusRecord | null {
    return this.tx((sql) => createStatus(sql, () => this.#nextId(), input));
  }

  editStatus(id: string, accountId: string, draft: StatusDraft): StatusRecord | StatusRefusal {
    return this.tx((sql) => editStatus(sql, id, accountId, draft));
  }

  deleteStatus(id: string, accountId: string): StatusRecord | StatusRefusal {
    return this.tx((sql) => deleteStatus(sql, id, accountId));
  }

  status(id: string, viewerId: string | null): StatusRecord | null {
    return readStatus(this.#sql, id, viewerId);
  }

  statusContext(id: string, viewerId: string | null): StatusContext | null {
    return statusContext(this.#sql, id, viewerId);
  }

  timeline(query: TimelineQuery): TimelinePage {
    return readTimeline(this.#sql, query);
  }

  search(query: SearchQuery): SearchHits {
    return search(this.#sql, query, this.instance().config.domain ?? "");
  }

  // The key an account's activities are signed with; the instance actor's for null, which `fresh` becomes when none
  // is stored yet, so concurrent first uses agree on one key.
  signingKey(accountId: string | null, fresh: NewKey | null): SigningKey | null {
    return this.tx(() => {
      if (accountId !== null) {
        const account = this.account("id", accountId);
        const key = one<{ wrapped_privkey: string }>(
          this.#sql,
          "SELECT wrapped_privkey FROM local_credentials WHERE account_id = ?",
          accountId,
        );
        return account === null || key === null
          ? null
          : { keyId: `${account.uri}#main-key`, wrappedPrivkey: key.wrapped_privkey };
      }
      const { config } = this.instance();
      const stored = config.instance_wrapped_privkey ?? fresh?.wrapped_privkey ?? null;
      if (config.domain === null || stored === null) {
        return null;
      }
      if (config.instance_wrapped_privkey === null && fresh !== null) {
        this.saveInstance({ instance_wrapped_privkey: fresh.wrapped_privkey, instance_pubkey_pem: fresh.pubkey_pem });
      }
      return { keyId: `https://${config.domain}/ap/actor#main-key`, wrappedPrivkey: stored };
    });
  }

  cacheRemote(remote: RemoteObject, viewerId: string | null): CachedRemote {
    return this.tx((sql) => cacheRemote(sql, () => this.#nextId(), remote, viewerId));
  }

  commitFollow(action: FollowAction): FollowOutcome | null {
    return this.tx((sql) => commitFollow(sql, () => this.#nextId(), action));
  }

  commitActivity(activity: InboundActivity): FollowOutcome | null {
    return this.tx((sql) => commitInbound(sql, () => this.#nextId(), activity));
  }

  relationships(viewerId: string, ids: string[]): FollowLink[] {
    return relationships(this.#sql, viewerId, ids);
  }

  followList(query: FollowListQuery): AccountPage {
    return followList(this.#sql, query);
  }
}

// The single CoreStore Durable Object stub of an install, addressed by its fixed name.
export function coreStore(env: Pick<Env, "STORE">) {
  return env.STORE.getByName("store");
}

import { DurableObject } from "cloudflare:workers";

import type {
  AccountHandle,
  AccountPage,
  AccountRow,
  Audience,
  CachedRemote,
  FollowAction,
  FollowLink,
  FollowListQuery,
  FollowOutcome,
  InboundActivity,
  InstanceRow,
  InstanceState,
  InteractionAction,
  InteractionOutcome,
  InteractorsQuery,
  Invitation,
  NewKey,
  NewLocalAccount,
  NewStatus,
  NotificationPage,
  NotificationQuery,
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
import { ACCOUNT_BY, accountsNamed, deliveryInboxes, findAccount, updateLocalProfile } from "./accounts";
import {
  authenticatePrincipal,
  bootstrapInstance,
  createOAuthApp,
  createOAuthCode,
  createOAuthToken,
  mutateInvitations,
  readAuthorizations,
  readInstance,
  readOAuthApp,
  readSigningKey,
  redeemOAuthCode,
  revokeGrant,
  saveInstance,
  signInAccount,
} from "./auth";
import { commitFollow, followList, relationships } from "./follows";
import { interactStatus, statusInteractors } from "./interactions";
import { appliedMigrations, migrate } from "./migrate";
import { dismissNotifications, readNotifications } from "./notifications";
import { cacheRemote, commitInbound } from "./remote";
import { search } from "./search";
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

  instance(): InstanceState {
    return readInstance(this.#sql);
  }

  saveInstance(patch: Partial<InstanceRow>): void {
    saveInstance(this.#sql, patch);
  }

  bootstrap(domain: string, access: Partial<InstanceRow>, owner: NewLocalAccount): boolean {
    return this.tx((sql) => bootstrapInstance(sql, () => this.#nextId(), domain, access, owner));
  }

  account(by: keyof typeof ACCOUNT_BY, value: string): StoredAccount | null {
    return findAccount(this.#sql, by, value);
  }

  accountsNamed(handles: AccountHandle[]): StoredAccount[] {
    return accountsNamed(this.#sql, handles);
  }

  updateProfile(accountId: string, patch: Partial<AccountRow>): StoredAccount | null {
    return updateLocalProfile(this.#sql, accountId, patch);
  }

  signIn(email: string, session: { token_hash: string; expires_at: number }, key?: NewKey): boolean {
    return this.tx((sql) => signInAccount(sql, () => this.#nextId(), email, session, key));
  }

  authenticate(kind: "session" | "token", hash: string): Principal | null {
    return authenticatePrincipal(this.#sql, kind, hash);
  }

  oauthApp(clientId: string): OAuthAppRow | null {
    return readOAuthApp(this.#sql, clientId);
  }

  createApp(row: OAuthAppRow): void {
    createOAuthApp(this.#sql, row);
  }

  createCode(row: OAuthCodeRow): void {
    createOAuthCode(this.#sql, row);
  }

  createToken(row: OAuthTokenRow): void {
    createOAuthToken(this.#sql, row);
  }

  redeemCode(input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    challenge: string | null;
    tokenHash: string;
  }): OAuthTokenRow | null {
    return this.tx((sql) => redeemOAuthCode(sql, input));
  }

  revoke(by: Revocation): void {
    revokeGrant(this.#sql, by);
  }

  authorizations(accountId: string, sessionHash: string) {
    return readAuthorizations(this.#sql, accountId, sessionHash);
  }

  invitations(change?: { add: Pick<Invitation, "email" | "username"> } | { remove: string }) {
    return this.tx((sql) => mutateInvitations(sql, change));
  }

  createStatus(input: NewStatus): StatusRecord | null {
    return this.tx((sql) => createStatus(sql, () => this.#nextId(), input));
  }

  editStatus(id: string, accountId: string, draft: StatusDraft): StatusRecord | StatusRefusal {
    return this.tx((sql) => editStatus(sql, () => this.#nextId(), id, accountId, draft));
  }

  deleteStatus(id: string, accountId: string): StatusRecord | StatusRefusal {
    return this.tx((sql) => deleteStatus(sql, id, accountId));
  }

  status(key: string, viewerId: string | null, by: "id" | "uri" = "id"): StatusRecord | null {
    return readStatus(this.#sql, key, viewerId, by);
  }

  interactStatus(action: InteractionAction): InteractionOutcome | StatusRefusal {
    return this.tx((sql) => interactStatus(sql, () => this.#nextId(), action));
  }

  statusInteractors(query: InteractorsQuery): AccountPage | null {
    return statusInteractors(this.#sql, query);
  }

  notifications(query: NotificationQuery): NotificationPage {
    return readNotifications(this.#sql, query);
  }

  dismissNotifications(accountId: string, id: string | null): number {
    return dismissNotifications(this.#sql, accountId, id);
  }

  deliveryInboxes(audience: Audience): string[] {
    return deliveryInboxes(this.#sql, audience);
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

  signingKey(accountId: string | null, fresh: NewKey | null): SigningKey | null {
    return this.tx((sql) => readSigningKey(sql, accountId, fresh));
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

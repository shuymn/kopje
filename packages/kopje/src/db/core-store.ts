import { DurableObject } from "cloudflare:workers";

import type { AccountState, StateAction, StateRefusal } from "../core/account-state";
import type { ImportOutcome } from "../core/backup";
import type { VerifiedLink } from "../core/links";
import type { ListAction, ListRefusal, ListRow } from "../core/lists";
import type {
  AccountHandle,
  AccountPage,
  AccountRow,
  Audience,
  CachedRemote,
  ConversationRecord,
  FlagRefusal,
  FollowAction,
  FollowListQuery,
  FollowOutcome,
  FollowRefusal,
  InboundActivity,
  InboundOutcome,
  InstanceRow,
  InstanceState,
  InteractionAction,
  InteractionOutcome,
  InteractorsQuery,
  Invitation,
  LiveEvent,
  MediaPatch,
  MediaRefusal,
  MediaRow,
  NewKey,
  NewLocalAccount,
  NewMedia,
  NewStatus,
  NotificationPage,
  NotificationQuery,
  NotificationType,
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
  StatusRow,
  StoredAccount,
} from "../core/model";
import type {
  NotificationGroupPage,
  NotificationGroupQuery,
  NotificationGroupRecord,
} from "../core/notification-groups";
import type { VoteRefusal } from "../core/poll";
import type { PushAction, PushTarget, StoredPush } from "../core/push";
import type { QuoteCase, QuotePolicy, QuoteRefusal, QuoteRevocation, QuoteRuling, QuoteStamp } from "../core/quotes";
import type {
  ConversationAction,
  ConversationPage,
  ConversationQuery,
  RelationAction,
  RelationLink,
  RelationOutcome,
  RelationRefusal,
} from "../core/relations";
import type { ScheduledAction, ScheduledOutcome, ScheduledRefusal } from "../core/scheduled";
import type { TimelinePage, TimelineQuery } from "../core/timeline";
import { PACKAGE_VERSION } from "../platform/package-version";
import {
  ACCOUNT_BY,
  accountState,
  accountsNamed,
  deliveryInboxes,
  findAccount,
  markLinksVerified,
  updateLocalProfile,
} from "./accounts";
import {
  authenticatePrincipal,
  bootstrapInstance,
  createOAuthApp,
  createOAuthCode,
  createOAuthToken,
  type EmojiChange,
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
import { dumpStream, importDump, readDump } from "./backup";
import { changeLists, commitFollow, followList } from "./follows";
import { collectGarbage } from "./gc";
import { interactStatus, statusInteractors } from "./interactions";
import { boostNamedBy, changesSince, type LiveChange, liveEvents, statusesNamedBy, withDependents } from "./live";
import { createMedia, deleteMedia, updateMedia } from "./media";
import { appliedMigrations, highestId, migrate } from "./migrate";
import {
  countNotifications,
  dismissNotificationGroup,
  readNotificationGroup,
  readNotificationGroups,
} from "./notification-groups";
import { dismissNotifications, readConversations, readNotifications, updateConversation } from "./notifications";
import { pushSubscription, pushTargets } from "./push";
import { quoteCase, revokeQuote, setQuotePolicy, settleQuote, stampedQuote } from "./quote-approvals";
import { relate, relationships } from "./relations";
import { cacheRemote, commitInbound } from "./remote";
import { scheduledStatuses } from "./scheduled";
import { search } from "./search";
import {
  createStatus,
  deleteStatus,
  editStatus,
  readMedia,
  readStatus,
  rowOf,
  saveCard,
  statusContext,
} from "./statuses";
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

// A burst no Worker drained is cut to its latest changes.
const MAX_PENDING_LIVE = 500;

export class CoreStore extends DurableObject<Env> {
  readonly #sql: SqlStorage;
  #lastId = 0n;
  #pendingLive: LiveChange[] = [];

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

  // A transaction the streams are told of (db/live.ts): what it made, and what it did to `watched`.
  #live<T>(fn: (sql: SqlStorage) => T, watched: readonly StatusRow[] = []): T {
    const floor = this.#lastId.toString();
    const result = this.tx(fn);
    this.#pendingLive.push(...changesSince(this.#sql, floor, watched));
    this.#pendingLive.splice(0, this.#pendingLive.length - MAX_PENDING_LIVE);
    return result;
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

  saveInstance(patch: Partial<InstanceRow>, emoji?: EmojiChange): string | null {
    return this.tx((sql) => saveInstance(sql, patch, emoji));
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
    return this.tx((sql) => updateLocalProfile(sql, accountId, patch));
  }

  verifyLinks(accountId: string, verified: VerifiedLink[]): void {
    this.tx((sql) => markLinksVerified(sql, accountId, verified));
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
    this.tx((sql) => revokeGrant(sql, by));
  }

  pushSubscription(action: PushAction): StoredPush | null {
    return this.tx((sql) => pushSubscription(sql, () => this.#nextId(), action));
  }

  pushTargets(accountId: string, notification: { type: NotificationType; actorId: string }): PushTarget[] {
    return pushTargets(this.#sql, accountId, notification);
  }

  authorizations(accountId: string, sessionHash: string) {
    return readAuthorizations(this.#sql, accountId, sessionHash);
  }

  invitations(change?: { add: Pick<Invitation, "email" | "username"> } | { remove: string }) {
    return this.tx((sql) => mutateInvitations(sql, change));
  }

  createStatus(input: NewStatus): StatusRecord | MediaRefusal | QuoteRefusal | null {
    return this.#live((sql) => createStatus(sql, () => this.#nextId(), input));
  }

  editStatus(id: string, accountId: string, draft: StatusDraft): StatusRecord | StatusRefusal | MediaRefusal {
    const row = rowOf(this.#sql, id);
    const edit = (sql: SqlStorage) => editStatus(sql, () => this.#nextId(), id, accountId, draft);
    return this.#live(edit, row === null ? [] : [row]);
  }

  deleteStatus(id: string, accountId: string): StatusRecord | StatusRefusal {
    const row = rowOf(this.#sql, id);
    const watched = row === null ? [] : withDependents(this.#sql, [row]);
    return this.#live((sql) => deleteStatus(sql, id, accountId), watched);
  }

  #watching<T>(statusId: string, fn: (sql: SqlStorage) => T): T {
    const row = rowOf(this.#sql, statusId);
    return this.#live(fn, row === null ? [] : [row]);
  }

  setQuotePolicy(id: string, accountId: string, policy: QuotePolicy): StatusRecord | StatusRefusal {
    return this.#watching(id, (sql) => setQuotePolicy(sql, id, accountId, policy));
  }

  revokeQuote(quotedId: string, quotingId: string, accountId: string): QuoteRevocation | StatusRefusal {
    return this.#watching(quotingId, (sql) => revokeQuote(sql, quotedId, quotingId, accountId));
  }

  quoteCase(statusId: string): QuoteCase | null {
    return quoteCase(this.#sql, statusId);
  }

  settleQuote(ruling: QuoteRuling): StatusRecord | null {
    return this.#watching(ruling.statusId, (sql) => settleQuote(sql, () => this.#nextId(), ruling));
  }

  stampedQuote(stampUri: string): QuoteStamp | null {
    return stampedQuote(this.#sql, stampUri);
  }

  saveCard(id: string, editedAt: number | null, cardJson: string): boolean {
    const row = rowOf(this.#sql, id);
    return row !== null && this.#live((sql) => saveCard(sql, id, editedAt, cardJson), [row]);
  }

  createMedia(media: NewMedia): MediaRow {
    return createMedia(this.#sql, () => this.#nextId(), media);
  }

  media(id: string, viewerId: string | null): MediaRow | null {
    return readMedia(this.#sql, id, viewerId);
  }

  updateMedia(id: string, accountId: string, patch: MediaPatch): MediaRow | null {
    return updateMedia(this.#sql, id, accountId, patch);
  }

  deleteMedia(id: string, accountId: string): MediaRow | "missing" | "attached" {
    return this.tx((sql) => deleteMedia(sql, id, accountId));
  }

  // What the commits since the last call tell the streams, each event once.
  drainLive(): LiveEvent[] {
    return this.#pendingLive.splice(0).flatMap((change) => liveEvents(this.#sql, change));
  }

  status(key: string, viewerId: string | null, by: "id" | "uri" = "id"): StatusRecord | null {
    return readStatus(this.#sql, key, viewerId, by);
  }

  interactStatus(action: InteractionAction): InteractionOutcome | StatusRefusal | FlagRefusal | VoteRefusal {
    return this.#live((sql) => interactStatus(sql, () => this.#nextId(), action), boostNamedBy(this.#sql, action));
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

  notificationGroups(query: NotificationGroupQuery): NotificationGroupPage {
    return readNotificationGroups(this.#sql, query);
  }

  notificationGroup(accountId: string, key: string, sampleSize: number): NotificationGroupRecord | null {
    return readNotificationGroup(this.#sql, accountId, key, sampleSize);
  }

  dismissNotificationGroup(accountId: string, key: string): number {
    return dismissNotificationGroup(this.#sql, accountId, key);
  }

  countNotifications(query: NotificationQuery, groupedTypes: string[] | null): number {
    return countNotifications(this.#sql, query, groupedTypes);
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

  commitFollow(action: FollowAction): FollowOutcome | FollowRefusal | null {
    return this.#live((sql) => commitFollow(sql, () => this.#nextId(), action));
  }

  relate(action: RelationAction): RelationOutcome | RelationRefusal {
    return this.tx((sql) => relate(sql, () => this.#nextId(), action));
  }

  conversations(query: ConversationQuery): ConversationPage {
    return readConversations(this.#sql, query);
  }

  updateConversation(action: ConversationAction): ConversationRecord | null {
    return this.tx((sql) => updateConversation(sql, action));
  }

  commitActivity(activity: InboundActivity): InboundOutcome {
    const commit = (sql: SqlStorage) => commitInbound(sql, () => this.#nextId(), activity);
    return this.#live(commit, statusesNamedBy(this.#sql, activity));
  }

  relationships(viewerId: string, ids: string[]): RelationLink[] {
    return relationships(this.#sql, viewerId, ids);
  }

  followList(query: FollowListQuery): AccountPage {
    return followList(this.#sql, query);
  }

  lists(action: ListAction): ListRow[] | ListRefusal {
    return this.tx((sql) => changeLists(sql, () => this.#nextId(), action));
  }

  accountState(action: StateAction): AccountState | StateRefusal {
    return this.tx((sql) => accountState(sql, () => this.#nextId(), action));
  }

  // A local account's scheduled statuses, and the Cron's publication of those that are due (db/scheduled.ts).
  scheduledStatuses(action: ScheduledAction): ScheduledOutcome | ScheduledRefusal {
    return this.#live((sql) => scheduledStatuses(sql, () => this.#nextId(), action));
  }

  exportBackup(): ReadableStream<Uint8Array> {
    return dumpStream(this.#sql, this.instance().config.domain ?? "", Date.now());
  }

  async importBackup(dump: ReadableStream<Uint8Array>): Promise<ImportOutcome> {
    const outcome = importDump(this.ctx.storage, await readDump(dump));
    if ("counts" in outcome) {
      this.#pendingLive = [];
      const highest = highestId(this.#sql);
      this.#lastId = highest > this.#lastId ? highest : this.#lastId;
    }
    return outcome;
  }

  collectGarbage(now: number): string[] {
    return this.tx((sql) => collectGarbage(sql, now));
  }
}

// The single CoreStore Durable Object stub of an install, addressed by its fixed name.
export function coreStore(env: Pick<Env, "STORE">) {
  return env.STORE.getByName("store");
}

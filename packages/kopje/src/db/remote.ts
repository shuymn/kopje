import type {
  CachedRemote,
  FollowOutcome,
  InboundActivity,
  RemoteAccount,
  RemoteObject,
  RemoteStatus,
  StoredAccount,
} from "../core/model";
import { type LifecycleState, reduceLifecycle } from "../core/reducers/lifecycle";
import { findAccount } from "./accounts";
import { commitInboundFollow, removeRemoteAccount } from "./follows";
import { insert, one, update } from "./sql";
import { readStatus } from "./statuses";

// Cached remote accounts and statuses, and the tombstones their owners' deletions leave. A local row is never
// written here: every statement names is_local = 0.

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Tombstone = { actor_uri: string; deleted_at: number; expires_at: number };
type Live = { id: string; actor_uri: string; updated_at: number };

const LIVE_ACCOUNT = "SELECT id, uri AS actor_uri, updated_at FROM accounts WHERE uri = ? AND is_local = 0";
const LIVE_STATUS = `
  SELECT s.id, a.uri AS actor_uri, COALESCE(s.edited_at, s.created_at) AS updated_at
  FROM statuses s JOIN accounts a ON a.id = s.account_id WHERE s.uri = ? AND s.is_local = 0`;

function lifecycleOf(sql: SqlStorage, uri: string): { state: LifecycleState<null>; id: string | null } {
  const tombstone = one<Tombstone>(sql, "SELECT * FROM tombstones WHERE target_uri = ?", uri);
  if (tombstone !== null) {
    const { actor_uri: actorUri, deleted_at: deletedAt, expires_at: expiresAt } = tombstone;
    return { state: { kind: "tombstone", actorUri, deletedAt, expiresAt }, id: null };
  }
  const live = one<Live>(sql, LIVE_ACCOUNT, uri) ?? one<Live>(sql, LIVE_STATUS, uri);
  return live === null
    ? { state: { kind: "missing" }, id: null }
    : { state: { kind: "live", actorUri: live.actor_uri, updatedAt: live.updated_at, data: null }, id: live.id };
}

// The first sight of an activity id answers true; a redelivery answers false.
function firstDelivery(sql: SqlStorage, activityUri: string, at: number): boolean {
  sql.exec("DELETE FROM activity_dedup WHERE received_at <= ?", at - DEDUP_TTL_MS);
  sql.exec("DELETE FROM tombstones WHERE expires_at <= ?", at);
  const inserted = one(
    sql,
    "INSERT INTO activity_dedup (activity_uri, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING activity_uri",
    activityUri,
    at,
  );
  return inserted !== null;
}

// null for a tombstoned actor and for a URI a local account holds.
function upsertRemoteAccount(
  sql: SqlStorage,
  nextId: () => string,
  remote: RemoteAccount,
  kind: "create" | "update",
  at: number,
): StoredAccount | null {
  const { state, id } = lifecycleOf(sql, remote.uri);
  const event = { kind, targetUri: remote.uri, actorUri: remote.uri, at, updatedAt: remote.updated_at, data: null };
  const step = reduceLifecycle(state, event);
  if (step.next.kind !== "live" || findAccount(sql, "uri", remote.uri)?.is_local === 1) {
    return null;
  }
  if (step.changed) {
    const holder = one<{ id: string }>(
      sql,
      `SELECT id FROM accounts
       WHERE is_local = 0 AND lower(username) = lower(?) AND lower(domain) = lower(?) AND uri <> ?`,
      remote.username,
      remote.domain,
      remote.uri,
    );
    if (holder !== null) {
      removeRemoteAccount(sql, holder.id);
    }
    if (id === null) {
      insert(sql, "accounts", { ...remote, id: nextId(), is_local: 0, fetched_at: at });
    } else {
      const { created_at: _created, ...patch } = remote;
      update(sql, "accounts", { ...patch, fetched_at: at }, "id = ? AND is_local = 0", id);
    }
  }
  return findAccount(sql, "uri", remote.uri);
}

function upsertRemoteStatus(
  sql: SqlStorage,
  nextId: () => string,
  author: StoredAccount,
  remote: RemoteStatus,
  at: number,
): string | null {
  const { state, id } = lifecycleOf(sql, remote.uri);
  const updatedAt = remote.edited_at ?? remote.created_at;
  const event = { kind: "create", targetUri: remote.uri, actorUri: author.uri, at, updatedAt, data: null } as const;
  const step = reduceLifecycle(state, event);
  if (step.next.kind !== "live") {
    return null;
  }
  if (step.changed && id === null) {
    const created = nextId();
    insert(sql, "statuses", { ...remote, id: created, account_id: author.id, is_local: 0, fetched_at: at });
    return created;
  }
  if (step.changed && id !== null) {
    const { created_at: _created, ...patch } = remote;
    update(sql, "statuses", { ...patch, fetched_at: at }, "id = ? AND is_local = 0", id);
  }
  return id;
}

export function cacheRemote(
  sql: SqlStorage,
  nextId: () => string,
  remote: RemoteObject,
  viewerId: string | null,
): CachedRemote {
  const at = Date.now();
  const account = upsertRemoteAccount(sql, nextId, remote.account, "create", at);
  if (account === null || remote.status === null) {
    return { account, status: null };
  }
  const id = upsertRemoteStatus(sql, nextId, account, remote.status, at);
  return { account, status: id === null ? null : readStatus(sql, id, viewerId) };
}

function deleteRemote(sql: SqlStorage, targetUri: string, actorUri: string, at: number): void {
  const { state, id } = lifecycleOf(sql, targetUri);
  const step = reduceLifecycle(state, { kind: "delete", targetUri, actorUri, at, ttlMs: TOMBSTONE_TTL_MS });
  if (!step.changed || step.next.kind !== "tombstone") {
    return;
  }
  sql.exec(
    "INSERT OR REPLACE INTO tombstones (target_uri, actor_uri, deleted_at, expires_at) VALUES (?, ?, ?, ?)",
    targetUri,
    actorUri,
    step.next.deletedAt,
    step.next.expiresAt,
  );
  if (id !== null && targetUri === actorUri) {
    removeRemoteAccount(sql, id);
  } else if (id !== null) {
    sql.exec("DELETE FROM statuses WHERE id = ? AND is_local = 0", id);
  }
}

// The inbox pipeline's atomic commit. A redelivered activity changes nothing; a redelivered Follow still answers,
// because its sender may never have received the Accept.
export function commitInbound(sql: SqlStorage, nextId: () => string, activity: InboundActivity): FollowOutcome | null {
  const at = Date.now();
  const first = firstDelivery(sql, activity.id, at);
  if (activity.kind === "follow") {
    return commitInboundFollow(sql, activity);
  }
  if (!first) {
    return null;
  }
  if (activity.kind === "update") {
    if (activity.account.uri === activity.actorUri) {
      upsertRemoteAccount(sql, nextId, activity.account, "update", at);
    }
    return null;
  }
  if (activity.kind === "delete") {
    deleteRemote(sql, activity.targetUri, activity.actorUri, at);
    return null;
  }
  return commitInboundFollow(sql, activity);
}

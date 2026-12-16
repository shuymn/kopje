import type {
  AccountPage,
  FollowAction,
  FollowLink,
  FollowListQuery,
  FollowOutcome,
  InboundActivity,
  StoredAccount,
} from "../core/model";
import { type FollowEvent, type FollowState, reduceFollow } from "../core/reducers/follow";
import { findAccount } from "./accounts";
import { all, one, type SqlValue } from "./sql";

// The follows table and the two counters it moves. Each mutation runs inside one CoreStore transaction.

type FollowRow = {
  follower_id: string;
  target_id: string;
  follow_uri: string;
  state: FollowState;
  updated_at: number;
};

export const ACCEPTED_TARGETS = "SELECT target_id FROM follows WHERE follower_id = ? AND state = 'accepted'";

const PAIR = "SELECT * FROM follows WHERE follower_id = ? AND target_id = ?";

function stateOf(sql: SqlStorage, followerId: string, targetId: string): FollowState | null {
  return one<FollowRow>(sql, PAIR, followerId, targetId)?.state ?? null;
}

export function isFollowing(sql: SqlStorage, followerId: string, targetId: string): boolean {
  return stateOf(sql, followerId, targetId) === "accepted";
}

type EventOf = (at: number) => FollowEvent;

function apply(sql: SqlStorage, follower: StoredAccount, target: StoredAccount, eventOf: EventOf): FollowOutcome {
  const row = one<FollowRow>(sql, PAIR, follower.id, target.id);
  const at = Math.max(Date.now(), (row?.updated_at ?? 0) + 1);
  const current = row === null ? null : { followUri: row.follow_uri, state: row.state, updatedAt: row.updated_at };
  const step = reduceFollow(current, eventOf(at));
  if (step.changed && step.next === null) {
    sql.exec("DELETE FROM follows WHERE follower_id = ? AND target_id = ?", follower.id, target.id);
  } else if (step.changed && step.next !== null) {
    sql.exec(
      `INSERT INTO follows (follower_id, target_id, follow_uri, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (follower_id, target_id) DO UPDATE
       SET follow_uri = excluded.follow_uri, state = excluded.state, updated_at = excluded.updated_at`,
      follower.id,
      target.id,
      step.next.followUri,
      step.next.state,
      at,
      at,
    );
  }
  const sends: FollowOutcome["sends"] = [];
  for (const effect of step.effects) {
    if (effect.kind === "send") {
      sends.push({ activity: effect.activity, followUri: effect.followUri });
    } else {
      const { delta } = effect;
      sql.exec("UPDATE accounts SET following_count = max(0, following_count + ?) WHERE id = ?", delta, follower.id);
      sql.exec("UPDATE accounts SET followers_count = max(0, followers_count + ?) WHERE id = ?", delta, target.id);
    }
  }
  return { follower, target, state: step.next?.state ?? null, changed: step.changed, sends };
}

// null when either account is missing, when both are one account, or when the acting side is not a local account.
export function commitFollow(sql: SqlStorage, nextId: () => string, action: FollowAction): FollowOutcome | null {
  const follower = findAccount(sql, "id", action.followerId);
  const target = findAccount(sql, "id", action.targetId);
  const answering = action.kind === "authorize" || action.kind === "refuse";
  const acting = answering ? target : follower;
  if (follower === null || target === null || follower.id === target.id || acting?.is_local !== 1) {
    return null;
  }
  if (action.kind !== "request") {
    const { kind } = action;
    return apply(sql, follower, target, (at) => ({ kind, at }));
  }
  const followUri = `${follower.uri}#follows/${nextId()}`;
  const openness = target.locked === 1 ? "local-locked" : "local-open";
  return apply(sql, follower, target, (at) => ({
    kind: "request",
    followUri,
    at,
    target: target.is_local === 1 ? openness : "remote",
  }));
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

const BY_URI = "SELECT * FROM follows WHERE follow_uri = ?";

// null when the follower is not a cached remote account, the target not a local one, or the id another relation's.
function commitRemoteFollow(sql: SqlStorage, activity: Inbound<"follow">): FollowOutcome | null {
  const follower = findAccount(sql, "uri", activity.actorUri);
  const target = findAccount(sql, "uri", activity.targetUri);
  if (follower === null || target === null || follower.is_local === 1 || target.is_local === 0) {
    return null;
  }
  const taken = one<FollowRow>(sql, BY_URI, activity.id);
  if (taken !== null && (taken.follower_id !== follower.id || taken.target_id !== target.id)) {
    return null;
  }
  const targetLocked = target.locked === 1;
  return apply(sql, follower, target, (at) => ({ kind: "inbound", followUri: activity.id, at, targetLocked }));
}

// null when the activity names no relation, or one its actor is not the answering (Undo: the following) party of.
export function commitInboundFollow(
  sql: SqlStorage,
  activity: Inbound<"follow" | "accept" | "reject" | "undo">,
): FollowOutcome | null {
  if (activity.kind === "follow") {
    return commitRemoteFollow(sql, activity);
  }
  const { kind, followUri } = activity;
  const row = one<FollowRow>(sql, BY_URI, followUri);
  const follower = row === null ? null : findAccount(sql, "id", row.follower_id);
  const target = row === null ? null : findAccount(sql, "id", row.target_id);
  const actor = kind === "undo" ? follower : target;
  if (follower === null || target === null || actor === null || actor.uri !== activity.actorUri) {
    return null;
  }
  return actor.is_local === 1 ? null : apply(sql, follower, target, (at) => ({ kind, followUri, at }));
}

export function relationships(sql: SqlStorage, viewerId: string, ids: readonly string[]): FollowLink[] {
  return ids.flatMap((id) =>
    findAccount(sql, "id", id) === null
      ? []
      : [{ id, following: stateOf(sql, viewerId, id), followedBy: stateOf(sql, id, viewerId) }],
  );
}

// Newest account first, paged by the listed accounts' ids as a timeline is by its statuses'.
export function followList(sql: SqlStorage, query: FollowListQuery): AccountPage {
  const [member, owner] = query.list === "following" ? ["target_id", "follower_id"] : ["follower_id", "target_id"];
  const where = [`${owner} = ?`, "state = ?"];
  const args: SqlValue[] = [query.accountId, query.list === "requests" ? "pending" : "accepted"];
  if (query.maxId !== null) {
    where.push(`${member} < ?`);
    args.push(query.maxId);
  }
  const above = query.minId ?? query.sinceId;
  if (above !== null) {
    where.push(`${member} > ?`);
    args.push(above);
  }
  const ascending = query.minId !== null;
  const rows = all<{ id: string }>(
    sql,
    `SELECT ${member} AS id FROM follows WHERE ${where.join(" AND ")}
     ORDER BY ${member} ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  if (ascending) {
    page.reverse();
  }
  return { accounts: page.flatMap((row) => findAccount(sql, "id", row.id) ?? []), more: rows.length > query.limit };
}

// Deletes a cached remote account, taking its accepted follows out of the local accounts' counters first.
export function removeRemoteAccount(sql: SqlStorage, id: string): void {
  sql.exec(
    `UPDATE accounts SET following_count = max(0, following_count - 1)
     WHERE id IN (SELECT follower_id FROM follows WHERE target_id = ? AND state = 'accepted')`,
    id,
  );
  sql.exec(`UPDATE accounts SET followers_count = max(0, followers_count - 1) WHERE id IN (${ACCEPTED_TARGETS})`, id);
  sql.exec("DELETE FROM accounts WHERE id = ? AND is_local = 0", id);
}

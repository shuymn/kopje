import { type ListAction, type ListRefusal, type ListRow, MAX_LISTS, memberIds } from "../core/lists";
import type {
  AccountPage,
  FollowAction,
  FollowListQuery,
  FollowOutcome,
  FollowRefusal,
  InboundActivity,
  StoredAccount,
} from "../core/model";
import { type FollowEvent, type FollowState, reduceFollow } from "../core/reducers/follow";
import { accountPage, findAccount } from "./accounts";
import { notifyFollow } from "./notify";
import { all, insert, one, update } from "./sql";
import { relationListing, shutsOut } from "./viewer";

// The follows table with the two counters it moves, and the lists table, whose members are accounts their owner
// follows. Each mutation runs inside one CoreStore transaction.

type FollowRow = {
  follower_id: string;
  target_id: string;
  follow_uri: string;
  state: FollowState;
  updated_at: number;
};

export const ACCEPTED_TARGETS = "SELECT target_id FROM follows WHERE follower_id = ? AND state = 'accepted'";

const PAIR = "SELECT * FROM follows WHERE follower_id = ? AND target_id = ?";

export function followState(sql: SqlStorage, followerId: string, targetId: string): FollowState | null {
  return one<FollowRow>(sql, PAIR, followerId, targetId)?.state ?? null;
}

export function isFollowing(sql: SqlStorage, followerId: string, targetId: string): boolean {
  return followState(sql, followerId, targetId) === "accepted";
}

// Whether a local account follows the account: what another server's account posts is kept here only then, or
// when it names or answers something here.
export function isFollowedHere(sql: SqlStorage, accountId: string): boolean {
  const follower = one(
    sql,
    `SELECT f.follower_id FROM follows f JOIN accounts a ON a.id = f.follower_id
     WHERE f.target_id = ? AND f.state = 'accepted' AND a.is_local = 1 LIMIT 1`,
    accountId,
  );
  return follower !== null;
}

// The account's lists: every one, the one of `id`, or those that name `memberId`.
export function listsOf(
  sql: SqlStorage,
  accountId: string,
  id: string | null = null,
  memberId: string | null = null,
): ListRow[] {
  return all<ListRow>(
    sql,
    `SELECT * FROM lists WHERE account_id = ? AND (? IS NULL OR id = ?)
       AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(member_ids_json) m WHERE m.value = ?))
     ORDER BY id ASC`,
    accountId,
    id,
    id,
    memberId,
    memberId,
  );
}

// Takes an account off the lists of `ownerId`, or off every list for null.
function unlist(sql: SqlStorage, memberId: string, ownerId: string | null): void {
  sql.exec(
    `UPDATE lists SET member_ids_json = (
       SELECT json_group_array(m.value) FROM json_each(lists.member_ids_json) m WHERE m.value <> ?)
     WHERE (? IS NULL OR account_id = ?)
       AND EXISTS (SELECT 1 FROM json_each(lists.member_ids_json) m WHERE m.value = ?)`,
    memberId,
    ownerId,
    ownerId,
    memberId,
  );
}

// The lists the action leaves the account with or names: the list as it then stands, or as it was before a delete.
export function changeLists(
  sql: SqlStorage,
  nextId: () => string,
  { accountId, ...change }: ListAction,
): ListRow[] | ListRefusal {
  if (change.kind === "read") {
    return listsOf(sql, accountId, change.id, change.memberId);
  }
  if (change.kind === "create") {
    if (listsOf(sql, accountId).length >= MAX_LISTS) {
      return "limit";
    }
    const id = nextId();
    insert(sql, "lists", { id, account_id: accountId, ...change.fields, created_at: Date.now() });
    return listsOf(sql, accountId, id);
  }
  const [list] = listsOf(sql, accountId, change.id);
  if (list === undefined) {
    return "missing";
  }
  if (change.kind === "delete") {
    sql.exec("DELETE FROM lists WHERE id = ?", list.id);
    return [list];
  }
  if (change.kind === "update") {
    const { title, replies_policy, exclusive } = list;
    update(sql, "lists", { title, replies_policy, exclusive, ...change.fields }, "id = ?", list.id);
    return listsOf(sql, accountId, list.id);
  }
  if (change.kind === "add" && !change.memberIds.every((id) => isFollowing(sql, accountId, id))) {
    return "unfollowed";
  }
  const current = memberIds(list);
  const members =
    change.kind === "add"
      ? [...new Set([...current, ...change.memberIds])]
      : current.filter((id) => !change.memberIds.includes(id));
  update(sql, "lists", { member_ids_json: JSON.stringify(members) }, "id = ?", list.id);
  return listsOf(sql, accountId, list.id);
}

type EventOf = (at: number) => FollowEvent;

function apply(
  sql: SqlStorage,
  nextId: () => string,
  follower: StoredAccount,
  target: StoredAccount,
  eventOf: EventOf,
): FollowOutcome {
  const row = one<FollowRow>(sql, PAIR, follower.id, target.id);
  const at = Math.max(Date.now(), (row?.updated_at ?? 0) + 1);
  const current = row === null ? null : { followUri: row.follow_uri, state: row.state, updatedAt: row.updated_at };
  const step = reduceFollow(current, eventOf(at));
  if (step.changed && step.next === null) {
    sql.exec("DELETE FROM follows WHERE follower_id = ? AND target_id = ?", follower.id, target.id);
    // An endorsement and a place on a list last only as long as the follow they need.
    const unendorse = "UPDATE account_relations SET endorsed = 0 WHERE account_id = ? AND target_id = ?";
    sql.exec(unendorse, follower.id, target.id);
    unlist(sql, target.id, follower.id);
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
  const nextState = step.next?.state ?? null;
  if ((current?.state ?? null) !== nextState) {
    notifyFollow(sql, nextId, target.id, follower.id, nextState);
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
  return { follower, target, state: nextState, changed: step.changed, sends };
}

// Ends both follows between two accounts as `actor` cutting `other` off: its own follow as an unfollow, the other's
// as one it no longer accepts.
export function severFollows(
  sql: SqlStorage,
  nextId: () => string,
  actor: StoredAccount,
  other: StoredAccount,
): FollowOutcome[] {
  const left = apply(sql, nextId, actor, other, (at) => ({ kind: "unfollow", at }));
  const removed = apply(sql, nextId, other, actor, (at) => ({ kind: "sever", at }));
  return [left, removed].filter((outcome) => outcome.changed);
}

// null when either account is missing, when both are one account, or when the acting side is not a local account.
export function commitFollow(
  sql: SqlStorage,
  nextId: () => string,
  action: FollowAction,
): FollowOutcome | FollowRefusal | null {
  const follower = findAccount(sql, "id", action.followerId);
  const target = findAccount(sql, "id", action.targetId);
  const answering = action.kind === "authorize" || action.kind === "refuse";
  const acting = answering ? target : follower;
  if (follower === null || target === null || follower.id === target.id || acting?.is_local !== 1) {
    return null;
  }
  if (action.kind !== "request") {
    const { kind } = action;
    return apply(sql, nextId, follower, target, (at) => ({ kind, at }));
  }
  if (shutsOut(sql, follower.id, target.id)) {
    return "forbidden";
  }
  const followUri = `${follower.uri}#follows/${nextId()}`;
  const openness = target.locked === 1 ? "local-locked" : "local-open";
  return apply(sql, nextId, follower, target, (at) => ({
    kind: "request",
    followUri,
    at,
    target: target.is_local === 1 ? openness : "remote",
  }));
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

const BY_URI = "SELECT * FROM follows WHERE follow_uri = ?";

// null when the follower is not a cached remote account, the target not a local one, or the id another relation's.
function commitRemoteFollow(sql: SqlStorage, nextId: () => string, activity: Inbound<"follow">): FollowOutcome | null {
  const follower = findAccount(sql, "uri", activity.actorUri);
  const target = findAccount(sql, "uri", activity.targetUri);
  if (follower === null || target === null || follower.is_local === 1 || target.is_local === 0) {
    return null;
  }
  const taken = one<FollowRow>(sql, BY_URI, activity.id);
  if (taken !== null && (taken.follower_id !== follower.id || taken.target_id !== target.id)) {
    return null;
  }
  const followUri = activity.id;
  // A follow the target's blocks rule out is answered with a Reject and never stored.
  if (shutsOut(sql, target.id, follower.id)) {
    return { follower, target, state: null, changed: false, sends: [{ activity: "Reject", followUri }] };
  }
  const targetLocked = target.locked === 1;
  return apply(sql, nextId, follower, target, (at) => ({ kind: "inbound", followUri, at, targetLocked }));
}

// null when the activity names no relation, or one its actor is not the answering (Undo: the following) party of.
export function commitInboundFollow(
  sql: SqlStorage,
  nextId: () => string,
  activity: Inbound<"follow" | "accept" | "reject" | "undo">,
): FollowOutcome | null {
  if (activity.kind === "follow") {
    return commitRemoteFollow(sql, nextId, activity);
  }
  const { kind, objectUri: followUri } = activity;
  const row = one<FollowRow>(sql, BY_URI, followUri);
  const follower = row === null ? null : findAccount(sql, "id", row.follower_id);
  const target = row === null ? null : findAccount(sql, "id", row.target_id);
  const actor = kind === "undo" ? follower : target;
  if (follower === null || target === null || actor === null || actor.uri !== activity.actorUri) {
    return null;
  }
  return actor.is_local === 1 ? null : apply(sql, nextId, follower, target, (at) => ({ kind, followUri, at }));
}

export function followList(sql: SqlStorage, query: FollowListQuery): AccountPage {
  const { list, accountId } = query;
  if (typeof list === "object") {
    const members = {
      member: "m.value",
      from: "lists l, json_each(l.member_ids_json) m",
      where: ["l.account_id = ?", "l.id = ?"],
      args: [accountId, list.listId],
    };
    return accountPage(sql, members, query);
  }
  if (list === "blocks" || list === "mutes" || list === "endorsements") {
    return accountPage(sql, relationListing(accountId, list), query);
  }
  const [member, owner] = list === "following" ? ["target_id", "follower_id"] : ["follower_id", "target_id"];
  const state = list === "requests" ? "pending" : "accepted";
  const listing = { member, from: "follows", where: [`${owner} = ?`, "state = ?"], args: [accountId, state] };
  return accountPage(sql, listing, query);
}

// Deletes a cached remote account. Its follows, favourites, boosts, replies and quotes go with it (ON DELETE
// CASCADE), so each is taken out of the counter it moved first, the account off the lists that name it, and what
// quoted a status of its marked as quoting a deleted one.
export function removeRemoteAccount(sql: SqlStorage, id: string): void {
  unlist(sql, id, null);
  sql.exec(
    `UPDATE statuses SET favourites_count = max(0, favourites_count - 1)
     WHERE id IN (SELECT status_id FROM favourites WHERE account_id = ?)`,
    id,
  );
  sql.exec(
    `UPDATE statuses SET reblogs_count = max(0, reblogs_count - 1)
     WHERE id IN (SELECT reblog_of_id FROM statuses WHERE account_id = ?)`,
    id,
  );
  sql.exec(
    `UPDATE statuses SET replies_count = max(0, replies_count - (
       SELECT count(*) FROM statuses r
       WHERE r.in_reply_to_id = statuses.id AND r.account_id = ? AND r.visibility IN ('public', 'unlisted')))
     WHERE id IN (SELECT in_reply_to_id FROM statuses WHERE account_id = ?)`,
    id,
    id,
  );
  sql.exec(
    `UPDATE statuses SET quotes_count = max(0, quotes_count - (
       SELECT count(*) FROM statuses q
       WHERE q.quote_id = statuses.id AND q.account_id = ? AND q.quote_state = 'accepted'
         AND q.reblog_of_id IS NULL AND q.visibility IN ('public', 'unlisted')))
     WHERE id IN (SELECT quote_id FROM statuses WHERE account_id = ?)`,
    id,
    id,
  );
  sql.exec(
    `UPDATE statuses SET quote_id = NULL, quote_state = 'deleted', quote_approval_uri = NULL
     WHERE quote_id IN (SELECT id FROM statuses WHERE account_id = ?)`,
    id,
  );
  sql.exec(
    `UPDATE accounts SET statuses_count = max(0, statuses_count - (
       SELECT count(*) FROM statuses b JOIN statuses t ON t.id = b.reblog_of_id
       WHERE b.account_id = accounts.id AND t.account_id = ?))
     WHERE is_local = 1`,
    id,
  );
  sql.exec(
    `UPDATE accounts SET following_count = max(0, following_count - 1)
     WHERE id IN (SELECT follower_id FROM follows WHERE target_id = ? AND state = 'accepted')`,
    id,
  );
  sql.exec(`UPDATE accounts SET followers_count = max(0, followers_count - 1) WHERE id IN (${ACCEPTED_TARGETS})`, id);
  sql.exec("DELETE FROM accounts WHERE id = ? AND is_local = 0", id);
}

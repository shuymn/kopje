import type {
  AccountPage,
  FlagRefusal,
  InboundActivity,
  InteractionAction,
  InteractionOutcome,
  InteractorsQuery,
  StatusRefusal,
  StatusRow,
  StoredAccount,
} from "../core/model";
import type { VoteRefusal } from "../core/poll";
import { boostVisibility, isDistributable, type Visibility } from "../core/visibility";
import { accountPage, findAccount } from "./accounts";
import { flagStatus, isFlagAction } from "./flags";
import { isFollowedHere } from "./follows";
import { notify, unnotify } from "./notify";
import { votePoll } from "./polls";
import { one } from "./sql";
import { canRead, countStatus, readStatus, removeStatus, rowOf, visibleRow } from "./statuses";
import { shutsOut } from "./viewer";

// Favourites and boosts, a local account's and another server's alike, and a local account's marks on a status
// (db/flags.ts) and votes in its poll (db/polls.ts). A counter moves only with the row that stands for it, so
// repeating an action or its undo changes nothing.

// The id of the Like that now stands, or null when the account had favourited the status already.
function addFavourite(
  sql: SqlStorage,
  nextId: () => string,
  actor: StoredAccount,
  target: StatusRow,
  likeUri: string | null,
): string | null {
  const id = nextId();
  const inserted = one<{ activity_uri: string }>(
    sql,
    `INSERT INTO favourites (id, account_id, status_id, activity_uri, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING RETURNING activity_uri`,
    id,
    actor.id,
    target.id,
    likeUri ?? `${actor.uri}#likes/${id}`,
    Date.now(),
  );
  if (inserted === null) {
    return null;
  }
  sql.exec("UPDATE statuses SET favourites_count = favourites_count + 1 WHERE id = ?", target.id);
  notify(sql, nextId, { accountId: target.account_id, type: "favourite", actorId: actor.id, statusId: target.id });
  return inserted.activity_uri;
}

// The id of the Like that stood, or null when none did. `by` names the status or the Like itself.
function removeFavourite(
  sql: SqlStorage,
  actorId: string,
  by: "status_id" | "activity_uri",
  key: string,
): string | null {
  const removed = one<{ status_id: string; activity_uri: string }>(
    sql,
    `DELETE FROM favourites WHERE account_id = ? AND ${by} = ? RETURNING status_id, activity_uri`,
    actorId,
    key,
  );
  const target = removed === null ? null : rowOf(sql, removed.status_id);
  if (removed === null || target === null) {
    return null;
  }
  sql.exec("UPDATE statuses SET favourites_count = max(0, favourites_count - 1) WHERE id = ?", target.id);
  unnotify(sql, { accountId: target.account_id, type: "favourite", actorId, statusId: target.id });
  return removed.activity_uri;
}

type NewBoost = { uri: string | null; visibility: Visibility };

// The boost row, new or the one the account already had, and whether this call made it. A local boost names itself
// under its booster; another server's is named by its Announce.
function addBoost(
  sql: SqlStorage,
  nextId: () => string,
  actor: StoredAccount,
  target: StatusRow,
  boost: NewBoost,
): { row: StatusRow | null; made: boolean } {
  const id = nextId();
  const uri = boost.uri ?? `${actor.uri}/statuses/${id}/activity`;
  const at = Date.now();
  const inserted = one<{ id: string }>(
    sql,
    `INSERT INTO statuses (id, uri, account_id, is_local, reblog_of_id, visibility, created_at, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
    id,
    uri,
    actor.id,
    actor.is_local,
    target.id,
    boost.visibility,
    at,
    actor.is_local === 1 ? null : at,
  );
  if (inserted === null) {
    const existing = "SELECT * FROM statuses WHERE account_id = ? AND reblog_of_id = ?";
    return { row: one<StatusRow>(sql, existing, actor.id, target.id), made: false };
  }
  sql.exec("UPDATE statuses SET reblogs_count = reblogs_count + 1 WHERE id = ?", target.id);
  countStatus(sql, { account_id: actor.id, visibility: boost.visibility, is_local: actor.is_local }, 1);
  notify(sql, nextId, { accountId: target.account_id, type: "reblog", actorId: actor.id, statusId: target.id });
  return { row: rowOf(sql, id), made: true };
}

// The boost row that stood, or null when none did. `by` names the original or the boost itself.
function removeBoost(sql: SqlStorage, actorId: string, by: "reblog_of_id" | "uri", key: string): StatusRow | null {
  const row = one<StatusRow>(
    sql,
    `SELECT * FROM statuses WHERE account_id = ? AND ${by} = ? AND reblog_of_id IS NOT NULL`,
    actorId,
    key,
  );
  if (row !== null) {
    removeStatus(sql, row);
  }
  return row;
}

type Acted = { likeUri: string | null; boost: StatusRow | null; answerId: string };

function act(
  sql: SqlStorage,
  nextId: () => string,
  actor: StoredAccount,
  target: StatusRow,
  action: InteractionAction,
): Acted | StatusRefusal | FlagRefusal | VoteRefusal {
  const done: Acted = { likeUri: null, boost: null, answerId: target.id };
  if (action.kind === "vote") {
    return votePoll(sql, actor.id, target, action.choices, Date.now()) ?? done;
  }
  if (isFlagAction(action.kind)) {
    return flagStatus(sql, nextId, actor.id, target, action.kind) ?? done;
  }
  if (action.kind === "favourite") {
    return { ...done, likeUri: addFavourite(sql, nextId, actor, target, null) };
  }
  if (action.kind === "unfavourite") {
    return { ...done, likeUri: removeFavourite(sql, actor.id, "status_id", target.id) };
  }
  if (action.kind === "unreblog") {
    return { ...done, boost: removeBoost(sql, actor.id, "reblog_of_id", target.id) };
  }
  const wanted = action.visibility ?? (actor.default_privacy as Visibility);
  const visibility = boostVisibility(target.visibility, wanted);
  if (visibility === null || (target.visibility === "private" && target.account_id !== actor.id)) {
    return "forbidden";
  }
  const added = addBoost(sql, nextId, actor, target, { uri: null, visibility });
  return { likeUri: null, boost: added.made ? added.row : null, answerId: added.row?.id ?? target.id };
}

const REACHES_AUTHOR: readonly InteractionAction["kind"][] = ["favourite", "reblog", "vote"];

// "missing" also when the account may not read the status, and for a vote on a status without a poll; "forbidden"
// for a boost of a direct status, or of another account's followers-only one, and for a favourite, a boost or a vote
// the account's blocks rule out. Taking one back and the account's own marks stay open to it.
export function interactStatus(
  sql: SqlStorage,
  nextId: () => string,
  action: InteractionAction,
): InteractionOutcome | StatusRefusal | FlagRefusal | VoteRefusal {
  const actor = findAccount(sql, "id", action.accountId);
  const named = visibleRow(sql, action.statusId, action.accountId);
  const target =
    named === null || named.reblog_of_id === null ? named : visibleRow(sql, named.reblog_of_id, action.accountId);
  if (actor === null || actor.is_local !== 1 || target === null) {
    return "missing";
  }
  if (REACHES_AUTHOR.includes(action.kind) && shutsOut(sql, actor.id, target.account_id)) {
    return "forbidden";
  }
  const acted = act(sql, nextId, actor, target, action);
  if (typeof acted === "string") {
    return acted;
  }
  const status = readStatus(sql, acted.answerId, actor.id);
  const original = readStatus(sql, target.id, actor.id);
  return status === null || original === null
    ? "missing"
    : { status, target: original, likeUri: acted.likeUri, boost: acted.boost };
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

// Another server's Like of a status its actor may read, or its Announce of a public or unlisted one: of a local
// status, or by an account somebody here follows. Nothing for a status CoreStore does not hold, and nothing from an
// actor the status's author shuts out.
export function commitRemoteInteraction(
  sql: SqlStorage,
  nextId: () => string,
  activity: Inbound<"like" | "announce">,
): void {
  const actor = findAccount(sql, "uri", activity.actorUri);
  const target = rowOf(sql, activity.targetUri, "uri");
  if (actor === null || actor.is_local === 1 || target === null || target.reblog_of_id !== null) {
    return;
  }
  if (shutsOut(sql, target.account_id, actor.id)) {
    return;
  }
  if (activity.kind === "like") {
    if (canRead(sql, target, actor.id)) {
      addFavourite(sql, nextId, actor, target, activity.id);
    }
  } else if (isDistributable(target.visibility) && (target.is_local === 1 || isFollowedHere(sql, actor.id))) {
    addBoost(sql, nextId, actor, target, { uri: activity.id, visibility: activity.visibility });
  }
}

// Another server's vote for one choice of a local poll, counted for an actor that may read the poll and that the
// poll's author does not shut out. Whether it was counted.
export function commitRemoteVote(
  sql: SqlStorage,
  voterId: string,
  poll: StatusRow,
  choice: number,
  at: number,
): boolean {
  const admitted = canRead(sql, poll, voterId) && !shutsOut(sql, poll.account_id, voterId);
  return admitted && votePoll(sql, voterId, poll, [choice], at) === null;
}

// An Undo names what it takes back by its id: the actor's own Like, or else its own Announce.
export function undoRemoteInteraction(sql: SqlStorage, activity: Inbound<"undo">): void {
  const actor = findAccount(sql, "uri", activity.actorUri);
  if (actor === null || actor.is_local === 1) {
    return;
  }
  if (removeFavourite(sql, actor.id, "activity_uri", activity.objectUri) === null) {
    removeBoost(sql, actor.id, "uri", activity.objectUri);
  }
}

// null when the viewer may not read the status. A boost's id stands for its original.
export function statusInteractors(sql: SqlStorage, query: InteractorsQuery): AccountPage | null {
  const named = visibleRow(sql, query.statusId, query.viewerId);
  if (named === null) {
    return null;
  }
  const statusId = named.reblog_of_id ?? named.id;
  const listing =
    query.list === "favourites"
      ? { member: "account_id", from: "favourites", where: ["status_id = ?"], args: [statusId] }
      : { member: "account_id", from: "statuses", where: ["reblog_of_id = ?"], args: [statusId] };
  return accountPage(sql, listing, query);
}

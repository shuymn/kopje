import type { FollowOutcome, InboundActivity, StoredAccount } from "../core/model";
import {
  blockedDomains,
  type RelationAction,
  type RelationLink,
  type RelationOutcome,
  type RelationRefusal,
} from "../core/relations";
import { findAccount } from "./accounts";
import { followState, isFollowing, severFollows } from "./follows";
import { all, one, type Row, update } from "./sql";
import { isBlocking } from "./viewer";

// The account_relations table and a local account's blocked domains. Each mutation runs inside one CoreStore
// transaction; db/viewer.ts reads them for the lists and the writes they change.

const MAX_DOMAIN_BLOCKS = 1000;

type RelationRow = {
  blocking: number;
  block_uri: string | null;
  muting: number;
  mute_notifications: number;
  mute_expires_at: number | null;
  endorsed: number;
  note: string;
};

const RELATION = "SELECT * FROM account_relations WHERE account_id = ? AND target_id = ?";

function setRelation(sql: SqlStorage, accountId: string, targetId: string, patch: Row): void {
  const at = Date.now();
  sql.exec(
    "INSERT INTO account_relations (account_id, target_id, updated_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    accountId,
    targetId,
    at,
  );
  update(
    sql,
    "account_relations",
    { ...patch, updated_at: at },
    "account_id = ? AND target_id = ?",
    accountId,
    targetId,
  );
}

function linkOf(sql: SqlStorage, viewer: StoredAccount, target: StoredAccount): RelationLink {
  const own = one<RelationRow>(sql, RELATION, viewer.id, target.id);
  const expiresAt = own?.mute_expires_at ?? null;
  const muting = own?.muting === 1 && (expiresAt === null || expiresAt > Date.now());
  return {
    id: target.id,
    following: followState(sql, viewer.id, target.id),
    followedBy: followState(sql, target.id, viewer.id),
    blocking: own?.blocking === 1,
    blockedBy: isBlocking(sql, target.id, viewer.id),
    muting,
    mutingNotifications: muting && own.mute_notifications === 1,
    muteExpiresAt: muting ? expiresAt : null,
    domainBlocking: target.domain !== null && blockedDomains(viewer).includes(target.domain.toLowerCase()),
    endorsed: own?.endorsed === 1,
    note: own?.note ?? "",
  };
}

export function relationships(sql: SqlStorage, viewerId: string, ids: readonly string[]): RelationLink[] {
  const viewer = findAccount(sql, "id", viewerId);
  if (viewer === null) {
    return [];
  }
  return ids.flatMap((id) => {
    const target = findAccount(sql, "id", id);
    return target === null ? [] : [linkOf(sql, viewer, target)];
  });
}

type Effects = Pick<RelationOutcome, "follows" | "block">;

const NO_EFFECTS: Effects = { follows: [], block: null };

// A block ends the follows between the two accounts and takes the blocked account out of the blocker's
// notifications. Repeating it changes nothing.
function block(sql: SqlStorage, nextId: () => string, account: StoredAccount, target: StoredAccount): Effects {
  if (isBlocking(sql, account.id, target.id)) {
    return NO_EFFECTS;
  }
  const uri = `${account.uri}#blocks/${nextId()}`;
  setRelation(sql, account.id, target.id, { blocking: 1, block_uri: uri });
  const follows = severFollows(sql, nextId, account, target);
  sql.exec("DELETE FROM notifications WHERE account_id = ? AND actor_id = ?", account.id, target.id);
  return { follows, block: { uri, undo: false } };
}

function unblock(sql: SqlStorage, account: StoredAccount, target: StoredAccount): Effects {
  const uri = one<RelationRow>(sql, RELATION, account.id, target.id)?.block_uri ?? null;
  if (uri === null) {
    return NO_EFFECTS;
  }
  setRelation(sql, account.id, target.id, { blocking: 0, block_uri: null });
  return { follows: [], block: { uri, undo: true } };
}

type DomainAction = RelationAction & { domain: string };

// Blocking a domain ends the follows between the account and every account on it, and takes those accounts out of
// the account's notifications.
function relateDomain(
  sql: SqlStorage,
  nextId: () => string,
  account: StoredAccount,
  { kind, domain }: DomainAction,
): RelationOutcome | RelationRefusal {
  const others = blockedDomains(account).filter((blocked) => blocked !== domain);
  const domains = kind === "block-domain" ? [...others, domain] : others;
  if (domains.length > MAX_DOMAIN_BLOCKS) {
    return "limit";
  }
  update(sql, "local_credentials", { domain_blocks_json: JSON.stringify(domains) }, "account_id = ?", account.id);
  const outcome: RelationOutcome = { account, target: null, link: null, follows: [], block: null };
  if (kind === "unblock-domain") {
    return outcome;
  }
  const linked = all<{ id: string }>(
    sql,
    `SELECT id FROM accounts WHERE lower(domain) = ? AND id IN (
       SELECT target_id FROM follows WHERE follower_id = ? UNION SELECT follower_id FROM follows WHERE target_id = ?)`,
    domain,
    account.id,
    account.id,
  );
  for (const { id } of linked) {
    const other = findAccount(sql, "id", id);
    outcome.follows.push(...(other === null ? [] : severFollows(sql, nextId, account, other)));
  }
  sql.exec(
    "DELETE FROM notifications WHERE account_id = ? AND actor_id IN (SELECT id FROM accounts WHERE lower(domain) = ?)",
    account.id,
    domain,
  );
  return outcome;
}

export function relate(
  sql: SqlStorage,
  nextId: () => string,
  action: RelationAction,
): RelationOutcome | RelationRefusal {
  const account = findAccount(sql, "id", action.accountId);
  if (account === null || account.is_local !== 1) {
    return "missing";
  }
  if ("domain" in action) {
    return relateDomain(sql, nextId, account, action);
  }
  const target = findAccount(sql, "id", action.targetId);
  if (target === null) {
    return "missing";
  }
  if (target.id === account.id) {
    return "self";
  }
  let effects = NO_EFFECTS;
  switch (action.kind) {
    case "block":
      effects = block(sql, nextId, account, target);
      break;
    case "unblock":
      effects = unblock(sql, account, target);
      break;
    case "mute": {
      const mute_notifications = action.notifications ? 1 : 0;
      setRelation(sql, account.id, target.id, { muting: 1, mute_notifications, mute_expires_at: action.expiresAt });
      break;
    }
    case "unmute":
      setRelation(sql, account.id, target.id, { muting: 0, mute_notifications: 0, mute_expires_at: null });
      break;
    case "endorse":
      if (!isFollowing(sql, account.id, target.id)) {
        return "unfollowed";
      }
      setRelation(sql, account.id, target.id, { endorsed: 1 });
      break;
    case "unendorse":
      setRelation(sql, account.id, target.id, { endorsed: 0 });
      break;
    case "note":
      setRelation(sql, account.id, target.id, { note: action.note });
      break;
  }
  return { account, target, link: linkOf(sql, account, target), ...effects };
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

// Another server's account blocking a local one: the block is kept so the local account sees it is blocked, and
// the follows between the two end.
export function commitRemoteBlock(sql: SqlStorage, nextId: () => string, activity: Inbound<"block">): FollowOutcome[] {
  const actor = findAccount(sql, "uri", activity.actorUri);
  const target = findAccount(sql, "uri", activity.targetUri);
  if (actor === null || actor.is_local === 1 || target === null || target.is_local !== 1) {
    return [];
  }
  setRelation(sql, actor.id, target.id, { blocking: 1, block_uri: activity.id });
  return severFollows(sql, nextId, actor, target);
}

// An Undo names the Block it takes back by its id, and takes back only its own actor's.
export function undoRemoteBlock(sql: SqlStorage, activity: Inbound<"undo">): void {
  sql.exec(
    `UPDATE account_relations SET blocking = 0, block_uri = NULL, updated_at = ?
     WHERE block_uri = ? AND account_id IN (SELECT id FROM accounts WHERE uri = ? AND is_local = 0)`,
    Date.now(),
    activity.objectUri,
    activity.actorUri,
  );
}

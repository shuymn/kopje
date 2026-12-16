import type { NotificationType } from "../core/model";
import { type PushAction, type PushTarget, pushWanted, type StoredPush } from "../core/push";
import { grants } from "../security/scopes";
import { isFollowing } from "./follows";
import { all, one, update } from "./sql";

function readPush(sql: SqlStorage, tokenHash: string): StoredPush | null {
  const row = one<{ push_json: string | null }>(
    sql,
    "SELECT push_json FROM oauth_tokens WHERE token_hash = ?",
    tokenHash,
  );
  return row === null || row.push_json === null ? null : (JSON.parse(row.push_json) as StoredPush);
}

function writePush(sql: SqlStorage, tokenHash: string, subscription: StoredPush | null): void {
  const push_json = subscription === null ? null : JSON.stringify(subscription);
  update(sql, "oauth_tokens", { push_json }, "token_hash = ?", tokenHash);
}

export function pushSubscription(sql: SqlStorage, nextId: () => string, action: PushAction): StoredPush | null {
  const { tokenHash } = action;
  const current = readPush(sql, tokenHash);
  switch (action.kind) {
    case "read":
      return current;
    case "create":
      writePush(sql, tokenHash, { ...action.subscription, id: nextId() });
      return readPush(sql, tokenHash);
    case "update":
      if (current !== null) {
        writePush(sql, tokenHash, { ...current, ...action.data });
      }
      return readPush(sql, tokenHash);
    case "remove":
      if (current !== null && (action.onlyId === null || action.onlyId === current.id)) {
        writePush(sql, tokenHash, null);
      }
      return null;
  }
}

export function pushTargets(
  sql: SqlStorage,
  accountId: string,
  notification: { type: NotificationType; actorId: string },
): PushTarget[] {
  const rows = all<{ token_hash: string; scopes: string; push_json: string }>(
    sql,
    "SELECT token_hash, scopes, push_json FROM oauth_tokens WHERE account_id = ? AND push_json IS NOT NULL",
    accountId,
  );
  if (rows.length === 0) {
    return [];
  }
  const relation = {
    recipientFollowsActor: isFollowing(sql, accountId, notification.actorId),
    actorFollowsRecipient: isFollowing(sql, notification.actorId, accountId),
  };
  return rows.flatMap((row) => {
    const subscription = JSON.parse(row.push_json) as StoredPush;
    return grants(row.scopes.split(" "), "push") && pushWanted(subscription, notification.type, relation)
      ? [{ tokenHash: row.token_hash, subscription }]
      : [];
  });
}

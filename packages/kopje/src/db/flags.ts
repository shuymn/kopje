import { type FlagAction, type FlagRefusal, MAX_PINNED_STATUSES, type StatusRow } from "../core/model";
import { isDistributable } from "../core/visibility";
import { one } from "./sql";
import { threadOf } from "./viewer";

// The status_flags table: a local account's bookmarks, the pins on its profile and the threads it muted. Setting a
// mark twice or taking off one that is not set changes nothing.

type Flag = "bookmark" | "pin" | "mute";

const FLAGS: Record<FlagAction, { flag: Flag; set: boolean }> = {
  bookmark: { flag: "bookmark", set: true },
  unbookmark: { flag: "bookmark", set: false },
  pin: { flag: "pin", set: true },
  unpin: { flag: "pin", set: false },
  mute: { flag: "mute", set: true },
  unmute: { flag: "mute", set: false },
};

export function isFlagAction(kind: string): kind is FlagAction {
  return Object.hasOwn(FLAGS, kind);
}

const FLAGGED = "SELECT id FROM status_flags WHERE account_id = ? AND kind = ? AND status_id = ?";

function pinRefusal(sql: SqlStorage, accountId: string, status: StatusRow): FlagRefusal | null {
  if (status.account_id !== accountId || !isDistributable(status.visibility)) {
    return "unpinnable";
  }
  if (one(sql, FLAGGED, accountId, "pin", status.id) !== null) {
    return null;
  }
  const pinned = one<{ pins: number }>(
    sql,
    "SELECT count(*) AS pins FROM status_flags WHERE account_id = ? AND kind = 'pin'",
    accountId,
  );
  return (pinned?.pins ?? 0) >= MAX_PINNED_STATUSES ? "pin-limit" : null;
}

// `status` is never a boost: a boost's id stands for its original. A mute is set on the thread's first status and
// taken off every status of the chain above this one.
export function flagStatus(
  sql: SqlStorage,
  nextId: () => string,
  accountId: string,
  status: StatusRow,
  action: FlagAction,
): FlagRefusal | null {
  const { flag, set } = FLAGS[action];
  const thread = flag === "mute" ? threadOf(sql, status.id) : [status.id];
  if (!set) {
    for (const id of thread) {
      sql.exec("DELETE FROM status_flags WHERE account_id = ? AND kind = ? AND status_id = ?", accountId, flag, id);
    }
    return null;
  }
  const refusal = flag === "pin" ? pinRefusal(sql, accountId, status) : null;
  if (refusal !== null) {
    return refusal;
  }
  sql.exec(
    `INSERT INTO status_flags (id, account_id, status_id, kind, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (account_id, kind, status_id) DO NOTHING`,
    nextId(),
    accountId,
    thread.at(-1) ?? status.id,
    flag,
    Date.now(),
  );
  return null;
}

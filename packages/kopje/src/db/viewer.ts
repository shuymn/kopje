import type { RelationList, StatusMarks, StatusRow } from "../core/model";
import type { AccountListing } from "./accounts";
import { all, one, type SqlValue } from "./sql";

// What a local account set against other accounts and marked statuses with, as the lists and the writes that honour
// it ask: account_relations, an account's blocked domains and status_flags. Read only; db/relations.ts and
// db/flags.ts write them.

const ACTIVE_MUTE = "muting = 1 AND (mute_expires_at IS NULL OR mute_expires_at > ?)";

// Mastodon's limit for a thread's length.
const MAX_THREAD_DEPTH = 4096;

export type Hidden = { ids: string; args: SqlValue[] };

// A query for the accounts the viewer reads nothing of: those it blocks, those that block it, those on a domain it
// blocks and, with `mutes`, those it mutes for now.
export function hiddenFrom(viewerId: string, mutes: boolean): Hidden {
  const muted = mutes ? ` OR (${ACTIVE_MUTE})` : "";
  return {
    ids: `SELECT target_id AS id FROM account_relations WHERE account_id = ? AND (blocking = 1${muted})
          UNION SELECT account_id FROM account_relations WHERE target_id = ? AND blocking = 1
          UNION SELECT a.id FROM accounts a WHERE a.domain IS NOT NULL AND lower(a.domain) IN (
            SELECT d.value FROM local_credentials c, json_each(c.domain_blocks_json) d WHERE c.account_id = ?)`,
    args: [viewerId, ...(mutes ? [Date.now()] : []), viewerId, viewerId],
  };
}

export function hiddenIds(sql: SqlStorage, viewerId: string, mutes: boolean): Set<string> {
  const { ids, args } = hiddenFrom(viewerId, mutes);
  return new Set(all<{ id: string }>(sql, ids, ...args).map((row) => row.id));
}

// Whether `accountId` reads nothing of `otherId`: one of the two blocks the other, or `accountId` blocks the other's
// domain. That rules out what either would do to the other: a follow, a favourite, a boost, a vote, a quote.
export function shutsOut(sql: SqlStorage, accountId: string, otherId: string): boolean {
  return hiddenIds(sql, accountId, false).has(otherId);
}

export function isBlocking(sql: SqlStorage, accountId: string, targetId: string): boolean {
  const block = "SELECT blocking FROM account_relations WHERE account_id = ? AND target_id = ? AND blocking = 1";
  return one(sql, block, accountId, targetId) !== null;
}

// The accounts one of a local account's lists names.
export function relationListing(accountId: string, list: RelationList): AccountListing {
  const listing = { member: "target_id", from: "account_relations" };
  if (list === "mutes") {
    return { ...listing, where: ["account_id = ?", ACTIVE_MUTE], args: [accountId, Date.now()] };
  }
  const column = list === "blocks" ? "blocking" : "endorsed";
  return { ...listing, where: ["account_id = ?", `${column} = 1`], args: [accountId] };
}

const THREAD = `
  WITH RECURSIVE chain(id, parent_id, depth) AS (
    SELECT id, in_reply_to_id, 0 FROM statuses WHERE id = ?
    UNION ALL
    SELECT s.id, s.in_reply_to_id, chain.depth + 1 FROM statuses s JOIN chain ON s.id = chain.parent_id
    WHERE chain.depth < ${MAX_THREAD_DEPTH}
  )`;

// A status and the chain of statuses it answers, the thread's first status last.
export function threadOf(sql: SqlStorage, statusId: string): string[] {
  return all<{ id: string }>(sql, `${THREAD} SELECT id FROM chain ORDER BY depth ASC`, statusId).map((row) => row.id);
}

export function isThreadMuted(sql: SqlStorage, accountId: string, statusId: string): boolean {
  const muted = one(
    sql,
    `${THREAD} SELECT f.id FROM chain JOIN status_flags f ON f.status_id = chain.id
     WHERE f.account_id = ? AND f.kind = 'mute' LIMIT 1`,
    statusId,
    accountId,
  );
  return muted !== null;
}

// Whether what `actorId` does stays out of `accountId`'s notifications and conversations: one of them blocks the
// other, the account blocks the actor's domain or mutes the actor's notifications, or `statusId` is in a thread the
// account muted.
export function silences(sql: SqlStorage, accountId: string, actorId: string, statusId: string | null): boolean {
  if (shutsOut(sql, accountId, actorId)) {
    return true;
  }
  const muted = one(
    sql,
    `SELECT muting FROM account_relations
     WHERE account_id = ? AND target_id = ? AND mute_notifications = 1 AND ${ACTIVE_MUTE}`,
    accountId,
    actorId,
    Date.now(),
  );
  return muted !== null || (statusId !== null && isThreadMuted(sql, accountId, statusId));
}

export function marksOf(
  sql: SqlStorage,
  status: Pick<StatusRow, "id" | "account_id">,
  viewerId: string | null,
): StatusMarks {
  const flags = all<{ account_id: string; kind: string }>(
    sql,
    "SELECT account_id, kind FROM status_flags WHERE status_id = ? AND kind IN ('bookmark', 'pin')",
    status.id,
  );
  const marked = (kind: string, accountId: string | null) =>
    flags.some((flag) => flag.kind === kind && flag.account_id === accountId);
  return {
    bookmarked: marked("bookmark", viewerId),
    pinned: marked("pin", status.account_id),
    muted: viewerId !== null && isThreadMuted(sql, viewerId, status.id),
  };
}

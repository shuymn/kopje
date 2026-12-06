import { bindAll } from "../platform/dump-literals";
import type { RowCheck } from "../platform/store-dump";
import { fetchableMove, namedMove } from "./collection-requests";
import { actorUriSql } from "./profile-bounds";

// Import verification (`move-pending-invalid`) of accounts.move_pending, a state the Store's writers never leave: an
// account pending without an unread collection sync (generation > read_through), which no claim would end, or whose
// stored document names no destination the sync may fetch (fetchableMove against `https://<domain>`). A valid pending
// row keeps its sync and lease as dumped, so the restored claim resumes or gives up. Runs once every row is in: one key
// seek of the account and one of its sync.
export function pendingMoveCheck(sql: SqlStorage, domain: string | null): RowCheck {
  const origin = domain === null ? "" : `https://${domain}`;
  return (spec, row) => {
    const pending = spec.name === "accounts" ? row.literals[spec.columns.indexOf("move_pending")] : undefined;
    const literal = row.literals[spec.columns.indexOf("id")];
    if (pending !== "1" || literal === undefined) {
      return null;
    }
    const bound = bindAll([literal]);
    const account = sql
      .exec<{ uri: SqlStorageValue; raw: SqlStorageValue; unread: number }>(
        `SELECT ${actorUriSql("a.uri")} AS uri, a.raw, EXISTS (SELECT 1 FROM collection_syncs c WHERE c.account_id = a.id
				AND c.generation > c.read_through) AS unread
			FROM accounts a WHERE a.id = ${bound.exprs[0]!}`,
        ...bound.params,
      )
      .toArray()[0];
    const fetchable =
      account !== undefined &&
      account.unread === 1 &&
      typeof account.uri === "string" &&
      typeof account.raw === "string" &&
      fetchableMove(namedMove(account.raw, account.uri), origin) !== null;
    return fetchable
      ? null
      : `move-pending-invalid: accounts ${literal} has a pending move without an unread collection sync or a movedTo the sync may fetch, which Kopje never stores; this dump cannot be restored`;
  };
}

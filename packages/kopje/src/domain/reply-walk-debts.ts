import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { isoTimeSql } from "../platform/stored-bounds";
import { DISTRIBUTABLE_SQL, removalBegunSql } from "./audience";

// A context walk's scans and debts. Mastodon 4.7.5's FetchAllRepliesService adds every stored reply its collection does
// not list at every walk (fetch_all_replies_service.rb:33-49); a Kopje walk holds WALK_STATUSES, so it scans
// REPLY_SCAN_ROWS at a time and records what it has no room for as debts of its root.

export const REPLY_SCAN_ROWS = 200;

export const [ROW_DEBT, COLLECTION_DEBT] = [0, 1];
export const [ORDINARY, OWED, PATH] = [0, 1, 2];

export type DebtKey = { walk: number; seq: number; pos: number };
export type Place = { page: string | null; offset: number };
export type Debt = { statusId: string; kind: number; place: Place; depth: number; key: DebtKey };

export function debtEpoch(db: Db, rootId: string): number {
  const row = db.first<{ owed: number }>(
    `SELECT owed_walk AS owed FROM reply_walk_debts INDEXED BY reply_walk_debts_order WHERE root_id = ?
			ORDER BY owed_walk DESC LIMIT 1`,
    rootId,
  );
  return (row?.owed ?? 0) + 1;
}

export function nextDebt(db: Db, rootId: string, after: DebtKey | null): Debt | undefined {
  type Row = {
    status_id: string;
    kind: number;
    page: string | null;
    page_offset: number;
    depth: number;
    owed_walk: number;
    owed_seq: number;
    owed_pos: number;
  };
  const columns = "status_id, kind, page, page_offset, depth, owed_walk, owed_seq, owed_pos";
  const row =
    after === null
      ? db.first<Row>(
          `SELECT ${columns} FROM reply_walk_debts INDEXED BY reply_walk_debts_order WHERE root_id = ?1
					ORDER BY owed_walk, owed_seq, owed_pos LIMIT 1`,
          rootId,
        )
      : db.first<Row>(
          `SELECT ${columns} FROM reply_walk_debts INDEXED BY reply_walk_debts_order
					WHERE root_id = ?1 AND (owed_walk, owed_seq, owed_pos) > (?2, ?3, ?4)
					ORDER BY owed_walk, owed_seq, owed_pos LIMIT 1`,
          rootId,
          after.walk,
          after.seq,
          after.pos,
        );
  return row === undefined
    ? undefined
    : {
        statusId: row.status_id,
        kind: row.kind,
        place: { page: row.page, offset: row.page_offset },
        depth: row.depth,
        key: { walk: row.owed_walk, seq: row.owed_seq, pos: row.owed_pos },
      };
}

export function removalBegun(db: Db, statusId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
			WHERE s.id = ? AND NOT ${removalBegunSql("s", "a")}`,
      statusId,
    ) === undefined
  );
}

// A debt of another root at the same status and depth can no longer be its ancestor's.
export function owe(
  db: Db,
  rootId: string,
  statusId: string,
  kind: number,
  depth: number,
  key: DebtKey,
  place: Place,
  resumed: DebtKey | null = null,
): void {
  db.run("DELETE FROM reply_walk_debts WHERE status_id = ?1 AND depth = ?2 AND root_id <> ?3", statusId, depth, rootId);
  const insert = `INSERT INTO reply_walk_debts
			(root_id, status_id, kind, page, page_offset, owed_walk, owed_seq, owed_pos, depth)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT (root_id, status_id)`;
  const params = [rootId, statusId, kind, place.page, place.offset, key.walk, key.seq, key.pos, depth];
  if (kind === ROW_DEBT || resumed === null) {
    db.run(`${insert} DO NOTHING`, ...params);
    return;
  }
  db.run(
    `${insert} DO UPDATE SET page = excluded.page, page_offset = excluded.page_offset, owed_walk = excluded.owed_walk,
				owed_seq = excluded.owed_seq, owed_pos = 0, depth = excluded.depth
			WHERE (reply_walk_debts.owed_walk, reply_walk_debts.owed_seq, reply_walk_debts.owed_pos) <= (?10, ?11, ?12)`,
    ...params,
    resumed.walk,
    resumed.seq,
    resumed.pos,
  );
}

export function settle(db: Db, rootId: string, statusId: string, kinds: readonly number[]): void {
  db.run(
    `DELETE FROM reply_walk_debts WHERE root_id = ?1 AND status_id = ?2 AND kind IN (${kinds.map(() => "?").join(", ")})`,
    rootId,
    statusId,
    ...kinds,
  );
}

type ScanRow = { id: string; uri: string; waited: number };
export function scanWindow(db: Db, statusId: string, waited: string): ScanRow[] {
  const cursor =
    db.first<{ after_id: string }>("SELECT after_id FROM reply_walk_cursors WHERE status_id = ?", statusId)?.after_id ??
    null;
  const range = (op: ">" | "<=", from: string, limit: number) =>
    db.all<ScanRow>(
      `SELECT id, uri, COALESCE(${isoTimeSql("published_at")} <= ?4, 0) AS waited
				FROM statuses INDEXED BY statuses_public_replies
				WHERE in_reply_to_id = ?1 AND in_reply_to_id IS NOT NULL AND visibility IN ${DISTRIBUTABLE_SQL}
					AND withdrawn = 0 AND id ${op} ?2
				ORDER BY id LIMIT ?3`,
      statusId,
      from,
      limit,
      waited,
    );
  const rows = range(">", cursor ?? "", REPLY_SCAN_ROWS);
  return cursor === null || rows.length >= REPLY_SCAN_ROWS
    ? rows
    : [...rows, ...range("<=", cursor, REPLY_SCAN_ROWS - rows.length)];
}

export function moveCursor(db: Db, statusId: string, rows: readonly ScanRow[]): void {
  const last = rows.at(-1);
  if (rows.length < REPLY_SCAN_ROWS || last === undefined) {
    db.run("DELETE FROM reply_walk_cursors WHERE status_id = ?", statusId);
    return;
  }
  db.run(
    `INSERT INTO reply_walk_cursors (status_id, after_id) VALUES (?1, ?2)
			ON CONFLICT (status_id) DO UPDATE SET after_id = excluded.after_id`,
    statusId,
    last.id,
  );
}

type PathStep = { uri: string; parent: string | null; recordable: boolean };
export function pathStep(db: Db, statusId: string): PathStep | undefined {
  const row = db.first<{ uri: string; parent: string | null; recordable: number }>(
    `SELECT s.uri, s.in_reply_to_id AS parent,
				(s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL} AND l.account_id IS NULL
					AND NOT ${removalBegunSql("s", "a")}) AS recordable
			FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
				LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = s.account_id
			WHERE s.id = ?`,
    statusId,
  );
  return row === undefined ? undefined : { uri: row.uri, parent: row.parent, recordable: row.recordable === 1 };
}

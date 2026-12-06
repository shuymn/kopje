import { type Account, admitAccounts, presentFor, type PresentInput } from "./accounts";
import { ARRAY_ANSWER_BYTES } from "./answer-budget";
import { listedForSql } from "./audience";
import { optionalUserReadOperation } from "./auth";

// GET /api/v1/directory (Mastodon's Api::V1::DirectoriesController): Mastodon's Account.discoverable less its silenced
// term (Kopje has no silences); R12. RES-7: a page comes back short when more than half its window is hidden from the
// viewer (docs/mastodon-deviations.md, Profile directory). RES-3 (docs/response-inventory.md).

export const DIRECTORY_DEFAULT_LIMIT = 40;
export const DIRECTORY_MAX_LIMIT = 80;
export const MAX_DIRECTORY_OFFSET = 400;
export const DIRECTORY_WINDOW = 2;

type DirectoryOrder = "active" | "new";

export type DirectoryInput = {
  order: DirectoryOrder;
  local: boolean;
  offset: number;
  limit: number;
  present: PresentInput;
};

const ORDERS: Record<DirectoryOrder, { all: string; local: string; by: (w: string) => string }> = {
  active: {
    all: "accounts_directory_active",
    local: "accounts_directory_local_active",
    by: (w) => `${w}last_status_id DESC, ${w}id DESC`,
  },
  new: { all: "accounts_directory_new", local: "accounts_directory_local_new", by: (w) => `${w}id DESC` },
};

export const directory = optionalUserReadOperation<DirectoryInput, Account[]>(
  (db, { order, local, offset, limit, present }, { accountId: viewerId, now }) => {
    if (offset > MAX_DIRECTORY_OFFSET || limit <= 0) {
      return [];
    }
    const sort = ORDERS[order];
    const rows = db.all<{ id: string }>(
      `SELECT w.id
			FROM (SELECT id, last_status_id FROM accounts INDEXED BY ${local ? sort.local : sort.all}
				WHERE discoverable = 1 AND moved_to_account_id IS NULL ${local ? "AND domain IS NULL" : ""} ORDER BY ${sort.by("")} LIMIT ?1) w
			WHERE ${listedForSql("w.id", "?2", "?3")}
			ORDER BY ${sort.by("w.")} LIMIT ?4 OFFSET ?5`,
      DIRECTORY_WINDOW * (offset + limit),
      viewerId,
      now,
      limit,
      offset,
    );
    const ids = rows.map((row) => row.id);
    return admitAccounts(db, ids, presentFor(present, viewerId), ARRAY_ANSWER_BYTES, true).items;
  },
);

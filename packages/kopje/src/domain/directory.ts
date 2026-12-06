import { type Account, admitAccounts, presentFor, type PresentInput } from "./accounts";
import { ARRAY_ANSWER_BYTES } from "./answer-budget";
import { listedForSql } from "./audience";
import { optionalUserReadOperation } from "./auth";

// GET /api/v1/directory (Mastodon's Api::V1::DirectoriesController): discoverable accounts, `order=active`
// (AccountStat.by_recent_status) or `order=new`, all or `local`, paged by `offset` and `limit`.
//
// Listed when discoverable (a remote actor that published nothing is not), not moved (Mastodon's term: any stored
// move), and R12 lists it to the viewer (listedForSql). That is Mastodon's Account.discoverable less its silenced term
// (Kopje has no silences).
//
// `order=active` orders by accounts.last_status_id (kept by the triggers of migration 0021_directory), accounts without
// one last, then by id, newest first.
//
// RES-7: a page reads the partial index of its order from the start, at most DIRECTORY_WINDOW times offset + limit
// entries, each judged by R12 through lookups by key, and answers the entries listed from `offset`. When more than half
// of the window is hidden from the viewer by R12, the page comes back short (docs/mastodon-deviations.md, Profile
// directory); the window is a prefix of the directory, so every page is a slice of the full list. An offset above
// MAX_DIRECTORY_OFFSET answers no accounts. RES-3: within ANSWER_BYTES; past it the page holds fewer accounts
// (docs/response-inventory.md).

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

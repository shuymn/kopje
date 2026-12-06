import type { Db } from "../db/sql";
import { railsBlank } from "../platform/rails-blank";
import {
  type Account,
  type AccountAdmission,
  accountPage,
  type Page,
  type PageQuery,
  type Present,
  presentAccountsWithin,
  presentFor,
  type PresentInput,
  resolveAccountId,
  routeAccountId,
  windowAccountIds,
} from "./accounts";
import { ANSWER_BYTES } from "./answer-budget";
import { availableSql } from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { ABOVE_EVERY_ID, BELOW_EVERY_ID, readWindow, singleWindow, statusCursor, windowPage } from "./windows";

// Lists (Mastodon's List and ListAccount). Members are accounts the owner follows or has requested, or the owner
// (ListAccount#validate_relationship). The list timeline reads the follow's state, so a member is active once the
// follow is accepted. When a follow ends, its account leaves the follower's lists (trigger of 0007_list_members). Only
// the owner sees or changes a list: anyone else's is not found.

// List::PER_ACCOUNT_LIMIT and List::TITLE_LENGTH_LIMIT.
export const MAX_LISTS = 50;
const MAX_LIST_TITLE = 256;

// limit=0 answers every member in Mastodon (Lists::AccountsController#unlimited?); Kopje stops here, newest by account
// id, and at ANSWER_BYTES (RES-3).
export const MAX_LIST_MEMBERS_ANSWERED = 1_000;

const REPLIES_POLICIES = ["followed", "list", "none"] as const;

export type RepliesPolicy = (typeof REPLIES_POLICIES)[number];

// REST::ListSerializer.
export type List = { id: string; title: string; replies_policy: RepliesPolicy; exclusive: boolean };

type ListRow = { id: string; title: string; replies_policy: RepliesPolicy; exclusive: number };

const LIST_COLUMNS = "id, title, replies_policy, exclusive";

function presentList(row: ListRow): List {
  return { id: row.id, title: row.title, replies_policy: row.replies_policy, exclusive: row.exclusive === 1 };
}

export function ownList(db: Db, ownerId: string, id: string): ListRow | undefined {
  return db.first<ListRow>(`SELECT ${LIST_COLUMNS} FROM lists WHERE id = ? AND account_id = ?`, id, ownerId);
}

export const listLists = userReadOperation<object, List[]>((db, _input, { accountId }) =>
  db
    .all<ListRow>(
      `SELECT ${LIST_COLUMNS} FROM lists INDEXED BY lists_account WHERE account_id = ? ORDER BY id`,
      accountId,
    )
    .map(presentList),
);

export const getList = userReadOperation<{ id: string }, List | null>((db, { id }, { accountId }) => {
  const row = ownList(db, accountId, id);
  return row === undefined ? null : presentList(row);
});

// undefined leaves one as it is (on create: its default). repliesPolicy is the parameter as sent, checked here.
export type ListChanges = {
  title?: string | undefined;
  repliesPolicy?: string | undefined;
  exclusive?: boolean | undefined;
};

export type ListResult =
  | { status: "ok"; list: List }
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] };

// In Mastodon's order (replies_policy enum, title, then the per-account limit on create), with Rails' messages. `title`
// is the title the list would have.
function listErrors(db: Db, ownerId: string, title: string, changes: ListChanges, creating: boolean): string[] {
  const errors: string[] = [];
  if (changes.repliesPolicy !== undefined && !(REPLIES_POLICIES as readonly string[]).includes(changes.repliesPolicy)) {
    errors.push("Replies policy is not included in the list");
  }
  if (railsBlank(title)) {
    errors.push("Title can't be blank");
  }
  // Ruby counts characters (code points), not UTF-16 units.
  if ([...title].length > MAX_LIST_TITLE) {
    errors.push(`Title is too long (maximum is ${MAX_LIST_TITLE} characters)`);
  }
  if (creating) {
    const owned = db.first<{ n: number }>("SELECT count(*) AS n FROM lists WHERE account_id = ?", ownerId)?.n ?? 0;
    if (owned >= MAX_LISTS) {
      errors.push("You have reached the maximum number of lists");
    }
  }
  return errors;
}

// List.create!: replies_policy defaults to list, exclusive to false.
export const createList = userWriteOperation<ListChanges & { now: number }, ListResult>((db, input, { accountId }) => {
  const title = input.title ?? "";
  const errors = listErrors(db, accountId, title, input, true);
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const row = db.first<ListRow>(
    `INSERT INTO lists (id, account_id, title, replies_policy, exclusive, created_at) VALUES (?, ?, ?, ?, ?, ?)
			RETURNING ${LIST_COLUMNS}`,
    allocateLocalId(db, input.now),
    accountId,
    title,
    input.repliesPolicy ?? "list",
    input.exclusive === true ? 1 : 0,
    new Date(input.now).toISOString(),
  );
  if (row === undefined) {
    throw new Error("the list was not written");
  }
  return { status: "ok", list: presentList(row) };
});

export const updateList = userWriteOperation<ListChanges & { id: string }, ListResult>((db, input, { accountId }) => {
  const list = ownList(db, accountId, input.id);
  if (list === undefined) {
    return { status: "not_found" };
  }
  const title = input.title ?? list.title;
  const errors = listErrors(db, accountId, title, input, false);
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const row = db.first<ListRow>(
    `UPDATE lists SET title = ?, replies_policy = ?, exclusive = ? WHERE id = ? RETURNING ${LIST_COLUMNS}`,
    title,
    input.repliesPolicy ?? list.replies_policy,
    input.exclusive === undefined ? list.exclusive : input.exclusive ? 1 : 0,
    list.id,
  );
  return row === undefined ? { status: "not_found" } : { status: "ok", list: presentList(row) };
});

// Members go by ON DELETE CASCADE.
export const deleteList = userWriteOperation<{ id: string }, boolean>(
  (db, { id }, { accountId }) => db.run("DELETE FROM lists WHERE id = ? AND account_id = ?", id, accountId) > 0,
);

// An owner's account list (list members, endorsements), by account id, newest first: `candidates` selects (id) rows
// with ?1 the owner, ?2 and ?3 the exclusive bounds and ?4 the cap; `rule` (over `a` and `l`) decides which are listed.
// Paged, a page reads one window (windows.ts). Without a page (limit=0), windows follow one another below `from` until
// `limit` pass or the list ends (bounded by the owner's follows). That answer presents within ANSWER_BYTES, its first
// account whatever its size; one cut there is `cut` and continues below its oldest.
export function ownedAccountsPage(
  db: Db,
  owner: string,
  candidates: (order: "ASC" | "DESC") => string,
  rule: string,
  query: { page: PageQuery | null; from?: string | undefined; present: Present },
  limit: number,
): Page<Account> {
  const { page, present } = query;
  if (page !== null) {
    return ownedAccountsWindow(db, owner, candidates, rule, { page, from: query.from, present }).page;
  }
  const size = readWindow(limit);
  let max = statusCursor(query.from) ?? ABOVE_EVERY_ID;
  const min = BELOW_EVERY_ID;
  const key = (row: { id: string }) => row.id;
  // Ids first, through the rule, then the profiles of the answer's own accounts only.
  const ids: string[] = [];
  for (;;) {
    const window = singleWindow(db, candidates("DESC"), size, owner, max, min, size);
    const passed = windowPage(window, windowAccountIds(db, window, rule), key, limit - ids.length, false).rows;
    ids.push(...passed.map(key));
    const last = window.candidates.at(-1)?.id;
    if (!window.cut || ids.length >= limit || last === undefined) {
      break;
    }
    max = last;
  }
  // The array's brackets: its separators are counted with the accounts.
  const { items, cut } = presentAccountsWithin(db, ids, present, ANSWER_BYTES - 1, true);
  return { items, newest: items[0]?.id ?? null, oldest: items.at(-1)?.id ?? null, ...(cut ? { cut } : {}) };
}

// One window of readWindow(limit) candidates from the cursor, `rule` applied outside the window's LIMIT, admitted by
// `admission`; a continuation follows when a row may lie past it (windowPage's `more`) or it was cut by bytes.
export function ownedAccountsWindow(
  db: Db,
  owner: string,
  candidates: (order: "ASC" | "DESC") => string,
  rule: string,
  query: { page: PageQuery; from?: string | undefined; present: Present },
  admission?: AccountAdmission,
): { page: Page<Account>; more: boolean } {
  const { page, present } = query;
  const ascending = page.minId !== undefined;
  const size = readWindow(page.limit);
  const max = statusCursor(page.maxId ?? query.from) ?? ABOVE_EVERY_ID;
  const min = statusCursor(page.minId ?? page.sinceId) ?? BELOW_EVERY_ID;
  const key = (row: { id: string }) => row.id;
  const window = singleWindow(db, candidates(ascending ? "ASC" : "DESC"), size, owner, max, min, size);
  const shown = windowPage(window, windowAccountIds(db, window, rule), key, page.limit, ascending);
  const presented = accountPage(db, shown, ascending, key, present, admission);
  return { page: presented, more: shown.more || presented.cut === true };
}

// Account.without_suspended; paginate_by_max_id; page null answers every member below `from`, up to
// MAX_LIST_MEMBERS_ANSWERED and within ANSWER_BYTES. A pending member is listed too.
export const listAccounts = userReadOperation<
  { id: string; page: PageQuery | null; from?: string | undefined; present: PresentInput },
  Page<Account> | null
>((db, { id, present, ...query }, { accountId }) => {
  if (ownList(db, accountId, id) === undefined) {
    return null;
  }
  return ownedAccountsPage(
    db,
    id,
    (order) => `SELECT la.account_id AS id FROM list_accounts la
			WHERE la.list_id = ?1 AND la.account_id < ?2 AND la.account_id > ?3 ORDER BY la.account_id ${order} LIMIT ?4`,
    availableSql("a.id"),
    { ...query, present: presentFor(present, accountId) },
    MAX_LIST_MEMBERS_ANSWERED,
  );
});

export type MembersResult = { status: "ok" } | { status: "not_found" } | { status: "invalid"; errors: string[] };

// AddAccountsToListService: every id must name an account (else not found), and each must be the owner or an account
// followed or requested, and not yet a member; the first that is not refuses the whole request with ListAccount's
// errors, and nothing changes.
export const addListAccounts = userWriteOperation<{ id: string; accounts: string[] }, MembersResult>(
  (db, input, { accountId }) => {
    const list = ownList(db, accountId, input.id);
    if (list === undefined) {
      return { status: "not_found" };
    }
    const members = new Set<string>();
    for (const raw of input.accounts) {
      const member = resolveAccountId(db, raw);
      if (member === null) {
        return { status: "not_found" };
      }
      members.add(member);
    }
    for (const member of members) {
      const found = db.first<{ member: number; follows: number }>(
        `SELECT EXISTS (SELECT 1 FROM list_accounts WHERE list_id = ?1 AND account_id = ?3) AS member,
					EXISTS (SELECT 1 FROM follows WHERE account_id = ?2 AND target_account_id = ?3) AS follows`,
        list.id,
        accountId,
        member,
      );
      const errors = [
        ...(found?.member === 1 ? ["Account has already been taken"] : []),
        ...(member !== accountId && found?.follows !== 1 ? ["Account must be a followed account"] : []),
      ];
      if (errors.length > 0) {
        return { status: "invalid", errors };
      }
    }
    for (const member of members) {
      db.run("INSERT INTO list_accounts (list_id, account_id) VALUES (?, ?)", list.id, member);
    }
    return { status: "ok" };
  },
);

// RemoveAccountsFromListService: an id that names no account or no member is passed over.
export const removeListAccounts = userWriteOperation<{ id: string; accounts: string[] }, boolean>(
  (db, input, { accountId }) => {
    const list = ownList(db, accountId, input.id);
    if (list === undefined) {
      return false;
    }
    for (const raw of new Set(input.accounts)) {
      const member = resolveAccountId(db, raw);
      if (member !== null) {
        db.run("DELETE FROM list_accounts WHERE list_id = ? AND account_id = ?", list.id, member);
      }
    }
    return true;
  },
);

// None for an unavailable account (Account#suspended?). Null when no account has the id.
export const accountLists = userReadOperation<{ account: string }, List[] | null>((db, input, { accountId }) => {
  const member = routeAccountId(db, input.account);
  if (member === null) {
    return null;
  }
  return db
    .all<ListRow>(
      `SELECT ${LIST_COLUMNS} FROM lists l INDEXED BY lists_account
			WHERE ${holdingSql("?1", "?2")} AND ${availableSql("?2")} ORDER BY l.id`,
      accountId,
      member,
    )
    .map(presentList);
});

// Read from the owner's lists (lists_account), each checked through the (list_id, account_id) key, so the reads do not
// grow with other owners' lists.
export function holdingSql(owner: string, x: string): string {
  return `l.account_id = ${owner}
		AND EXISTS (SELECT 1 FROM list_accounts lh WHERE lh.list_id = l.id AND lh.account_id = ${x})`;
}

export function listsHolding(db: Db, ownerId: string, accountId: string): string[] {
  return db
    .all<{ id: string }>(`SELECT l.id FROM lists l WHERE ${holdingSql("?1", "?2")}`, ownerId, accountId)
    .map((list) => list.id);
}

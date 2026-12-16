import type { AccountHandle, AccountPage, AccountRow, Audience, PageBounds, StoredAccount } from "../core/model";
import { all, one, type SqlValue, update } from "./sql";

const ACCOUNT = `
  SELECT a.*, c.email, c.role, c.domain_blocks_json,
    (SELECT s.created_at FROM statuses s
     WHERE s.account_id = a.id AND s.visibility IN ('public', 'unlisted')
     ORDER BY s.id DESC LIMIT 1) AS last_status_at,
    (SELECT count(*) FROM follows f WHERE f.target_id = a.id AND f.state = 'pending') AS follow_requests_count
  FROM accounts a LEFT JOIN local_credentials c ON c.account_id = a.id WHERE`;

export const ACCOUNT_BY = {
  id: "a.id = ?",
  username: "lower(a.username) = lower(?) AND a.domain IS NULL",
  email: "c.email = ?",
  uri: "a.uri = ?",
  key: "a.public_key_id = ?",
};

type Found = Omit<StoredAccount, "moved">;

function withMoved(sql: SqlStorage, found: Found | null): StoredAccount | null {
  if (found === null) {
    return null;
  }
  const target = found.moved_to_uri === null ? null : one<Found>(sql, `${ACCOUNT} a.uri = ?`, found.moved_to_uri);
  return { ...found, moved: target === null ? null : { ...target, moved: null } };
}

export function findAccount(sql: SqlStorage, by: keyof typeof ACCOUNT_BY, value: string): StoredAccount | null {
  return withMoved(sql, one<Found>(sql, `${ACCOUNT} ${ACCOUNT_BY[by]}`, value));
}

export function updateLocalProfile(
  sql: SqlStorage,
  accountId: string,
  patch: Partial<AccountRow>,
): StoredAccount | null {
  update(sql, "accounts", { ...patch, updated_at: Date.now() }, "id = ? AND is_local = 1", accountId);
  return findAccount(sql, "id", accountId);
}

// The known accounts among the handles a text mentions; a handle without a domain is a local account's.
export function accountsNamed(sql: SqlStorage, handles: readonly AccountHandle[]): StoredAccount[] {
  const named = `${ACCOUNT} lower(a.username) = lower(?) AND COALESCE(lower(a.domain), '') = lower(?)`;
  return handles.flatMap(
    ({ username, domain }) => withMoved(sql, one<Found>(sql, named, username, domain ?? "")) ?? [],
  );
}

// The rows of `from` that `where` keeps, each naming an account in its `member` column.
export type AccountListing = { member: string; from: string; where: string[]; args: SqlValue[] };

// Newest account first, paged by the listed accounts' ids as a timeline is by its statuses'.
export function accountPage(sql: SqlStorage, listing: AccountListing, bounds: PageBounds): AccountPage {
  const { member, from } = listing;
  const where = [...listing.where];
  const args = [...listing.args];
  if (bounds.maxId !== null) {
    where.push(`${member} < ?`);
    args.push(bounds.maxId);
  }
  const above = bounds.minId ?? bounds.sinceId;
  if (above !== null) {
    where.push(`${member} > ?`);
    args.push(above);
  }
  const ascending = bounds.minId !== null;
  const rows = all<{ id: string }>(
    sql,
    `SELECT ${member} AS id FROM ${from} WHERE ${where.join(" AND ")}
     ORDER BY ${member} ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    bounds.limit + 1,
  );
  const page = rows.slice(0, bounds.limit);
  if (ascending) {
    page.reverse();
  }
  return { accounts: page.flatMap((row) => findAccount(sql, "id", row.id) ?? []), more: rows.length > bounds.limit };
}

// The inboxes on other servers an audience is reached at, each once.
export function deliveryInboxes(sql: SqlStorage, audience: Audience): string[] {
  const followers =
    audience.followersOf === null
      ? []
      : all<{ inbox: string }>(
          sql,
          `SELECT DISTINCT COALESCE(a.shared_inbox_uri, a.inbox_uri) AS inbox
           FROM follows f JOIN accounts a ON a.id = f.follower_id
           WHERE f.target_id = ? AND f.state = 'accepted' AND a.is_local = 0 AND a.inbox_uri IS NOT NULL`,
          audience.followersOf,
        );
  const inboxes = new Set(followers.map((row) => row.inbox));
  const reach = (ids: readonly string[], shared: boolean) => {
    for (const id of new Set(ids)) {
      const account = findAccount(sql, "id", id);
      const inbox = (shared ? account?.shared_inbox_uri : null) ?? account?.inbox_uri ?? null;
      if (account?.is_local === 0 && inbox !== null) {
        inboxes.add(inbox);
      }
    }
  };
  reach(audience.shared, true);
  reach(audience.personal, false);
  return [...inboxes];
}

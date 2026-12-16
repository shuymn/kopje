import type { AccountHandle, StoredAccount } from "../core/model";
import { one } from "./sql";

const ACCOUNT = `
  SELECT a.*, c.email, c.role,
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

export function findAccount(sql: SqlStorage, by: keyof typeof ACCOUNT_BY, value: string): StoredAccount | null {
  return one<StoredAccount>(sql, `${ACCOUNT} ${ACCOUNT_BY[by]}`, value);
}

// The known accounts among the handles a text mentions; a handle without a domain is a local account's.
export function accountsNamed(sql: SqlStorage, handles: readonly AccountHandle[]): StoredAccount[] {
  const named = `${ACCOUNT} lower(a.username) = lower(?) AND COALESCE(lower(a.domain), '') = lower(?)`;
  return handles.flatMap(({ username, domain }) => one<StoredAccount>(sql, named, username, domain ?? "") ?? []);
}

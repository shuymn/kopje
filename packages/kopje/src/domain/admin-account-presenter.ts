import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { storedTimeSql } from "./account-columns";
import { type Account, accountsOf, presentFor, type PresentInput } from "./accounts";
import { EVERYONE_ROLE, OWNER_ROLE, type Role } from "./auth";

// REST::Admin::AccountSerializer (app/serializers/rest/admin/account_serializer.rb:3-87), in its order. A remote
// account has no User, so its user fields are null (app/models/account.rb:173-191); an invalidated handle shows the
// '! <id>' Mastodon's invalidate_username! stores; suspended is unavailability (R1).
export type AdminAccount = {
  id: string;
  username: string;
  domain: string | null;
  created_at: string;
  email: string | null;
  ip: null;
  confirmed: boolean | null;
  suspended: boolean;
  silenced: boolean;
  sensitized: boolean;
  disabled: boolean | null;
  approved: boolean | null;
  locale: null;
  invite_request: null;
  ips: never[];
  account: Account;
  role: Role | null;
};

export function* adminAccountStream(
  db: Db,
  ids: readonly string[],
  adminId: string,
  present: PresentInput,
  chunk = ADMIN_ACCOUNT_CHUNK,
): Generator<AdminAccount | undefined, undefined> {
  for (let next = 0; next < ids.length; next += chunk) {
    const slice = ids.slice(next, next + chunk);
    const rows = new Map(
      db
        .all<{ id: string; domain: string | null; email: string | null; exact_created_at: string | null }>(
          `SELECT a.id, a.domain, l.email,
						${storedTimeSql("a.created_at")} AS exact_created_at
					FROM json_each(?1) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.value
						LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id`,
          JSON.stringify([...new Set(slice)]),
        )
        .map((row) => [row.id, row]),
    );
    const accounts = accountsOf(db, slice, presentFor(present, adminId), chunk);
    for (const id of slice) {
      const account = accounts.next().value;
      const row = rows.get(id);
      if (account === undefined || row === undefined) {
        yield undefined;
        continue;
      }
      const local = row.domain === null;
      yield {
        id: row.id,
        username: account.invalid_handle === true ? `! ${account.id}` : account.username,
        domain: row.domain,
        created_at: row.exact_created_at ?? account.created_at,
        email: local ? row.email : null,
        ip: null,
        confirmed: local ? true : null,
        suspended: account.suspended === true,
        silenced: false,
        sensitized: false,
        disabled: local ? false : null,
        approved: local ? true : null,
        locale: null,
        invite_request: null,
        ips: [],
        account,
        role: local ? (row.id === adminId ? OWNER_ROLE : EVERYONE_ROLE) : null,
      };
    }
  }
}

// RES-2.
const ADMIN_ACCOUNT_CHUNK = 20;

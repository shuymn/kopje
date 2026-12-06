import { type ColumnMap, rowHeapSql, selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { ACCESS_SETTINGS, accessRefusal, settingsFromRows, type SettingRow } from "../platform/access-settings";
import { loginEmailMatchSql } from "../platform/login-email";
import type { ImportAuthority } from "../platform/store-admin";
import { readOperation } from "./operation";

// IMPORT_TOKEN and import sessions are refused.
export function accessAdminRefusal(db: Db, authority: ImportAuthority, refusal: string): string | null {
  if (authority.kind !== "access") {
    return refusal;
  }
  const names = Object.values(ACCESS_SETTINGS);
  const rows = db.all<SettingRow>(
    `SELECT name, value FROM instance_settings WHERE name IN (${names.map(() => "?").join(",")})`,
    ...names,
  );
  return accessRefusal(settingsFromRows(rows), authority);
}

export function accessAdmin(
  db: Db,
  authority: ImportAuthority,
  refusal: string,
):
  | { ok: true; actor: Extract<ImportAuthority, { kind: "access" }> }
  | { ok: false; code: "wrong-authority"; message: string } {
  const refused = accessAdminRefusal(db, authority, refusal);
  return refused === null && authority.kind === "access"
    ? { ok: true, actor: authority }
    : { ok: false, code: "wrong-authority", message: refused ?? refusal };
}

// Why there is, or is not, an OAuth admin:
//   ok        exactly one local account's email matches admin_email, and it is not suspended
//   unset     admin_email is missing or empty
//   none      no local account's email matches
//   suspended the one match is suspended
//   ambiguous two or more local accounts match (local_accounts.email is unique only byte for byte)
type OAuthAdminStatus = "ok" | "unset" | "none" | "suspended" | "ambiguous";

export type OAuthAdmin = {
  status: OAuthAdminStatus;
  username: string | null;
  accountId: string | null;
};

// RES-7: each account is sought by its key, so stale statistics cannot make the read a scan of accounts.
export const ADMIN_EMAIL_COLUMNS = { value: "i.value" } as const satisfies ColumnMap;
const ADMIN_EMAIL_FROM = "instance_settings i";
export const LOCAL_EMAIL_COLUMNS = {
  account_id: "l.account_id",
  username: "a.username",
  suspended_at: "l.suspended_at",
} as const satisfies ColumnMap;
const LOCAL_EMAIL_FROM = `local_accounts l CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id`;

// A value only JavaScript's trim() blanks counts, so it never undercounts.
export const OAUTH_ADMIN_HEAP_SQL = `(coalesce((SELECT ${rowHeapSql(ADMIN_EMAIL_COLUMNS)} FROM ${ADMIN_EMAIL_FROM}
		WHERE i.name = '${ACCESS_SETTINGS.adminEmail}'), 0)
	+ CASE WHEN EXISTS (SELECT 1 FROM ${ADMIN_EMAIL_FROM}
			WHERE i.name = '${ACCESS_SETTINGS.adminEmail}' AND i.value <> '')
		THEN coalesce((SELECT sum(${rowHeapSql(LOCAL_EMAIL_COLUMNS)}) FROM ${LOCAL_EMAIL_FROM}), 0) ELSE 0 END)`;

// AUTH-9. Re-read in each operation's transaction so tokens follow changes. The local_accounts scan assumes an
// operator-sized deployment.
export function oauthAdmin(db: Db): OAuthAdmin {
  const email = db.first<{ value: string }>(
    `SELECT ${selectSql(ADMIN_EMAIL_COLUMNS)} FROM ${ADMIN_EMAIL_FROM} WHERE i.name = ?`,
    ACCESS_SETTINGS.adminEmail,
  )?.value;
  if (email === undefined || email.trim() === "") {
    return { status: "unset", username: null, accountId: null };
  }
  const rows = db.all<{ account_id: string; username: string; suspended_at: string | null }>(
    `SELECT ${selectSql(LOCAL_EMAIL_COLUMNS)} FROM ${LOCAL_EMAIL_FROM} WHERE ${loginEmailMatchSql("l.email")} LIMIT 2`,
    email,
  );
  const [row] = rows;
  if (row === undefined) {
    return { status: "none", username: null, accountId: null };
  }
  if (rows.length > 1) {
    return { status: "ambiguous", username: null, accountId: null };
  }
  if (row.suspended_at !== null) {
    return { status: "suspended", username: row.username, accountId: null };
  }
  return { status: "ok", username: row.username, accountId: row.account_id };
}

export function adminAccountId(db: Db): string | null {
  return oauthAdmin(db).accountId;
}

const onceByDb = new WeakMap<Db, string | null>();

// Cached per operation, null included: a writer of admin_email, a local account's email or its suspension calls
// forgetAdminAccountId right after its write in the same operation.
export function adminAccountIdOnce(db: Db): string | null {
  if (!onceByDb.has(db.root)) {
    onceByDb.set(db.root, adminAccountId(db));
  }
  return onceByDb.get(db.root) ?? null;
}

export function forgetAdminAccountId(db: Db): void {
  onceByDb.delete(db.root);
}

export const oauthAdminStatus = readOperation<void, Omit<OAuthAdmin, "accountId">>((db) => {
  const { status, username } = oauthAdmin(db);
  return { status, username };
});

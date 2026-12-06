import type { Db } from "../db/sql";
import { loginEmailMatchSql } from "../platform/login-email";
import type { ImportAuthority } from "../platform/store-admin";
import { LOCAL_USERNAME, MAX_ACCOUNT_INVITATIONS, storedInvitationEmail } from "../platform/stored-bounds";
import { instanceDomainOf } from "./actors";
import { accessAdminRefusal } from "./admin-authority";
import { logAction } from "./moderation-log";
import { type LoginAccount, loginAccount } from "./oauth";
import { readOperation, writeOperation } from "./operation";
import { insertLocalAccount } from "./setup";

// Account invitations (MD-1, AUTH-9). An email matches by the sign-in's rule (loginEmailMatchSql: SQLite's lower(),
// ASCII case only) in SQL at every stage; usernames are ASCII, where SQLite's lower() and JavaScript's agree.

export type Invitation = { email: string; username: string; created_at: string };

// DATA-6.
type InvitationRow = Invitation & { rowid: string };

function invitations(db: Db): Invitation[] {
  return db.all<Invitation>("SELECT email, username, created_at FROM account_invitations ORDER BY created_at, rowid");
}

function invitationOf(db: Db, email: string): InvitationRow | undefined {
  return db.first<InvitationRow>(
    `SELECT CAST(rowid AS TEXT) AS rowid, email, username, created_at FROM account_invitations INDEXED BY account_invitations_email
		WHERE ${loginEmailMatchSql("email")}`,
    email,
  );
}

function usernameTaken(db: Db, username: string): boolean {
  return (
    db.first(
      "SELECT 1 AS found FROM accounts INDEXED BY accounts_local_username WHERE lower(username) = lower(?) AND domain IS NULL",
      username,
    ) !== undefined
  );
}

const ACCESS_ONLY = "only an Access admin manages invitations";

// Access only (AUTH-5): the list names emails.
export const listInvitations = readOperation<void, { invitations: Invitation[] }>((db) => ({
  invitations: invitations(db),
}));

export type AddInvitationResult =
  | { ok: true; invitation: Invitation }
  | {
      ok: false;
      code:
        | "wrong-authority"
        | "invalid-email"
        | "invalid-username"
        | "email-taken"
        | "username-taken"
        | "too-many-invitations";
      message: string;
    };

// Access only (AUTH-5).
export const addInvitation = writeOperation<
  { authority: ImportAuthority; email: string; username: string; now: number },
  AddInvitationResult
>((db, { authority, email: rawEmail, username, now }) => {
  const refused = accessAdminRefusal(db, authority, ACCESS_ONLY);
  if (refused !== null || authority.kind !== "access") {
    return { ok: false, code: "wrong-authority", message: refused ?? ACCESS_ONLY };
  }
  const email = storedInvitationEmail(rawEmail);
  if (email === null) {
    return { ok: false, code: "invalid-email", message: "expected an email address" };
  }
  if (!LOCAL_USERNAME.test(username)) {
    return { ok: false, code: "invalid-username", message: "a username is 1 to 30 letters, digits or underscores" };
  }
  const pending = invitations(db);
  if (loginAccount(db, email).status !== "no_account" || invitationOf(db, email) !== undefined) {
    return { ok: false, code: "email-taken", message: "a local account or an invitation already has this email" };
  }
  const lowered = username.toLowerCase();
  if (usernameTaken(db, username) || pending.some((row) => row.username.toLowerCase() === lowered)) {
    return { ok: false, code: "username-taken", message: `a local account or an invitation already has @${username}` };
  }
  if (pending.length >= MAX_ACCOUNT_INVITATIONS) {
    return {
      ok: false,
      code: "too-many-invitations",
      message: `at most ${MAX_ACCOUNT_INVITATIONS} invitations are kept; remove one first`,
    };
  }
  const invitation = { email, username, created_at: new Date(now).toISOString() };
  db.run(
    "INSERT INTO account_invitations (email, username, created_at) VALUES (?, ?, ?)",
    invitation.email,
    invitation.username,
    invitation.created_at,
  );
  logAction(db, authority, "create", { type: "AccountInvitation", id: username }, { username, email }, now);
  return { ok: true, invitation };
});

export type RemoveInvitationResult =
  | { ok: true; removed: Invitation }
  | { ok: false; code: "wrong-authority" | "invitation-not-found"; message: string };

// Access only (AUTH-5). Never touches an account: an invitation whose account exists is already gone.
export const removeInvitation = writeOperation<
  { authority: ImportAuthority; email: string; now: number },
  RemoveInvitationResult
>((db, { authority, email, now }) => {
  const refused = accessAdminRefusal(db, authority, ACCESS_ONLY);
  if (refused !== null || authority.kind !== "access") {
    return { ok: false, code: "wrong-authority", message: refused ?? ACCESS_ONLY };
  }
  const row = invitationOf(db, email.trim());
  if (row === undefined) {
    return { ok: false, code: "invitation-not-found", message: "no invitation has this email" };
  }
  db.run("DELETE FROM account_invitations WHERE rowid = CAST(? AS INTEGER)", row.rowid);
  const detail = { username: row.username, email: row.email };
  logAction(db, authority, "destroy", { type: "AccountInvitation", id: row.username }, detail, now);
  return { ok: true, removed: { email: row.email, username: row.username, created_at: row.created_at } };
});

export type SignInState = LoginAccount | { status: "invited"; username: string };

// The consent page writes nothing (WEB-1).
export const signInState = readOperation<{ email: string }, SignInState>((db, { email }) => {
  const login = loginAccount(db, email);
  if (login.status !== "no_account") {
    return login;
  }
  const invitation = invitationOf(db, email);
  return invitation === undefined ? login : { status: "invited", username: invitation.username };
});

export type CreateInvitedResult = LoginAccount;

// AUTH-9. The account's email is copied in SQL from the invitation (the stored spelling), never the decoded value.
export const createInvitedAccount = writeOperation<
  { email: string; key: { privkey: Uint8Array; salt: Uint8Array; pubkey: string }; now: number },
  CreateInvitedResult
>((db, { email, key, now }) => {
  const existing = loginAccount(db, email);
  if (existing.status !== "no_account") {
    return existing;
  }
  const invitation = invitationOf(db, email);
  const domain = instanceDomainOf(db);
  if (invitation === undefined || domain === null || usernameTaken(db, invitation.username)) {
    return { status: "no_account" };
  }
  // ASCII by its CHECK, so the value read back is its bytes exactly.
  const accountId = insertLocalAccount(db, { domain, username: invitation.username, email, key, now });
  db.run(
    "UPDATE local_accounts SET email = (SELECT email FROM account_invitations WHERE rowid = CAST(?1 AS INTEGER)) WHERE account_id = ?2",
    invitation.rowid,
    accountId,
  );
  db.run("DELETE FROM account_invitations WHERE rowid = CAST(? AS INTEGER)", invitation.rowid);
  return { status: "ok", accountId, username: invitation.username };
});

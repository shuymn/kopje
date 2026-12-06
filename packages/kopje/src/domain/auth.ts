import { LOCAL_ACCOUNTS_ID_INDEX, OAUTH_CLIENTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import type { StoreClock, StoreOperation, TimedOperation } from "../platform/store-kernel";
import { grantsAny, type RequiredScope } from "../security/scopes";
import { adminAccountId, adminAccountIdOnce } from "./admin-authority";
import type { ViewerContext } from "./audience";
import { mediaDeleteOperation, readOperation, sessionOperation, writeOperation } from "./operation";

// AUTH-1: a credential is checked in the transaction that runs the operation, so a token revoked or an account
// suspended before the commit cannot act.

// now: the request time, at which time-bound state such as a mute's expiry is judged.
export type Viewer = {
  tokenHash: string;
  scopes: string[];
  accountId: string | null;
  client: { id: string; name: string; website: string | null };
  now: number;
};

export type UserViewer = Viewer & { accountId: string };

export type Credential = { tokenHash: string; scope: RequiredScope | null; now: number };

export type UserCredential = Credential & { scope: RequiredScope };

export type AuthFailure =
  | { status: "unauthenticated" }
  | { status: "suspended" }
  | { status: "insufficient_scope" }
  | { status: "user_required" }
  // Mastodon's 403 "Forbidden" (Admin::PermissionsConcern).
  | { status: "admin_forbidden" }
  // Mastodon's 403 "This action is not allowed".
  | { status: "forbidden" };

export type Authorized<O> = AuthFailure | { status: "ok"; value: O };

// A suspension increments local_accounts.credential_epoch, so every credential issued before it is refused from its
// commit on, also after an unsuspension.
export function currentCredentialSql(t: string): string {
  return `NOT EXISTS (SELECT 1 FROM main.local_accounts fl WHERE fl.account_id = ${t}.account_id
		AND fl.credential_epoch <> ${t}.epoch)`;
}

export const CREDENTIAL_EPOCH_SQL =
  "coalesce((SELECT credential_epoch FROM main.local_accounts WHERE account_id = ?), 0)";

type TokenRow = {
  scopes: string;
  account_id: string | null;
  expires_at: string | null;
  client_id: string;
  name: string;
  website: string | null;
  suspended_at: string | null;
  stale: number;
};

// Join order pinned (RES-7). Read whatever its expiry and epoch, as Doorkeeper 5.9.9 finds expired and revoked rows.
function tokenRow(db: Db, tokenHash: string): TokenRow | undefined {
  return db.first<TokenRow>(
    `SELECT t.scopes, t.account_id, t.expires_at, c.id AS client_id, c.name, c.website, l.suspended_at,
			coalesce(t.epoch <> l.credential_epoch, 0) AS stale
		FROM oauth_tokens t
		CROSS JOIN oauth_clients c INDEXED BY ${OAUTH_CLIENTS_ID_INDEX} ON c.id = t.client_id
		LEFT JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = t.account_id
		WHERE t.token_hash = ? AND t.kind = 'access'`,
    tokenHash,
  );
}

function validToken(row: TokenRow, credential: Credential): AuthFailure | { status: "ok"; viewer: Viewer } {
  if (row.expires_at !== null && row.expires_at <= new Date(credential.now).toISOString()) {
    return { status: "unauthenticated" };
  }
  if (row.stale === 1) {
    return { status: "unauthenticated" };
  }
  const scopes = row.scopes.split(" ");
  if (credential.scope !== null) {
    if (!grantsAny(scopes, credential.scope)) {
      return { status: "insufficient_scope" };
    }
    if (row.account_id === null) {
      return { status: "user_required" };
    }
  }
  return {
    status: "ok",
    viewer: {
      tokenHash: credential.tokenHash,
      scopes,
      accountId: row.account_id,
      client: { id: row.client_id, name: row.name, website: row.website },
      now: credential.now,
    },
  };
}

// AUTH-1's order, as Mastodon's require_not_suspended! runs before Doorkeeper's checks of the row it finds.
export function authorize(db: Db, credential: Credential): AuthFailure | { status: "ok"; viewer: Viewer } {
  const row = tokenRow(db, credential.tokenHash);
  if (row === undefined) {
    return { status: "unauthenticated" };
  }
  if (row.suspended_at !== null) {
    return { status: "suspended" };
  }
  return validToken(row, credential);
}

export type UserContext = ViewerContext & { readonly accountId: string };

// The only place a ViewerContext is made: the viewer a credential names (or none), judged at its request time, another
export function contextOf<A extends string | null>(
  accountId: A,
  now: number,
): ViewerContext & { readonly accountId: A } {
  return { accountId, now: new Date(now).toISOString() };
}

// R33, VIS-26.
export function authorizeStream(
  db: Db,
  accountId: string,
  tokenHashes: readonly string[],
  now: number,
): { scopes: Map<string, string[]>; context: UserContext | null } {
  const scopes = new Map<string, string[]>();
  for (const tokenHash of tokenHashes) {
    const auth = authorize(db, { tokenHash, scope: null, now });
    if (auth.status === "ok" && auth.viewer.accountId === accountId) {
      scopes.set(tokenHash, auth.viewer.scopes);
    }
  }
  return { scopes, context: scopes.size === 0 ? null : contextOf(accountId, now) };
}

type Declare = typeof readOperation;

type UserRun<I, O> = (db: Db, input: I, viewer: UserViewer, context: UserContext) => O;

function asUser<I extends { credential: UserCredential }, O>(run: UserRun<I, O>) {
  return (db: Db, input: I): Authorized<O> => {
    const auth = authorize(db, input.credential);
    if (auth.status !== "ok") {
      return auth;
    }
    const viewer = auth.viewer as UserViewer;
    return { status: "ok", value: run(db, input, viewer, contextOf(viewer.accountId, viewer.now)) };
  };
}

function guarded(declare: Declare) {
  const operation = <I, O>(
    run: UserRun<I & { credential: UserCredential }, O>,
  ): StoreOperation<I & { credential: UserCredential }, Authorized<O>> =>
    declare<I & { credential: UserCredential }, Authorized<O>>(asUser(run));
  const atStoreTime =
    <C extends StoreClock>(clock: C) =>
    <I extends Record<C, number>, O>(
      run: UserRun<I & { credential: UserCredential }, O>,
    ): TimedOperation<I & { credential: UserCredential }, Authorized<O>, C> =>
      declare.atStoreTime(clock)<I & { credential: UserCredential }, Authorized<O>>(asUser(run));
  return Object.assign(operation, { atStoreTime });
}

export const userReadOperation = guarded(readOperation);
export const userWriteOperation = guarded(writeOperation);
// Web Push registration: still served while the Store is readonly, as sign-ins are.
export const userSessionOperation = guarded(sessionOperation);
export const userMediaDeleteOperation = guarded(mediaDeleteOperation);

// Mastodon's require_user! without doorkeeper_authorize!: any valid user token; an app token answers user_required.
export function tokenUserReadOperation<I, O>(
  run: (db: Db, input: I, viewer: UserViewer, context: UserContext) => O,
): StoreOperation<I & { credential: Credential }, Authorized<O>> {
  return readOperation<I & { credential: Credential }, Authorized<O>>((db, input) => {
    const auth = authorize(db, input.credential);
    if (auth.status !== "ok") {
      return auth;
    }
    if (auth.viewer.accountId === null) {
      return { status: "user_required" };
    }
    const viewer = auth.viewer as UserViewer;
    return { status: "ok", value: run(db, input, viewer, contextOf(viewer.accountId, viewer.now)) };
  });
}

// Lets the Worker answer an authentication failure before a request error it found, as Mastodon does.
export const checkCredential = readOperation<Credential, Authorized<Viewer>>((db, credential) => {
  const auth = authorize(db, credential);
  return auth.status === "ok" ? { status: "ok", value: auth.viewer } : auth;
});

export type Suspended = { status: "suspended" };

export type Judged<O> = Suspended | { status: "ok"; value: O };

// AUTH-2, as Mastodon's require_not_suspended! on a route that needs no token. An operation that can write calls it
// first, in the transaction of its writes.
export function refuseSuspended(db: Db, credential: Credential | null): Suspended | null {
  return credential !== null && authorize(db, credential).status === "suspended" ? { status: "suspended" } : null;
}

export function unlessSuspended<O>(
  db: Db,
  credential: Credential | null,
  read: (viewerId: string | null) => O,
): Judged<O> {
  if (credential === null) {
    return { status: "ok", value: read(null) };
  }
  const auth = authorize(db, credential);
  if (auth.status === "suspended") {
    return { status: "suspended" };
  }
  return { status: "ok", value: read(auth.status === "ok" ? auth.viewer.accountId : null) };
}

export const checkNotSuspended = readOperation<Credential, Suspended | { status: "ok" }>(
  (db, credential) => refuseSuspended(db, credential) ?? { status: "ok" },
);

type OptionalUserInput = { credential: Credential | null; now: number };

function asOptionalUser<I extends OptionalUserInput, O>(run: (db: Db, input: I, context: ViewerContext) => O) {
  return (db: Db, input: I): Authorized<O> => {
    if (input.credential === null) {
      return { status: "ok", value: run(db, input, contextOf(null, input.now)) };
    }
    const { now } = input.credential;
    const auth = authorize(db, input.credential);
    if (auth.status === "user_required") {
      return { status: "ok", value: run(db, input, contextOf(null, now)) };
    }
    if (auth.status !== "ok") {
      return auth;
    }
    return { status: "ok", value: run(db, input, contextOf(auth.viewer.accountId, now)) };
  };
}

// Mastodon's authorize_if_got_token!: an app token is anonymous.
export function optionalUserReadOperation<I, O>(
  run: (db: Db, input: I, context: ViewerContext) => O,
): StoreOperation<I & OptionalUserInput, Authorized<O>> {
  return readOperation<I & OptionalUserInput, Authorized<O>>(asOptionalUser<I & OptionalUserInput, O>(run));
}

optionalUserReadOperation.atStoreTime =
  <C extends StoreClock>(clock: C) =>
  <I extends Record<C, number>, O>(
    run: (db: Db, input: I & OptionalUserInput, context: ViewerContext) => O,
  ): TimedOperation<I & OptionalUserInput, Authorized<O>, C> =>
    readOperation.atStoreTime(clock)<I & OptionalUserInput, Authorized<O>>(asOptionalUser(run));

// Mastodon's permission bits (app/models/user_role.rb) of the admin API's route groups.
export const ADMIN_PERMISSION = {
  viewDashboard: 8,
  manageReports: 16,
  manageFederation: 32,
  manageBlocks: 128,
  manageTaxonomies: 256,
  manageUsers: 1024,
  deleteUserData: 524288,
} as const;

export type AdminPermission = (typeof ADMIN_PERMISSION)[keyof typeof ADMIN_PERMISSION];

// A group's bit is set only once the whole group is served.
export const ADMIN_PERMISSIONS: number =
  ADMIN_PERMISSION.manageReports |
  ADMIN_PERMISSION.manageUsers |
  ADMIN_PERMISSION.manageFederation |
  ADMIN_PERMISSION.viewDashboard;

// UserRole#collection_limit of every role (Mastodon's default, user_role.rb:8): Kopje has no role editor.
export const COLLECTION_LIMIT = 10;

// A role as Mastodon's REST::RoleSerializer presents it (permissions is a string).
export type Role = {
  id: string;
  name: string;
  permissions: string;
  color: string;
  highlighted: boolean;
  collection_limit: number;
};

// Mastodon's Owner (id 3, db/seeds/03_roles.rb), not `administrator` (bit 1), which implies every permission.
export const OWNER_ROLE: Role = {
  id: "3",
  name: "Owner",
  permissions: String(ADMIN_PERMISSIONS),
  color: "",
  highlighted: true,
  collection_limit: COLLECTION_LIMIT,
};

// Every other local account's role: Mastodon's default (everyone) role, id -99.
export const EVERYONE_ROLE: Role = {
  id: "-99",
  name: "",
  permissions: "0",
  color: "",
  highlighted: false,
  collection_limit: COLLECTION_LIMIT,
};

export function localRole(db: Db, accountId: string): Role {
  return accountId === adminAccountIdOnce(db) ? OWNER_ROLE : EVERYONE_ROLE;
}

export type Admin = { accountId: string; clientId: string; now: number; context: UserContext };

// R32.
export function listenerContext(accountId: string, now: number): UserContext {
  return contextOf(accountId, now);
}

// R37.
export function viewerOf(admin: Admin, accountId: string): UserContext {
  return contextOf(accountId, admin.now);
}

// The admin gate (VIS-29), in the order of Mastodon's admin controllers. A deleted row of the OAuth admin is nobody's,
// where Mastodon still finds a revoked one (MD-2).
function adminGate(db: Db, credential: UserCredential | null): AuthFailure | { status: "ok"; viewer: UserViewer } {
  const row = credential === null ? undefined : tokenRow(db, credential.tokenHash);
  if (credential === null || row === undefined) {
    return { status: "admin_forbidden" };
  }
  if (row.suspended_at !== null) {
    return { status: "suspended" };
  }
  if (row.account_id === null || row.account_id !== adminAccountId(db)) {
    return { status: "admin_forbidden" };
  }
  const auth = validToken(row, credential);
  return auth.status === "ok" ? { status: "ok", viewer: auth.viewer as UserViewer } : auth;
}

export const checkAdminCredential = readOperation<UserCredential, Authorized<true>>((db, credential) => {
  const gate = adminGate(db, credential);
  return gate.status === "ok" ? { status: "ok", value: true } : gate;
});

// R37, VIS-29.
export function adminGuarded(declare: Declare, granted: number) {
  const asAdmin =
    <I, O>(
      permission: AdminPermission,
      run: (db: Db, input: I & { credential: UserCredential | null }, admin: Admin) => O,
    ) =>
    (db: Db, input: I & { credential: UserCredential | null }): Authorized<O> => {
      const gate = adminGate(db, input.credential);
      if (gate.status !== "ok") {
        return gate;
      }
      if ((granted & permission) === 0) {
        return { status: "forbidden" };
      }
      const { viewer } = gate;
      return {
        status: "ok",
        value: run(db, input, {
          accountId: viewer.accountId,
          clientId: viewer.client.id,
          now: viewer.now,
          context: contextOf(viewer.accountId, viewer.now),
        }),
      };
    };
  const operation = <I, O>(
    permission: AdminPermission,
    run: (db: Db, input: I, admin: Admin) => O,
  ): StoreOperation<I & { credential: UserCredential | null }, Authorized<O>> =>
    declare<I & { credential: UserCredential | null }, Authorized<O>>(asAdmin(permission, run));
  const atStoreTime =
    <C extends StoreClock>(clock: C) =>
    <I extends Record<C, number>, O>(
      permission: AdminPermission,
      run: (db: Db, input: I, admin: Admin) => O,
    ): TimedOperation<I & { credential: UserCredential | null }, Authorized<O>, C> =>
      declare.atStoreTime(clock)<I & { credential: UserCredential | null }, Authorized<O>>(asAdmin(permission, run));
  return Object.assign(operation, { atStoreTime });
}

export const adminReadOperation = adminGuarded(readOperation, ADMIN_PERMISSIONS);
export const adminWriteOperation = adminGuarded(writeOperation, ADMIN_PERMISSIONS);

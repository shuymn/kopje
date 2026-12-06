import type { Db } from "../db/sql";
import { ACCESS_SETTINGS, CONFIG_KEYS } from "../platform/access-settings";
import type { ManagedIds } from "../platform/cloudflare-api";
import { sameLoginEmail } from "../platform/login-email";
import { utcDay } from "../platform/stored-bounds";
import { forgetAdminAccountId, oauthAdmin } from "./admin-authority";
import { authorize, type UserCredential } from "./auth";
import { allocateLocalId } from "./ids";
import { countRegistration, recordLogin } from "./instance-activity";
import { readState, writeState } from "./kopje-state";
import { chargeInstanceTransforms } from "./media";
import { webClientId } from "./oauth";
import { readOperation, writeOperation } from "./operation";
import { accountSearchText } from "./search-text";

// The domain is fixed first, so its presence marks a set-up instance.
export const getSetupState = readOperation<void, { complete: boolean }>((db) => ({
  complete: db.first("SELECT 1 AS found FROM instance_settings WHERE name = 'domain'") !== undefined,
}));

// The /setup wizard's state: SETUP-2, SETUP-3, SETUP-4, AUTH-5. Sessions live in kopje_state, outside the dumped
// tables.

export const SETUP_SESSION_MS = 60 * 60 * 1000;
// The Store's deadline is the authority; a reservation is superseded only ACCESS_SUPERSEDE_GRACE_MS after it, so
// whatever was dispatched under the old lease has finished or been aborted before a newer run can write.
export const ACCESS_LEASE_MS = 2 * 60 * 1000;
export const ACCESS_REQUEST_TIMEOUT_MS = 10_000;
export const ACCESS_DISPATCH_MARGIN_MS = 15_000;
export const ACCESS_SUPERSEDE_GRACE_MS = 30_000;

const SESSION = "setup_session:";
export const MAX_SETUP_SESSIONS = 8;
const ACCESS = "setup_access";
const PROBE = "setup_probe";
const IMAGES = "setup_images";
const CRON = "cron_last_run";

export type AccessDraft = {
  teamDomain: string;
  accountId: string;
  signInAud: string;
  adminAud: string;
  adminEmail: string;
  serviceTokenClientId: string | null;
};

type Reservation = { revision: number; holder: string; leaseUntil: number; domain: string; adminEmail: string };

type AccessState = {
  revision: number;
  reservation: Reservation | null;
  completed: { revision: number; access: AccessDraft; at: number } | null;
  needsReconcile: boolean;
  managed: ManagedIds;
  lateFailure?: { revision: number; at: number };
};

type SetupDraft = { domain: string | null; access: AccessDraft | null; accessRevision: number | null };

type SessionRecord = SetupDraft & { expiresAt: number };

export type SetupAuthority = { kind: "setup"; sessionHash: string } | { kind: "admin"; credential: UserCredential };

export type Probe = { id: string; sentAt: number; consumedAt: number | null };

export type ImagesOutcome = "pass" | "quota" | "budget" | "invalid" | "failed";

export type ImagesCheck = { month: string; at: number; outcome: ImagesOutcome; code: number | null };

export type InstanceConfig = {
  domain: string | null;
  teamDomain: string | null;
  adminEmail: string | null;
  adminUsername: string | null;
  serviceTokenClientId: string | null;
};

function setting(db: Db, name: string): string | null {
  return db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = ?", name)?.value ?? null;
}

function accessState(db: Db): AccessState {
  return (
    readState<AccessState>(db, ACCESS) ?? {
      revision: 0,
      reservation: null,
      completed: null,
      needsReconcile: false,
      managed: {},
    }
  );
}

// SETUP-3. db.first reads every row of its statement, hence LIMIT 1.
function bootstrapped(db: Db): boolean {
  return (
    db.first(
      `SELECT 1 AS found FROM instance_settings WHERE name IN (${CONFIG_KEYS.map(() => "?").join(",")})`,
      ...CONFIG_KEYS,
    ) !== undefined || db.first("SELECT 1 AS found FROM local_accounts LIMIT 1") !== undefined
  );
}

function liveSession(db: Db, sessionHash: string, now: number): SessionRecord | null {
  const record = readState<SessionRecord>(db, `${SESSION}${sessionHash}`);
  return record !== null && record.expiresAt > now ? record : null;
}

function sessionNames(db: Db, order: "ASC" | "DESC"): string[] {
  return db
    .all<{ name: string }>(
      `SELECT name FROM kopje_state WHERE substr(name, 1, ?1) = ?2
			ORDER BY json_extract(value, '$.expiresAt') ${order}, name ${order}`,
      SESSION.length,
      SESSION,
    )
    .map((row) => row.name);
}

// The same fail-closed match as the admin API's, at the operation's own time.
function adminAccount(db: Db, credential: UserCredential, now: number): { username: string } | null {
  const auth = authorize(db, { ...credential, now });
  if (auth.status !== "ok" || auth.viewer.accountId === null || auth.viewer.client.id !== webClientId(db)) {
    return null;
  }
  const admin = oauthAdmin(db);
  return admin.accountId === auth.viewer.accountId && admin.username !== null ? { username: admin.username } : null;
}

// SETUP-2
function permitted(db: Db, authority: SetupAuthority, now: number): boolean {
  if (authority.kind === "setup") {
    return !bootstrapped(db) && liveSession(db, authority.sessionHash, now) !== null;
  }
  return bootstrapped(db) && adminAccount(db, authority.credential, now) !== null;
}

function holderOf(authority: SetupAuthority): string {
  return authority.kind === "setup" ? `setup:${authority.sessionHash}` : "admin";
}

function instanceConfig(db: Db): InstanceConfig {
  const admin = oauthAdmin(db);
  return {
    domain: setting(db, "domain"),
    teamDomain: setting(db, ACCESS_SETTINGS.teamDomain),
    adminEmail: setting(db, ACCESS_SETTINGS.adminEmail),
    adminUsername: admin.accountId === null ? null : admin.username,
    serviceTokenClientId: setting(db, ACCESS_SETTINGS.serviceTokenClientId),
  };
}

export type AccessStatus = {
  // unresolved: a failure, or a lease that ran out without an outcome.
  state: "none" | "running" | "unresolved" | "completed";
  completedAt: number | null;
  lateFailureAt: number | null;
};

function accessStatus(state: AccessState, now: number): AccessStatus {
  const completedAt = state.completed?.at ?? null;
  const lateFailureAt = state.lateFailure?.at ?? null;
  if (state.reservation !== null) {
    return { state: state.reservation.leaseUntil > now ? "running" : "unresolved", completedAt, lateFailureAt };
  }
  if (state.needsReconcile) {
    return { state: "unresolved", completedAt, lateFailureAt };
  }
  return { state: state.completed === null ? "none" : "completed", completedAt, lateFailureAt };
}

function draftReady(state: AccessState, session: SessionRecord): boolean {
  return (
    state.reservation === null &&
    !state.needsReconcile &&
    state.completed !== null &&
    state.completed.revision === state.revision &&
    session.access !== null &&
    session.accessRevision === state.completed.revision
  );
}

export type SetupView = {
  bootstrapped: boolean;
  authorized: boolean;
  draft: (SetupDraft & { accessReady: boolean }) | null;
  config: InstanceConfig | null;
  access: AccessStatus | null;
  probe: Probe | null;
  images: ImagesCheck | null;
  cronLastRun: number | null;
};

export const setupView = readOperation<{ authority: SetupAuthority | null; now: number }, SetupView>(
  (db, { authority, now }) => {
    const done = bootstrapped(db);
    const authorized = authority !== null && permitted(db, authority, now);
    if (!authorized) {
      return {
        bootstrapped: done,
        authorized,
        draft: null,
        config: null,
        access: null,
        probe: null,
        images: null,
        cronLastRun: null,
      };
    }
    const state = accessState(db);
    const session = authority.kind === "setup" ? liveSession(db, authority.sessionHash, now) : null;
    return {
      bootstrapped: done,
      authorized,
      draft:
        session === null
          ? null
          : {
              domain: session.domain,
              access: session.access,
              accessRevision: session.accessRevision,
              accessReady: draftReady(state, session),
            },
      config: done ? instanceConfig(db) : null,
      access: accessStatus(state, now),
      probe: readState<Probe>(db, PROBE),
      images: readState<ImagesCheck>(db, IMAGES),
      cronLastRun: readState<number>(db, CRON),
    };
  },
);

// SETUP-2
export const beginSetupSession = writeOperation<{ sessionHash: string; now: number }, "ok" | "complete">(
  (db, { sessionHash, now }) => {
    if (bootstrapped(db)) {
      return "complete";
    }
    db.run(
      `DELETE FROM kopje_state WHERE substr(name, 1, ?1) = ?2 AND json_extract(value, '$.expiresAt') <= ?3`,
      SESSION.length,
      SESSION,
      now,
    );
    for (const name of sessionNames(db, "DESC").slice(MAX_SETUP_SESSIONS - 1)) {
      db.run("DELETE FROM kopje_state WHERE name = ?", name);
    }
    writeState(db, `${SESSION}${sessionHash}`, {
      domain: null,
      access: null,
      accessRevision: null,
      expiresAt: now + SETUP_SESSION_MS,
    } satisfies SessionRecord);
    return "ok";
  },
);

export const endSetupSession = writeOperation<{ sessionHash: string }, void>((db, { sessionHash }) => {
  db.run("DELETE FROM kopje_state WHERE name = ?", `${SESSION}${sessionHash}`);
});

// Step 1. Choosing another domain drops the Access draft made for the old one.
export const confirmSetupDomain = writeOperation<{ sessionHash: string; domain: string; now: number }, "ok" | "denied">(
  (db, { sessionHash, domain, now }) => {
    const session = bootstrapped(db) ? null : liveSession(db, sessionHash, now);
    if (session === null) {
      return "denied";
    }
    const same = session.domain === domain;
    writeState(db, `${SESSION}${sessionHash}`, {
      ...session,
      domain,
      access: same ? session.access : null,
      accessRevision: same ? session.accessRevision : null,
    } satisfies SessionRecord);
    return "ok";
  },
);

function planRefusal(db: Db, authority: SetupAuthority, domain: string, adminEmail: string, now: number) {
  if (authority.kind === "setup") {
    return liveSession(db, authority.sessionHash, now)?.domain === domain ? null : ("no_domain" as const);
  }
  if (setting(db, "domain") !== domain) {
    return "no_domain" as const;
  }
  const configured = setting(db, ACCESS_SETTINGS.adminEmail);
  return configured !== null && sameLoginEmail(configured, adminEmail) ? null : ("admin_mismatch" as const);
}

export type ReserveResult =
  | { status: "ok"; revision: number; managed: ManagedIds; deadline: number }
  | { status: "denied" | "busy" | "no_domain" | "admin_mismatch" };

export const reserveAccess = writeOperation<
  { authority: SetupAuthority; domain: string; adminEmail: string; now: number },
  ReserveResult
>((db, { authority, domain, adminEmail, now }) => {
  if (!permitted(db, authority, now)) {
    return { status: "denied" };
  }
  const refused = planRefusal(db, authority, domain, adminEmail, now);
  if (refused !== null) {
    return { status: refused };
  }
  const state = accessState(db);
  if (state.reservation !== null && now <= state.reservation.leaseUntil + ACCESS_SUPERSEDE_GRACE_MS) {
    return { status: "busy" };
  }
  const revision = state.revision + 1;
  writeState(db, ACCESS, {
    ...state,
    revision,
    needsReconcile: state.needsReconcile || state.reservation !== null,
    reservation: { revision, holder: holderOf(authority), leaseUntil: now + ACCESS_LEASE_MS, domain, adminEmail },
  } satisfies AccessState);
  return { status: "ok", revision, managed: state.managed, deadline: now + ACCESS_LEASE_MS };
});

function heldReservation(db: Db, authority: SetupAuthority, revision: number, now: number): AccessState | null {
  const state = accessState(db);
  const held = state.reservation;
  if (held === null || held.revision !== revision || held.holder !== holderOf(authority)) {
    return null;
  }
  return permitted(db, authority, now) ? state : null;
}

export const checkpointAccess = writeOperation<
  { authority: SetupAuthority; revision: number; managed: ManagedIds; now: number },
  { status: "ok"; deadline: number } | { status: "stop" }
>((db, { authority, revision, managed, now }) => {
  const state = heldReservation(db, authority, revision, now);
  if (state === null || state.reservation === null) {
    return { status: "stop" };
  }
  writeState(db, ACCESS, {
    ...state,
    managed: { ...state.managed, ...managed },
    reservation: { ...state.reservation, leaseUntil: now + ACCESS_LEASE_MS },
  } satisfies AccessState);
  return { status: "ok", deadline: now + ACCESS_LEASE_MS };
});

export const completeAccess = writeOperation<
  { authority: SetupAuthority; revision: number; access: AccessDraft; managed: ManagedIds; now: number },
  "ok" | "stop"
>((db, { authority, revision, access, managed, now }) => {
  const state = heldReservation(db, authority, revision, now);
  if (state === null || state.reservation === null) {
    return "stop";
  }
  const reservation = state.reservation;
  if (!sameLoginEmail(access.adminEmail, reservation.adminEmail)) {
    return "stop";
  }
  writeState(db, ACCESS, {
    ...state,
    reservation: null,
    needsReconcile: false,
    completed: { revision, access, at: now },
    managed: { ...state.managed, ...managed },
  } satisfies AccessState);
  if (authority.kind === "setup") {
    const session = liveSession(db, authority.sessionHash, now);
    if (session !== null) {
      writeState(db, `${SESSION}${authority.sessionHash}`, {
        ...session,
        access,
        accessRevision: revision,
      } satisfies SessionRecord);
    }
  } else {
    writeAccess(db, access);
  }
  return "ok";
});

// A superseded run dispatched nothing after its deadline, and the newer run reserved only after the grace.
export const failAccess = writeOperation<
  { authority: SetupAuthority; revision: number; managed: ManagedIds; now: number },
  void
>((db, { authority, revision, managed, now }) => {
  const state = accessState(db);
  if (state.reservation?.revision !== revision || state.reservation.holder !== holderOf(authority)) {
    if (revision < state.revision) {
      writeState(db, ACCESS, { ...state, lateFailure: { revision, at: now } } satisfies AccessState);
    }
    return;
  }
  writeState(db, ACCESS, {
    ...state,
    reservation: null,
    needsReconcile: true,
    managed: { ...state.managed, ...managed },
  } satisfies AccessState);
});

function writeAccess(db: Db, access: AccessDraft): void {
  const rows: [string, string | null][] = [
    [ACCESS_SETTINGS.teamDomain, access.teamDomain],
    ["access_aud", access.signInAud],
    [ACCESS_SETTINGS.adminAud, access.adminAud],
    [ACCESS_SETTINGS.serviceTokenClientId, access.serviceTokenClientId],
  ];
  for (const [name, value] of rows) {
    if (value === null) {
      db.run("DELETE FROM instance_settings WHERE name = ?", name);
    } else {
      db.run("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", name, value);
    }
  }
}

export const sendSetupProbe = writeOperation<{ authority: SetupAuthority; id: string; now: number }, boolean>(
  (db, { authority, id, now }) => {
    if (!permitted(db, authority, now)) {
      return false;
    }
    writeState(db, PROBE, { id, sentAt: now, consumedAt: null } satisfies Probe);
    return true;
  },
);

export const consumeSetupProbe = writeOperation<{ id: string; now: number }, boolean>((db, { id, now }) => {
  const probe = readState<Probe>(db, PROBE);
  if (probe === null || probe.id !== id || probe.consumedAt !== null) {
    return false;
  }
  writeState(db, PROBE, { ...probe, consumedAt: now } satisfies Probe);
  return true;
});

export const recordCronRun = writeOperation<{ now: number }, void>((db, { now }) => {
  writeState(db, CRON, now);
});

function month(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

// Images bills the same tiny image once per month (RES-6).
export const chargeSetupTransform = writeOperation<
  { authority: SetupAuthority; limit: number; now: number },
  "ok" | "denied" | "budget_exhausted"
>((db, { authority, limit, now }) => {
  if (!permitted(db, authority, now)) {
    return "denied";
  }
  const charged = readState<{ month: string }>(db, `${IMAGES}_charged`);
  if (charged?.month === month(now)) {
    return "ok";
  }
  if (!chargeInstanceTransforms(db, 1, limit, now)) {
    return "budget_exhausted";
  }
  writeState(db, `${IMAGES}_charged`, { month: month(now) });
  return "ok";
});

export const recordSetupImages = writeOperation<
  { authority: SetupAuthority; outcome: ImagesOutcome; code: number | null; now: number },
  boolean
>((db, { authority, outcome, code, now }) => {
  if (!permitted(db, authority, now)) {
    return false;
  }
  writeState(db, IMAGES, { month: month(now), at: now, outcome, code } satisfies ImagesCheck);
  return true;
});

export type NewLocalAccount = {
  domain: string;
  username: string;
  email: string;
  key: { privkey: Uint8Array; salt: Uint8Array; pubkey: string };
  now: number;
};

export type BootstrapInput = NewLocalAccount & { sessionHash: string };

export type BootstrapResult = "ok" | "complete" | "denied" | "incomplete" | "stale" | "email_mismatch";

// SETUP-3, SETUP-2
export const bootstrapInstance = writeOperation<BootstrapInput, BootstrapResult>((db, input) => {
  if (bootstrapped(db)) {
    return "complete";
  }
  const session = liveSession(db, input.sessionHash, input.now);
  if (session === null) {
    return "denied";
  }
  if (session.domain !== input.domain || session.access === null) {
    return "incomplete";
  }
  if (!draftReady(accessState(db), session)) {
    return "stale";
  }
  if (!sameLoginEmail(session.access.adminEmail, input.email)) {
    return "email_mismatch";
  }
  db.run("INSERT INTO instance_settings (name, value) VALUES ('domain', ?)", input.domain);
  db.run("INSERT INTO instance_settings (name, value) VALUES (?, ?)", ACCESS_SETTINGS.adminEmail, input.email);
  writeAccess(db, session.access);
  insertLocalAccount(db, input);
  db.run("DELETE FROM kopje_state WHERE substr(name, 1, ?1) = ?2", SESSION.length, SESSION);
  return "ok";
});

// accounts_local_username refuses a username a local account holds.
export function insertLocalAccount(db: Db, input: NewLocalAccount): string {
  const id = allocateLocalId(db, input.now);
  const createdAt = new Date(input.now).toISOString();
  db.run(
    `INSERT INTO accounts (id, uri, username, domain, search_text, created_at)
		VALUES (?, ?, ?, NULL, ?, ?)`,
    id,
    `https://${input.domain}/ap/users/${input.username}`,
    input.username,
    accountSearchText(input.username, null, ""),
    createdAt,
  );
  // User#prepare_new_user!
  db.run(
    `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, created_at, active_on)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.email,
    input.key.privkey.slice().buffer,
    input.key.salt.slice().buffer,
    input.key.pubkey,
    createdAt,
    utcDay(input.now),
  );
  countRegistration(db, input.now);
  recordLogin(db, id, input.now);
  // VIS-29
  forgetAdminAccountId(db);
  return id;
}

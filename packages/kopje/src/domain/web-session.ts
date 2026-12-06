import type { Db } from "../db/sql";
import { parseAddress } from "../platform/domain-name";
import { httpUrl } from "../platform/http-url";
import type { StoreOperation } from "../platform/store-kernel";
import { constantTimeEqual } from "../security/tokens";
import { type CredentialAccount, credentialAccount, presentFor, type PresentInput } from "./accounts";
import {
  authorize,
  type AuthFailure,
  type Authorized,
  currentCredentialSql,
  type UserCredential,
  type UserViewer,
} from "./auth";
import { readState, writeState } from "./kopje-state";
import { consumeCode, insertAccessToken, webClientId, WEB_CLIENT_SETTING } from "./oauth";
import { readOperation, sessionOperation } from "./operation";
import { FAMILY, LOGIN, MEMBER, sweepPrefix } from "./web-state";

// Web sessions (AUTH, WEB-4). The web UI is an ordinary OAuth client of the instance: Access verifies the person at
// /oauth/authorize, the consent page issues a PKCE-bound code to the web client's callback, and the callback exchanges
// it here for an access token kept as an opaque HttpOnly cookie. So a session is a row of oauth_tokens: stored as its
// SHA-256 only (AUTH-7), checked in the transaction of every operation it authorizes (AUTH-1), refused once the account
// is suspended, ended by logout, by expiry (SESSION_LIFETIME_MS, fixed from login) and by "sign out other sessions".
//
// The web client has no usable secret: its callback runs in this Worker and exchanges the code with the Store directly,
// and the code is bound to the PKCE challenge whose verifier only the browser's login cookie holds.

export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

// Nothing else of the API. A session holds the scopes it was issued with, so one issued before a scope was added here
// is refused where that scope is required and signs in again (AUTH-8).
export const WEB_SCOPES = ["read:accounts", "write:accounts", "write:media", "write:follows"];

// WEB-4: the interaction target travels in the attempt, never in the return path, so returnPath's check stays as it is.
export const INTERACTION_PATH = "/authorize_interaction";

export const INTERACTION_TARGET_BYTES = 2048;

// At most INTERACTION_TARGET_BYTES, no control character or whitespace. Kept as given: it is only ever shown escaped,
// sent percent-encoded, or given to the resolver, which applies its own rules (NET-1).
export function interactionTarget(value: string | null | undefined): string | null {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    new TextEncoder().encode(value).length > INTERACTION_TARGET_BYTES ||
    /[\s\p{Cc}]/u.test(value)
  ) {
    return null;
  }
  return (/^https?:\/\//i.test(value) && httpUrl(value) !== null) || parseAddress(value) !== null ? value : null;
}

// The login cookie's and the code's lifetime.
const LOGIN_ATTEMPT_MS = 10 * 60 * 1000;

const PRUNE_PER_LOGIN = 20;

// family: resolved when the attempt started, so a later expiry of the session's membership cannot lose the sign-out
// fence (an ended family's record outlives every attempt that names it, see endFamily).
type Attempt = {
  state: string;
  challenge: string;
  returnTo: string;
  // Absent in older attempts.
  interaction?: string | null;
  startedWith: string | null;
  family: string | null;
  expiresAt: number;
};
// accountId: absent in older records; such a family has no known owner and is never reused.
type Family = { current: string | null; ended: boolean; expiresAt: number; accountId?: string };

function familyOf(db: Db, tokenHash: string): string | null {
  return readState<{ family: string }>(db, `${MEMBER}${tokenHash}`)?.family ?? null;
}

function endSession(db: Db, clientId: string, tokenHash: string): void {
  db.run("DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ? AND kind = 'access'", tokenHash, clientId);
}

type WebClientInput = { clientId: string; secret: string; redirectUri: string; now: number };

// The row is written only when missing or different.
function ensureWebClient(db: Db, input: WebClientInput): string {
  const existing = webClientId(db);
  const row =
    existing === null
      ? undefined
      : db.first<{ redirect_uris: string; scopes: string }>(
          "SELECT redirect_uris, scopes FROM oauth_clients WHERE id = ?",
          existing,
        );
  if (existing !== null && row !== undefined) {
    if (row.redirect_uris !== input.redirectUri || row.scopes !== WEB_SCOPES.join(" ")) {
      db.run(
        "UPDATE oauth_clients SET redirect_uris = ?, scopes = ? WHERE id = ?",
        input.redirectUri,
        WEB_SCOPES.join(" "),
        existing,
      );
    }
    return existing;
  }
  db.run(
    `INSERT INTO oauth_clients (id, secret, name, redirect_uris, website, scopes, created_at)
		VALUES (?, ?, 'Kopje', ?, NULL, ?, ?)`,
    input.clientId,
    input.secret,
    input.redirectUri,
    WEB_SCOPES.join(" "),
    new Date(input.now).toISOString(),
  );
  db.run("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", WEB_CLIENT_SETTING, input.clientId);
  return input.clientId;
}

export type BeginLoginInput = WebClientInput & {
  attemptHash: string;
  state: string;
  challenge: string;
  returnTo: string;
  // Kept only with that return path and only as interactionTarget accepts it.
  interaction: string | null;
  startedWith: string | null;
};

export const beginWebLogin = sessionOperation<BeginLoginInput, string>((db, input) => {
  sweepPrefix(db, LOGIN, input.now, PRUNE_PER_LOGIN);
  const clientId = ensureWebClient(db, input);
  writeState(db, `${LOGIN}${input.attemptHash}`, {
    state: input.state,
    challenge: input.challenge,
    returnTo: input.returnTo,
    interaction: input.returnTo === INTERACTION_PATH ? interactionTarget(input.interaction) : null,
    startedWith: input.startedWith,
    family: input.startedWith === null ? null : familyOf(db, input.startedWith),
    expiresAt: input.now + LOGIN_ATTEMPT_MS,
  } satisfies Attempt);
  return clientId;
});

export type StartSessionInput = {
  attemptHash: string;
  state: string;
  // null when the person cancelled at the consent page (the attempt is consumed, nothing starts).
  codeHash: string | null;
  redirectUri: string;
  tokenHash: string;
  presented: string | null;
  family: string;
  now: number;
};

export type SessionStarted =
  | { status: "ok"; returnTo: string; interaction: string | null }
  | { status: "state_mismatch" }
  | { status: "cancelled"; returnTo: string; interaction: string | null }
  | { status: "invalid_grant" };

// A state that is not the attempt's leaves it untouched (a stale callback of an older tab does not cancel the newer
// sign-in). Otherwise the attempt and the code are consumed (both once, even on failure); the code must be bound to the
// attempt's PKCE challenge, so a code obtained for another sign-in, or injected without its login cookie, starts
// nothing (session fixation, login CSRF). The new session replaces the family's live one and every session the browser
// held, so overlapping sign-ins leave one session; a family that signed out after the sign-in started gets none.
// Replaced sessions are deleted, so they cannot authorize again, by cookie or as a bearer token.
export const startWebSession = sessionOperation<StartSessionInput, SessionStarted>((db, input) => {
  const attemptName = `${LOGIN}${input.attemptHash}`;
  const attempt = readState<Attempt>(db, attemptName);
  if (attempt === null || attempt.expiresAt <= input.now) {
    return { status: "invalid_grant" };
  }
  if (!constantTimeEqual(attempt.state, input.state)) {
    return { status: "state_mismatch" };
  }
  db.run("DELETE FROM kopje_state WHERE name = ?", attemptName);
  const clientId = webClientId(db);
  if (input.codeHash === null) {
    return { status: "cancelled", returnTo: attempt.returnTo, interaction: attempt.interaction ?? null };
  }
  const grant =
    clientId === null
      ? null
      : consumeCode(db, { ...input, codeHash: input.codeHash, clientId, verifierChallenge: attempt.challenge });
  if (clientId === null || grant === null) {
    return { status: "invalid_grant" };
  }
  const startedFamily = attempt.family;
  const started = startedFamily === null ? null : readState<Family>(db, `${FAMILY}${startedFamily}`);
  if (started?.ended === true) {
    return { status: "invalid_grant" };
  }
  const presentedFamily = input.presented === null ? null : familyOf(db, input.presented);
  const presented = presentedFamily === null ? null : readState<Family>(db, `${FAMILY}${presentedFamily}`);
  const previous = started ?? (presented !== null && !presented.ended ? presented : null);
  const previousId = started !== null ? startedFamily : previous !== null ? presentedFamily : null;
  // A family is kept only when it records the same account; one recording another account, or none (possibly shared by
  // several accounts' sessions), ends here with its live session.
  const familyId = previousId !== null && previous?.accountId === grant.accountId ? previousId : null;
  if (previousId !== null && familyId === null) {
    endFamily(db, clientId, previousId, input.now);
  }
  const family = familyId ?? input.family;
  const current = familyId === null ? null : (previous?.current ?? null);
  for (const replaced of [current, attempt.startedWith, input.presented]) {
    if (replaced !== null) {
      endSession(db, clientId, replaced);
    }
  }
  const expiresAt = input.now + SESSION_LIFETIME_MS;
  insertAccessToken(
    db,
    input.tokenHash,
    clientId,
    grant.accountId,
    grant.scopes,
    new Date(input.now).toISOString(),
    new Date(expiresAt).toISOString(),
  );
  writeState(db, `${FAMILY}${family}`, {
    current: input.tokenHash,
    ended: false,
    expiresAt,
    accountId: grant.accountId,
  } satisfies Family);
  writeState(db, `${MEMBER}${input.tokenHash}`, { family, expiresAt });
  return { status: "ok", returnTo: attempt.returnTo, interaction: attempt.interaction ?? null };
});

// Ends the browser's family, its live session (which may be newer than the one presented) and the presented one, so a
// replayed cookie authenticates nothing and a sign-in in flight installs nothing. An unknown session succeeds without
// effect.
export const endWebSession = sessionOperation<{ tokenHash: string; now: number }, void>((db, { tokenHash, now }) => {
  const clientId = webClientId(db);
  if (clientId === null) {
    return;
  }
  endSession(db, clientId, tokenHash);
  const familyId = familyOf(db, tokenHash);
  if (familyId === null) {
    return;
  }
  endFamily(db, clientId, familyId, now);
});

// The record is kept LOGIN_ATTEMPT_MS from now: every attempt that names the family was made before, so it expires no
// later.
function endFamily(db: Db, clientId: string, familyId: string, now: number): void {
  const familyName = `${FAMILY}${familyId}`;
  const current = readState<Family>(db, familyName)?.current ?? null;
  if (current !== null) {
    endSession(db, clientId, current);
  }
  writeState(db, familyName, { current: null, ended: true, expiresAt: now + LOGIN_ATTEMPT_MS } satisfies Family);
}

// The credential must be a live session of the web client, so an API token (even with the same scopes) cannot list or
// revoke the user's authorizations.
function webOperation<I, O>(
  declare: typeof readOperation,
  run: (db: Db, input: I & { credential: UserCredential }, viewer: UserViewer, clientId: string) => O,
): StoreOperation<I & { credential: UserCredential }, Authorized<O>> {
  return declare<I & { credential: UserCredential }, Authorized<O>>((db, input) => {
    const auth = authorize(db, input.credential);
    if (auth.status !== "ok") {
      return auth;
    }
    const clientId = webClientId(db);
    if (clientId === null || auth.viewer.client.id !== clientId || auth.viewer.accountId === null) {
      return { status: "unauthenticated" } satisfies AuthFailure;
    }
    return { status: "ok", value: run(db, input, auth.viewer as UserViewer, clientId) };
  });
}

type Authorization = {
  clientId: string;
  name: string;
  website: string | null;
  scopes: string[];
  authorizedAt: string;
};

export type Authorizations = { apps: Authorization[]; otherSessions: number };

// Live tokens and pending codes of the current credential epoch, per app, as Mastodon's "Authorized apps" lists them.
function authorizationsOf(
  db: Db,
  accountId: string,
  webClient: string,
  tokenHash: string,
  now: number,
): Authorizations {
  const nowIso = new Date(now).toISOString();
  const rows = db.all<{ id: string; name: string; website: string | null; scopes: string; authorized_at: string }>(
    `SELECT c.id, c.name, c.website, group_concat(t.scopes, ' ') AS scopes, min(t.created_at) AS authorized_at
		FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id
		WHERE t.account_id = ?1 AND t.client_id <> ?2 AND (t.expires_at IS NULL OR t.expires_at > ?3)
			AND ${currentCredentialSql("t")}
		GROUP BY c.id ORDER BY authorized_at, c.id`,
    accountId,
    webClient,
    nowIso,
  );
  const others = db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM oauth_tokens t WHERE account_id = ? AND client_id = ? AND kind = 'access'
			AND token_hash <> ? AND (expires_at IS NULL OR expires_at > ?) AND ${currentCredentialSql("t")}`,
    accountId,
    webClient,
    tokenHash,
    nowIso,
  );
  return {
    apps: rows.map((row) => ({
      clientId: row.id,
      name: row.name,
      website: row.website,
      scopes: [...new Set(row.scopes.split(" ").filter((scope) => scope !== ""))].toSorted(),
      authorizedAt: row.authorized_at,
    })),
    otherSessions: others?.n ?? 0,
  };
}

export type SettingsData = { account: CredentialAccount; authorizations: Authorizations };

export const settingsView = webOperation<{ now: number; present: PresentInput }, SettingsData | null>(
  readOperation,
  (db, { credential, now, present }, { accountId }, webClient) => {
    const account = credentialAccount(db, accountId, presentFor(present, accountId));
    return account === null
      ? null
      : { account, authorizations: authorizationsOf(db, accountId, webClient, credential.tokenHash, now) };
  },
);

// AUTH-6: only the viewer's own. The web client is not an app here; its sessions end by logout or revokeOtherSessions.
export const revokeAuthorization = webOperation<{ clientId: string }, number>(
  sessionOperation,
  (db, { clientId }, { accountId }, webClient) =>
    clientId === webClient
      ? 0
      : db.all(
          "DELETE FROM oauth_tokens WHERE account_id = ? AND client_id = ? RETURNING token_hash",
          accountId,
          clientId,
        ).length,
);

// In one transaction: their families end too (so their sign-ins in flight install nothing), and the web client's
// unexchanged codes for the user are deleted (a sign-in of a browser with no session yet cannot be told apart). The
// caller's own family stays.
export const revokeOtherSessions = webOperation<{ now: number }, number>(
  sessionOperation,
  (db, { credential, now }, { accountId }, webClient) => {
    const revoked = db.all<{ token_hash: string }>(
      `DELETE FROM oauth_tokens WHERE account_id = ? AND client_id = ? AND token_hash <> ? AND kind = 'access'
			RETURNING token_hash`,
      accountId,
      webClient,
      credential.tokenHash,
    );
    const own = familyOf(db, credential.tokenHash);
    for (const family of new Set(revoked.map((row) => familyOf(db, row.token_hash)))) {
      if (family !== null && family !== own) {
        endFamily(db, webClient, family, now);
      }
    }
    db.run("DELETE FROM oauth_tokens WHERE account_id = ? AND client_id = ? AND kind = 'code'", accountId, webClient);
    return revoked.length;
  },
);

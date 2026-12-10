import { LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import {
  boundedLocalFieldsSql,
  FIELD_LINK_MAX_ATTEMPTS,
  FIELD_LINK_VALUE_BYTES,
  fieldLinkValueSql,
  REMOTE_FIELD_LINK_BYTES,
  unverifiedLinksPastBoundSql,
  verifiedLinksPastBoundSql,
} from "../platform/stored-bounds";
import { availableJoinedSql } from "./audience";
import { verifiableLink } from "./field-verification";
import { writeOperation } from "./operation";
import { USERNAME_LIMIT, usernameSql } from "./profile-bounds";
import {
  claimRemoteFieldLinks,
  expireRemoteFieldLinks,
  finishRemoteFieldLinks,
  recordRemoteFieldLink,
  remoteLinksHeld,
} from "./remote-field-links";

// Account fields[].verified_at of local accounts (Mastodon v4.5.11's VerifyAccountLinksWorker and VerifyLinkService):
// the Store's part; federation/field-links.ts fetches. A kept value keeps its time, as Mastodon's Account#fields=
// carry-over (account.rb:327-329), and each value is checked once per save (the worker's retry: false). Writes apply
// only under the claim's fence (token, epoch, R1); network steps already running are not fenced, as in Mastodon.

export const FIELD_LINK_HOLD_MS = 5 * 60 * 1000;
// RES-6: no index; local accounts are operator-sized.
export const FIELD_LINK_CLAIM_WALK = 64;

const DOMAIN = /^[a-z0-9.-]{1,253}$/;

const CANDIDATES = `SELECT v FROM (SELECT f.value ->> '$.value' AS v, f.key AS k
		FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}, json_each(${boundedLocalFieldsSql("l.fields")}) f
		WHERE l.account_id = ?1 AND f.type = 'object' AND json_type(f.value, '$.value') = 'text'
			AND f.value ->> '$.value' NOT IN (SELECT e.value ->> '$[0]' FROM json_each(l.verified_links) e)
			AND f.value ->> '$.value' NOT IN (SELECT e.value FROM json_each(l.unverified_links) e))
	WHERE ${fieldLinkValueSql("v")} AND v GLOB 'https://*'
	GROUP BY v ORDER BY min(k)`;

function linkCandidates(db: Db, accountId: string): string[] {
  return db
    .all<{ v: string }>(CANDIDATES, accountId)
    .map((row) => row.v)
    .filter(verifiableLink);
}

const CURRENT_VALUES = `SELECT f.value ->> '$.value' FROM json_each(${boundedLocalFieldsSql("local_accounts.fields")}) f
	WHERE f.type = 'object' AND json_type(f.value, '$.value') = 'text'`;

export function armFieldLinks(db: Db, accountId: string, now: number): void {
  db.run(
    `UPDATE local_accounts SET verified_links = (SELECT CASE WHEN count(*) = 0 THEN NULL
				ELSE json_group_array(json(e.value)) END
			FROM json_each(verified_links) e
			WHERE e.value ->> '$[0]' IN (${CURRENT_VALUES}))
		WHERE account_id = ? AND verified_links IS NOT NULL`,
    accountId,
  );
  db.run(
    "UPDATE local_accounts SET unverified_links = NULL WHERE account_id = ? AND unverified_links IS NOT NULL",
    accountId,
  );
  if (linkCandidates(db, accountId).length === 0) {
    return;
  }
  db.run(
    `UPDATE local_accounts SET links_due_at = COALESCE(links_due_at, max(?2, COALESCE(links_hold_until, 0)))
		WHERE account_id = ?1`,
    accountId,
    now,
  );
}

export type FieldLinksClaim =
  | ({
      kind: "claimed";
      accountId: string;
      token: number;
      // Mastodon's short_account_url (tag_manager.rb:26-27); remote: TagManager#url_for.
      linkBack: string;
      values: string[];
      origin: string;
      givenUp: number;
      expired: number;
    } & ({ target: "local"; epoch: number } | { target: "remote"; generation: number }))
  | { kind: "none"; givenUp: number; expired: number };

type Due = { account_id: string; hold: number | null; attempts: number };

type Claimable = { epoch: number | null; next: number; username: string | null; available: number };

export const claimFieldLinks = writeOperation<{ now: number }, FieldLinksClaim>((db, { now }) => {
  let givenUp = 0;
  if (!Number.isSafeInteger(now) || now < 0) {
    return { kind: "none", givenUp, expired: 0 };
  }
  const expired = expireRemoteFieldLinks(db, now);
  const domain = db.first<{ value: SqlStorageValue }>(
    "SELECT value FROM instance_settings WHERE name = 'domain'",
  )?.value;
  if (typeof domain !== "string" || !DOMAIN.test(domain)) {
    return { kind: "none", givenUp, expired };
  }
  const origin = `https://${domain}`;
  const due = db.all<Due>(
    `SELECT account_id, links_hold_until AS hold, links_attempts AS attempts FROM local_accounts
		WHERE links_due_at <= ?1 ORDER BY links_due_at, account_id LIMIT ${FIELD_LINK_CLAIM_WALK}`,
    now,
  );
  const disarm = (accountId: string) =>
    db.run("UPDATE local_accounts SET links_due_at = NULL, links_attempts = 0 WHERE account_id = ?", accountId);
  for (const row of due) {
    if (row.hold !== null && row.hold > now) {
      db.run("UPDATE local_accounts SET links_due_at = links_hold_until WHERE account_id = ?", row.account_id);
      continue;
    }
    const state = db.first<Claimable>(
      `SELECT CASE WHEN typeof(l.credential_epoch) = 'integer' AND l.credential_epoch BETWEEN 0 AND 9007199254740991
					THEN l.credential_epoch END AS epoch,
				l.links_claim + 1 AS next,
				(SELECT ${usernameSql("u.username")} FROM accounts u WHERE u.id = l.account_id AND typeof(u.username) = 'text'
					AND length(CAST(u.username AS BLOB)) BETWEEN 1 AND ${USERNAME_LIMIT}
					AND instr(CAST(u.username AS BLOB), x'00') = 0 AND u.username NOT GLOB '*[^A-Za-z0-9_.~-]*'
					AND CAST(${usernameSql("u.username")} AS BLOB) = CAST(u.username AS BLOB)) AS username,
				${availableJoinedSql("a", "l")} AS available
			FROM local_accounts l JOIN accounts a ON a.id = l.account_id WHERE l.account_id = ?`,
      row.account_id,
    );
    const values = state === undefined ? [] : linkCandidates(db, row.account_id);
    if (
      state === undefined ||
      state.epoch === null ||
      state.username === null ||
      state.next > Number.MAX_SAFE_INTEGER ||
      state.available === 0 ||
      values.length === 0
    ) {
      disarm(row.account_id);
      continue;
    }
    if (row.attempts >= FIELD_LINK_MAX_ATTEMPTS) {
      givenUp++;
      disarm(row.account_id);
      continue;
    }
    const token = db.first<{ token: number }>(
      `UPDATE local_accounts SET links_claim = links_claim + 1, links_attempts = links_attempts + 1,
				links_hold_until = ?2, links_due_at = ?2
			WHERE account_id = ?1 RETURNING links_claim AS token`,
      row.account_id,
      now + FIELD_LINK_HOLD_MS,
    )!.token;
    return {
      kind: "claimed",
      target: "local",
      accountId: row.account_id,
      token,
      epoch: state.epoch,
      linkBack: `${origin}/@${state.username}`,
      values,
      origin,
      givenUp,
      expired,
    };
  }
  if (due.length >= FIELD_LINK_CLAIM_WALK) {
    return { kind: "none", givenUp, expired };
  }
  const remote = claimRemoteFieldLinks(db, now, FIELD_LINK_HOLD_MS);
  givenUp += remote.givenUp;
  return remote.claim === null
    ? { kind: "none", givenUp, expired }
    : { kind: "claimed", target: "remote", ...remote.claim, origin, givenUp, expired };
});

export type FieldLinksFence = { accountId: string; token: number } & (
  | { target: "local"; epoch: number }
  | { target: "remote"; generation: number }
);

function held(db: Db, fence: FieldLinksFence): boolean {
  if (typeof fence.accountId !== "string" || !Number.isSafeInteger(fence.token)) {
    return false;
  }
  if (fence.target === "remote") {
    return Number.isSafeInteger(fence.generation) && remoteLinksHeld(db, fence);
  }
  if (fence.target !== "local") {
    return false;
  }
  const { accountId, token, epoch } = fence;
  return (
    db.first(
      `SELECT 1 AS held FROM local_accounts l JOIN accounts a ON a.id = l.account_id
			WHERE l.account_id = ?1 AND l.links_claim = ?2 AND l.links_attempts > 0 AND l.credential_epoch = ?3
				AND ${availableJoinedSql("a", "l")}`,
      accountId,
      token,
      epoch,
    ) !== undefined
  );
}

function boundedValue(value: unknown, limit = FIELD_LINK_VALUE_BYTES): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= limit ? value : null;
}

// An imported entry may be padded or escaped, so entries are rebuilt in canonical form.
const VERIFIED_APPENDED = `json_insert((SELECT json_group_array(json_array(e.value ->> '$[0]', e.value ->> '$[1]')
			ORDER BY e.key)
		FROM json_each(local_accounts.verified_links) e WHERE e.value ->> '$[0]' IN (${CURRENT_VALUES})),
	'$[#]', json_array(?2, ?3))`;
const UNVERIFIED_APPENDED = `json_insert((SELECT json_group_array(e.value ORDER BY e.key)
		FROM json_each(local_accounts.unverified_links) e WHERE e.value IN (${CURRENT_VALUES})),
	'$[#]', ?2)`;

// Dropped, never refused, when the result would pass the column's stored bound.
export const recordFieldLink = writeOperation<
  FieldLinksFence & { value: string; verified: boolean; now: number },
  { held: boolean; recorded: boolean }
>((db, input) => {
  if (!held(db, input)) {
    return { held: false, recorded: false };
  }
  if (input.target === "remote") {
    const value = boundedValue(input.value, REMOTE_FIELD_LINK_BYTES);
    const recorded =
      value !== null &&
      Number.isSafeInteger(input.now) &&
      // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- unchecked RPC input
      recordRemoteFieldLink(db, input.accountId, value, input.verified === true, input.now, iso(input.now));
    return { held: true, recorded };
  }
  const value = boundedValue(input.value);
  if (typeof input.verified !== "boolean" || value === null || !linkCandidates(db, input.accountId).includes(value)) {
    return { held: true, recorded: false };
  }
  if (!input.verified) {
    db.run(
      `UPDATE local_accounts SET unverified_links = ${UNVERIFIED_APPENDED}
			WHERE account_id = ?1 AND NOT (${unverifiedLinksPastBoundSql(UNVERIFIED_APPENDED)})`,
      input.accountId,
      value,
    );
    return { held: true, recorded: false };
  }
  const changed = db.run(
    `UPDATE local_accounts SET verified_links = ${VERIFIED_APPENDED}
		WHERE account_id = ?1 AND NOT (${verifiedLinksPastBoundSql(VERIFIED_APPENDED)})`,
    input.accountId,
    value,
    iso(input.now),
  );
  return { held: true, recorded: changed > 0 };
});

export const finishFieldLinks = writeOperation<FieldLinksFence & { now: number }, { held: boolean; pending: boolean }>(
  (db, input) => {
    if (!held(db, input)) {
      return { held: false, pending: false };
    }
    if (input.target === "remote") {
      return { held: true, pending: finishRemoteFieldLinks(db, input.accountId, input.now) };
    }
    const pending = linkCandidates(db, input.accountId).length > 0;
    db.run(
      `UPDATE local_accounts SET links_attempts = 0,
			links_due_at = CASE WHEN ?2 THEN max(?3, COALESCE(links_hold_until, 0)) END
		WHERE account_id = ?1`,
      input.accountId,
      pending ? 1 : 0,
      input.now,
    );
    return { held: true, pending };
  },
);

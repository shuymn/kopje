import type { Db } from "../db/sql";
import {
  FIELD_LINK_MAX_ATTEMPTS,
  REMOTE_LINK_BACK_BYTES,
  REMOTE_LINK_DUE_INDEX,
  REMOTE_LINK_EXPIRY_INDEX,
  remoteFieldLinksPastBoundSql,
  remoteLinkBackPastBoundSql,
  SAFE_INTEGER_MAX,
  storedCountSql,
} from "../platform/stored-bounds";
import { availableSql } from "./audience";
import { NEW_GENERATION } from "./ids";

// Remote accounts' fields[].verified_at (Mastodon's VerifyAccountLinksWorker, v4.5.11): the only writer of
// remote_field_links. Mastodon re-verifies on every processing; Kopje keeps a time while the href and the link back
// stay (docs/mastodon-deviations.md, "Accounts").

// checked_at is the last negative check.
export const REMOTE_LINK_RECHECK_MS = 24 * 60 * 60 * 1000;

export function remoteLinkBack(uri: string, url: string | null): string {
  if (url === null || url.length > REMOTE_LINK_BACK_BYTES || !/^https?:\/\//.test(url)) {
    return uri;
  }
  try {
    return new URL(url).hostname === new URL(uri).hostname ? url : uri;
  } catch {
    return uri;
  }
}

function boundedCandidates(links: unknown): [number, string][] {
  if (!Array.isArray(links)) {
    return [];
  }
  return links.flatMap((link: unknown): [number, string][] =>
    Array.isArray(link) && Number.isSafeInteger(link[0]) && typeof link[1] === "string"
      ? [[link[0] as number, link[1]]]
      : [],
  );
}

function pairsSql(column: string): string {
  return `(SELECT json_group_array(json_array(e.value ->> '$[0]', e.value ->> '$[1]') ORDER BY e.key)
		FROM json_each(${column}) e)`;
}

const changedSql = `(CAST(remote_field_links.link_back AS BLOB) <> CAST(excluded.link_back AS BLOB)
	OR CAST(${pairsSql("remote_field_links.links")} AS BLOB) <> CAST(${pairsSql("excluded.links")} AS BLOB))`;

// No index attestation from an older document survives a change: the row is deleted or its generation bumped.
export function armRemoteFieldLinks(db: Db, accountId: string, linkBack: string, links: unknown, now: number): void {
  const candidates = boundedCandidates(links);
  const stored =
    candidates.length > 0 &&
    db.run(
      `WITH c AS (SELECT j.key AS k, j.value ->> '$[0]' AS i, j.value ->> '$[1]' AS h FROM json_each(?2) j),
				o AS (SELECT links, checked_at FROM remote_field_links
					WHERE account_id = ?1 AND CAST(link_back AS BLOB) = CAST(?3 AS BLOB)),
				d AS (SELECT c.k, c.i, c.h, (SELECT e.key FROM o, json_each(o.links) e
						WHERE CAST(e.value ->> '$[1]' AS BLOB) = CAST(c.h AS BLOB) ORDER BY e.key LIMIT 1) AS dk
					FROM c),
				v AS (SELECT d.k, d.i, d.h, (SELECT o.links ->> ('$[' || d.dk || '][2]') FROM o) AS vt,
						(SELECT CASE WHEN o.links ->> ('$[' || d.dk || '][2]') IS NOT NULL THEN 1
							WHEN o.checked_at IS NOT NULL AND o.checked_at > ?4 - ${REMOTE_LINK_RECHECK_MS}
							THEN o.links ->> ('$[' || d.dk || '][3]') ELSE 0 END FROM o) AS ck
					FROM d),
				n AS (SELECT json_group_array(json_array(v.i, v.h, v.vt, COALESCE(v.ck, 0)) ORDER BY v.k) AS links,
						max(COALESCE(v.ck, 0) = 0) AS pending
					FROM v)
			INSERT INTO remote_field_links (account_id, link_back, links, generation, due_at, armed_at)
			SELECT ?1, ?3, n.links, ${NEW_GENERATION}, CASE WHEN n.pending THEN ?4 END, CASE WHEN n.pending THEN ?4 END
			FROM n WHERE NOT (${remoteFieldLinksPastBoundSql("n.links")}) AND NOT (${remoteLinkBackPastBoundSql("?3")})
			ON CONFLICT (account_id) DO UPDATE SET
				generation = CASE WHEN ${changedSql} THEN generation + 1 ELSE generation END,
				attempts = CASE WHEN ${changedSql} THEN 0 ELSE attempts END,
				due_at = CASE WHEN excluded.due_at IS NULL THEN due_at
					ELSE COALESCE(due_at, max(excluded.due_at, COALESCE(hold_until, 0))) END,
				armed_at = CASE WHEN excluded.due_at IS NULL THEN armed_at ELSE COALESCE(armed_at, excluded.armed_at) END,
				link_back = excluded.link_back, links = excluded.links
			WHERE NOT (${changedSql}) OR generation + 1 <= ${SAFE_INTEGER_MAX}`,
      accountId,
      JSON.stringify(candidates),
      linkBack,
      now,
    ) > 0;
  if (!stored) {
    db.run("DELETE FROM remote_field_links WHERE account_id = ?", accountId);
  }
}

// ---- The round's operations (federation/field-links.ts)

// Disarmed, not deleted: the row holds verified times.
export const REMOTE_LINK_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const REMOTE_LINK_EXPIRE_BATCH = 500;
export const REMOTE_LINK_CLAIM_WALK = 64;

const OPEN_HOLD = "attempts > 0 AND hold_until IS NOT NULL AND hold_until > ?2";

// As link-cards.ts claimCards
export function expireRemoteFieldLinks(db: Db, now: number): number {
  return db.run(
    `UPDATE remote_field_links SET due_at = NULL, armed_at = NULL, attempts = 0
		WHERE account_id IN (SELECT account_id FROM remote_field_links INDEXED BY ${REMOTE_LINK_EXPIRY_INDEX}
				WHERE due_at IS NOT NULL AND armed_at < ?1 ORDER BY armed_at LIMIT ${REMOTE_LINK_EXPIRE_BATCH})
			AND NOT (${OPEN_HOLD})`,
    now - REMOTE_LINK_EXPIRE_MS,
    now,
  );
}

export type RemoteLinksClaim = {
  accountId: string;
  token: number;
  generation: number;
  linkBack: string;
  values: string[];
};

type Walked = {
  id: string | null;
  link_back: string | null;
  links: string | null;
  generation: number | null;
  claim: number | null;
  attempts: number | null;
  hold: number | null;
  armed: number | null;
  open_hold: number;
  available: number;
};

// R1, read live.
const WALKED = `CASE WHEN typeof(account_id) = 'text' AND length(CAST(account_id AS BLOB)) = 18
		AND account_id NOT GLOB '*[^0-9]*' THEN account_id END AS id,
	CASE WHEN NOT (${remoteLinkBackPastBoundSql("link_back")}) THEN link_back END AS link_back,
	CASE WHEN NOT (${remoteFieldLinksPastBoundSql("links")}) THEN links END AS links,
	${storedCountSql("generation")} AS generation, ${storedCountSql("claim")} AS claim,
	${storedCountSql("attempts", FIELD_LINK_MAX_ATTEMPTS)} AS attempts,
	${storedCountSql("hold_until")} AS hold,
	${storedCountSql("armed_at")} AS armed, COALESCE(${OPEN_HOLD}, 0) AS open_hold,
	${availableSql("r.account_id")} AS available`;

export function claimRemoteFieldLinks(
  db: Db,
  now: number,
  hold: number,
): { claim: RemoteLinksClaim | null; givenUp: number } {
  let givenUp = 0;
  const walk = db.all<Walked>(
    `SELECT ${WALKED} FROM remote_field_links r INDEXED BY ${REMOTE_LINK_DUE_INDEX} WHERE r.due_at <= ?1
		ORDER BY r.due_at, r.account_id LIMIT ${REMOTE_LINK_CLAIM_WALK}`,
    now,
    now,
  );
  const disarm = (id: string) =>
    db.run("UPDATE remote_field_links SET due_at = NULL, armed_at = NULL, attempts = 0 WHERE account_id = ?", id);
  for (const row of walk) {
    const { id, link_back: linkBack, links, generation, claim, attempts, armed } = row;
    if (id === null || linkBack === null || links === null || generation === null || claim === null) {
      db.run(
        `DELETE FROM remote_field_links WHERE account_id IN (SELECT account_id FROM remote_field_links
					INDEXED BY ${REMOTE_LINK_DUE_INDEX} WHERE due_at <= ?1 ORDER BY due_at, account_id
					LIMIT ${REMOTE_LINK_CLAIM_WALK}) AND (${WALKED_REFUSED})`,
        now,
      );
      continue;
    }
    if (row.open_hold === 1) {
      db.run("UPDATE remote_field_links SET due_at = hold_until WHERE account_id = ?", id);
      continue;
    }
    if (attempts === null || armed === null || armed < now - REMOTE_LINK_EXPIRE_MS) {
      disarm(id);
      continue;
    }
    if (row.hold !== null && row.hold > now) {
      db.run("UPDATE remote_field_links SET due_at = hold_until WHERE account_id = ?", id);
      continue;
    }
    const values = uncheckedHrefs(db, id);
    if (row.available !== 1 || values.length === 0) {
      disarm(id);
      continue;
    }
    if (attempts >= FIELD_LINK_MAX_ATTEMPTS) {
      givenUp++;
      disarm(id);
      continue;
    }
    if (claim + 1 > SAFE_INTEGER_MAX) {
      db.run("DELETE FROM remote_field_links WHERE account_id = ?", id);
      continue;
    }
    const token = db.first<{ token: number }>(
      `UPDATE remote_field_links SET claim = claim + 1, attempts = attempts + 1, hold_until = ?2, due_at = ?2
			WHERE account_id = ?1 RETURNING claim AS token`,
      id,
      now + hold,
    )!.token;
    return { claim: { accountId: id, token, generation, linkBack, values }, givenUp };
  }
  return { claim: null, givenUp };
}

const WALKED_REFUSED = `NOT (typeof(account_id) = 'text' AND length(CAST(account_id AS BLOB)) = 18
		AND account_id NOT GLOB '*[^0-9]*')
	OR ${remoteLinkBackPastBoundSql("link_back")} OR ${remoteFieldLinksPastBoundSql("links")}
	OR ${storedCountSql("generation")} IS NULL OR ${storedCountSql("claim")} IS NULL`;

function uncheckedHrefs(db: Db, accountId: string): string[] {
  return db
    .all<{ h: string }>(
      `SELECT e.value ->> '$[1]' AS h FROM remote_field_links r, json_each(r.links) e
			WHERE r.account_id = ?1 AND e.value ->> '$[3]' = 0 GROUP BY CAST(h AS BLOB) ORDER BY min(e.key)`,
      accountId,
    )
    .map((row) => row.h);
}

export type RemoteLinksFence = { accountId: string; token: number; generation: number };

export function remoteLinksHeld(db: Db, { accountId, token, generation }: RemoteLinksFence): boolean {
  return (
    db.first(
      `SELECT 1 AS held FROM remote_field_links WHERE account_id = ?1 AND claim = ?2 AND attempts > 0
				AND generation = ?3 AND ${availableSql("?1")}`,
      accountId,
      token,
      generation,
    ) !== undefined
  );
}

export function recordRemoteFieldLink(
  db: Db,
  accountId: string,
  value: string,
  verified: boolean,
  now: number,
  at: string,
): boolean {
  const match = `CAST(e.value ->> '$[1]' AS BLOB) = CAST(?2 AS BLOB) AND e.value ->> '$[3]' = 0`;
  const next = `(SELECT json_group_array(CASE WHEN ${match}
			THEN json_array(e.value ->> '$[0]', e.value ->> '$[1]', CASE WHEN ?3 THEN ?5 END, 1) ELSE json(e.value) END
			ORDER BY e.key) FROM json_each(remote_field_links.links) e)`;
  const changed = db.run(
    `UPDATE remote_field_links SET links = ${next}, checked_at = CASE WHEN ?3 THEN checked_at ELSE ?4 END
		WHERE account_id = ?1 AND EXISTS (SELECT 1 FROM json_each(remote_field_links.links) e WHERE ${match})
			AND NOT (${remoteFieldLinksPastBoundSql(next)})`,
    accountId,
    value,
    verified ? 1 : 0,
    now,
    at,
  );
  return verified && changed > 0;
}

export function finishRemoteFieldLinks(db: Db, accountId: string, now: number): boolean {
  const pending = uncheckedHrefs(db, accountId).length > 0;
  db.run(
    `UPDATE remote_field_links SET attempts = 0,
			due_at = CASE WHEN ?2 THEN max(?3, COALESCE(hold_until, 0)) END,
			armed_at = CASE WHEN ?2 THEN COALESCE(armed_at, ?3) END
		WHERE account_id = ?1`,
    accountId,
    pending ? 1 : 0,
    now,
  );
  return pending;
}

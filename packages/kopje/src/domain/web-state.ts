import type { Db } from "../db/sql";

// The web UI's sign-in state (web-session.ts, AUTH-8), in kopje_state outside the dumped tables: it is short-lived.
export const LOGIN = "web_login:";
export const FAMILY = "web_family:";
export const MEMBER = "web_session:";

export function sweepPrefix(db: Db, prefix: string, now: number, limit: number): number {
  return db.all(
    `DELETE FROM kopje_state WHERE name IN (SELECT name FROM kopje_state
			WHERE substr(name, 1, ?1) = ?2 AND json_extract(value, '$.expiresAt') <= ?3 LIMIT ?4) RETURNING name`,
    prefix.length,
    prefix,
    now,
    limit,
  ).length;
}

export function sweepWebState(db: Db, now: number, limit: number): number {
  return [LOGIN, FAMILY, MEMBER].reduce((total, prefix) => total + sweepPrefix(db, prefix, now, limit), 0);
}

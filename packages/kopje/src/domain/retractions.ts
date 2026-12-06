import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";

// The tombstone store (ID-7).

// A retraction (Undo or Delete) is kept this long; an activity it names that arrives later is ignored (ID-7).
export const RETRACTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// RES-4: a remote can name any number of ids of its own origin.
export const MAX_RETRACTIONS_PER_ACTOR = 10_000;

export function isRetracted(db: Db, actorUri: string, targetUri: string, now: number): boolean {
  return (
    db.first(
      "SELECT 1 AS x FROM inbound_retractions WHERE actor_uri = ? AND target_uri = ? AND expires_at > ?",
      actorUri,
      targetUri,
      now,
    ) !== undefined
  );
}

// ID-6, ID-7: a status or boost stored and then deleted is not created again under its uri by any actor.
const ANY_ACTOR = "*";

export function isDeleted(db: Db, actorUri: string, uri: string, now: number): boolean {
  return isRetracted(db, actorUri, uri, now) || isRetracted(db, ANY_ACTOR, uri, now);
}

// Within MAX_RETRACTIONS_PER_ACTOR: written only with the author's own retraction of the same uri.
export function recordDeletedObject(db: Db, uri: string, now: number): void {
  db.run(
    `INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)
		ON CONFLICT DO UPDATE SET expires_at = excluded.expires_at`,
    ANY_ACTOR,
    uri,
    now + RETRACTION_TTL_MS,
  );
}

function recordable(actorUri: string, targetUri: string): boolean {
  return sameOrigin(targetUri, actorUri);
}

// Copied in SQL: an imported uri may be malformed UTF-8, which decodes lossily (engineering.md, "Imported TEXT").
export type StoredEdge = { table: "follows" | "blocks"; id: string };

type EdgeForm = "none" | "other" | "long" | "text";
export type SeekedEdge = { id: string; form: EdgeForm; uri: string | null };

// SQLite reads a value's type and size from the record header, so a longer uri is not read.
export function edgeUriSql(limit: string): string {
  return `CASE WHEN uri IS NULL THEN 'none' WHEN typeof(uri) <> 'text' THEN 'other'
			WHEN octet_length(uri) > ${limit} THEN 'long' ELSE 'text' END AS form,
		CASE WHEN typeof(uri) = 'text' AND octet_length(uri) <= ${limit} THEN uri END AS uri`;
}

export function edgeSameSql(id: string): string {
  return `CASE WHEN typeof(uri) <> 'text' THEN 0 WHEN octet_length(uri) <> octet_length(${id}) THEN 0
			ELSE CAST(uri AS BLOB) = CAST(${id} AS BLOB) END AS same`;
}

// Only to classify the uri, never to compare, count or copy it (RES-2).
export function edgeIdOf(db: Db, table: StoredEdge["table"], edge: SeekedEdge): string | undefined {
  if (edge.form === "text") {
    return edge.uri ?? undefined;
  }
  if (edge.form !== "long") {
    return undefined;
  }
  return (
    db.first<{ uri: string }>(`SELECT CAST(uri AS TEXT) AS uri FROM ${table} WHERE id = CAST(? AS INTEGER)`, edge.id)
      ?.uri ?? undefined
  );
}

function isEdgeRetracted(db: Db, actorUri: string, edge: StoredEdge, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM inbound_retractions WHERE actor_uri = ?1
				AND target_uri = (SELECT e.uri FROM ${edge.table} e WHERE e.id = CAST(?2 AS INTEGER)) AND expires_at > ?3`,
      actorUri,
      edge.id,
      now,
    ) !== undefined
  );
}

export function retractEdge(db: Db, actorUri: string, edge: StoredEdge, now: number): void {
  db.run(
    `INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
		SELECT ?1, e.uri, ?3 FROM ${edge.table} e WHERE e.id = CAST(?2 AS INTEGER) AND e.uri IS NOT NULL
		ON CONFLICT DO UPDATE SET expires_at = excluded.expires_at`,
    actorUri,
    edge.id,
    now + RETRACTION_TTL_MS,
  );
}

// A change whose generation could not be recorded is not made (ID-7: it could come back).
export function canRetract(
  db: Db,
  actorUri: string,
  targetUris: readonly string[],
  now: number,
  edge?: StoredEdge,
): boolean {
  const missing =
    new Set(targetUris.filter((uri) => recordable(actorUri, uri) && !isRetracted(db, actorUri, uri, now))).size +
    (edge !== undefined && !isEdgeRetracted(db, actorUri, edge, now) ? 1 : 0);
  if (missing === 0) {
    return true;
  }
  // One range of inbound_retractions_actor_expires whatever the statistics (RES-7), read only up to the cap.
  const live =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM inbound_retractions WHERE actor_uri = ?1 AND expires_at > ?2 LIMIT ?3)`,
      actorUri,
      now,
      MAX_RETRACTIONS_PER_ACTOR,
    )?.n ?? 0;
  return live + missing <= MAX_RETRACTIONS_PER_ACTOR;
}

export function retract(db: Db, actorUri: string, targetUri: string, now: number): boolean {
  return retractAll(db, actorUri, [targetUri], now);
}

function retractAll(db: Db, actorUri: string, targetUris: readonly string[], now: number): boolean {
  if (!targetUris.every((uri) => recordable(actorUri, uri)) || !canRetract(db, actorUri, targetUris, now)) {
    return false;
  }
  for (const uri of targetUris) {
    db.run(
      `INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)
			ON CONFLICT DO UPDATE SET expires_at = excluded.expires_at`,
      actorUri,
      uri,
      now + RETRACTION_TTL_MS,
    );
  }
  return true;
}

// Every id the status was named by (ID-7); false, with nothing written, when they cannot all be recorded.
export function retractMatched(
  db: Db,
  actorUri: string,
  objectId: string,
  matchedUri: string | null,
  now: number,
): boolean {
  return retractAll(db, actorUri, matchedUri === null ? [objectId] : [objectId, matchedUri], now);
}

// A Misskey pair id names every generation of a follow, so it is never recorded: a pair activity delivered again
// after a new Follow cannot be told from a new one.
export function retractFollow(db: Db, actorUri: string, followUri: string, now: number): boolean {
  return isMisskeyPairId(followUri) || retract(db, actorUri, followUri, now);
}

// Misskey's Undo of a Follow names the follow by its pair (ApRendererService#renderFollow without a request id:
export function isMisskeyPairId(id: string): boolean {
  try {
    return /^\/follows\/[^/]+\/[^/]+$/.test(new URL(id).pathname);
  } catch {
    return false;
  }
}

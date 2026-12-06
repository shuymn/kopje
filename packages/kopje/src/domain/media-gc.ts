// The writes of media_attachments.gc_at (MEDIA-2): every statement that writes the column builds its assignment here
// (lint rule kopje/gc-at-writes, test/gc-at-audit.ts), so the two sentinels form a state machine decided by equality:
//
//   state  gc_at               write                                    to
//   T      NULL, a time, any   gcAtSet(v)                               v
//          other text          the claim (claimSql)                     S
//                              the backup hold, a held thumbnail child  the hold's time
//   S      SWEPT_AT            gcAtSet(v), v IS DOOMED_AT               D
//                              gcAtSet(v), any other v; the hold        S
//   D      DOOMED_AT           gcAtSet(v), any v; the claim             D
//                              the hold, a held thumbnail child         the hold's time
//
// Imports nothing, so any module may build SQL with it at load.

// The epoch, read as past whatever a request's time, so a request that started before the doom cannot attach after it.
export const DOOMED_AT = "1970-01-01T00:00:00.000Z";

export const SWEPT_AT = "1970-01-01T00:00:00.001Z";

export const MEDIA_KEY_INDEX = "sqlite_autoindex_media_attachments_1";

// An SQL expression (`{ sql }`) holds no bare `?`: the value appears twice in the assignment.
export type GcValue = `?${number}` | "NULL" | "DOOMED" | { readonly sql: string };

function valueSql(value: GcValue): string {
  if (typeof value === "object") {
    if (/\?(?!\d)/.test(value.sql)) {
      throw new Error("a gc_at expression binds only numbered parameters");
    }
    return value.sql;
  }
  if (value === "NULL") {
    return "NULL";
  }
  if (value === "DOOMED") {
    return `'${DOOMED_AT}'`;
  }
  if (!/^\?[1-9]\d*$/.test(value)) {
    throw new Error("not a numbered parameter");
  }
  return value;
}

// Writes `value` on a T row, moves S to D only for DOOMED_AT, and keeps D.
export function gcAtSet(value: GcValue): string {
  const v = valueSql(value);
  if (v === `'${SWEPT_AT}'`) {
    throw new Error("only the claim writes SWEPT_AT");
  }
  return `gc_at = CASE WHEN gc_at IS '${SWEPT_AT}' THEN CASE WHEN (${v}) IS '${DOOMED_AT}' THEN '${DOOMED_AT}' ELSE '${SWEPT_AT}' END WHEN gc_at IS '${DOOMED_AT}' THEN '${DOOMED_AT}' ELSE (${v}) END`;
}

// The claim (media.ts expiredMedia): the rows ?1 (a JSON array of ids), each by its key, in the selection's
// transaction.
export function claimSql(): string {
  return `UPDATE media_attachments INDEXED BY ${MEDIA_KEY_INDEX} SET gc_at = '${SWEPT_AT}'
			WHERE id IN (SELECT value FROM json_each(?1)) AND gc_at IS NOT '${DOOMED_AT}' AND gc_at IS NOT '${SWEPT_AT}'`;
}

export function gcAtDeferSql(param: `?${number}`): string {
  return `gc_at = CASE WHEN thumbnail_of IS NULL OR gc_at IS '${SWEPT_AT}' THEN gc_at ELSE (${valueSql(param)}) END`;
}

export const BACKUP_HOLD_SQL = `UPDATE media_attachments INDEXED BY ${MEDIA_KEY_INDEX} SET ${gcAtDeferSql("?1")}
			WHERE id IN (SELECT value FROM json_each(?2))`;

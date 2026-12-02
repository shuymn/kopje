// The writes of media_attachments.gc_at (MEDIA-2, #1843). Every statement that writes the column builds its
// assignment here, so the two sentinels below form a state machine whose transitions are decided by equality at run
// time, never by order:
//
//   state  gc_at               write                                    to
//   T      NULL, a time, any   gcAtSet(v)                               v
//          other text          the claim (claimSql, the sweep's
//                              selection, rows it returns)              S
//                              the backup hold (gcAtDeferSql, a held
//                              thumbnail child)                         the hold's time
//   S      SWEPT_AT            gcAtSet(v), v IS DOOMED_AT               D
//                              gcAtSet(v), any other v                  S
//                              the hold                                 S
//   D      DOOMED_AT           gcAtSet(v), any v                        D
//                              the claim                                D
//                              the hold, a held thumbnail child         the hold's time
//
// So once the sweep has selected a row, its gc_at stays S or D until the purge deletes it, whatever other writes reach
// it and whatever Store time they read; the one exception is the hold's deferral of a doomed thumbnail child, which no
// reader can attach (media.ts liveMediaSql, thumbnailLinkSql). Out of a sentinel a write can only reach DOOMED_AT, and
// DOOMED_AT is terminal, so no value passed as v, a time, a pre-epoch value or NULL, moves S or D anywhere else.
//
// Both sentinels assume a Store clock past the epoch: every reading takes them as past (gc_at <= now). SWEPT_AT is an
// interpretation, not a proof: an imported or restored row that carries it is read as one the sweep selected. A
// parameter whose value happened to be SWEPT_AT would only claim a T row early (a deletion, never a revival); no Kopje
// writer computes it.
//
// The suites check that every statement they observe through Db that writes gc_at carries one of these forms
// (test/gc-at-audit.ts), and the lint rule kopje/gc-at-writes reports a literal elsewhere under src/ that writes it
// (lint/gc-at-writes.js). Neither sees a statement run on SqlStorage directly, a trigger's body or a writer the suites
// never reach; the migrations' and triggers' writes are pinned by text (test-node/gc-at-writes.test.ts).
//
// Imports nothing, so any module may build SQL with it at load (inbox.ts builds its list as it loads).

// The gc_at of media an explicit deletion or a failed upload dooms: the epoch, which every request reads as past
// whatever its own time, so a request that started before the doom cannot attach the media after it (liveMediaSql).
export const DOOMED_AT = "1970-01-01T00:00:00.000Z";

// The gc_at of a row the sweep selected (expiredMedia's claim), until its purge.
export const SWEPT_AT = "1970-01-01T00:00:00.001Z";

// db/indexes.ts MEDIA_ID_INDEX, written out so this module imports nothing (test-node/gc-at-writes.test.ts ties them).
export const MEDIA_KEY_INDEX = "sqlite_autoindex_media_attachments_1";

// The value a write assigns: a numbered parameter, NULL, DOOMED_AT, or an SQL expression (`{ sql }`, inbox.ts's
// bound read from its job) that holds no bare `?`, since the value appears twice in the assignment.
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

// The assignment `gc_at = …` that writes `value` on a T row, moves S to D only for DOOMED_AT, and keeps D.
export function gcAtSet(value: GcValue): string {
  const v = valueSql(value);
  if (v === `'${SWEPT_AT}'`) {
    throw new Error("only the claim writes SWEPT_AT");
  }
  return `gc_at = CASE WHEN gc_at IS '${SWEPT_AT}' THEN CASE WHEN (${v}) IS '${DOOMED_AT}' THEN '${DOOMED_AT}' ELSE '${SWEPT_AT}' END WHEN gc_at IS '${DOOMED_AT}' THEN '${DOOMED_AT}' ELSE (${v}) END`;
}

// The claim (media.ts expiredMedia): the rows ?1 (a JSON array of ids) the sweep returns, in its selection's
// transaction, each by its key. A DOOMED_AT row stays doomed, and a row already claimed is left as it is.
export function claimSql(): string {
  return `UPDATE media_attachments INDEXED BY ${MEDIA_KEY_INDEX} SET gc_at = '${SWEPT_AT}'
			WHERE id IN (SELECT value FROM json_each(?1)) AND gc_at IS NOT '${DOOMED_AT}' AND gc_at IS NOT '${SWEPT_AT}'`;
}

// The backup hold's assignment: `param`, the hold's time, on a linked child that is not claimed. A claimed row keeps
// SWEPT_AT, and a row that is not a thumbnail child keeps its gc_at, whatever ids the statement names.
export function gcAtDeferSql(param: `?${number}`): string {
  return `gc_at = CASE WHEN thumbnail_of IS NULL OR gc_at IS '${SWEPT_AT}' THEN gc_at ELSE (${valueSql(param)}) END`;
}

// The backup hold's write (media.ts expiredMedia), its only use of gcAtDeferSql: ?1 the hold's time, ?2 the ids of
// the held thumbnail children (each by its key). A held child the sweep claimed earlier keeps SWEPT_AT, so it stays off
// the delete list until the run copies it; a doomed one moves to the hold's time, as before the claim, which takes it
// off the front of the queue (no reader can attach a linked child).
export const BACKUP_HOLD_SQL = `UPDATE media_attachments INDEXED BY ${MEDIA_KEY_INDEX} SET ${gcAtDeferSql("?1")}
			WHERE id IN (SELECT value FROM json_each(?2))`;

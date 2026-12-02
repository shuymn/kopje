import { BACKUP_HOLD_SQL, claimSql, gcAtSet } from "../src/domain/media-gc";

// The gc_at audit (MEDIA-2, src/domain/media-gc.ts): every statement a Workers suite observes the domain code run
// through Db (test/sql-depth-setup.ts records them) that writes media_attachments.gc_at writes it in one of
// media-gc.ts's forms: gcAtSet's assignment, the claim, or the backup hold's statement, which only expiredMedia's
// handler (src/domain/media.ts sweepSelection) runs; the setup records every call site of that statement, uncapped.
// Two writes stay outside them: a new reservation's INSERT (media.ts insertReservation), and the trigger
// media_attachments_thumbnail_delete, whose body SQLite runs and Db never sees (test-node/gc-at-writes.test.ts pins its
// text). The audit does not see statements run on SqlStorage directly (the dump, import and migrations), trigger
// bodies, or a writer no suite reaches; the lint rule kopje/gc-at-writes reports a literal under src/ that writes gc_at
// outside media-gc.ts.

const RESERVATION_INSERT =
  "INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at, meta) SELECT ?2, ?3, ?6, '', ?1, 0, ?4, ?5, ?7 WHERE NOT EXISTS (SELECT 1 FROM media_attachments WHERE file_token = ?1) AND NOT EXISTS (SELECT 1 FROM card_images WHERE token = ?1) AND NOT EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?1)";

export function normalized(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// gcAtSet's assignment of any value: the value's text twice, the same each time.
const MARK = "\u0001value\u0001";
const SET_FORM = new RegExp(
  escaped(normalized(gcAtSet({ sql: MARK })))
    .replace(escaped(MARK), "(.+?)")
    .replace(escaped(MARK), "\\1"),
  "g",
);

// Whether `sql` (normalized) may write gc_at: an assignment to it, bare or quoted, alone or in a tuple, an UPSERT that
// sets it, an INSERT naming it, a REPLACE of a media row (bare, quoted or schema-qualified), or an INSERT of one
// without a column list.
const COLUMN = String.raw`(?:gc_at|"gc_at"|\`gc_at\`|\[gc_at\])`;
// The media table, bare, quoted or schema-qualified.
const TABLE = String.raw`(?:\w+\.)?["\`[]?media_attachments\b["\`\]]?`;
const WRITES = [
  new RegExp(String.raw`${COLUMN}\s*=(?!=)`, "i"),
  new RegExp(String.raw`\bSET\s*\([^)]*${COLUMN}[^)]*\)\s*=`, "i"),
  new RegExp(String.raw`\bINSERT\b[^(]*\([^)]*${COLUMN}`, "i"),
  new RegExp(String.raw`\bREPLACE\s+INTO\s+${TABLE}`, "i"),
  new RegExp(String.raw`\bINTO\s+${TABLE}\s*(?:VALUES|SELECT|DEFAULT)\b`, "i"),
];

function writesGcAt(sql: string): boolean {
  return WRITES.some((pattern) => pattern.test(sql));
}

// The backup hold's one call site: expiredMedia's handler, named sweepSelection, as the innermost frame.
const HOLD_SITE = /^src\/domain\/media\.ts:\d+ sweepSelection(?: <|$)/;

export type AuditedWrite = { sql: string; sites: readonly string[] };

// The violations among `recorded`, the statements the domain code ran, each with the call chains it ran from.
export function gcAtViolations(recorded: readonly AuditedWrite[]): string[] {
  const failures: string[] = [];
  const claim = normalized(claimSql());
  const hold = normalized(BACKUP_HOLD_SQL);
  for (const { sql, sites } of recorded) {
    const text = normalized(sql);
    if (text === RESERVATION_INSERT || text === claim) {
      continue;
    }
    if (text === hold) {
      const others = sites.filter((site) => !HOLD_SITE.test(site));
      if (others.length > 0) {
        failures.push(`gc_at audit: the backup hold's statement ran outside expiredMedia (${others[0]})`);
      }
      continue;
    }
    if (writesGcAt(text.replace(SET_FORM, ""))) {
      failures.push(`gc_at audit: a write of gc_at outside src/domain/media-gc.ts (${sites[0]})\n  sql: ${text}`);
    }
  }
  return failures;
}

import { BACKUP_HOLD_SQL, claimSql, gcAtSet } from "../src/domain/media-gc";
import { normalized } from "./sql-text";

// MEDIA-2: every gc_at write a Workers suite observes through Db is one of media-gc.ts's forms. Outside it: a new
// reservation's INSERT, and the trigger media_attachments_thumbnail_delete (test-node/gc-at-writes.test.ts pins its
// text). It does not see statements run on SqlStorage directly, trigger bodies, or a writer no suite reaches; the lint
// rule kopje/gc-at-writes covers literals under src/.

const RESERVATION_INSERT =
  "INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at, meta) SELECT ?2, ?3, ?6, '', ?1, 0, ?4, ?5, ?7 WHERE NOT EXISTS (SELECT 1 FROM media_attachments WHERE file_token = ?1) AND NOT EXISTS (SELECT 1 FROM card_images WHERE token = ?1) AND NOT EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?1)";

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MARK = "\u0001value\u0001";
const SET_FORM = new RegExp(
  escaped(normalized(gcAtSet({ sql: MARK })))
    .replace(escaped(MARK), "(.+?)")
    .replace(escaped(MARK), "\\1"),
  "g",
);

const COLUMN = String.raw`(?:gc_at|"gc_at"|\`gc_at\`|\[gc_at\])`;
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

// The backup hold's one call site, as the innermost frame.
const HOLD_SITE = /^src\/domain\/media\.ts:\d+ sweepSelection(?: <|$)/;

export type AuditedWrite = { sql: string; sites: readonly string[] };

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

import { describe, expect, it } from "vitest";

import { BACKUP_HOLD_SQL, claimSql, gcAtSet } from "../src/domain/media-gc";
import { gcAtViolations } from "./gc-at-audit";

// The gc_at audit (test/gc-at-audit.ts) over probes of each form; every Workers suite runs it over what it observed.
const DOMAIN = ["src/domain/scheduled-statuses.ts:371 removeScheduled"];
const HOLD = ["src/domain/media.ts:871 sweepSelection < src/store.ts:100 <anonymous>"];

const reported = (sql: string, sites = DOMAIN) => gcAtViolations([{ sql, sites }]).length;

describe("the gc_at audit", () => {
  it("passes the forms media-gc.ts builds and the reservation's INSERT", () => {
    for (const sql of [
      `UPDATE media_attachments SET scheduled_status_id = NULL, position = 0, ${gcAtSet("?2")}
				WHERE scheduled_status_id = ?1 AND status_id IS NULL`,
      `UPDATE media_attachments SET ${gcAtSet("NULL")} WHERE id = ?1`,
      `UPDATE media_attachments SET ${gcAtSet("DOOMED")} WHERE id = ?1`,
      `UPDATE media_attachments SET ${gcAtSet({ sql: "COALESCE((SELECT j.bound FROM inbound_jobs j WHERE j.key = ?1), 'x')" })} WHERE id = ?1`,
      claimSql(),
      `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at, meta)
		SELECT ?2, ?3, ?6, '', ?1, 0, ?4, ?5, ?7 WHERE NOT EXISTS (SELECT 1 FROM media_attachments WHERE file_token = ?1)
	AND NOT EXISTS (SELECT 1 FROM card_images WHERE token = ?1)
	AND NOT EXISTS (SELECT 1 FROM media_orphans WHERE file_token = ?1)`,
      "SELECT 1 FROM media_attachments WHERE gc_at IS ? AND gc_at <= ? AND gc_at <> ?",
    ]) {
      expect([sql, reported(sql)]).toEqual([sql, 0]);
    }
    expect(reported(BACKUP_HOLD_SQL, HOLD)).toBe(0);
  });

  it("reports every other write of gc_at", () => {
    for (const sql of [
      "UPDATE media_attachments SET scheduled_status_id = NULL, position = 0, gc_at = ?2 WHERE scheduled_status_id = ?1",
      "UPDATE media_attachments SET gc_at=? WHERE id = ?",
      'UPDATE media_attachments SET "gc_at" = ? WHERE id = ?',
      "UPDATE media_attachments SET (position, gc_at) = (0, ?) WHERE id = ?",
      `UPDATE media_attachments SET ${gcAtSet("?1")}, url = '', gc_at = NULL WHERE id = ?2`,
      "INSERT INTO media_attachments (id, gc_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET gc_at = excluded.gc_at",
      "INSERT INTO media_attachments (id, account_id, gc_at) VALUES (?, ?, ?)",
      "REPLACE INTO media_attachments (id, url) VALUES (?, ?)",
      "INSERT OR REPLACE INTO media_attachments (id, url) VALUES (?, ?)",
      'REPLACE INTO "media_attachments" (id, url) VALUES (?, ?)',
      "REPLACE INTO main.media_attachments (id, url) VALUES (?, ?)",
      "INSERT INTO media_attachments VALUES (?, ?, ?)",
      "INSERT INTO main.[media_attachments] SELECT * FROM t",
      gcAtSet("?1").replace("ELSE (?1) END", "ELSE (?2) END"),
    ]) {
      expect([sql, reported(sql)]).toEqual([sql, 1]);
    }
  });

  it("reports the backup hold's statement run from anywhere but expiredMedia", () => {
    expect(reported(BACKUP_HOLD_SQL, ["src/domain/statuses.ts:10 deleteStatus"])).toBe(1);
    expect(reported(BACKUP_HOLD_SQL, [...HOLD, "src/domain/inbox.ts:20 <anonymous>"])).toBe(1);
    expect(reported(BACKUP_HOLD_SQL, ["src/domain/media.ts:817 deleteOwnMedia"])).toBe(1);
    expect(reported(BACKUP_HOLD_SQL, ["src/domain/media.ts:871 <anonymous>"])).toBe(1);
    expect(reported(BACKUP_HOLD_SQL, ["src/domain/media.ts:900 helper < src/domain/media.ts:871 sweepSelection"])).toBe(
      1,
    );
  });
});

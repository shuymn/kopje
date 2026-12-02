import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { RuleTester } from "oxlint/plugins-dev";
import { describe, expect, it } from "vitest";

import { gcAtWrites, writesGcAt } from "../lint/gc-at-writes.js";
import { MEDIA_ID_INDEX } from "../src/db/indexes.js";
import {
  BACKUP_HOLD_SQL,
  claimSql,
  DOOMED_AT,
  gcAtDeferSql,
  gcAtSet,
  MEDIA_KEY_INDEX,
  SWEPT_AT,
} from "../src/domain/media-gc.js";
import { lintProbe } from "./lint-probe.js";

// media_attachments.gc_at's writes (src/domain/media-gc.ts, MEDIA-2): the lint rule kopje/gc-at-writes, the writes
// the migrations and triggers make, and the state machine's transitions run in SQLite.
RuleTester.describe = describe;
RuleTester.it = it;

// The trigger as src/domain/media-thumbnails.ts writes it, its doom a template expression; test/migrations.test.ts holds
// the migrated trigger to that module's text, and the migration's line is pinned below.
const TRIGGER_SOURCE = `const t = \`CREATE TRIGGER media_attachments_thumbnail_delete AFTER DELETE ON media_attachments
BEGIN
  UPDATE media_attachments SET gc_at = \${DOOMED}, url = '' WHERE thumbnail_of = OLD.id AND gc_at IS NULL;
END;\`;`;

const at = (filename: string, code: string) => ({ code, filename: `/r/packages/kopje/${filename}` });
const refused = (code: string, filename = "src/domain/probe.ts") => ({ ...at(filename, code), errors: 1 });

new RuleTester().run("gc-at-writes", gcAtWrites, {
  valid: [
    at("src/domain/probe.ts", 'const s = `UPDATE media_attachments SET ${gcAtSet("?2")} WHERE id = ?1`;'),
    at("src/domain/probe.ts", 'const s = "SELECT 1 FROM media_attachments WHERE gc_at IS ?";'),
    at("src/domain/probe.ts", 'const s = "SELECT 1 FROM media_attachments WHERE gc_at <= ?";'),
    at("src/domain/probe.ts", 'const s = "SELECT 1 FROM media_attachments WHERE gc_at <> ? AND gc_at >= ?";'),
    at("src/domain/probe.ts", 'const s = "SELECT gc_at == ? AS same FROM media_attachments";'),
    at("src/domain/probe.ts", 'const s = "INSERT INTO media_attachments (id, gc_at) VALUES (?, ?)";'),
    at("src/domain/probe.ts", 'const s = "INSERT INTO media_attachments (id, url) SELECT id, url FROM t";'),
    at("src/domain/media-gc.ts", "const s = \"UPDATE media_attachments SET gc_at = '1970-01-01T00:00:00.001Z'\";"),
    at("test/probe.ts", 'const s = "UPDATE media_attachments SET gc_at = ?";'),
    at("src/domain/media-thumbnails.ts", TRIGGER_SOURCE),
  ],
  invalid: [
    refused('const s = "UPDATE media_attachments SET gc_at = ? WHERE id = ?";'),
    refused("const s = `UPDATE media_attachments SET scheduled_status_id = NULL, gc_at = ${bound} WHERE id = ?1`;"),
    refused("const s = `UPDATE media_attachments SET gc_at=?2`;"),
    refused("const s = 'UPDATE media_attachments SET \"gc_at\" = ?';"),
    refused('const s = "UPDATE media_attachments SET `gc_at` = ?";'),
    refused('const s = "UPDATE media_attachments SET [gc_at] = ?";'),
    refused('const s = "UPDATE media_attachments SET (position, gc_at) = (0, ?)";'),
    refused("const s = `UPDATE media_attachments SET (position, ${col}, gc_at) = (SELECT 0, 1, ?)`;"),
    refused(
      'const s = "INSERT INTO media_attachments (id) VALUES (?) ON CONFLICT (id) DO UPDATE SET gc_at = excluded.gc_at";',
    ),
    refused('const s = "INSERT INTO t (id) VALUES (?) ON CONFLICT DO UPDATE SET position = 0, \\"gc_at\\" = NULL";'),
    refused('const s = "INSERT OR REPLACE INTO media_attachments (id, url) VALUES (?, ?)";'),
    refused('const s = "REPLACE INTO media_attachments (id, url) VALUES (?, ?)";'),
    refused("const s = 'REPLACE INTO \"media_attachments\" (id, url) VALUES (?, ?)';"),
    refused('const s = "REPLACE INTO main.media_attachments (id, url) VALUES (?, ?)";'),
    refused('const s = "INSERT INTO media_attachments VALUES (?, ?, ?)";'),
    refused('const s = "INSERT INTO main.[media_attachments] SELECT * FROM t";'),
    refused('const s = "update media_attachments set GC_AT = ?";'),
    // The trigger's text is the exception in its own module only, and only as it stands.
    refused(TRIGGER_SOURCE),
    refused(TRIGGER_SOURCE.replace(" AND gc_at IS NULL", ""), "src/domain/media-thumbnails.ts"),
  ],
});

describe("gc-at-writes in the lint config", () => {
  it("reports a write under packages/kopje/src outside media-gc.ts, and nowhere else", () => {
    const code = 'export const s = "UPDATE media_attachments SET gc_at = ? WHERE id = ?";\n';
    const flagged = lintProbe({
      "packages/kopje/src/domain/probe.ts": code,
      "packages/kopje/src/web/probe.tsx": code,
      "packages/kopje/src/domain/media-gc.ts": code,
      "packages/kopje/test/probe.ts": code,
      "packages/kopje/cli/probe.js": code,
    })
      .filter((d) => d.code === "kopje(gc-at-writes)")
      .map((d) => d.filename)
      .toSorted();
    expect(flagged).toEqual(["packages/kopje/src/domain/probe.ts", "packages/kopje/src/web/probe.tsx"]);
  });
});

// Every statement of a migration that writes gc_at, by its file and its whitespace-normalized line. 0015 and 0109 are
// one-off upgrade statements that ran in every Store before any claim was written (a claim is written only by a build
// past them); 0123's is the trigger media_attachments_thumbnail_delete, the one write SQLite runs on its own: it dooms
// only a current child (gc_at IS NULL), so it never meets a sentinel.
const MIGRATION_WRITES = [
  "0015_media_shown.sql: UPDATE media_attachments SET status_id = link.status_id, shown = 0, position = 0, gc_at = NULL",
  "0109_scheduled_media_cap.sql: gc_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 day')",
  "0123_media_thumbnails.sql: UPDATE media_attachments SET gc_at = '1970-01-01T00:00:00.000Z', url = '' WHERE thumbnail_of = OLD.id AND gc_at IS NULL;",
];

const normalized = (text: string) => text.replace(/\s+/g, " ").trim();

describe("the writes of gc_at outside media-gc.ts", () => {
  it("are the migrations' listed statements", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const found = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .toSorted()
      .flatMap((name) =>
        readFileSync(new URL(name, dir), "utf8")
          .split("\n")
          .map((line) => normalized(line.replace(/--.*$/, "")))
          .filter((line) => writesGcAt(line))
          .map((line) => `${name}: ${line}`),
      );
    expect(found).toEqual(MIGRATION_WRITES);
  });

  it("include the thumbnail trigger as the source writes it", () => {
    const source = readFileSync(new URL("../src/domain/media-thumbnails.ts", import.meta.url), "utf8");
    expect(source).toContain(TRIGGER_SOURCE.slice("const t = `".length, -"`;".length));
  });
});

describe("media-gc.ts", () => {
  it("names the media key index as db/indexes.ts does, and the sentinels as the epoch's first two milliseconds", () => {
    expect(MEDIA_KEY_INDEX).toBe(MEDIA_ID_INDEX);
    expect([DOOMED_AT, SWEPT_AT]).toEqual([new Date(0).toISOString(), new Date(1).toISOString()]);
  });

  it("refuses a value it cannot write twice safely, and SWEPT_AT", () => {
    expect(() => gcAtSet({ sql: "?" })).toThrow("numbered");
    expect(() => gcAtSet({ sql: "COALESCE(?, ?1)" })).toThrow("numbered");
    expect(() => gcAtSet({ sql: `'${SWEPT_AT}'` })).toThrow("claim");
    expect(() => gcAtSet("?0")).toThrow("parameter");
    expect(() => gcAtDeferSql("?x" as `?${number}`)).toThrow("parameter");
    expect(gcAtSet({ sql: "COALESCE(?1, 'x')" })).toContain("COALESCE(?1, 'x')");
  });
});

// The state machine run in SQLite: each start state (T as NULL, a time and a pre-epoch value; S; D) under each write.
describe("the gc_at state machine", () => {
  const FUTURE = "2026-12-03T00:00:00.000Z";
  const PAST = "2026-12-01T00:00:00.000Z";
  const PRE_EPOCH = "1969-12-31T23:59:59.999Z";
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE media_attachments (id TEXT PRIMARY KEY, thumbnail_of TEXT, gc_at TEXT)`);
  const put = (gcAt: string | null, child = false) => {
    db.exec("DELETE FROM media_attachments");
    db.prepare("INSERT INTO media_attachments (id, thumbnail_of, gc_at) VALUES ('a', ?, ?)").run(
      child ? "p" : null,
      gcAt,
    );
  };
  const read = () =>
    (db.prepare("SELECT gc_at FROM media_attachments WHERE id = 'a'").get() as { gc_at: string | null }).gc_at;
  const set = (value: string | null) => {
    db.prepare(`UPDATE media_attachments SET ${gcAtSet("?1")} WHERE id = ?2`).run(value, "a");
    return read();
  };
  const STARTS = [null, PAST, PRE_EPOCH, SWEPT_AT, DOOMED_AT] as const;
  const VALUES = [null, FUTURE, PAST, PRE_EPOCH, DOOMED_AT] as const;

  it.each(STARTS)("gcAtSet from %s", (start) => {
    const after = VALUES.map((value) => {
      put(start);
      return set(value);
    });
    const expected =
      start === SWEPT_AT
        ? [SWEPT_AT, SWEPT_AT, SWEPT_AT, SWEPT_AT, DOOMED_AT]
        : start === DOOMED_AT
          ? VALUES.map(() => DOOMED_AT)
          : [...VALUES];
    expect(after).toEqual(expected);
  });

  it("the literal forms: NULL and DOOMED", () => {
    for (const [start, expected] of [
      [PAST, [null, DOOMED_AT]],
      [SWEPT_AT, [SWEPT_AT, DOOMED_AT]],
      [DOOMED_AT, [DOOMED_AT, DOOMED_AT]],
    ] as const) {
      const after = (["NULL", "DOOMED"] as const).map((value) => {
        put(start);
        db.exec(`UPDATE media_attachments SET ${gcAtSet(value)} WHERE id = 'a'`);
        return read();
      });
      expect([start, after]).toEqual([start, expected]);
    }
  });

  // Two writes in a row, each through gcAtSet: a pre-epoch value cannot lift a claim for a later time to take, nor a
  // doom be lifted by any later value (the `min` form would let S -> 1969... -> FUTURE escape).
  it("keeps a claim and a doom across two writes", () => {
    put(SWEPT_AT);
    expect([set(PRE_EPOCH), set(FUTURE)]).toEqual([SWEPT_AT, SWEPT_AT]);
    put(SWEPT_AT);
    expect([set(DOOMED_AT), set(FUTURE), set(null)]).toEqual([DOOMED_AT, DOOMED_AT, DOOMED_AT]);
  });

  it("the claim takes every row but a doomed one, a pre-epoch one included, and is a no-op on a claimed one", () => {
    const after = STARTS.map((start) => {
      put(start);
      const changed = db.prepare(claimSql().replace(/INDEXED BY \S+ /, "")).run(JSON.stringify(["a"])).changes;
      return [read(), changed];
    });
    expect(after).toEqual([
      [SWEPT_AT, 1],
      [SWEPT_AT, 1],
      [SWEPT_AT, 1],
      [SWEPT_AT, 0],
      [DOOMED_AT, 0],
    ]);
  });

  it("the hold moves a thumbnail child that is not claimed, and nothing else", () => {
    const hold = BACKUP_HOLD_SQL.replace(/INDEXED BY \S+ /, "");
    const after = STARTS.flatMap((start) =>
      [true, false].map((child) => {
        put(start, child);
        db.prepare(hold).run(FUTURE, JSON.stringify(["a"]));
        return [start, child, read()];
      }),
    );
    expect(after).toEqual(
      STARTS.flatMap((start) => [
        [start, true, start === SWEPT_AT ? SWEPT_AT : FUTURE],
        [start, false, start],
      ]),
    );
  });
});

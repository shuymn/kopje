import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { PIN_LIMIT } from "../src/domain/activities";
import { accountFeaturedTags } from "../src/domain/featured-tags";
import { dismissNotification, notify } from "../src/domain/notifications";
import { MAX_PENDING_APPS } from "../src/domain/oauth";
import { readOperation, sessionOperation, writeOperation } from "../src/domain/operation";
import { MAX_STATUS_MEDIA } from "../src/domain/status-bounds";
import { followedTags } from "../src/domain/tags";
import { MAX_PROFILE_UPDATES } from "../src/platform/dump-catalog";
import type { DumpTrailer, TableSpec } from "../src/platform/dump-format";
import { Sha256 } from "../src/platform/sha256";
import {
  type AdminOptions,
  IMPORT_CHUNK_WORK_BYTES,
  MAX_IMPORT_CHUNK_STATEMENTS,
  StoreAdmin,
} from "../src/platform/store-admin";
import type { StoreStub } from "../src/platform/store-client";
import { checksumStep, type DumpCursor } from "../src/platform/store-dump";
import { toStoreUnavailable } from "../src/platform/store-errors";
import { readFlags, writeFlag } from "../src/platform/store-flags";
import { applyStagedLinks, MAX_LINK_STATEMENT_BYTES, QUOTE_COUNTS_DONE } from "../src/platform/store-import";
import {
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MAX_PUSH_BACKLOG,
  MAX_TAGGING_STATUSES,
  MAX_UNTRUSTED_COUNT,
  MEDIA_DESCRIPTION_BYTES,
  mediaDescriptionSql,
} from "../src/platform/stored-bounds";
import { sql } from "./api-helpers";
import { ACCOUNT_EMOJIS_FULL, STATUS_EMOJIS_FULL } from "./emoji-fixtures";
import { BUILD, freshStore, MIGRATION_NAMES, migratedStore, rejectionOf, testKernel, upgradeAll } from "./helpers";
import {
  ACCESS,
  ADMIN_AUD,
  ADMIN_EMAIL,
  beginImport,
  collectDump,
  copyConfig,
  ensureAdmin,
  dumpViaRpc,
  finishImport,
  importChunks,
  importViaRpc,
  resetImport,
  seedStore,
  SERVICE_CLIENT_ID,
  setAccess,
  splitDump,
  tableSnapshot,
  TEAM_DOMAIN,
} from "./ops-helpers";
import { withoutTriggers } from "./pin-cap-helpers";
import {
  blurhashOf,
  COLUMNS_0048,
  columnsSql,
  movedCountSql,
  seedBounded,
  storedSql,
  TABLES,
} from "./stored-bounds-fixtures";

// Found by purpose rather than number.
const FOCUS_GIVEN = MIGRATION_NAMES.find((name) => name.endsWith("_media_focus_given"))!;

const TOKEN = { kind: "import-token" } as const;

const readSettings = readOperation<void, number>((db) => db.all("SELECT * FROM instance_settings").length);
const writeSetting = writeOperation<string, void>((db, name) => {
  db.run("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, 'x')", name);
});
const sessionWrite = sessionOperation<string, void>((db, name) => {
  db.run("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, 's')", name);
});

function admin(state: DurableObjectState, options: Partial<AdminOptions> = {}): StoreAdmin {
  return new StoreAdmin(state, testKernel(state), {
    source: { build: BUILD, version: "test" },
    log: () => {},
    ...options,
  });
}

function withoutState(snapshot: Record<string, string[]>): Record<string, string[]> {
  const { kopje_state: _state, ...rest } = snapshot;
  return rest;
}

async function seeded(statuses = 30): Promise<StoreStub> {
  const store = await migratedStore();
  await seedStore(store, statuses);
  return store;
}

describe("dump", () => {
  it("round-trips into a fresh Store with equal checksums and identical rows", async () => {
    const source = await seeded();
    const { text, chunks } = await dumpViaRpc(source, 4096);
    expect(chunks).toBeGreaterThan(3);
    const { trailer } = splitDump(text) as { trailer: DumpTrailer };

    // Configuration is set with config, never imported.
    const target = await migratedStore();
    await copyConfig(source, target);
    const { report, chunks: sent } = await importViaRpc(target, text, 8 * 1024);
    expect(sent).toBeGreaterThan(1);
    expect(report).toMatchObject({ ok: true, foreignKeyViolations: 0, problems: [] });
    expect(report?.tables.map((t) => [t.name, t.rows, t.checksum])).toEqual(
      trailer.tables.map((t) => [t.name, t.rows, t.checksum]),
    );

    expect(withoutState(await tableSnapshot(target))).toEqual(withoutState(await tableSnapshot(source)));
    const mutes = "SELECT hide_notifications, expires_at FROM mutes";
    const read = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) => state.storage.sql.exec(mutes).toArray());
    expect(await read(target)).toEqual([{ hide_notifications: 0, expires_at: "2026-10-13T00:00:00.000Z" }]);
    const state = (await tableSnapshot(target)).kopje_state;
    expect(state).toContain("last_local_id=110000000000000099");
    expect(state).not.toContain("upgrade_bookmark=source-only");
    expect(await target.setupState(BUILD)).toEqual({ complete: true });
  });

  it("leaves a replies walk's cursors and debts out, and an import with both empty (0106_reply_walk_debts)", async () => {
    const source = await seeded();
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const [a, b] = sql
        .exec<{ id: string }>("SELECT id FROM statuses ORDER BY id LIMIT 2")
        .toArray()
        .map((row) => row.id);
      sql.exec("INSERT INTO reply_walk_cursors (status_id, after_id) VALUES (?, ?)", a!, b!);
      sql.exec(
        `INSERT INTO reply_walk_debts (root_id, status_id, kind, owed_walk, owed_seq, owed_pos, depth)
				VALUES (?, ?, 0, 1, 1, 1, 1)`,
        a!,
        b!,
      );
    });
    const { text } = await dumpViaRpc(source, 4096);
    const { trailer } = splitDump(text) as { trailer: DumpTrailer };
    expect(trailer.tables.map((t) => t.name).filter((name) => name.startsWith("reply_walk"))).toEqual([]);
    const target = await migratedStore();
    await copyConfig(source, target);
    const { report } = await importViaRpc(target, text, 8 * 1024);
    expect(report).toMatchObject({ ok: true, foreignKeyViolations: 0, problems: [] });
    const counts = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) =>
        state.storage.sql
          .exec(
            "SELECT (SELECT count(*) FROM reply_walk_cursors) AS cursors, (SELECT count(*) FROM reply_walk_debts) AS debts",
          )
          .one(),
      );
    expect(await counts(source)).toEqual({ cursors: 1, debts: 1 });
    expect(await counts(target)).toEqual({ cursors: 0, debts: 0 });
  });

  it("round-trips a remote report and the report id counter (0054_remote_reports)", async () => {
    const source = await seeded();
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('190000000000000001', 'https://r.example/actor', 'actor', 'r.example')",
      );
      const target = sql.exec<{ id: string }>("SELECT account_id AS id FROM local_accounts LIMIT 1").one().id;
      sql.exec(
        `INSERT INTO reports (id, account_id, target_account_id, comment, uri, created_at)
				VALUES (7, '190000000000000001', ?1, 'remote', 'https://r.example/flags/1', 'x'),
					(9, '190000000000000001', ?1, '', 'https://r.example/flags/2', 'x')`,
        target,
      );
      sql.exec("DELETE FROM reports WHERE id = 9");
    });
    const { text } = await dumpViaRpc(source, 4096);
    expect(text).toMatch(/^INSERT INTO "sqlite_sequence" \("name","seq"\) VALUES \('reports',9\);$/m);
    const target = await migratedStore();
    await copyConfig(source, target);
    const { report } = await importViaRpc(target, text, 8 * 1024);
    expect(report).toMatchObject({ ok: true, foreignKeyViolations: 0, problems: [] });
    expect(withoutState(await tableSnapshot(target))).toEqual(withoutState(await tableSnapshot(source)));
    const next = await runInDurableObject(target, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO reports (account_id, target_account_id, uri, created_at)
				SELECT account_id, target_account_id, 'https://r.example/flags/3', 'x' FROM reports WHERE id = 7`,
      );
      return sql.exec<{ id: number }>("SELECT id FROM reports WHERE uri = 'https://r.example/flags/3'").one().id;
    });
    expect(next).toBe(10);
  });

  // 0026_streaming's trigger makes SQLite start the journal's AUTOINCREMENT counter on the first notification insert.
  it("round-trips a Store upgraded to 0026_streaming with notifications written before it", async () => {
    const source = freshStore();
    const before = MIGRATIONS.slice(0, MIGRATION_NAMES.indexOf("0026_streaming"));
    await runInDurableObject(source, (_instance, state) => upgradeAll(testKernel(state, before)));
    await seedStore(source, 3);
    await runInDurableObject(source, (_instance, state) => upgradeAll(testKernel(state)));
    const { text } = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    const { report } = await importViaRpc(target, text);
    expect(report).toMatchObject({ ok: true, problems: [] });
    expect(withoutState(await tableSnapshot(target))).toEqual(withoutState(await tableSnapshot(source)));
  });

  // Source and target at the same migrations (the import requires them equal), through StoreAdmin over kernels of those
  // migrations, so nothing upgrades the Store on its own.
  async function restoredBefore(
    migration: string,
    seed: (sql: SqlStorage) => void,
    check: (sql: SqlStorage, upgrade: () => ReturnType<typeof upgradeAll>) => Promise<void>,
  ): Promise<StoreStub> {
    const before = MIGRATIONS.slice(0, MIGRATION_NAMES.indexOf(migration));
    const options = { source: { build: BUILD, version: "test" }, log: () => {} };
    const source = freshStore();
    const text = await runInDurableObject(source, async (_instance, state) => {
      await state.storage.deleteAlarm();
      expect(await upgradeAll(testKernel(state, before))).toMatchObject({ ok: true });
      seed(state.storage.sql);
      const dumping = new StoreAdmin(state, testKernel(state, before), options);
      return (
        await collectDump({
          start: () => dumping.dumpStart(),
          next: (cursor) => dumping.dumpNext(cursor),
          finish: (cursor) => dumping.dumpFinish(cursor),
        })
      ).text;
    });
    const chunks = await importChunks(text, 64 * 1024);
    const target = freshStore();
    await runInDurableObject(target, async (_instance, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAlarm();
      expect(await upgradeAll(testKernel(state, before))).toMatchObject({ ok: true });
      for (const [name, value] of Object.entries({
        access_team_domain: TEAM_DOMAIN,
        access_admin_aud: ADMIN_AUD,
        admin_email: ADMIN_EMAIL,
        access_service_token_client_id: SERVICE_CLIENT_ID,
      })) {
        sql.exec("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, value);
      }
      const importing = new StoreAdmin(state, testKernel(state, before), options);
      const { header, trailer } = splitDump(text);
      const begun = await importing.importBegin(BUILD, ACCESS, header);
      if (!begun.ok) {
        throw new Error(begun.message);
      }
      const id = begun.progress.id;
      for (const [i, chunk] of chunks.entries()) {
        expect(await importing.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
      }
      expect(await importing.importFinish(BUILD, ACCESS, id, trailer)).toMatchObject({ ok: true });
      for (;;) {
        const verified = await importing.importVerify(BUILD, ACCESS, id);
        if (!verified.ok) {
          throw new Error(verified.message);
        }
        if (verified.done) {
          expect(verified.report).toMatchObject({ ok: true, problems: [] });
          break;
        }
      }
      await check(sql, () => upgradeAll(testKernel(state, MIGRATIONS.slice(0, before.length + 1))));
    });
    return target;
  }

  // No import bound may refuse what an honest upgrade made.
  it("restores the export of a Store upgraded through 0086 with more pending apps than registration keeps", async () => {
    const apps = MAX_PENDING_APPS + 1;
    const restored = await restoredBefore(
      "0086_authorized_apps",
      (sql) => {
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) SELECT 'app-' || i, 's', 'a', 'urn:x', 'read' FROM n`,
          apps,
        );
        sql.exec(
          `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes)
					SELECT 'token-' || id, 'access', id, NULL, 'read' FROM oauth_clients WHERE id GLOB 'app-*'`,
        );
      },
      async () => {},
    );
    const pending = await runInDurableObject(restored, async (_instance, state) => {
      expect(await upgradeAll(testKernel(state))).toMatchObject({ ok: true });
      return state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM oauth_clients WHERE authorized = 0 AND id GLOB 'app-*'")
        .one().n;
    });
    expect(pending).toBe(apps);
    const { text } = await dumpViaRpc(restored, 64 * 1024);
    const target = await migratedStore();
    await copyConfig(restored, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
  }, 120_000);

  // Domains with trailing dots, as an earlier converter wrote them (docs/cutover.md), are other addresses: nothing
  // rewrites a stored domain.
  it("restores a dump taken before 0096_remote_handles with shared addresses, and refuses a duplicate after it", async () => {
    const remote = (n: number, username: string, host = "d.example", domain = host) =>
      `INSERT INTO accounts (id, uri, username, domain) VALUES ('10000000000000000${n}', 'https://${host}/actors/${n}',
				'${username}', '${domain}')`;
    const rows = "SELECT username, hex(domain) AS domain FROM accounts ORDER BY rowid";
    const hex = (text: string) =>
      [...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");
    const upgraded = [
      { username: "alice", domain: hex("d.example") },
      { username: "! 100000000000000002", domain: hex("d.example") },
      { username: "alice", domain: hex("d.example.") },
      { username: "alice", domain: hex("d.example..") },
    ];
    const restored = await restoredBefore(
      "0096_remote_handles",
      (sql) => {
        sql.exec(remote(1, "alice"));
        sql.exec(remote(2, "Alice"));
        sql.exec(remote(3, "alice", "d.example..", "d.example."));
        sql.exec(remote(4, "alice", "d.example...", "d.example.."));
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0096_remote_handles"] });
        expect(sql.exec(rows).toArray()).toEqual(upgraded);
      },
    );
    await runInDurableObject(restored, async (_instance, state) => {
      expect(await upgradeAll(testKernel(state))).toMatchObject({ ok: true });
    });
    const { text } = await dumpViaRpc(restored, 64 * 1024);
    const target = await migratedStore();
    await copyConfig(restored, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
    expect(await runInDurableObject(target, (_instance, state) => state.storage.sql.exec(rows).toArray())).toEqual(
      upgraded,
    );
    const literal = "'! 100000000000000002'";
    expect(text).toContain(literal);
    const duplicate = await migratedStore();
    await copyConfig(restored, duplicate);
    expect(String(await rejectionOf(importViaRpc(duplicate, text.replace(literal, "'ALICE'"))))).toMatch(
      /UNIQUE constraint failed: index 'accounts_domain_username'/,
    );
  }, 120_000);

  // RES-2.
  it("restores a dump taken before 0048_stored_bounds, which then upgrades through it", async () => {
    await restoredBefore("0048_stored_bounds", seedBounded, async (sql, upgrade) => {
      const expected = TABLES.map((table) => sql.exec(storedSql(table, COLUMNS_0048)).toArray());
      const moved = () => TABLES.map((table) => sql.exec<{ n: number }>(movedCountSql(table, COLUMNS_0048)).one().n);
      expect(moved().every((n) => n > 0)).toBe(true);
      expect(await upgrade()).toMatchObject({ ok: true, applied: ["0048_stored_bounds"] });
      expect(TABLES.map((table) => sql.exec(columnsSql(table)).toArray())).toEqual(expected);
      expect(moved()).toEqual([0, 0, 0, 0]);
    });
  }, 120_000);

  // RES-2.
  it("restores a dump taken before 0049_instance_bounds, which then upgrades through it", async () => {
    const settings = {
      title: "T".repeat(1500),
      description: `${" ".repeat(200)}tail`,
      contact_email: `${"e".repeat(300)}@example.com`,
      privacy_policy: `<p>${"p".repeat(50_000)}</p>`,
      extended_description: "<p>kept</p>",
      terms_of_service: " \v ",
      show_domain_blocks: "everyone",
    };
    const seed = (sql: SqlStorage) => {
      for (const [name, value] of Object.entries(settings)) {
        sql.exec("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, value);
      }
    };
    await restoredBefore("0049_instance_bounds", seed, async (sql, upgrade) => {
      const names = Object.keys(settings);
      const read = () =>
        sql
          .exec<{ name: string; value: string }>(
            `SELECT name, value FROM instance_settings WHERE name IN (${names.map(() => "?").join(", ")}) ORDER BY name`,
            ...names,
          )
          .toArray();
      expect(read()).toHaveLength(names.length);
      expect(await upgrade()).toMatchObject({ ok: true, applied: ["0049_instance_bounds"] });
      // The description's first 200 code points are blank, so it goes too.
      expect(read()).toEqual([
        { name: "extended_description", value: "<p>kept</p>" },
        { name: "title", value: "T".repeat(1024) },
      ]);
    });
  }, 120_000);

  // RES-2.
  it("restores a dump taken before 0057_trends, which then upgrades through it", async () => {
    await restoredBefore(
      "0057_trends",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
      },
      async (sql, upgrade) => {
        expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'trend_tags'").toArray()).toEqual([]);
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0057_trends"] });
        expect(sql.exec("SELECT username FROM accounts").toArray()).toEqual([{ username: "a" }]);
        expect(sql.exec("SELECT count(*) AS n FROM trend_tags").one().n).toBe(0);
      },
    );
  }, 120_000);

  it("restores a dump taken before 0056_announcements, which then upgrades through it", async () => {
    await restoredBefore(
      "0056_announcements",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
      },
      async (sql, upgrade) => {
        expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'announcements'").toArray()).toEqual([]);
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0056_announcements"] });
        expect(sql.exec("SELECT username FROM accounts").toArray()).toEqual([{ username: "a" }]);
        expect(sql.exec("SELECT count(*) AS n FROM announcements").one().n).toBe(0);
      },
    );
  }, 120_000);

  it("restores a dump taken before 0053_custom_emoji_snapshots, and round-trips snapshots at their caps", async () => {
    const seedAccounts = (sql: SqlStorage) =>
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL),
					('100000000000000002', 'https://remote.test/users/bob', 'bob', 'remote.test')`,
      );
    await restoredBefore("0053_custom_emoji_snapshots", seedAccounts, async (sql, upgrade) => {
      expect(await upgrade()).toMatchObject({ ok: true, applied: ["0053_custom_emoji_snapshots"] });
      expect(sql.exec("SELECT DISTINCT emojis FROM accounts").toArray()).toEqual([{ emojis: null }]);
    });
    const source = await seeded(3);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE accounts SET emojis = ? WHERE domain IS NOT NULL", ACCOUNT_EMOJIS_FULL);
      sql.exec("UPDATE statuses SET emojis = ? WHERE reblog_of_id IS NULL", STATUS_EMOJIS_FULL);
    });
    const { text } = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    const { report } = await importViaRpc(target, text);
    expect(report).toMatchObject({ ok: true, problems: [] });
    expect(withoutState(await tableSnapshot(target))).toEqual(withoutState(await tableSnapshot(source)));
    const read = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) =>
        state.storage.sql.exec("SELECT emojis FROM accounts UNION ALL SELECT emojis FROM statuses").toArray(),
      );
    expect((await read(target)).filter((row) => row.emojis !== null).length).toBeGreaterThan(1);
    expect(await read(target)).toEqual(await read(source));
  }, 120_000);

  // RES-2: SQLite's JSON functions read a raw NUL after a complete JSON value as valid.
  it("refuses a snapshot with a raw NUL after a complete value on import", async () => {
    const source = await seeded(3);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TRIGGER accounts_emojis_update");
      sql.exec("UPDATE accounts SET emojis = ? WHERE domain IS NOT NULL", '[["a","http://a/"]]\u0000junk');
      expect(
        sql.exec("SELECT instr(CAST(emojis AS BLOB), X'00') AS at FROM accounts WHERE domain IS NOT NULL").one().at,
      ).toBe(20);
    });
    const { text } = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    const refused = await importViaRpc(target, text).then(
      () => null,
      (error: unknown) => String(error),
    );
    expect(refused).toMatch(/accounts: emojis past their stored bound/);
  }, 120_000);

  it("round-trips active_on and contact_username (0059), and refuses either past its bound on import", async () => {
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      state.storage.sql.exec("UPDATE local_accounts SET active_on = '2026-10-21'");
      state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('contact_username', 'alice')");
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT active_on FROM local_accounts").toArray()).toEqual([{ active_on: "2026-10-21" }]);
      expect(sql.exec("SELECT value FROM instance_settings WHERE name = 'contact_username'").one().value).toBe("alice");
    });
    const contact = (value: string) => text.replace("'contact_username','alice'", `'contact_username',${value}`);
    expect(contact("'x'")).not.toBe(text);
    for (const [dump, refused] of [
      [text.replace("'2026-10-21'", "'2026-13-01'"), /active_on_date/],
      [contact("'a@b@c'"), /instance_settings: a value past its stored bound/],
      [contact("X'61'"), /instance_settings: a value past its stored bound/],
    ] as const) {
      expect(dump).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(refused);
    }
  }, 120_000);

  // ID-5: an earlier cutover could convert a local username outside isRouteUsername; its Store's backup restores as
  // it is (#1811).
  it("round-trips a local username of 256 letters and its actor id byte for byte", async () => {
    const source = await seeded(0);
    const long = "b".repeat(256);
    const read = (store: StoreStub) =>
      sql<{ username: string; uri: string }>(
        store,
        "SELECT hex(username) AS username, hex(uri) AS uri FROM accounts WHERE domain IS NULL AND username = ?",
        long,
      );
    await runInDurableObject(source, (_instance, state) => {
      const id = state.storage.sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL LIMIT 1")
        .one().id;
      state.storage.sql.exec(
        "UPDATE accounts SET username = ?, uri = 'https://kopje.test/ap/users/' || ? WHERE id = ?",
        long,
        long,
        id,
      );
    });
    const before = await read(source);
    expect(before).toHaveLength(1);
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, problems: [] });
    expect(await read(restored)).toEqual(before);
    const again = await migratedStore();
    await copyConfig(source, again);
    await importViaRpc(again, (await dumpViaRpc(restored)).text);
    expect(await read(again)).toEqual(before);
  }, 120_000);

  it("round-trips moved_to_account_id (0060), and refuses one past its bound on import", async () => {
    const source = await seeded(0);
    const [mover, target] = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('880000000000000001', 'https://remote.test/users/m', 'm', 'remote.test'),
					('880000000000000002', 'https://remote.test/users/t', 't', 'remote.test')`,
      );
      sql.exec("UPDATE accounts SET moved_to_account_id = '880000000000000002' WHERE id = '880000000000000001'");
      return ["880000000000000001", "880000000000000002"];
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT moved_to_account_id AS m FROM accounts WHERE id = ?", mover).one().m).toBe(
        target,
      );
    });
    const quoted = `'${target}'`;
    const line = text.split("\n").find((row) => row.includes(`'${mover}'`) && row.includes(quoted))!;
    expect(line).toBeDefined();
    for (const value of [`'${mover}'`, `'${target}0'`]) {
      const dump = text.replace(line, line.replace(quoted, value));
      expect(dump).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
        /accounts: moved_to_account_id past its stored bound/,
      );
    }
  }, 120_000);

  it("round-trips document_revision (0073), and refuses one past its bound on import, storing none of it", async () => {
    const source = await seeded(0);
    const id = "880000000000000003";
    // A native value of 15 digits, which no other column of the row holds.
    const revision = 123456789012345;
    await runInDurableObject(source, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, document_revision)
				VALUES (?, 'https://remote.test/users/r', 'r', 'remote.test', ?)`,
        id,
        revision,
      );
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT document_revision AS r FROM accounts WHERE id = ?", id).one().r).toBe(
        revision,
      );
    });
    const line = text.split("\n").find((row) => row.includes(`'${id}'`) && row.includes(String(revision)))!;
    expect(line).toBeDefined();
    for (const value of [String(2 ** 53), "-1", "'x'"]) {
      const dump = text.replace(line, line.replace(String(revision), value));
      expect(dump).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
        /accounts: document_revision past its stored bound/,
      );
      await runInDurableObject(target, (_instance, state) => {
        expect(state.storage.sql.exec("SELECT count(*) AS n FROM accounts WHERE id = ?", id).one().n).toBe(0);
      });
    }
  }, 120_000);

  it("rolls back the whole chunk holding a document_revision past its bound, its valid rows and progress too", async () => {
    const source = await seeded(0);
    const sibling = "880000000000000004";
    const refused = "880000000000000005";
    const revision = 223456789012345;
    await runInDurableObject(source, (_instance, state) => {
      // The valid row first, so the chunk holds it before the refused one.
      state.storage.sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, document_revision)
				VALUES (?1, 'https://remote.test/users/s', 's', 'remote.test', 7), (?2, 'https://remote.test/users/x', 'x', 'remote.test', ?3)`,
        sibling,
        refused,
        revision,
      );
    });
    const { text } = await dumpViaRpc(source);
    const line = text.split("\n").find((row) => row.includes(`'${refused}'`) && row.includes(String(revision)))!;
    const dump = text.replace(line, line.replace(String(revision), String(2 ** 53)));
    const chunks = await importChunks(dump, 64 * 1024);
    const at = chunks.findIndex((chunk) => new TextDecoder().decode(chunk).includes(`'${refused}'`));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(new TextDecoder().decode(chunks[at]).includes(`'${sibling}'`)).toBe(true);
    const target = await migratedStore();
    await copyConfig(source, target);
    const id = await beginImport(target, dump);
    for (const [i, chunk] of chunks.slice(0, at).entries()) {
      expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    const failed = await target.importChunk(BUILD, ACCESS, id, at + 1, chunks[at]!);
    expect(failed).toMatchObject({ ok: false });
    expect(JSON.stringify(failed)).toMatch(/accounts: document_revision past its stored bound/);
    await runInDurableObject(target, (_instance, state) => {
      expect(
        state.storage.sql.exec("SELECT count(*) AS n FROM accounts WHERE id IN (?, ?)", sibling, refused).one().n,
      ).toBe(0);
    });
    expect(await target.importBegin(BUILD, ACCESS, splitDump(dump).header)).toMatchObject({
      ok: true,
      resumed: true,
      progress: { id, lastSeq: at },
    });
  }, 120_000);

  it("round-trips the static images (0061), and refuses one past its bound on import", async () => {
    const source = await seeded(0);
    const still = "https://kopje.test/media/AAAA/small.webp";
    const id = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const local = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        `UPDATE accounts SET avatar_url = 'https://kopje.test/media/AAAA/full.webp', avatar_static_url = ?1,
					header_url = 'https://kopje.test/media/BBBB/full.png' WHERE id = ?2`,
        still,
        local,
      );
      return local;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT avatar_static_url AS a, header_static_url AS h FROM accounts WHERE id = ?", id)
          .one(),
      ).toEqual({ a: still, h: null });
    });
    const quoted = `'${still}'`;
    const line = text.split("\n").find((row) => row.includes(quoted))!;
    expect(line).toBeDefined();
    const dump = text.replace(line, line.replace(quoted, `'https://x/${"a".repeat(503)}'`));
    expect(dump).not.toBe(text);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
      /accounts: static image past its stored bound/,
    );
  }, 120_000);

  it("round-trips descriptions and settings (0097), and refuses one past its bound on import", async () => {
    const source = await seeded(0);
    // 150 four-byte characters (600 bytes), and 150 ASCII characters.
    const avatar = "𠀀".repeat(150);
    const header = "h".repeat(150);
    const id = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const local = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        `UPDATE accounts SET avatar_description = ?1, header_description = ?2, show_featured = 0, show_media = 1,
					show_media_replies = 0 WHERE id = ?3`,
        avatar,
        header,
        local,
      );
      return local;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql
          .exec(
            `SELECT avatar_description AS a, header_description AS h, show_featured AS f, show_media AS m,
							show_media_replies AS r FROM accounts WHERE id = ?`,
            id,
          )
          .one(),
      ).toEqual({ a: avatar, h: header, f: 0, m: 1, r: 0 });
    });
    // The feature policy (0115) is the column before 0125's move_pending, the last.
    const values = `'${avatar}','${header}',0,1,0,0,0)`;
    expect(text.split(values)).toHaveLength(2);
    for (const [past, refusal] of [
      [`'${avatar}','${header}h',0,1,0,0,0)`, /accounts: profile setting past its stored bound/],
      [
        `'${avatar}',CAST(X'${"4180".repeat(76)}' AS TEXT),0,1,0,0,0)`,
        /accounts: profile setting past its stored bound/,
      ],
      [`'${avatar}','${header}',0,2,0,0,0)`, /accounts: profile setting past its stored bound/],
      [`NULL,'${header}',0,1,0,0,0)`, /accounts: profile setting past its stored bound/],
      [`'${avatar}','${header}',0,1,NULL,0,0)`, /accounts: profile setting past its stored bound/],
      [`'${avatar}','${header}',0,1,0,2,0)`, /accounts: feature_policy past its stored bound/],
    ] as const) {
      const dump = text.replace(values, past);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, dump))), past).toMatch(refusal);
    }
  }, 120_000);

  it("restores a dump taken before 0097_profile_descriptions, which then upgrades through it", async () => {
    await restoredBefore(
      "0097_profile_descriptions",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain)
						VALUES ('100000000000000002', 'https://remote.test/users/b', 'b', 'remote.test')`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0097_profile_descriptions"] });
        expect(
          sql
            .exec(
              `SELECT id, avatar_description AS a, header_description AS h, show_featured AS f, show_media AS m,
								show_media_replies AS r FROM accounts ORDER BY id`,
            )
            .toArray(),
        ).toEqual([
          { id: "100000000000000001", a: "", h: "", f: 1, m: 1, r: 1 },
          { id: "100000000000000002", a: "", h: "", f: 1, m: 1, r: 1 },
        ]);
      },
    );
  }, 120_000);

  // RES-2, RES-4.
  it("round-trips an account's pins at its limit, and refuses one past it on import (0089)", async () => {
    const source = await seeded(0);
    const local = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const account = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      for (let i = 0; i <= PIN_LIMIT; i++) {
        const id = `99000000000000002${i}`;
        // Every other one direct, which no reader shows: it counts toward the limit all the same.
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, ?3, '<p>x</p>', '2026-10-22T00:00:00.000Z')`,
          id,
          account,
          i % 2 === 0 ? "public" : "direct",
        );
        if (i < PIN_LIMIT) {
          sql.exec("INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)", account, id);
        }
      }
      return account;
    });
    const pins = (store: StoreStub) =>
      runInDurableObject(
        store,
        (_instance, state) =>
          state.storage.sql.exec("SELECT count(*) AS n FROM status_pins WHERE account_id = ?", local).one().n,
      );
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    expect(await pins(restored)).toBe(PIN_LIMIT);
    await withoutTriggers(source);
    await runInDurableObject(source, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)",
        local,
        `99000000000000002${PIN_LIMIT}`,
      );
    });
    const past = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, past.text)))).toMatch(
      /status_pins: more pins than the account may keep/,
    );
    // An import applies statements in the order received: the pins before local_accounts are still refused, since the
    // account is local by accounts.domain IS NULL. A statement starts a line with INSERT or UPDATE; a multi-line value
    // never does.
    const pieces = past.text.split(/\n(?=INSERT INTO |UPDATE )/);
    const ours = (piece: string, table: string) =>
      piece.startsWith(`INSERT INTO "${table}"`) && piece.includes("'99000000000000002");
    const pinRows = pieces.filter((piece) => piece.startsWith('INSERT INTO "status_pins"'));
    const statuses = pieces.filter((piece) => ours(piece, "statuses"));
    const others = pieces.filter((piece) => !pinRows.includes(piece) && !statuses.includes(piece));
    const firstLocal = others.findIndex((piece) => piece.startsWith('INSERT INTO "local_accounts"'));
    expect([pinRows.length, statuses.length, firstLocal > 0]).toEqual([PIN_LIMIT + 1, PIN_LIMIT + 1, true]);
    const reordered = [...others.slice(0, firstLocal), ...statuses, ...pinRows, ...others.slice(firstLocal)].join("\n");
    const { body, trailer } = splitDump(reordered) as { body: string; trailer: DumpTrailer };
    const bytes = new TextEncoder().encode(body);
    const fixed = {
      ...trailer,
      body: { ...trailer.body, bytes: bytes.byteLength, sha256: new Sha256().update(bytes).hex() },
    };
    const late = await migratedStore();
    await copyConfig(source, late);
    const id = await beginImport(late, reordered);
    let failed: unknown;
    for (const [i, chunk] of (await importChunks(reordered, 1 << 20)).entries()) {
      const result = await late.importChunk(BUILD, ACCESS, id, i + 1, chunk);
      if (!result.ok) {
        failed = result;
        break;
      }
    }
    if (failed === undefined) {
      expect(await late.importFinish(BUILD, ACCESS, id, fixed)).toMatchObject({ ok: true });
      failed = await late.importVerify(BUILD, ACCESS, id);
    }
    expect(failed).toMatchObject({
      ok: false,
      code: "chunk-failed",
      message: expect.stringMatching(/status_pins: more pins than the account may keep/),
    });
  }, 120_000);

  // RES-2, RES-6.
  it("round-trips a scheduled status's four held uploads, and refuses a fifth on import (0109)", async () => {
    const source = await seeded(0);
    const scheduled = "740000000000000001";
    const upload = (i: number) => `81000000000000000${i}`;
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const account = sql
        .exec<{ account_id: string }>("SELECT account_id FROM local_accounts ORDER BY account_id LIMIT 1")
        .one().account_id;
      sql.exec(
        "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, '{}')",
        scheduled,
        account,
        "2026-12-01T00:00:00.000Z",
      );
      for (let i = 0; i <= MAX_STATUS_MEDIA; i++) {
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, scheduled_status_id, position, type, url, gc_at)
					VALUES (?, ?, ?, ?, 'image', 'https://kopje.test/files/x/full', ?)`,
          upload(i),
          account,
          i < MAX_STATUS_MEDIA ? scheduled : null,
          i,
          i < MAX_STATUS_MEDIA ? null : "2026-12-01T00:00:00.000Z",
        );
      }
    });
    const held = (store: StoreStub) =>
      runInDurableObject(
        store,
        (_instance, state) =>
          state.storage.sql
            .exec("SELECT count(*) AS n FROM media_attachments WHERE scheduled_status_id = ?", scheduled)
            .one().n,
      );
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    expect(await held(restored)).toBe(MAX_STATUS_MEDIA);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TRIGGER media_attachments_scheduled_cap_insert");
      sql.exec("DROP TRIGGER media_attachments_scheduled_cap_update");
      sql.exec(
        "UPDATE media_attachments SET scheduled_status_id = ?, gc_at = NULL WHERE id = ?",
        scheduled,
        upload(MAX_STATUS_MEDIA),
      );
    });
    expect(await held(source)).toBe(MAX_STATUS_MEDIA + 1);
    const past = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, past.text)))).toMatch(
      /media_attachments: more media than a scheduled status may hold/,
    );
  }, 120_000);

  // RES-2.
  it("round-trips scheduled statuses' params, and refuses a NUL in them on import (0110)", async () => {
    const source = await seeded(0);
    const scheduled = "740000000000000001";
    const params = JSON.stringify({ text: "later", spoiler_text: "", media_ids: null });
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const account = sql
        .exec<{ account_id: string }>("SELECT account_id FROM local_accounts ORDER BY account_id LIMIT 1")
        .one().account_id;
      sql.exec(
        "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, ?)",
        scheduled,
        account,
        "2026-12-01T00:00:00.000Z",
        params,
      );
    });
    const stored = (store: StoreStub) =>
      runInDurableObject(
        store,
        (_instance, state) =>
          state.storage.sql.exec("SELECT hex(params) AS hex FROM scheduled_statuses WHERE id = ?", scheduled).one().hex,
      );
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    expect(await stored(restored)).toBe(await stored(source));
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TRIGGER scheduled_statuses_params_insert");
      sql.exec("DROP TRIGGER scheduled_statuses_params_update");
      sql.exec("UPDATE scheduled_statuses SET params = ? WHERE id = ?", `${params}\0x`, scheduled);
    });
    expect(await stored(source)).toMatch(/0078$/);
    const past = await dumpViaRpc(source);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, past.text)))).toMatch(
      /scheduled_statuses: a value past its stored bound/,
    );
  }, 120_000);

  // RES-2: statuses.published_at and edited_at have no stored bound.
  it("round-trips status times past the stored form unchanged", async () => {
    const source = await seeded(0);
    const rows: [string, SqlStorageValue, SqlStorageValue][] = [
      ["990000000000000011", "2026-10-22T00:00:00.000Z", null],
      ["990000000000000012", "\u0001".repeat(200_000), "2026-10-22 01:00:00+09:00"],
      ["990000000000000013", "-000001-06-01T00:00:00.000Z", `2026-10-22T00:00:00.000Z\u0000`],
      ["990000000000000014", new TextEncoder().encode("2026-10-22T00:00:00.000Z").buffer as ArrayBuffer, "soon"],
    ];
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const local = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      for (const [id, published, edited] of rows) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, edited_at)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, 'public', '<p>x</p>', ?3, ?4)`,
          id,
          local,
          published,
          edited,
        );
      }
    });
    const stored = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) =>
        state.storage.sql
          .exec(
            `SELECT id, hex(published_at) AS p, typeof(published_at) AS pt, hex(edited_at) AS e, typeof(edited_at) AS et
						FROM statuses WHERE id IN (${rows.map(() => "?").join(", ")}) ORDER BY id`,
            ...rows.map(([id]) => id),
          )
          .toArray(),
      );
    const before = await stored(source);
    expect(before).toHaveLength(rows.length);
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    expect(await stored(restored)).toEqual(before);
  }, 120_000);

  it("round-trips status apps (0064), a dangling one too, and refuses one past its bound on import", async () => {
    const source = await seeded(0);
    const client = "A".repeat(43);
    const ids = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const local = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris, website) VALUES (?, 's', 'Dumped', 'urn:x', NULL)",
        client,
      );
      const insert = (id: string, app: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, application_id)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, 'public', '<p>x</p>', '2026-10-22T00:00:00.000Z', ?3)`,
          id,
          local,
          app,
        );
      insert("990000000000000001", client);
      insert("990000000000000002", "gone-app");
      return ["990000000000000001", "990000000000000002"];
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT id, application_id FROM statuses WHERE id IN (?, ?) ORDER BY id", ...ids)
          .toArray(),
      ).toEqual([
        { id: ids[0], application_id: client },
        { id: ids[1], application_id: "gone-app" },
      ]);
    });
    const quoted = "'gone-app'";
    const line = text.split("\n").find((row) => row.includes(quoted))!;
    expect(line).toBeDefined();
    const dump = text.replace(line, line.replace(quoted, `'${"a".repeat(65)}'`));
    expect(dump).not.toBe(text);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
      /statuses: application_id past its stored bound/,
    );
  }, 120_000);

  it("round-trips authorized apps (0086) without their tokens, and refuses a mark past its bound on import", async () => {
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO oauth_clients (id, secret, name, redirect_uris, authorized)
				VALUES ('revoked-app', 's', 'r', 'urn:x', 1), ('pending-app', 's', 'p', 'urn:x', 0)`,
      );
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql.exec("SELECT id, authorized FROM oauth_clients WHERE id LIKE '%-app' ORDER BY id").toArray(),
      ).toEqual([
        { id: "pending-app", authorized: 0 },
        { id: "revoked-app", authorized: 1 },
      ]);
    });
    const line = text.split("\n").find((row) => row.includes("'revoked-app'"))!;
    expect(line).toMatch(/,1\);$/);
    const dump = text.replace(line, line.replace(/,1\);$/, ",2);"));
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(/oauth_client_authorized/);
  }, 120_000);

  it("round-trips held handshakes (0088) at SAFE_MS, and refuses one past its bound or of no follow on import", async () => {
    const source = await seeded(0);
    const SAFE = "9007199254740991";
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const local = sql.exec<{ id: string }>("SELECT account_id AS id FROM local_accounts LIMIT 1").one().id;
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('880000000000000011', 'https://remote.test/users/h', 'h', 'remote.test'),
					('880000000000000012', 'https://remote.test/users/i', 'i', 'remote.test')`,
      );
      sql.exec(
        `INSERT INTO follows (id, account_id, target_account_id, state, uri) VALUES
					(880000000000000013, ?1, '880000000000000011', 'pending', 'https://kopje.test/f/h'),
					(880000000000000014, '880000000000000012', ?1, 'accepted', NULL)`,
        local,
      );
      sql.exec(
        `INSERT INTO handshake_replays (follow_id, check_at, attempts, due_at) VALUES
					(880000000000000013, ${SAFE}, 0, NULL), (880000000000000014, 0, 6, NULL)`,
      );
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, foreignKeyViolations: 0 });
    const holds =
      "SELECT CAST(follow_id AS TEXT) AS f, CAST(check_at AS TEXT) AS c, attempts, due_at FROM handshake_replays ORDER BY follow_id";
    const read = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) => state.storage.sql.exec(holds).toArray());
    expect(await read(restored)).toEqual([
      { f: "880000000000000013", c: SAFE, attempts: 0, due_at: null },
      { f: "880000000000000014", c: "0", attempts: 6, due_at: null },
    ]);
    expect(await read(restored)).toEqual(await read(source));
    const line = text.split("\n").find((row) => row.includes("handshake_replays") && row.includes(SAFE))!;
    expect(line).toBeDefined();
    const past = await migratedStore();
    await copyConfig(source, past);
    expect(
      String(await rejectionOf(importViaRpc(past, text.replace(line, line.replace(SAFE, "9007199254740992"))))),
    ).toMatch(/handshake_replays_check_at/);
    const orphan = await migratedStore();
    await copyConfig(source, orphan);
    const dangling = text.replace(line, line.replace("880000000000000013", "880000000000000099"));
    expect(dangling).not.toBe(text);
    const outcome = await importViaRpc(orphan, dangling).then(
      ({ report }) => report,
      (error: unknown) => String(error),
    );
    expect(JSON.stringify(outcome)).toMatch(/foreign_key_check reported 1 violation|FOREIGN KEY/);
  }, 120_000);

  it("round-trips held Rejects (0092) at their bounds, and refuses a Follow id past it, a local follower, a pair past the cap and a missing account (D1–D5)", async () => {
    const source = await seeded(0);
    // A Follow id at 4,096 escaped bytes, a malformed one (parked at replay), and an edge id at the 64-bit maximum.
    const AT_BOUND = `https://remote.test/f/${"a".repeat(4096 - 22)}`;
    const local = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const id = sql.exec<{ id: string }>("SELECT account_id AS id FROM local_accounts LIMIT 1").one().id;
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('890000000000000011', 'https://remote.test/users/h', 'h', 'remote.test'),
					('890000000000000012', 'https://remote.test/users/i', 'i', 'remote.test'),
					('890000000000000013', 'https://remote.test/users/j', 'j', 'remote.test')`,
      );
      sql.exec(
        `INSERT INTO reject_replays (id, account_id, follower_id, follow_uri, edge_id, check_at, attempts, due_at) VALUES
					(1, ?1, '890000000000000011', ?2, NULL, 9007199254740991, 0, NULL),
					(2, ?1, '890000000000000012', CAST(X'68747470733aff' AS TEXT), NULL, 0, 0, NULL),
					(3, ?1, '890000000000000013', NULL, 9223372036854775807, 0, 6, NULL)`,
        id,
        AT_BOUND,
      );
      return id;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, foreignKeyViolations: 0 });
    const holds = `SELECT id, account_id, follower_id, hex(CAST(follow_uri AS BLOB)) AS uri, CAST(edge_id AS TEXT) AS edge,
				CAST(check_at AS TEXT) AS c, attempts, due_at FROM reject_replays ORDER BY id`;
    const read = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) => state.storage.sql.exec(holds).toArray());
    expect(await read(restored)).toEqual(await read(source));
    expect((await read(restored)).map((row) => row.edge)).toEqual([null, null, "9223372036854775807"]);
    const lineOf = (id: string) => text.split("\n").find((row) => row.includes("reject_replays") && row.includes(id))!;
    const refused = async (dump: string) => {
      const store = await migratedStore();
      await copyConfig(source, store);
      return importViaRpc(store, dump).then(
        ({ report }) => JSON.stringify(report),
        (error: unknown) => String(error),
      );
    };
    const first = lineOf("890000000000000011");
    // D2.
    expect(await refused(text.replace(first, first.replace(AT_BOUND, `${AT_BOUND}a`)))).toMatch(
      /reject_replays_follow_uri/,
    );
    // D5.
    expect(await refused(text.replace(first, first.replace("'890000000000000011'", `'${local}'`)))).toMatch(
      /reject_replays: the follower is local/,
    );
    // D4.
    expect(await refused(text.replace(first, first.replace("890000000000000011", "890000000000000099")))).toMatch(
      /foreign_key_check reported 1 violation|FOREIGN KEY/,
    );
    // D3: 101 pairs, written past the guard, which is then put back as 0092 made it.
    const full = await seeded(0);
    await runInDurableObject(full, (_instance, state) => {
      const sql = state.storage.sql;
      const guard = sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE name = 'reject_replays_guard_insert'")
        .one().sql;
      sql.exec(
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 101)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT printf('892%015d', i), 'https://remote.test/users/c' || i, 'c' || i, 'remote.test' FROM k`,
      );
      sql.exec("DROP TRIGGER reject_replays_guard_insert");
      sql.exec(
        `INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at)
				SELECT (SELECT account_id FROM local_accounts LIMIT 1), id, 'https://remote.test/f/' || id, 0 FROM accounts WHERE id LIKE '892%'`,
      );
      sql.exec(guard);
    });
    const fullText = (await dumpViaRpc(full)).text;
    const capped = await migratedStore();
    await copyConfig(full, capped);
    expect(
      await importViaRpc(capped, fullText).then(
        ({ report }) => JSON.stringify(report),
        (error: unknown) => String(error),
      ),
    ).toMatch(/reject_replays: more held Rejects than an account may keep/);
  }, 120_000);

  it("restores followed and featured hashtags past the list bound as they are, which the lists leave out", async () => {
    const source = await seeded(0);
    const long = "a".repeat(300);
    const local = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const id = sql.exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1").one().id;
      for (const name of [long, "kept"]) {
        sql.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, ?)", id, name);
      }
      sql.exec(
        `INSERT INTO featured_tags (id, account_id, name, display_name)
				VALUES ('990000000000000001', ?1, ?2, ?2), ('990000000000000002', ?1, 'kept', 'Kept')`,
        id,
        long,
      );
      return id;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT length(name) AS n FROM tag_follows ORDER BY id").toArray()).toEqual([
        { n: 300 },
        { n: 4 },
      ]);
      expect(sql.exec("SELECT length(display_name) AS n FROM featured_tags ORDER BY id").toArray()).toEqual([
        { n: 300 },
        { n: 4 },
      ]);
      sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('restored', 's', 'r', 'urn:ietf:wg:oauth:2.0:oob', 'read')",
      );
      sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES ('restored-token', 'access', 'restored', ?, 'read')",
        local,
      );
      const followed = followedTags.run(sql, {
        credential: { tokenHash: "restored-token", scope: "read", now: Date.parse("2026-10-22T00:00:00.000Z") },
        page: { limit: 40 },
        present: { origin: "https://kopje.test" },
      });
      expect(followed.status === "ok" && followed.value.items.map((tag) => tag.name)).toEqual(["kept"]);
      const featured = accountFeaturedTags.run(sql, {
        id: local,
        present: { origin: "https://kopje.test" },
        credential: null,
      });
      expect(featured.status === "ok" && featured.value?.map((tag) => tag.name)).toEqual(["Kept"]);
    });
  }, 60_000);

  it("round-trips media blurhash (0065) and refuses one past its bound on import", async () => {
    const source = await seeded(0);
    const blurhash = blurhashOf(5, 5, "~");
    const id = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const remote = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, blurhash)
				VALUES ('990000000000000011', ?, 'image', 'https://remote.test/m/1', ?)`,
        remote,
        blurhash,
      );
      return "990000000000000011";
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT blurhash FROM media_attachments WHERE id = ?", id).toArray()).toEqual([
        { blurhash },
      ]);
    });
    const quoted = `'${blurhash}'`;
    expect(text).toContain(quoted);
    const dump = text.replace(quoted, `'${blurhash}~'`);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
      /media_attachments: blurhash past its stored bound/,
    );
  }, 120_000);

  // RES-2.
  it("round-trips a media description at its byte bound (0105), and refuses one past it or a BLOB on import", async () => {
    const source = await seeded(0);
    const id = "990000000000000012";
    const at = `FF${"80".repeat(MEDIA_DESCRIPTION_BYTES - 1)}`;
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const remote = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, description)
				VALUES (?, ?, 'image', 'https://remote.test/m/2', CAST(unhex(?) AS TEXT))`,
        id,
        remote,
        at,
      );
    });
    const { text } = await dumpViaRpc(source);
    const quoted = `CAST(X'${at}' AS TEXT)`;
    expect(text).toContain(quoted);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    const stored = await runInDurableObject(
      restored,
      (_instance, state) =>
        state.storage.sql
          .exec<{ h: string }>("SELECT hex(CAST(description AS BLOB)) AS h FROM media_attachments WHERE id = ?", id)
          .one().h,
    );
    expect(stored).toBe(at);
    for (const literal of [`CAST(X'${at}80' AS TEXT)`, "X'616C74'"]) {
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, text.replace(quoted, literal))))).toMatch(
        /media_attachments: a value past its stored bound/,
      );
    }
  }, 120_000);

  // RES-2.
  it("restores a dump taken before 0105_media_description_bytes, which then upgrades through it", async () => {
    const values = [
      ["", "text"],
      ["\u{1F600}".repeat(MAX_MEDIA_DESCRIPTION_LENGTH), "text"],
      [`FF${"80".repeat(999_999)}`, "malformed"],
      ["616C74", "blob"],
    ] as const;
    const seed = (sql: SqlStorage) => {
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('190000000000000002', 'https://r.test/u', 'u', 'r.test')",
      );
      for (const [i, [value, kind]] of values.entries()) {
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, type, url, description)
					VALUES (?, '190000000000000002', 'image', 'https://r.test/m.png',
						${kind === "text" ? "?" : kind === "malformed" ? "CAST(unhex(?) AS TEXT)" : "unhex(?)"})`,
          `99000000000000010${i}`,
          value,
        );
      }
    };
    const P = mediaDescriptionSql("description");
    await restoredBefore("0105_media_description_bytes", seed, async (sql, upgrade) => {
      const read = () =>
        sql
          .exec<{ kind: string; h: string; p: string }>(
            `SELECT typeof(description) AS kind, hex(CAST(description AS BLOB)) AS h, hex(CAST((${P}) AS BLOB)) AS p
						FROM media_attachments WHERE id GLOB '99000000000000010*' ORDER BY id`,
          )
          .toArray();
      const before = read();
      // Restored byte for byte, the BLOB as a BLOB.
      expect(before.map((row) => row.kind)).toEqual(["text", "text", "text", "blob"]);
      expect(before[2]!.h).toBe(values[2][0]);
      expect(await upgrade()).toMatchObject({ ok: true, applied: ["0105_media_description_bytes"] });
      const after = read();
      expect(after.map((row) => row.h)).toEqual(before.map((row) => row.p));
      expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
      expect(after.map((row) => [row.kind, row.h.length / 2])).toEqual([
        ["text", 0],
        ["text", MEDIA_DESCRIPTION_BYTES],
        ["text", MEDIA_DESCRIPTION_BYTES],
        ["text", 3],
      ]);
    });
  }, 120_000);

  // RES-2. Numeric text or an integral REAL restores as the integer INTEGER affinity stores.
  it("round-trips untrusted counts (0114) at their bounds, and refuses one past them on import", async () => {
    const PROBE = 98_765_431;
    const rows: [string, number | null, number | null][] = [
      ["990000000000000031", 0, MAX_UNTRUSTED_COUNT],
      ["990000000000000032", null, 0],
      ["990000000000000033", PROBE, null],
    ];
    const read = `SELECT id, untrusted_favourites_count AS f, typeof(untrusted_favourites_count) AS ft,
				untrusted_reblogs_count AS r FROM statuses WHERE id GLOB '99000000000000003*' ORDER BY id`;
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const remote = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT 1")
        .one().id;
      for (const [id, favourites, reblogs] of rows) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, untrusted_favourites_count,
						untrusted_reblogs_count)
					VALUES (?1, 'https://remote.test/o/' || ?1, ?2, 'public', '2026-11-17T00:00:00.000Z', ?3, ?4)`,
          id,
          remote,
          favourites,
          reblogs,
        );
      }
    });
    const { text } = await dumpViaRpc(source);
    expect(text.split(String(PROBE))).toHaveLength(2);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    const expected = rows.map(([id, f, r]) => ({ id, f, ft: f === null ? "null" : "integer", r }));
    expect(await runInDurableObject(restored, (_instance, state) => state.storage.sql.exec(read).toArray())).toEqual(
      expected,
    );
    // Applied chunk by chunk: the trailer, sealed over the original literal, is not the point.
    const applied = async (literal: string) => {
      const target = await migratedStore();
      await copyConfig(source, target);
      const crafted = text.replace(String(PROBE), literal);
      const id = await beginImport(target, crafted);
      let seq = 0;
      for (const chunk of await importChunks(crafted, 64 * 1024)) {
        const result = await target.importChunk(BUILD, ACCESS, id, ++seq, chunk);
        if (!result.ok) {
          return result.message;
        }
      }
      return runInDurableObject(target, (_instance, state) => state.storage.sql.exec(read).toArray()[2]);
    };
    for (const [literal, value] of [
      ["'5'", 5],
      ["'5.0'", 5],
      ["'1e3'", 1000],
      ["5.0", 5],
      [`'${MAX_UNTRUSTED_COUNT}'`, MAX_UNTRUSTED_COUNT],
    ] as const) {
      expect(await applied(literal), literal).toEqual({ ...expected[2], f: value, ft: "integer" });
    }
    for (const literal of [
      "-1",
      String(MAX_UNTRUSTED_COUNT + 1),
      `'${MAX_UNTRUSTED_COUNT + 1}'`,
      "9223372036854775807",
      "1.5",
      "'abc'",
      "''",
      "X'35'",
    ]) {
      expect(await applied(literal), literal).toMatch(/statuses: untrusted_favourites_count past its stored bound/);
    }
  }, 300_000);

  it("restores a dump taken before 0114_untrusted_counts, which then upgrades through it and exports again", async () => {
    const restored = await restoredBefore(
      "0114_untrusted_counts",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES ('190000000000000003', 'https://r.test/u', 'u', 'r.test')",
        );
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, favourites_count, reblogs_count)
					VALUES ('990000000000000041', 'https://r.test/o/1', '190000000000000003', 'public', '2026-11-17T00:00:00.000Z',
						3, 'many')`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0114_untrusted_counts"] });
        expect(
          sql
            .exec(
              "SELECT favourites_count, reblogs_count, untrusted_favourites_count, untrusted_reblogs_count FROM statuses",
            )
            .toArray(),
        ).toEqual([
          {
            favourites_count: 3,
            reblogs_count: "many",
            untrusted_favourites_count: null,
            untrusted_reblogs_count: null,
          },
        ]);
        expect(() => sql.exec("UPDATE statuses SET untrusted_reblogs_count = -1")).toThrow(
          /statuses: untrusted_reblogs_count past its stored bound/,
        );
      },
    );
    await runInDurableObject(restored, async (_instance, state) => {
      expect(await upgradeAll(testKernel(state))).toMatchObject({ ok: true });
    });
    const { text } = await dumpViaRpc(restored, 64 * 1024);
    const target = await migratedStore();
    await copyConfig(restored, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
    expect(withoutState(await tableSnapshot(target)).statuses).toEqual(
      withoutState(await tableSnapshot(restored)).statuses,
    );
  }, 120_000);

  // RES-2.
  it(`round-trips media focus_given (${FOCUS_GIVEN}), and refuses any value but 0 or 1 on import`, async () => {
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const remote = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT 1")
        .one().id;
      for (const given of [0, 1]) {
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, type, url, focus_given) VALUES (?, ?, 'image', ?, ?)`,
          `99000000000000005${given}`,
          remote,
          `https://remote.test/m/focus-${given}`,
          given,
        );
      }
    });
    const read = "SELECT id, focus_given FROM media_attachments WHERE id GLOB '99000000000000005*' ORDER BY id";
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    expect(await runInDurableObject(restored, (_instance, state) => state.storage.sql.exec(read).toArray())).toEqual([
      { id: "990000000000000050", focus_given: 0 },
      { id: "990000000000000051", focus_given: 1 },
    ]);
    // focus_given is the column before thumbnail_of (0123_media_thumbnails), its last.
    const start = text.indexOf("'https://remote.test/m/focus-1'");
    const row = text.slice(start, text.indexOf(")", start) + 1);
    expect(row.endsWith(",1,NULL)"), row).toBe(true);
    expect(text.split(row)).toHaveLength(2);
    for (const literal of ["2", "-1", "0.5", "'x'", "''", "X'31'", "NULL"]) {
      const target = await migratedStore();
      await copyConfig(source, target);
      const dump = text.replace(row, `${row.slice(0, -7)}${literal},NULL)`);
      expect(String(await rejectionOf(importViaRpc(target, dump))), literal).toMatch(
        /media_attachments: focus_given past its stored bound/,
      );
    }
  }, 300_000);

  // DATA-3.
  describe("thumbnails (0123_media_thumbnails)", () => {
    const T = "2026-11-26T00:00:00.000Z";
    const media = (sql: SqlStorage, row: Record<string, SqlStorageValue>) => {
      const full: Record<string, SqlStorageValue> = { processed: 1, created_at: T, ...row };
      const columns = Object.keys(full);
      sql.exec(
        `INSERT INTO media_attachments (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...Object.values(full),
      );
    };
    const child = (id: string, account: string, parent: string, over: Record<string, SqlStorageValue> = {}) => ({
      id,
      account_id: account,
      type: "image",
      url: `https://kopje.test/files/${id}`,
      preview_url: `https://kopje.test/files/${id}/small`,
      file_token: `c${id}`.padEnd(43, "x"),
      thumbnail_of: parent,
      ...over,
    });
    const accounts = (sql: SqlStorage) => {
      const [local] = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .toArray()
        .map((r) => r.id);
      const remote = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT 1")
        .one().id;
      return { local: local!, remote };
    };
    const read =
      "SELECT * FROM media_attachments WHERE thumbnail_of IS NOT NULL OR id GLOB '99000000000000007*' ORDER BY id";

    it("round-trips a current and a retired thumbnail, the retired one's parent purged", async () => {
      const source = await seeded(0);
      await runInDurableObject(source, (_instance, state) => {
        const sql = state.storage.sql;
        const { local } = accounts(sql);
        media(sql, {
          id: "990000000000000070",
          account_id: local,
          type: "video",
          url: "https://kopje.test/v",
          file_token: "p".repeat(43),
        });
        media(sql, child("990000000000000071", local, "990000000000000070"));
        media(sql, child("990000000000000072", local, "990000000000000079", { gc_at: T, url: "" }));
      });
      const { text } = await dumpViaRpc(source);
      const restored = await migratedStore();
      await copyConfig(source, restored);
      expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, problems: [] });
      const rows = (store: StoreStub) =>
        runInDurableObject(store, (_instance, state) => state.storage.sql.exec(read).toArray());
      const before = await rows(source);
      expect(before.map((r) => [r.id, r.thumbnail_of])).toEqual([
        ["990000000000000070", null],
        ["990000000000000071", "990000000000000070"],
        ["990000000000000072", "990000000000000079"],
      ]);
      expect(await rows(restored)).toEqual(before);
    }, 120_000);

    for (const [name, parentOf, over] of [
      ["another account's video", "others", {}],
      ["a remote video", "remote", {}],
      ["a local image", "image", {}],
      ["no row", "none", {}],
      ["a retired child that keeps its url", "none", { gc_at: T }],
      ["a retired child never completed", "none", { gc_at: T, url: "", processed: 0 }],
    ] as const) {
      for (const order of parentOf === "none"
        ? (["child first"] as const)
        : (["child first", "parent first"] as const)) {
        it(`refuses ${name} (${order}) as thumbnail-link-invalid`, async () => {
          const source = await seeded(0);
          await runInDurableObject(source, (_instance, state) => {
            const sql = state.storage.sql;
            const { local, remote } = accounts(sql);
            const [childId, parentId] =
              order === "child first"
                ? ["990000000000000073", "990000000000000074"]
                : ["990000000000000076", "990000000000000075"];
            const parent = {
              others: { account_id: remote, type: "video", file_token: "o".repeat(43) },
              remote: { account_id: local, type: "video", file_token: null },
              image: { account_id: local, type: "image", file_token: "i".repeat(43) },
              none: null,
            }[parentOf];
            if (parent !== null) {
              media(sql, { id: parentId, url: "https://kopje.test/p", ...parent });
            }
            media(sql, child(childId, local, parentId, over));
          });
          const { text } = await dumpViaRpc(source);
          const target = await migratedStore();
          await copyConfig(source, target);
          const { id, report } = await importViaRpc(target, text);
          expect(report).toMatchObject({ ok: false });
          expect(JSON.stringify(report)).toMatch(/thumbnail-link-invalid/);
          // The delete trigger dooms a current child whose parent row the reset deletes first.
          expect(await resetImport(target, id)).toMatchObject({ ok: true, done: true });
          const left = await runInDurableObject(target, (_instance, state) =>
            state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM media_attachments").one(),
          );
          expect(left.n).toBe(0);
        }, 120_000);
      }
    }

    // 0123 is found by name, so later migrations leave the case as it is.
    it("refuses a dump of 0122 at 0123, and upgrades one restored at 0122 with every row kept", async () => {
      const { text } = await dumpViaRpc(await seeded(0));
      const header = splitDump(text).header as { migrations: { name: string }[] };
      const thumbnails = MIGRATION_NAMES.indexOf("0123_media_thumbnails");
      expect(header.migrations[thumbnails]?.name).toBe("0123_media_thumbnails");
      const at0122 = { ...header, migrations: header.migrations.slice(0, thumbnails) };
      expect(at0122.migrations.at(-1)?.name).toMatch(/^0122_/);
      const target = await migratedStore();
      await ensureAdmin(target);
      expect(await target.importBegin(BUILD, ACCESS, at0122)).toMatchObject({ code: "migrations-differ" });

      let before: Record<string, SqlStorageValue>[] = [];
      await restoredBefore(
        "0123_media_thumbnails",
        (sql) => {
          sql.exec(
            "INSERT INTO accounts (id, uri, username) VALUES ('190000000000000005', 'https://kopje.test/u', 'u')",
          );
          sql.exec(
            `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, created_at)
						VALUES ('990000000000000080', '190000000000000005', 'video', 'https://kopje.test/v', ?, 1, ?),
							('990000000000000081', '190000000000000005', 'image', 'https://kopje.test/i', ?, 1, ?)`,
            "v".repeat(43),
            T,
            "i".repeat(43),
            T,
          );
          before = sql.exec("SELECT * FROM media_attachments ORDER BY id").toArray();
        },
        async (sql, upgrade) => {
          expect(await upgrade()).toMatchObject({ ok: true, applied: ["0123_media_thumbnails"] });
          expect(sql.exec("SELECT * FROM media_attachments ORDER BY id").toArray()).toEqual(
            before.map((row) => ({ ...row, thumbnail_of: null })),
          );
        },
      );
    }, 120_000);
  });

  // Bob is seedStore's remote account; his sync and lease are kept as dumped.
  describe("pending moves (0125_account_move_pending)", () => {
    const BOB = "110000000000000002";
    const pendingBob = (
      sql: SqlStorage,
      movedTo: string,
      sync: { generation: number; read_through: number } | null,
    ) => {
      sql.exec(
        "UPDATE accounts SET raw = ?, move_pending = 1 WHERE id = ?",
        JSON.stringify({ id: "https://remote.test/users/bob", type: "Person", movedTo }),
        BOB,
      );
      if (sync !== null) {
        sql.exec(
          `INSERT INTO collection_syncs (account_id, due_at, token, attempts, generation, read_through)
					VALUES (?, 1760227200000, 'lease', 3, ?, ?)`,
          BOB,
          sync.generation,
          sync.read_through,
        );
      }
    };
    const read =
      "SELECT a.move_pending, c.* FROM accounts a LEFT JOIN collection_syncs c ON c.account_id = a.id WHERE a.id = ?";

    it("keeps a pending account with its unread sync and its lease", async () => {
      const source = await seeded(0);
      await runInDurableObject(source, (_instance, state) =>
        pendingBob(state.storage.sql, "https://other.test/users/dest", { generation: 2, read_through: 1 }),
      );
      const { text } = await dumpViaRpc(source);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
      const rows = (store: StoreStub) =>
        runInDurableObject(store, (_instance, state) => state.storage.sql.exec(read, BOB).toArray());
      expect(await rows(target)).toEqual(await rows(source));
      expect(await rows(target)).toMatchObject([{ move_pending: 1, token: "lease", attempts: 3, generation: 2 }]);
    }, 120_000);

    for (const [name, movedTo, sync] of [
      ["no sync", "https://other.test/users/dest", null],
      ["a sync read through", "https://other.test/users/dest", { generation: 2, read_through: 2 }],
      ["a movedTo the sync may not fetch", "http://other.test/users/dest", { generation: 2, read_through: 1 }],
      ["a movedTo on the instance's own origin", "https://kopje.test/users/dest", { generation: 2, read_through: 1 }],
    ] as const) {
      it(`refuses a pending account with ${name} as move-pending-invalid`, async () => {
        const source = await seeded(0);
        await runInDurableObject(source, (_instance, state) => pendingBob(state.storage.sql, movedTo, sync));
        const { text } = await dumpViaRpc(source);
        const target = await migratedStore();
        await copyConfig(source, target);
        const { report } = await importViaRpc(target, text);
        expect(report).toMatchObject({ ok: false });
        expect(JSON.stringify(report)).toMatch(/move-pending-invalid: accounts '110000000000000002'/);
      }, 120_000);
    }

    it("upgrades a dump restored at 0124 with every account not pending", async () => {
      await restoredBefore(
        "0125_account_move_pending",
        (sql) => {
          sql.exec(
            `INSERT INTO accounts (id, uri, username, domain, raw) VALUES ('190000000000000006', 'https://r.test/u', 'u',
							'r.test', ?)`,
            JSON.stringify({ id: "https://r.test/u", type: "Person", movedTo: "https://other.test/users/dest" }),
          );
          sql.exec("INSERT INTO collection_syncs (account_id, due_at) VALUES ('190000000000000006', 0)");
        },
        async (sql, upgrade) => {
          expect(await upgrade()).toMatchObject({ ok: true, applied: ["0125_account_move_pending"] });
          expect(sql.exec("SELECT id, move_pending FROM accounts ORDER BY id").toArray()).toEqual([
            { id: "190000000000000006", move_pending: 0 },
          ]);
        },
      );
    }, 120_000);
  });

  it(`restores a dump taken before ${FOCUS_GIVEN}, which then upgrades through it and exports again`, async () => {
    const restored = await restoredBefore(
      FOCUS_GIVEN,
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES ('190000000000000004', 'https://r.test/u', 'u', 'r.test')",
        );
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, type, url, focus_x, focus_y)
					VALUES ('990000000000000061', '190000000000000004', 'image', 'https://r.test/m/1.png', 0, 0),
						('990000000000000062', '190000000000000004', 'image', 'https://r.test/m/2.png', 0.5, -0.25)`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: [FOCUS_GIVEN] });
        expect(
          sql.exec("SELECT id, focus_x, focus_y, focus_given FROM media_attachments ORDER BY id").toArray(),
        ).toEqual([
          { id: "990000000000000061", focus_x: 0, focus_y: 0, focus_given: 0 },
          { id: "990000000000000062", focus_x: 0.5, focus_y: -0.25, focus_given: 0 },
        ]);
        expect(() => sql.exec("UPDATE media_attachments SET focus_given = 2")).toThrow(
          /media_attachments: focus_given past its stored bound/,
        );
      },
    );
    await runInDurableObject(restored, async (_instance, state) => {
      expect(await upgradeAll(testKernel(state))).toMatchObject({ ok: true });
    });
    const { text } = await dumpViaRpc(restored, 64 * 1024);
    const target = await migratedStore();
    await copyConfig(restored, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
    expect(withoutState(await tableSnapshot(target)).media_attachments).toEqual(
      withoutState(await tableSnapshot(restored)).media_attachments,
    );
  }, 120_000);

  it("round-trips field verification (0066), an open claim too, and refuses values past their bounds on import", async () => {
    const source = await seeded(0);
    const verified = JSON.stringify([["https://site.example/", "2026-10-22T00:00:00.000Z"]]);
    const local = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const id = sql
        .exec<{ account_id: string }>("SELECT account_id FROM local_accounts ORDER BY account_id LIMIT 1")
        .one().account_id;
      sql.exec(
        `UPDATE local_accounts SET links_due_at = 1700000300000, links_hold_until = 1700000300000, links_claim = 7,
					links_attempts = 1, verified_links = ? WHERE account_id = ?`,
        verified,
        id,
      );
      return id;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql
          .exec(
            `SELECT links_due_at, links_hold_until, links_claim, links_attempts, verified_links FROM local_accounts
						WHERE account_id = ?`,
            local,
          )
          .toArray(),
      ).toEqual([
        {
          links_due_at: 1700000300000,
          links_hold_until: 1700000300000,
          links_claim: 7,
          links_attempts: 1,
          verified_links: verified,
        },
      ]);
    });
    const quoted = `'${verified}'`;
    expect(text).toContain(quoted);
    for (const [dump, refusal] of [
      [
        text.replace(quoted, `'${verified.replace(".000Z", ".000")}'`),
        /local_accounts: verified_links past its stored bound/,
      ],
      [text.replace(",7,1,", ",7,3,"), /links_attempts_count/],
      [text.replace(",7,1,", ",-7,1,"), /links_claim_count/],
      [text.replace("1700000300000,1700000300000", "-1,1700000300000"), /links_due_at_time/],
      [text.replace("1700000300000,1700000300000", "1700000300000,-1"), /links_hold_until_time/],
    ] as const) {
      expect(dump).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(refusal);
    }
  }, 120_000);

  it("restores a dump taken before 0066_field_verification, which then upgrades through it", async () => {
    await restoredBefore(
      "0066_field_verification",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, fields)
					VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k', '[{"name":"n","value":"https://a.example/"}]')`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0066_field_verification"] });
        expect(sql.exec("SELECT links_due_at, links_attempts, verified_links FROM local_accounts").toArray()).toEqual([
          { links_due_at: null, links_attempts: 0, verified_links: null },
        ]);
      },
    );
  }, 120_000);

  it("round-trips the values checked and not verified (0076), and refuses a duplicate on import", async () => {
    const source = await seeded(0);
    const unverified = JSON.stringify(["https://a.example/", "https://b.example/"]);
    const local = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const id = sql
        .exec<{ account_id: string }>("SELECT account_id FROM local_accounts ORDER BY account_id LIMIT 1")
        .one().account_id;
      sql.exec("UPDATE local_accounts SET unverified_links = ? WHERE account_id = ?", unverified, id);
      return id;
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    await importViaRpc(restored, text);
    await runInDurableObject(restored, (_instance, state) => {
      expect(
        state.storage.sql.exec("SELECT unverified_links FROM local_accounts WHERE account_id = ?", local).toArray(),
      ).toEqual([{ unverified_links: unverified }]);
    });
    const quoted = `'${unverified}'`;
    expect(text).toContain(quoted);
    const dump = text.replace(quoted, `'${JSON.stringify(["https://a.example/", "https://a.example/"])}'`);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect(String(await rejectionOf(importViaRpc(target, dump)))).toMatch(
      /local_accounts: unverified_links past its stored bound/,
    );
  }, 120_000);

  it("restores a dump taken before 0076_field_link_checks, which then upgrades through it", async () => {
    await restoredBefore(
      "0076_field_link_checks",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, fields)
					VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k', '[{"name":"n","value":"https://a.example/"}]')`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0076_field_link_checks"] });
        expect(sql.exec("SELECT unverified_links FROM local_accounts").toArray()).toEqual([{ unverified_links: null }]);
      },
    );
  }, 120_000);

  it("restores a dump taken before 0098_card_attribution, which then upgrades through it", async () => {
    await restoredBefore(
      "0098_card_attribution",
      (sql) => {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
        );
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES ('100000000000000002', 'https://kopje.test/s/2', '100000000000000001', 'public', 'x',
						'2026-11-16T00:00:00.000Z')`,
        );
        sql.exec(
          `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at)
					VALUES ('100000000000000002', 'https://a.example/', 5, 7, 't', 9)`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0098_card_attribution"] });
        expect(sql.exec("SELECT title, unverified_author_account_id FROM status_cards").toArray()).toEqual([
          { title: "t", unverified_author_account_id: null },
        ]);
      },
    );
  }, 120_000);

  it("restores a dump taken before 0101_pin_refresh, whose sync rows upgrade to pending rows", async () => {
    await restoredBefore(
      "0101_pin_refresh",
      (sql) => {
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain)
					VALUES ('100000000000000001', 'https://remote.example/users/a', 'a', 'remote.example')`,
        );
        sql.exec(
          `INSERT INTO collection_pins_pending (account_id, uri, pinned_at)
					VALUES ('100000000000000001', 'https://remote.example/users/a/statuses/1', '2026-11-16T00:00:00.000Z')`,
        );
      },
      async (sql, upgrade) => {
        expect(await upgrade()).toMatchObject({ ok: true, applied: ["0101_pin_refresh"] });
        expect(sql.exec("SELECT uri, refresh FROM collection_pins_pending").toArray()).toEqual([
          { uri: "https://remote.example/users/a/statuses/1", refresh: 0 },
        ]);
      },
    );
  }, 120_000);

  it("round-trips a card's unverified author (0098), and refuses one past its stored bound on import", async () => {
    const source = await seeded(1);
    const [account, status] = await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const row = sql
        .exec<{ id: string; account_id: string }>("SELECT id, account_id FROM statuses ORDER BY id LIMIT 1")
        .one();
      sql.exec(
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, unverified_author_account_id)
				VALUES (?, 'https://a.example/', 5, 7, 't', 9, ?)`,
        row.id,
        row.account_id,
      );
      return [row.account_id, row.id];
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, problems: [] });
    const authors = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) =>
        state.storage.sql
          .exec(
            "SELECT status_id, unverified_author_account_id AS a, typeof(unverified_author_account_id) AS t FROM status_cards",
          )
          .toArray(),
      );
    expect(await authors(restored)).toEqual([{ status_id: status, a: account, t: "text" }]);
    const line = text.split("\n").find((l) => l.startsWith('INSERT INTO "status_cards"'));
    expect(line).toContain(`'${account}');`);
    // Its title is judged on attached rows only (test/migrations.test.ts "0098_card_attribution").
    const pending = line!
      .replace("'https://a.example/',NULL,5,", "'https://a.example/',5,5,")
      .replace("NULL,NULL,9,0,", "NULL,NULL,NULL,0,");
    expect(pending.match(/NULL/g)?.length).toBe(line!.match(/NULL/g)!.length);
    for (const changed of [
      line!.replace(`'${account}');`, `'${account.slice(1)}');`),
      line!.replace(`'${account}');`, `X'${[...account].map((c) => c.charCodeAt(0).toString(16)).join("")}');`),
      pending,
    ]) {
      expect(changed).not.toBe(line);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, text.replace(line!, changed))))).toMatch(
        /status_cards: a value past its stored bound/,
      );
    }
  }, 120_000);

  it("round-trips collections and a report's collection ids (0100), and refuses a dump past their bounds", async () => {
    const source = await seeded(1);
    const at = "2026-11-16T00:00:00.000Z";
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 26)
				INSERT INTO accounts (id, uri, username) SELECT printf('72%016d', i), 'https://kopje.test/ap/users/m' || i, 'm' || i FROM n`,
      );
      sql.exec(
        `INSERT INTO collections (id, account_id, local, name, description, language, sensitive, discoverable, tag,
					created_at, updated_at)
				VALUES ('730000000000000001', '720000000000000000', 1, 'name', 'about', 'en', 1, 0, 'Tag', ?1, ?1)`,
        at,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25)
				INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
				SELECT printf('74%016d', i), '730000000000000001', printf('72%016d', i), 1, i, ?1, ?1 FROM n`,
        at,
      );
      sql.exec(
        `INSERT INTO reports (account_id, target_account_id, status_ids, collection_ids, uri, created_at)
				VALUES ('720000000000000001', '720000000000000000', '[]', '["730000000000000001"]',
					'https://kopje.test/reports/1', ?1)`,
        at,
      );
    });
    const { text } = await dumpViaRpc(source);
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, problems: [] });
    const rows = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) => {
        const sql = state.storage.sql;
        return [
          sql.exec("SELECT * FROM collections").toArray(),
          sql.exec("SELECT * FROM collection_items ORDER BY id").toArray(),
          sql.exec("SELECT collection_ids FROM reports WHERE collection_ids IS NOT NULL").toArray(),
        ];
      });
    const [collections, items, reports] = await rows(restored);
    expect(collections).toHaveLength(1);
    expect(items).toHaveLength(25);
    expect(reports).toEqual([{ collection_ids: '["730000000000000001"]' }]);
    expect(await rows(restored)).toEqual(await rows(source));

    const item = text
      .split("\n")
      .find((l) => l.startsWith('INSERT INTO "collection_items"') && l.includes("740000000000000025"));
    const report = text.split("\n").find((l) => l.includes(`'["730000000000000001"]'`));
    expect(item).toContain("'720000000000000025'");
    const ids = JSON.stringify(Array.from({ length: 51 }, (_, i) => String(730000000000000001n + BigInt(i))));
    for (const [changed, message] of [
      [
        text.replace(
          item!,
          `${item}\n${item!.replace("740000000000000025", "740000000000000026").replace("'720000000000000025'", "'720000000000000026'")}`,
        ),
        /collection_items: past the live bound/,
      ],
      [
        text.replace(report!, report!.replace(`'["730000000000000001"]'`, `'${ids}'`)),
        /reports: collection_ids past its stored bound/,
      ],
    ] as const) {
      expect(changed).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, changed)))).toMatch(message);
    }
  }, 120_000);

  it("round-trips status references (0120), and refuses an orphan or one past a collection's cap", async () => {
    const source = await seeded(1);
    const at = "2026-11-19T00:00:00.000Z";
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const owner = sql
        .exec<{ id: string }>("SELECT id FROM accounts WHERE domain IS NULL ORDER BY id LIMIT 1")
        .one().id;
      sql.exec(
        `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
				VALUES ('750000000000000001', ?1, 1, 'c', 0, 1, ?2, ?2)`,
        owner,
        at,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_TAGGING_STATUSES + 1})
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT printf('76%016d', i), 'https://kopje.test/ap/o/r' || i, ?1, 'public', '<p>x</p>', ?2 FROM n`,
        owner,
        at,
      );
      sql.exec(
        `INSERT INTO status_collections (status_id, collection_id)
				SELECT id, '750000000000000001' FROM statuses WHERE id GLOB '76*' AND id <> printf('76%016d', ?1)`,
        MAX_TAGGING_STATUSES + 1,
      );
    });
    const { text } = await dumpViaRpc(source);
    const header = splitDump(text).header as { tables: { name: string; key: string[]; order: unknown }[] };
    const order = header.tables.map((t) => t.name);
    // An import's reset deletes the table before both parents.
    expect(order.indexOf("status_collections")).toBeGreaterThan(order.indexOf("statuses"));
    expect(order.indexOf("status_collections")).toBeGreaterThan(order.indexOf("collections"));
    expect(header.tables.find((t) => t.name === "status_collections")).toMatchObject({
      order: { by: "key", columns: ["status_id", "collection_id"] },
      key: ["status_id", "collection_id"],
    });
    const restored = await migratedStore();
    await copyConfig(source, restored);
    expect((await importViaRpc(restored, text)).report).toMatchObject({ ok: true, problems: [] });
    const rows = (store: StoreStub) =>
      runInDurableObject(store, (_instance, state) =>
        state.storage.sql.exec("SELECT * FROM status_collections ORDER BY status_id").toArray(),
      );
    expect(await rows(restored)).toHaveLength(MAX_TAGGING_STATUSES);
    expect(await rows(restored)).toEqual(await rows(source));

    const line = text.split("\n").find((l) => l.startsWith('INSERT INTO "status_collections"'))!;
    const status = /'(76\d{16})'/.exec(line)![1]!;
    const extra = (changed: string) => text.replace(line, `${line}\n${changed}`);
    for (const [changed, message] of [
      [extra(line.replace(status, "769999999999999999")), /FOREIGN KEY|foreign/i],
      [
        extra(
          line
            .replace(status, `76${String(MAX_TAGGING_STATUSES + 1).padStart(16, "0")}`)
            .replace("750000000000000001", "759999999999999999"),
        ),
        /FOREIGN KEY|foreign/i,
      ],
      [
        extra(line.replace(status, `76${String(MAX_TAGGING_STATUSES + 1).padStart(16, "0")}`)),
        /status_collections: past the per-collection bound/,
      ],
    ] as const) {
      expect(changed).not.toBe(text);
      const target = await migratedStore();
      await copyConfig(source, target);
      expect(String(await rejectionOf(importViaRpc(target, changed)))).toMatch(message);
    }
  }, 120_000);

  it("writes the documented format and leaves out bookkeeping", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^-- kopje-dump-header \{"format":1,/);
    expect(lines.at(-2)).toBe("-- kopje-dump-end");
    expect(text).toContain(`CAST(X'6E756C00696E7369646520277127203B0A' AS TEXT)`);
    expect(text).toContain(`X'000102FF270A'`);
    expect(text).toMatch(
      /^UPDATE "statuses" SET "reblog_of_id"=NULL,"in_reply_to_id"='110000000000000011' WHERE "id"='110000000000000010';$/m,
    );
    expect(text).toMatch(/^INSERT INTO "sqlite_sequence" \("name","seq"\) VALUES \('notifications',9\);$/m);
    expect(text).toMatch(
      /^INSERT INTO "kopje_state" \("name","value"\) VALUES \('last_local_id','110000000000000099'\);$/m,
    );
    expect(text).not.toContain("source-only");
    expect(text).not.toContain("kopje_migrations");
    expect(text).not.toContain("_cf_");
    const header = splitDump(text).header as { tables: { name: string }[]; migrations: { name: string }[] };
    expect(header.migrations.map((m) => m.name)).toEqual(MIGRATION_NAMES);
    const order = header.tables.map((t) => t.name);
    expect(order.indexOf("accounts")).toBeLessThan(order.indexOf("local_accounts"));
    expect(order.indexOf("statuses")).toBeLessThan(order.indexOf("status_tags"));
    expect(order.at(-1)).toBe("sqlite_sequence");
  });

  it("resumes from a saved cursor with no gap and no overlap", async () => {
    const source = await seeded(40);
    const straight = splitDump((await dumpViaRpc(source, 2048)).text);

    const started = await source.dumpStart(BUILD);
    if (!started.ok) throw new Error(started.message);
    let cursor: DumpCursor = started.cursor;
    const body: string[] = [];
    let step = 0;
    for (;;) {
      const next = await source.dumpNext(BUILD, cursor, 2048);
      if (!next.ok) throw new Error(next.message);
      step++;
      if (step === 4) {
        const again = await source.dumpNext(BUILD, cursor, 2048);
        if (!again.ok) throw new Error(again.message);
        expect(again.chunk).toEqual(next.chunk);
        expect(again.cursor).toEqual(next.cursor);
      }
      body.push(new TextDecoder().decode(next.chunk));
      cursor = next.cursor;
      if (next.done) break;
    }
    const finished = await source.dumpFinish(BUILD, cursor);
    if (!finished.ok || finished.trailer === null) throw new Error("finish failed");

    expect(body.join("")).toBe(straight.body);
    expect(finished.trailer).toEqual(straight.trailer);
    const inserts = body
      .join("")
      .split("\n")
      .filter((l) => l.startsWith("INSERT"));
    expect(new Set(inserts).size).toBe(inserts.length);
  });

  it("freezes session writes, writes and the upgrade alarm, but not reads", async () => {
    const store = await seeded(0);
    const started = await store.dumpStart(BUILD);
    if (!started.ok) throw new Error(started.message);

    await runInDurableObject(store, async (_instance, state) => {
      const kernel = testKernel(state);
      expect(await kernel.execute(BUILD, readSettings, undefined)).toBeGreaterThan(0);
      await expect(kernel.execute(BUILD, sessionWrite, "login")).rejects.toThrow("dump-in-progress");
      await expect(kernel.execute(BUILD, writeSetting, "post")).rejects.toThrow("dump-in-progress");
    });
    const delete_ = { type: "Delete" as const, id: "https://remote.example/d", object: "https://remote.example/o" };
    const inbox = toStoreUnavailable(
      await rejectionOf(
        store.receiveActivity(BUILD, {
          now: 1,
          origin: "https://kopje.test",
          actorUri: "https://remote.example/users/a",
          actor: null,
          actorRevision: null,
          activity: delete_,
        }),
      ),
    );
    expect(inbox?.reason).toBe("dump-in-progress");
    expect(await store.health(BUILD)).toMatchObject({ readonly: true, dump: { id: started.cursor.dump } });

    expect(await store.dumpFinish(BUILD, started.cursor, true)).toMatchObject({ ok: true, aborted: true });
    await runInDurableObject(store, async (_instance, state) => {
      await testKernel(state).execute(BUILD, sessionWrite, "login");
    });
  });

  it("defers a pending upgrade while frozen and resumes it after the dump", async () => {
    const store = freshStore();
    const started = await store.dumpStart(BUILD);
    if (!started.ok) throw new Error(started.message);
    await runInDurableObject(store, async (_instance, state) => {
      const result = await upgradeAll(testKernel(state));
      expect(result).toMatchObject({ ok: false, reason: "dump-in-progress" });
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM kopje_migrations").one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + 60_000);
    });
    expect(await store.dumpFinish(BUILD, started.cursor, true)).toMatchObject({ ok: true });
    // Finishing the dump schedules the deferred upgrade at once instead of after the lease.
    await runInDurableObject(store, async (_instance, state) => {
      const alarm = await state.storage.getAlarm();
      expect(alarm === null || alarm <= Date.now() + 1000).toBe(true);
    });
    await driveUpgrade(store);
    expect(await store.health(BUILD)).toMatchObject({ schema: { status: "current" }, readonly: false });
  });

  it("releases the freeze when the lease expires and refuses to continue that dump", async () => {
    const store = await seeded(0);
    const t0 = Date.parse("2026-10-12T00:00:00Z");
    await runInDurableObject(store, async (_instance, state) => {
      const early = admin(state, { now: () => t0 });
      const started = await early.dumpStart(30);
      if (!started.ok) throw new Error(started.message);
      const frozen = testKernel(state, undefined, { now: () => t0 + 29_000 });
      await expect(frozen.execute(BUILD, writeSetting, "a")).rejects.toThrow("dump-in-progress");

      const late = admin(state, { now: () => t0 + 31_000 });
      await testKernel(state, undefined, { now: () => t0 + 31_000 }).execute(BUILD, writeSetting, "b");
      expect(await late.dumpNext(started.cursor)).toMatchObject({ ok: false, code: "dump-lease-expired" });
      expect(await late.dumpStart()).toMatchObject({ ok: true });
    });
  });

  it("refuses a second dump while the first holds the lease", async () => {
    const store = await seeded(0);
    expect(await store.dumpStart(BUILD)).toMatchObject({ ok: true });
    expect(await store.dumpStart(BUILD)).toMatchObject({ ok: false, code: "dump-in-progress" });
  });
});

describe("import", () => {
  it("resumes after an interruption from the recorded chunk", async () => {
    const { text } = await dumpViaRpc(await seeded(), 4096);
    const chunks = await importChunks(text, 4096);
    expect(chunks.length).toBeGreaterThan(4);
    const target = await migratedStore();
    const id = await beginImport(target, text);
    let digest = "";
    for (const [i, chunk] of chunks.slice(0, 3).entries()) {
      expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
      digest = new Sha256().update(digest).update(chunk).hex();
    }

    const resumed = await target.importBegin(BUILD, ACCESS, splitDump(text).header);
    expect(resumed).toMatchObject({ ok: true, resumed: true, progress: { id, lastSeq: 3, digest } });
    expect(await target.importChunk(BUILD, ACCESS, id, 3, chunks[2]!)).toMatchObject({ ok: true, duplicate: true });
    expect(await target.importChunk(BUILD, ACCESS, id, 5, chunks[4]!)).toMatchObject({
      ok: false,
      code: "out-of-order",
    });
    for (const [i, chunk] of chunks.entries()) {
      if (i >= 3) {
        expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true, duplicate: false });
      }
    }
    expect(await finishImport(target, id, text)).toMatchObject({ ok: true });
  });

  it("reports a chunk that failed after committing as applied, and verify catches a stray durable write", async () => {
    const source = await seeded();
    const { text } = await dumpViaRpc(source, 4096);
    const chunks = await importChunks(text, 4096);
    const target = await migratedStore();
    await copyConfig(source, target);
    const id = await beginImport(target, text);

    await runInDurableObject(target, async (_instance, state) => {
      const faulty = admin(state, {
        inject: (point, sql) => {
          if (point === "import-chunk-in-transaction") {
            sql.exec("INSERT INTO instance_settings (name, value) VALUES ('stray', 'x')");
          }
          if (point === "import-chunk-after-commit") {
            throw new Error("Durable Object storage operation exceeded timeout which caused object to be reset.");
          }
        },
      });
      const result = await faulty.importChunk(BUILD, ACCESS, id, 1, chunks[0]!);
      expect(result).toMatchObject({ ok: false, code: "chunk-failed", applied: true, progress: { lastSeq: 1 } });
    });
    for (const [i, chunk] of chunks.entries()) {
      if (i >= 1) {
        expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
      }
    }
    const report = await finishImport(target, id, text);
    expect(report).toMatchObject({ ok: false });
    expect(report?.problems.join("\n")).toMatch(/instance_settings/);
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { state: "failed" } });
    expect(toStoreUnavailable(await rejectionOf(target.setupState(BUILD)))?.reason).toBe("import-in-progress");

    const reset = await resetImport(target, id);
    expect(reset).toMatchObject({ ok: true, done: true });
    expect(await target.importProgress(BUILD, ACCESS)).toEqual({ progress: null });
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true });
    expect(await target.setupState(BUILD)).toEqual({ complete: true });
  });

  it("reports a rolled-back chunk as not applied", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const chunks = await importChunks(text, 1 << 20);
    const target = await migratedStore();
    const id = await beginImport(target, text);
    await runInDurableObject(target, async (_instance, state) => {
      const failing = admin(state, {
        inject: (point) => {
          if (point === "import-chunk-in-transaction") throw new Error("boom");
        },
      });
      expect(await failing.importChunk(BUILD, ACCESS, id, 1, chunks[0]!)).toMatchObject({
        ok: false,
        applied: false,
        progress: { lastSeq: 0 },
      });
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM accounts").one().n).toBe(0);
    });
  });

  it("accepts only an empty Store with the same migrations and tables", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const header = splitDump(text).header as { migrations: { checksum: string }[]; tables: { columns: string[] }[] };

    const withData = await seeded(0);
    await ensureAdmin(withData);
    expect(await withData.importBegin(BUILD, ACCESS, header)).toMatchObject({ code: "not-empty" });
    const target = await migratedStore();
    await ensureAdmin(target);
    const otherChecksum = { ...header, migrations: [{ ...header.migrations[0], checksum: "x" }] };
    expect(await target.importBegin(BUILD, ACCESS, otherChecksum)).toMatchObject({ code: "migrations-differ" });
    const otherColumns = {
      ...header,
      tables: header.tables.map((t, i) => (i === 0 ? { ...t, columns: [...t.columns, "extra"] } : t)),
    };
    expect(await target.importBegin(BUILD, ACCESS, otherColumns)).toMatchObject({ code: "catalog-differs" });
    expect(await target.importBegin(BUILD, ACCESS, { format: 2 })).toMatchObject({ code: "invalid-header" });
    expect(toStoreUnavailable(await rejectionOf(target.importBegin("other-build", ACCESS, header)))?.reason).toBe(
      "version-mismatch",
    );
  });

  it("refuses statements outside the templates without applying anything", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    const evil = new TextEncoder().encode(
      `INSERT INTO "instance_settings" ("name","value") VALUES ('a','b');\nDELETE FROM "accounts";\n`,
    );
    expect(await target.importChunk(BUILD, ACCESS, id, 1, evil)).toMatchObject({ ok: false, code: "invalid-chunk" });
    const state = new TextEncoder().encode(`INSERT INTO "kopje_state" ("name","value") VALUES ('hold','{}');\n`);
    expect(await target.importChunk(BUILD, ACCESS, id, 1, state)).toMatchObject({
      ok: false,
      code: "state-not-allowed",
    });
    for (const value of [
      { id: "1" },
      ["1", "2", "1"],
      Array.from({ length: MAX_PROFILE_UPDATES + 1 }, (_, i) => String(i)),
    ]) {
      const profiles = new TextEncoder().encode(
        `INSERT INTO "kopje_state" ("name","value") VALUES ('profile_updates','${JSON.stringify(value)}');\n`,
      );
      expect(await target.importChunk(BUILD, ACCESS, id, 1, profiles)).toMatchObject({
        ok: false,
        code: "state-invalid",
      });
    }
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { lastSeq: 0, statements: 0 } });
  });

  // A dump written before profile_updates was restorable declares only last_local_id.
  it("accepts a dump that restores fewer kopje_state names, and only those", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const header = splitDump(text).header as { tables: TableSpec[] };
    const only = (values: string[]) => ({
      ...header,
      tables: header.tables.map((t) => (t.name === "kopje_state" ? { ...t, only: { column: "name", values } } : t)),
    });
    const unknown = await migratedStore();
    await ensureAdmin(unknown);
    expect(await unknown.importBegin(BUILD, ACCESS, only(["last_local_id", "profile_updates", "hold"]))).toMatchObject({
      code: "catalog-differs",
    });

    const target = await migratedStore();
    await ensureAdmin(target);
    const begun = await target.importBegin(BUILD, ACCESS, only(["last_local_id"]));
    if (!begun.ok) {
      throw new Error(begun.code);
    }
    const id = begun.progress.id;
    const profiles = new TextEncoder().encode(
      `INSERT INTO "kopje_state" ("name","value") VALUES ('profile_updates','["1"]');\n`,
    );
    expect(await target.importChunk(BUILD, ACCESS, id, 1, profiles)).toMatchObject({
      ok: false,
      code: "state-not-allowed",
    });
    const last = new TextEncoder().encode(
      `INSERT INTO "kopje_state" ("name","value") VALUES ('last_local_id','110000000000000001');\n`,
    );
    expect(await target.importChunk(BUILD, ACCESS, id, 1, last)).toMatchObject({ ok: true });
  });

  it("refuses to reset a serving Store", async () => {
    const store = await seeded(0);
    await ensureAdmin(store);
    expect(await store.importReset(BUILD, ACCESS)).toMatchObject({ ok: false, code: "import-id-required" });
    expect(await store.importReset(BUILD, ACCESS, "no-such-import")).toMatchObject({
      ok: false,
      code: "import-not-found",
    });
    expect(await store.setupState(BUILD)).toEqual({ complete: true });
  });

  it("opens IMPORT_TOKEN only in bootstrap and continues a token import only by its session", async () => {
    const empty = await migratedStore();
    expect(await empty.adminGate(BUILD)).toMatchObject({ bootstrap: true });
    const configured = await migratedStore();
    await setAccess(configured);
    expect(await configured.adminGate(BUILD)).toMatchObject({ bootstrap: false });

    const source = await seeded(0);
    await setAccess(source);
    const { text } = await dumpViaRpc(source);
    const header = splitDump(text).header;
    expect(await (await seeded(0)).importBegin(BUILD, TOKEN, header)).toMatchObject({ code: "not-bootstrap" });
    const target = await migratedStore();
    const begun = await target.importBegin(BUILD, TOKEN, header);
    if (!begun.ok || begun.session === undefined) throw new Error("no session");
    const session = { kind: "import-session", secret: begun.session } as const;
    for (const [i, chunk] of (await importChunks(text, 1 << 20)).entries()) {
      expect(await target.importChunk(BUILD, session, begun.progress.id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    expect(await target.adminGate(BUILD)).toMatchObject({ bootstrap: false, access: { adminAud: null } });
    expect(await target.importFinish(BUILD, session, begun.progress.id, splitDump(text).trailer)).toMatchObject({
      ok: true,
    });
    expect(await target.importVerify(BUILD, session, begun.progress.id)).toMatchObject({ report: { ok: true } });
    expect(await target.adminGate(BUILD)).toMatchObject({ bootstrap: true, access: { adminAud: null } });
  });
});

// RES-6, DATA-3: SQLite rewrites the whole row a link statement changes, so links are staged with their chunk and
// applied in verify steps bounded by the bytes they rewrite.
describe("import work per call", () => {
  const ROW = 300_000;

  function statusId(n: number): string {
    return String(130_000_000_000_000_000n + BigInt(n));
  }

  async function largeReplies(replies: number): Promise<StoreStub> {
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      const account = sql.exec<{ id: string }>("SELECT id FROM accounts WHERE domain = 'remote.test'").one().id;
      const insert = (n: number, replyTo: number | null) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, in_reply_to_uri, in_reply_to_id, visibility, search_text, published_at)
					 VALUES (?, ?, ?, ?, ?, 'public', ?, '2026-10-12T00:00:00.000Z')`,
          statusId(n),
          `https://remote.test/s/large-${n}`,
          account,
          replyTo === null ? null : `https://remote.test/s/large-${replyTo}`,
          replyTo === null ? null : statusId(replyTo),
          `${n} ${"x".repeat(ROW)}`,
        );
      insert(0, null);
      for (let n = 1; n <= replies; n++) {
        insert(n, 0);
      }
    });
    return source;
  }

  async function linkedReplies(store: StoreStub): Promise<number> {
    return runInDurableObject(
      store,
      (_instance, state) =>
        state.storage.sql
          .exec<{
            n: number;
          }>("SELECT count(*) AS n FROM statuses WHERE uri LIKE '%/large-%' AND in_reply_to_id IS NOT NULL")
          .one().n,
    );
  }

  it("stages links with their chunk and applies them in verify steps bounded by the rows they rewrite", async () => {
    const replies = 8;
    const { text } = await dumpViaRpc(await largeReplies(replies));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    for (const [i, chunk] of (await importChunks(text, 1 << 20)).entries()) {
      expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    expect(await linkedReplies(target)).toBe(0);
    expect(await target.importFinish(BUILD, ACCESS, id, splitDump(text).trailer)).toMatchObject({ ok: true });

    const budget = ROW + ROW / 2;
    await runInDurableObject(target, async (_instance, state) => {
      const linkedNow = () =>
        state.storage.sql
          .exec<{
            n: number;
          }>("SELECT count(*) AS n FROM statuses WHERE uri LIKE '%/large-%' AND in_reply_to_id IS NOT NULL")
          .one().n;
      let linked = 0;
      let steps = 0;
      for (;;) {
        const step = await admin(state).importVerify(BUILD, ACCESS, id, budget);
        if (!step.ok) throw new Error(step.message);
        expect(linkedNow() - linked, `step ${steps}`).toBeLessThanOrEqual(2);
        linked = linkedNow();
        steps++;
        if (step.done) {
          expect(step.report).toMatchObject({ ok: true });
          break;
        }
      }
      expect(linked).toBe(replies);
      expect(steps).toBeGreaterThanOrEqual(replies / 2);
    });
  });

  it("reads staged links one at a time, stopping at the step budget", async () => {
    const replies = 6;
    const { text } = await dumpViaRpc(await largeReplies(replies));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    for (const [i, chunk] of (await importChunks(text, 1 << 20)).entries()) {
      expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    await runInDurableObject(target, (_instance, state) => {
      const batches: number[] = [];
      const sql = new Proxy(state.storage.sql, {
        get(target, property) {
          if (property !== "exec") {
            const value = Reflect.get(target, property) as unknown;
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          }
          return (query: string, ...bindings: SqlStorageValue[]) => {
            const cursor = target.exec(query, ...bindings);
            if (!query.startsWith("SELECT name, value FROM kopje_state")) {
              return cursor;
            }
            const rows = cursor.toArray();
            batches.push(rows.length);
            return { toArray: () => rows };
          };
        },
      });
      const tables = (splitDump(text).header as { tables: TableSpec[] }).tables;
      expect(applyStagedLinks(sql, tables, ROW, MAX_IMPORT_CHUNK_STATEMENTS)).toBe(true);
      expect(Math.max(...batches)).toBe(1);
      const linked = state.storage.sql
        .exec<{
          n: number;
        }>("SELECT count(*) AS n FROM statuses WHERE in_reply_to_id IS NOT NULL OR reblog_of_id IS NOT NULL")
        .one().n;
      expect(batches.length).toBe(linked);
    });
  });

  it("refuses a link longer than a link can be with its chunk", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    const reply = /^UPDATE "statuses" SET "reblog_of_id"=NULL,"in_reply_to_id"=('\d+') WHERE "id"=('\d+');$/m.exec(
      text,
    );
    if (reply === null) throw new Error("no reply link in the dump");
    const long = `UPDATE "statuses" SET "reblog_of_id"=NULL,"in_reply_to_id"='${"9".repeat(MAX_LINK_STATEMENT_BYTES)}' WHERE "id"=${reply[2]};\n`;
    expect(await target.importChunk(BUILD, ACCESS, id, 1, new TextEncoder().encode(long))).toMatchObject({
      ok: false,
      code: "link-too-large",
    });
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { lastSeq: 0, statements: 0 } });
  });

  it("refuses a link to a missing row with its chunk", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    const link = new TextEncoder().encode(
      `UPDATE "statuses" SET "reblog_of_id"=NULL,"in_reply_to_id"=NULL WHERE "id"='${statusId(1)}';\n`,
    );
    expect(await target.importChunk(BUILD, ACCESS, id, 1, link)).toMatchObject({
      ok: false,
      code: "link-target-missing",
    });
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { lastSeq: 0, statements: 0 } });
  });

  it("refuses verification when a staged link breaks a constraint", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    // The trailer's body fields follow the edit, so the import reaches verification.
    const reply = /^UPDATE "statuses" SET "reblog_of_id"=NULL,"in_reply_to_id"=('\d+') /m.exec(text);
    if (reply === null) throw new Error("no reply link in the dump");
    const edited = text.replace(reply[0], reply[0].replace('"reblog_of_id"=NULL', `"reblog_of_id"=${reply[1]}`));
    const { body, trailer } = splitDump(edited) as { body: string; trailer: DumpTrailer };
    const bytes = new TextEncoder().encode(body);
    const fixed = {
      ...trailer,
      body: { ...trailer.body, bytes: bytes.byteLength, sha256: new Sha256().update(bytes).hex() },
    };
    const target = await migratedStore();
    const id = await beginImport(target, edited);
    for (const [i, chunk] of (await importChunks(edited, 1 << 20)).entries()) {
      expect(await target.importChunk(BUILD, ACCESS, id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    expect(await target.importFinish(BUILD, ACCESS, id, fixed)).toMatchObject({ ok: true });
    expect(await target.importVerify(BUILD, ACCESS, id)).toMatchObject({ ok: false, code: "link-failed" });
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { state: "finished" } });
    expect(await resetImport(target, id)).toMatchObject({ ok: true, done: true });
  });

  it("refuses a chunk over the statement or byte bound without applying it", async () => {
    const { text } = await dumpViaRpc(await seeded(0));
    const target = await migratedStore();
    const id = await beginImport(target, text);
    const row = (key: string, value: string) =>
      `INSERT INTO "fedify_kv" ("key","value","expires_at") VALUES ('["${key}"]','"${value}"',NULL);\n`;
    const encode = (lines: string[]) => new TextEncoder().encode(lines.join(""));
    const many = Array.from({ length: MAX_IMPORT_CHUNK_STATEMENTS + 1 }, (_, n) => row(`k${n}`, "1"));
    expect(await target.importChunk(BUILD, ACCESS, id, 1, encode(many))).toMatchObject({
      ok: false,
      code: "chunk-too-large",
    });
    const half = "v".repeat(IMPORT_CHUNK_WORK_BYTES / 2);
    expect(await target.importChunk(BUILD, ACCESS, id, 1, encode([row("a", half), row("b", half)]))).toMatchObject({
      ok: false,
      code: "chunk-too-large",
    });
    expect(await target.importProgress(BUILD, ACCESS)).toMatchObject({ progress: { lastSeq: 0, statements: 0 } });
    expect(await target.importChunk(BUILD, ACCESS, id, 1, encode(many.slice(1)))).toMatchObject({ ok: true });
  });
});

describe("maintenance flag", () => {
  it("lets reads and sessions through and refuses other writes", async () => {
    const store = await seeded(0);
    expect(await store.setMaintenance(BUILD, true)).toEqual({ maintenance: true });
    await runInDurableObject(store, async (_instance, state) => {
      const kernel = testKernel(state);
      await kernel.execute(BUILD, readSettings, undefined);
      await kernel.execute(BUILD, sessionWrite, "login");
      await expect(kernel.execute(BUILD, writeSetting, "post")).rejects.toThrow("kopje-maintenance: maintenance");
    });
    expect(await store.health(BUILD)).toMatchObject({ maintenance: true, readonly: true });
    await store.setMaintenance(BUILD, false);
    await runInDurableObject(store, (_instance, state) => testKernel(state).execute(BUILD, writeSetting, "post"));
  });
});

async function driveUpgrade(store: StoreStub): Promise<void> {
  for (let n = 0; n < 1000; n += 1) {
    if (!(await runDurableObjectAlarm(store))) {
      return;
    }
  }
  throw new Error("the upgrade's alarm never stopped");
}

describe("upgrade retry", () => {
  it("re-runs a held upgrade of the same build without a deploy", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const failing = testKernel(state, undefined, {
        inject: (phase) => {
          if (phase === "apply") throw new Error("boom");
        },
      });
      expect(await upgradeAll(failing)).toMatchObject({ ok: false, reason: "upgrade-failed" });
    });
    expect(await store.health(BUILD)).toMatchObject({ hold: "upgrade-failed" });
    expect(toStoreUnavailable(await rejectionOf(store.retryUpgrade("other")))?.reason).toBe("version-mismatch");
    expect(await store.retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
    expect(await store.health(BUILD)).toMatchObject({ hold: null, upgrading: true });
    await driveUpgrade(store);
    expect(await store.health(BUILD)).toMatchObject({ hold: null, readonly: false, schema: { status: "current" } });
    expect((await store.health(BUILD)).schema.applied).toEqual(MIGRATION_NAMES);
  });
});

describe("read-only SQL", () => {
  it("returns rows and encodes blobs", async () => {
    const store = await seeded(0);
    expect(await store.query(BUILD, "SELECT fragment, spool_id FROM inbound_spool")).toEqual({
      ok: true,
      columns: ["fragment", "spool_id"],
      rows: [[{ blob: "000102ff270a" }, "s1"]],
      truncated: false,
    });
    expect(await store.query(BUILD, "SELECT id FROM accounts", 1)).toMatchObject({
      rows: [[expect.any(String)]],
      truncated: true,
    });
  });

  it("refuses writes and tricks and leaves the data unchanged", async () => {
    const store = await seeded(0);
    const before = await tableSnapshot(store);
    for (const sql of [
      "DELETE FROM accounts",
      "WITH x AS (SELECT 1) DELETE FROM accounts",
      "SELECT 1; DELETE FROM accounts",
      "/* SELECT */ DELETE FROM accounts",
      "-- x\nUPDATE accounts SET note = 1",
      "PRAGMA foreign_keys = OFF",
      "ATTACH DATABASE 'x' AS y",
      "SELECT * FROM accounts; DROP TABLE accounts",
    ]) {
      expect(await store.query(BUILD, sql), sql).toMatchObject({ ok: false, code: "not-read-only" });
    }
    expect(await store.query(BUILD, "SELECT * FROM nope")).toMatchObject({ ok: false, code: "query-failed" });
    expect(await tableSnapshot(store)).toEqual(before);
  });
});

// ID-5. Configuration is never imported, so the domain is the Store's own.
describe("a local username that is the instance domain", () => {
  async function restoreInto(domain: string, username: string) {
    const source = await seeded(0);
    await runInDurableObject(source, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE accounts SET username = ? WHERE uri = 'https://kopje.test/ap/users/alice'",
        username,
      );
    });
    const { text } = await dumpViaRpc(source, 4096);
    const into = await migratedStore();
    await copyConfig(source, into);
    await runInDurableObject(into, (_instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES ('domain', ?)", domain);
    });
    return { into, ...(await importViaRpc(into, text)) };
  }

  it.each(["kopje.test", "Kopje.TEST"])(
    "refuses at verification a dump whose local account is named %s",
    async (name) => {
      const { into, id, report } = await restoreInto("kopje.test", name);
      expect(report).toMatchObject({
        ok: false,
        problems: [expect.stringContaining("local account 110000000000000001 is the instance domain")],
      });
      expect(await into.importVerify(BUILD, ACCESS, id)).toMatchObject({ ok: true, done: true, report: { ok: false } });
    },
  );

  it("accepts the same dump into a Store of another domain (the guarded branch)", async () => {
    expect((await restoreInto("other.test", "kopje.test")).report).toMatchObject({ ok: true, problems: [] });
  });

  it("refuses to configure a domain that a local account's username is, in any case", async () => {
    const store = await seeded(0);
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE accounts SET username = 'Kopje.TEST' WHERE uri = 'https://kopje.test/ap/users/alice'",
      );
    });
    const token = { kind: "import-token" } as const;
    const before = (await store.config(BUILD)).values.domain;
    expect(await store.setConfig(BUILD, token, { domain: "kopje.test" })).toMatchObject({
      ok: false,
      code: "local-username-is-domain",
      message: expect.stringContaining("local account 110000000000000001"),
    });
    expect((await store.config(BUILD)).values.domain).toBe(before);
    // Another domain is configured: the check ran and found no local account of that name.
    expect(await store.setConfig(BUILD, token, { domain: "other.test" })).toMatchObject({ ok: true });
  });
});

describe("a boost of a boost (#1247)", () => {
  const seededId = (n: number) => String(110_000_000_000_000_000n + BigInt(n));

  // A chain no writer makes, beside seedStore's boost B (12) of its parent (11).
  async function chained(order: "after" | "before"): Promise<StoreStub> {
    const source = await seeded();
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
				VALUES (?, 'https://remote.test/announce/chain', ?, ?, 'public', '2026-10-12T00:00:00.000Z')`,
        seededId(20),
        seededId(order === "after" ? 2 : 1),
        seededId(order === "after" ? 12 : 11),
      );
      if (order === "before") {
        sql.exec("UPDATE statuses SET reblog_of_id = ? WHERE id = ?", seededId(20), seededId(12));
      }
    });
    return source;
  }

  it.each(["after", "before"] as const)(
    "refuses at verification a dump whose boost of a boost comes %s its target in the link order",
    async (order) => {
      const source = await chained(order);
      const { text } = await dumpViaRpc(source, 4096);
      const child = order === "after" ? seededId(20) : seededId(12);
      const target = order === "after" ? seededId(12) : seededId(20);
      const keys = text
        .split("\n")
        .filter((line) => line.startsWith('UPDATE "statuses"'))
        .map((line) => [...line.matchAll(/'(\d{18})'/g)].at(-1)?.[1])
        .filter((key) => key === child || key === target);
      expect(keys).toEqual(order === "after" ? [target, child] : [child, target]);
      const into = await migratedStore();
      await copyConfig(source, into);
      const { id, report } = await importViaRpc(into, text);
      expect(report).toMatchObject({ ok: false, problems: [expect.stringContaining("a boost of a boost")] });
      expect(await into.importVerify(BUILD, ACCESS, id)).toMatchObject({ ok: true, done: true, report: { ok: false } });
    },
  );

  it("accepts the same dump without the chain (the guarded branch)", async () => {
    const source = await seeded();
    const { text } = await dumpViaRpc(source, 4096);
    const target = await migratedStore();
    await copyConfig(source, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true });
  });

  it("seeks each scanned boost’s target by key in production verification, a bounded number of reads a call", async () => {
    const source = await seeded(0);
    const boosts = 3_000;
    await runInDurableObject(source, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT CAST(130000000000000000 + i AS TEXT), 'https://remote.test/s/o' || i, ?2, 'public', 'o',
					'2026-10-12T00:00:00.000Z' FROM n`,
        boosts,
        seededId(2),
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
				SELECT CAST(120000000000000000 + i AS TEXT), 'https://remote.test/announce/b' || i, ?2,
					CAST(130000000000000000 + i AS TEXT), 'public', '2026-10-12T00:00:00.000Z' FROM n`,
        boosts,
        seededId(2),
      );
    });
    const { text } = await dumpViaRpc(source, 64 * 1024);
    const target = await migratedStore();
    await copyConfig(source, target);
    const id = await beginImport(target, text);
    let seq = 0;
    for (const chunk of await importChunks(text, 64 * 1024)) {
      expect(await target.importChunk(BUILD, ACCESS, id, ++seq, chunk)).toMatchObject({ ok: true });
    }
    expect(await target.importFinish(BUILD, ACCESS, id, splitDump(text).trailer)).toMatchObject({ ok: true });
    type Seen = { query: string; params: SqlStorageValue[]; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> };
    const calls = await runInDurableObject(target, async (_instance, state) => {
      const seen: Seen[] = [];
      const sql = {
        exec: (query: string, ...params: SqlStorageValue[]) => {
          const cursor = state.storage.sql.exec(query, ...params);
          seen.push({ query, params, cursor });
          return cursor;
        },
      } as unknown as SqlStorage;
      const storage = new Proxy(state.storage, {
        get: (real, name) => {
          if (name === "sql") {
            return sql;
          }
          const value = Reflect.get(real, name) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value;
        },
      });
      const ctx = new Proxy(state, {
        get: (real, name) => (name === "storage" ? storage : (Reflect.get(real, name) as unknown)),
      });
      const verifier = admin(ctx);
      const out: { scanned: number; lookups: number; lookupRows: number; other: number; plan: string }[] = [];
      for (let call = 0; call < 500; call++) {
        seen.length = 0;
        const step = await verifier.importVerify(BUILD, ACCESS, id, 64 * 1024);
        expect(step).toMatchObject({ ok: true });
        const scan = seen.filter((s) => /FROM "statuses"/.test(s.query));
        const lookups = seen.filter((s) => s.query.startsWith("SELECT 1 AS x FROM statuses WHERE id = "));
        // annual_reports.statuses is a column, not the table.
        const other = seen.filter(
          (s) =>
            /\b(?:FROM|JOIN|INTO|UPDATE)\s+"?statuses\b/i.test(s.query) &&
            !/FROM "statuses"/.test(s.query) &&
            !s.query.startsWith('UPDATE "statuses"') &&
            !lookups.includes(s),
        );
        const first = lookups[0];
        out.push({
          scanned: scan.reduce((n, s) => n + s.cursor.rowsRead, 0),
          lookups: lookups.length,
          lookupRows: lookups.reduce((n, s) => n + s.cursor.rowsRead, 0),
          other: other.reduce((n, s) => n + s.cursor.rowsRead, 0),
          plan:
            first === undefined
              ? ""
              : state.storage.sql
                  .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${first.query}`, ...first.params)
                  .toArray()
                  .map((r) => r.detail)
                  .join(" | "),
        });
        if ((step as { done?: boolean }).done === true) {
          expect(step).toMatchObject({ report: { ok: true } });
          break;
        }
      }
      return out;
    });
    const checking = calls.filter((c) => c.lookups > 0);
    expect(calls.reduce((n, c) => n + c.lookups, 0)).toBe(boosts + 1);
    expect(checking.length).toBeGreaterThan(2);
    for (const call of checking) {
      expect(call.plan).toMatch(/SEARCH statuses USING (?:INDEX sqlite_autoindex_statuses_1|PRIMARY KEY) \(id=\?\)/);
      expect(call.lookups).toBeLessThanOrEqual(call.scanned);
      expect(call.lookupRows).toBeLessThanOrEqual(call.lookups);
      expect(call.other).toBe(0);
    }
  }, 120_000);
});

// RES-4, DATA-3 (docs/dump-format.md, "Stored bounds").
describe("push backlog (RES-4)", () => {
  const ALICE = String(110_000_000_000_000_001n);
  const BOB = String(110_000_000_000_000_002n);
  const NOTIFIED_AT = Date.parse("2026-11-01T00:00:00.000Z");
  const notifyFollow = writeOperation<number, void>((db, now) =>
    notify(db, { recipientId: ALICE, type: "follow", fromId: BOB, statusId: null, now }),
  );
  const pushRows = (store: StoreStub) =>
    sql<{ n: number }>(store, "SELECT count(*) AS n FROM push_deliveries").then((rows) => rows[0]!.n);

  // Alice's `subscriptions` tokens, each with a subscription that wants follow notifications; `pushes` of them get a
  // push of seedStore's favourite notification, written by SQL as no writer would past the bound.
  async function source(subscriptions: number, pushes = 0): Promise<StoreStub> {
    const store = await seeded(0);
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris) VALUES ('push', 's', 'push', 'urn:ietf:wg:oauth:2.0:oob')",
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes)
				SELECT 'push-' || i, 'access', 'push', ?2, 'read write push' FROM n`,
        subscriptions,
        ALICE,
      );
      sql.exec(
        `INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth, alerts)
				SELECT token_hash, 'https://push.example/' || token_hash, 'k', 'a', '{"follow":true}' FROM oauth_tokens
				WHERE client_id = 'push'`,
      );
      sql.exec(
        `INSERT INTO push_deliveries (subscription_id, notification_id, next_attempt_at, updated_at)
				SELECT id, 5, 0, 0 FROM push_subscriptions ORDER BY id LIMIT ?`,
        pushes,
      );
    });
    return store;
  }

  async function overBound(): Promise<{ text: string }> {
    return dumpViaRpc(await overBoundStore());
  }

  async function overBoundStore(): Promise<StoreStub> {
    const store = await source(MAX_PUSH_BACKLOG + 1, MAX_PUSH_BACKLOG + 1);
    expect(await pushRows(store)).toBe(MAX_PUSH_BACKLOG + 1);
    return store;
  }

  const emptied = async (store: StoreStub) =>
    sql(
      store,
      `SELECT (SELECT count(*) FROM push_deliveries) AS pushes, (SELECT count(*) FROM notifications) AS notifications,
				(SELECT count(*) FROM push_subscriptions) AS subscriptions`,
    );

  it("refuses a dump counted past MAX_PUSH_BACKLOG pushes as push-backlog-invalid until a reset (Access)", async () => {
    const { text } = await overBound();
    const target = await migratedStore();
    const { id, report } = await importViaRpc(target, text);
    expect(report).toMatchObject({ ok: false, problems: [expect.stringMatching(/^push-backlog-invalid: /)] });
    expect(await target.importProgress(BUILD, ACCESS, id)).toMatchObject({ progress: { state: "failed" } });
    expect(await target.importVerify(BUILD, ACCESS, id)).toEqual({
      ok: true,
      done: true,
      report,
      progress: expect.objectContaining({ state: "failed" }),
    });
    expect(await target.publish(BUILD, ACCESS)).toMatchObject({ ok: false, code: "import-exists" });
    expect(toStoreUnavailable(await rejectionOf(target.setupState(BUILD)))?.reason).toBe("import-in-progress");
    expect(await resetImport(target, id)).toMatchObject({ ok: true, done: true });
    expect(await emptied(target)).toEqual([{ pushes: 0, notifications: 0, subscriptions: 0 }]);
  }, 120_000);

  it("refuses it the same way through IMPORT_TOKEN and its session", async () => {
    const { text } = await overBound();
    const target = await migratedStore();
    const begun = await target.importBegin(BUILD, TOKEN, splitDump(text).header);
    if (!begun.ok || begun.session === undefined) throw new Error("no session");
    const session = { kind: "import-session", secret: begun.session } as const;
    const id = begun.progress.id;
    for (const [i, chunk] of (await importChunks(text, 1 << 20)).entries()) {
      expect(await target.importChunk(BUILD, session, id, i + 1, chunk)).toMatchObject({ ok: true });
    }
    expect(await target.importFinish(BUILD, session, id, splitDump(text).trailer)).toMatchObject({ ok: true });
    let verified = await target.importVerify(BUILD, session, id);
    while (verified.ok && !verified.done) {
      verified = await target.importVerify(BUILD, session, id);
    }
    if (!verified.ok || verified.report === null) throw new Error("no report");
    const { report } = verified;
    expect(report).toMatchObject({ ok: false, problems: [expect.stringMatching(/^push-backlog-invalid: /)] });
    expect(await target.importVerify(BUILD, session, id)).toEqual({
      ok: true,
      done: true,
      report,
      progress: expect.objectContaining({ state: "failed" }),
    });
    expect(await target.publish(BUILD, session)).toMatchObject({ ok: false, code: "wrong-authority" });
    expect(await target.publish(BUILD, TOKEN)).toMatchObject({ ok: false, code: "not-bootstrap" });
    for (;;) {
      const step = await target.importReset(BUILD, session, id);
      expect(step).toMatchObject({ ok: true });
      if (step.ok && step.done) break;
    }
    expect(await emptied(target)).toEqual([{ pushes: 0, notifications: 0, subscriptions: 0 }]);
  }, 120_000);

  it("reports only a row check's problem when it refuses the dump before every table is scanned", async () => {
    const store = await overBoundStore();
    await runInDurableObject(store, (_instance, state) =>
      state.storage.sql.exec(
        `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
				VALUES (?, 'https://remote.test/announce/chain', ?, ?, 'public', '2026-10-12T00:00:00.000Z')`,
        String(110_000_000_000_000_020n),
        BOB,
        String(110_000_000_000_000_012n),
      ),
    );
    const { text } = await dumpViaRpc(store);
    const target = await migratedStore();
    const { id, report } = await importViaRpc(target, text);
    expect(report).toMatchObject({ ok: false, tables: [], problems: [expect.stringContaining("a boost of a boost")] });
    expect(await target.importProgress(BUILD, ACCESS, id)).toMatchObject({ progress: { state: "failed" } });
    expect(await pushRows(target)).toBe(MAX_PUSH_BACKLOG + 1);
  }, 120_000);

  it("restores MAX_PUSH_BACKLOG pushes that notify wrote, as dumped", async () => {
    const store = await source(MAX_PUSH_BACKLOG);
    await runInDurableObject(store, (_instance, state) => notifyFollow.run(state.storage.sql, NOTIFIED_AT));
    expect(await pushRows(store)).toBe(MAX_PUSH_BACKLOG);
    const { text } = await dumpViaRpc(store);
    const target = await migratedStore();
    await copyConfig(store, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
    expect((await tableSnapshot(target)).push_deliveries).toEqual((await tableSnapshot(store)).push_deliveries);
    expect(await pushRows(target)).toBe(MAX_PUSH_BACKLOG);
  }, 120_000);

  it("refuses it when a resumed verification has no row left to scan", async () => {
    const { text } = await overBound();
    const target = await migratedStore();
    const id = await beginImport(target, text);
    let seq = 0;
    for (const chunk of await importChunks(text, 1 << 20)) {
      expect(await target.importChunk(BUILD, ACCESS, id, ++seq, chunk)).toMatchObject({ ok: true });
    }
    expect(await target.importFinish(BUILD, ACCESS, id, splitDump(text).trailer)).toMatchObject({ ok: true });
    const answer = await runInDurableObject(target, async (_instance, state) => {
      const sql = state.storage.sql;
      // As an earlier release leaves a verification whose budget ended on the last row: links applied, quote counts
      // corrected (the dump holds no quote), then the scan's own position and results, no call of this release between.
      const record = readFlags(sql).import!;
      while (applyStagedLinks(sql, record.header.tables, Number.MAX_SAFE_INTEGER, MAX_IMPORT_CHUNK_STATEMENTS)) {
        continue;
      }
      const verify = { ...record.verify!, quoteCounts: QUOTE_COUNTS_DONE };
      const left = checksumStep(sql, record.header.tables, verify.position, Number.MAX_SAFE_INTEGER).bytes;
      const step = checksumStep(sql, record.header.tables, verify.position, left);
      expect(step.position.phase).toBe("rows");
      expect(checksumStep(sql, record.header.tables, step.position, Number.MAX_SAFE_INTEGER)).toMatchObject({
        bytes: 0,
        position: { phase: "done" },
      });
      writeFlag(sql, "import", {
        ...record,
        verify: { ...verify, position: step.position, results: [...verify.results, ...step.finished] },
      });
      return admin(state).importVerify(BUILD, ACCESS, id, 1024);
    });
    expect(answer).toMatchObject({
      ok: true,
      done: true,
      report: { ok: false, problems: [expect.stringMatching(/^push-backlog-invalid: /)] },
    });
  }, 120_000);

  it("deletes MAX_PUSH_BACKLOG pushes with a dismissed notification of a Store whose import passed", async () => {
    const store = await source(MAX_PUSH_BACKLOG);
    await runInDurableObject(store, (_instance, state) => notifyFollow.run(state.storage.sql, NOTIFIED_AT));
    const { text } = await dumpViaRpc(store);
    const target = await migratedStore();
    await copyConfig(store, target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true });
    expect(await target.publish(BUILD, ACCESS)).toMatchObject({ ok: true });
    const [notification] = await sql<{ id: string }>(
      target,
      "SELECT CAST(id AS TEXT) AS id FROM notifications WHERE type = 'follow'",
    );
    const { answer, wrote } = await runInDurableObject(target, (_instance, state) => {
      const changes = () => state.storage.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
      const before = changes();
      const answer = state.storage.transactionSync(() =>
        dismissNotification.run(state.storage.sql, {
          credential: { tokenHash: "push-0", scope: "write:notifications", now: NOTIFIED_AT },
          id: notification!.id,
        }),
      );
      return { answer, wrote: changes() - before };
    });
    expect(answer).toEqual({ status: "ok", value: true });
    expect(wrote).toBe(1 + MAX_PUSH_BACKLOG);
    expect(await pushRows(target)).toBe(0);
  }, 120_000);
});

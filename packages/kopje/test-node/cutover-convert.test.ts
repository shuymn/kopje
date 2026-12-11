import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeEach, describe, expect, it } from "vitest";

import { threadsOf } from "../cli/lib/cutover/verify-expect.js";
import { hostDomain } from "../src/platform/domain-name.js";
import { isStorableActorId, MAX_LOCAL_ADDRESSED } from "../src/platform/identity-bounds.js";
import {
  ACCOUNT_OCCURRENCE_JSON_MAX,
  EDIT_ENTRY_JSON_MAX,
  EDIT_FRAME_JSON_MAX,
  EDIT_MEDIA_BYTES,
  HISTORY_ANSWER_BYTES,
  MAX_STATUS_MEDIA,
} from "../src/platform/stored-bounds.js";
import booleans from "../test/fixtures/actor-booleans.json" with { type: "json" };
import { FOCUS_READINGS as READINGS } from "../test/media-adoption-fixtures.js";
import {
  convert as convertIn,
  exportOf as exportIn,
  opened,
  tampered as tamperedIn,
  failing,
  rewriteExport,
  verify as verifyWith,
  workspace,
  writeExport,
} from "./cutover-helpers.js";
import { buildLegacyFixture, type FixtureOptions } from "./legacy-fixture.js";
import { guardFixtures, parse, walk, type Source } from "./source-scan.js";

// The converter end to end on synthetic exports (DATA-11 to DATA-14): convert, then check the result against
// expectations computed independently from the export, and show the check fails on each kind of damage.

const space = workspace();
const exportOf = (options: FixtureOptions, name?: string) => exportIn(space.dir, options, name);
const convert = (exportPath: string, extra?: Parameters<typeof convertIn>[2]) =>
  convertIn(space.dir, exportPath, extra);
const verify = (exportPath: string, dumpPath: string, acceptDeletions = false) =>
  verifyWith(exportPath, dumpPath, { acceptDeletions });
const tampered = (dumpPath: string, sql: string) => tamperedIn(space.dir, dumpPath, sql);
const dir = () => space.dir;

describe("convert and verify-conversion", () => {
  for (const options of [
    { level: 0 },
    { level: 10 },
    { level: 10, line: "T2" as const },
    { level: 18 },
    { level: 23 },
    { level: 35 },
    { level: 39 },
    { level: 23, actorTypeDrift: true },
    { level: 39, actorTypeDrift: true },
  ]) {
    const name = `${options.line ?? "T1"} export at level ${options.level}${"actorTypeDrift" in options ? " with actors.type added back" : ""}`;
    it(`converts a ${name} and the independent check passes`, async () => {
      const exportPath = await exportOf(options);
      const { ok, manifest, dumpPath } = await convert(exportPath);
      expect(manifest.stop).toBeUndefined();
      expect(ok).toBe(true);
      const { ok: verified, report } = await verify(exportPath, dumpPath);
      const categories = (
        report as { categories: Record<string, { expected: number; missing: number; extra: number; changed: number }> }
      ).categories;
      const failing = Object.entries(categories).filter(([, c]) => c.missing + c.extra + c.changed > 0);
      expect(failing).toEqual([]);
      expect(verified).toBe(true);
      for (const name of [
        "accounts",
        "keys",
        "statuses",
        "audience",
        "follows",
        "favourites",
        "notifications",
        "clients",
      ]) {
        expect(categories[name]?.expected, name).toBeGreaterThan(0);
      }
      expect(categories.boosts?.expected ?? 0).toBe(options.level >= 2 ? 3 : 0);
      if (options.level >= 23) {
        expect(categories.edits?.expected).toBe(1);
      }
      if (options.level >= 32) {
        expect(categories.lists?.expected).toBe(1);
        expect(categories.blocks?.expected).toBe(2);
      }
    });
  }

  it("makes the conversations of the direct statuses carried, as migration 0009 makes them", async () => {
    const exportPath = await exportOf({ level: 39, directMessages: true });
    const { ok, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    const { ok: verified, report } = await verify(exportPath, dumpPath);
    expect(verified).toBe(true);
    expect((report as { categories: Record<string, { expected: number }> }).categories.conversations?.expected).toBe(3);
    const db = await opened(dumpPath);
    const rows = () =>
      db
        .prepare(
          `SELECT a.username AS owner, c.thread, (SELECT group_concat(p.username) FROM json_each(c.participants) j
							JOIN accounts p ON p.id = j.value) AS participants, c.unread,
						(SELECT group_concat(s.content, ' | ') FROM (SELECT s.content FROM conversation_statuses cs
							JOIN statuses s ON s.id = cs.status_id WHERE cs.conversation_id = c.id ORDER BY s.id) s) AS statuses,
						c.last_status_id = (SELECT max(status_id) FROM conversation_statuses WHERE conversation_id = c.id) AS newest
					FROM conversations c JOIN accounts a ON a.id = c.account_id ORDER BY c.id`,
        )
        .all();
    // Alice's two direct messages to r0, each a thread of its own (r1, tagged in the second, is not addressed, so no
    // recipient), and r1's to her with her answer in its thread: read, as her answer is the last status.
    const converted = rows();
    expect(converted).toEqual([
      expect.objectContaining({
        owner: "alice",
        participants: "r0",
        unread: 0,
        statuses: "<p>@r0 a secret direct message</p>",
      }),
      expect.objectContaining({ owner: "alice", participants: "r0", unread: 0, newest: 1 }),
      expect.objectContaining({
        owner: "alice",
        // The conversation r1's object names, which alice's answer takes too.
        thread: "tag:remote.example,2024-03-01:objectId=171:objectType=Conversation",
        participants: "r1",
        unread: 0,
        statuses: expect.stringMatching(/just us<\/p> \| <p>@r1 just us, then<\/p>$/),
        newest: 1,
      }),
    ]);
    // The migration's own backfill makes the same rows of the converted statuses.
    const migration = await readFile(
      fileURLToPath(new URL("../migrations/0009_conversations.sql", import.meta.url)),
      "utf8",
    );
    db.exec("DELETE FROM conversations");
    db.exec(
      migration.slice(migration.indexOf("CREATE TABLE conversation_backfill"), migration.indexOf("CREATE TRIGGER")),
    );
    expect(rows()).toEqual(converted);
  });

  it("reads sqlite_sequence as D1 exports it (a reset, then the counter rows), and refuses a second reset", async () => {
    const exportPath = await exportOf({ level: 39, notificationSequence: 12n });
    const file = join(exportPath, "sqlite_sequence.sql");
    const text = await readFile(file, "utf8");
    expect(text).toMatch(
      /^PRAGMA defer_foreign_keys=TRUE;\nDELETE FROM sqlite_sequence;\nINSERT INTO "sqlite_sequence"/,
    );
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    expect(manifest.source).toMatchObject({ notificationSequence: "12" });
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);

    await writeFile(file, `${text}DELETE FROM sqlite_sequence;\n`);
    const again = await convert(exportPath, { out: "out-again" });
    expect(again.ok).toBe(false);
    expect(again.manifest.stop).toMatchObject({ code: "unexpected-statement" });
    const { ok: verified, report } = await verify(exportPath, dumpPath);
    expect(verified).toBe(false);
    expect(report.stop).toMatchObject({ code: "unexpected-statement" });
  });

  it("keeps legacy ids, accepted follows without a Follow record, local media and old /ap/o ids", async () => {
    const exportPath = await exportOf({ level: 39 });
    const { manifest, dumpPath } = await convert(exportPath);
    const conversion = manifest.conversion as Record<string, Record<string, number>>;
    expect(conversion.normalized).toMatchObject({
      "follows:accepted-without-follow-record": 2,
      "list_accounts:not-followed-left-out": 1,
      "notifications:duplicate-merged": 1,
      "statuses:remote-without-original-uri": 1,
    });
    expect(conversion.legacyIds).toMatchObject({ accounts: 2, statuses: 6, statuses_ap_o: 3, media_ap_o: 3 });
    const db = await opened(dumpPath);
    const value = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
    // Accepted follows without a Follow record keep uri NULL; one with an activity gets its id.
    expect(value("SELECT count(*) FROM follows WHERE state = 'accepted' AND uri IS NULL")).toBe(2);
    expect(value("SELECT uri FROM follows WHERE uri LIKE '%/ap/a/follow-300'")).toBe(
      "https://kopje.test/ap/a/follow-300",
    );
    // A list keeps the account its owner follows; bob, who follows the owner but is not followed, is left out.
    expect(value("SELECT group_concat(a.username) FROM list_accounts la JOIN accounts a ON a.id = la.account_id")).toBe(
      "r0",
    );
    // Old media stays at its URLs, and old Image ids are kept.
    expect(value("SELECT count(*) FROM media_attachments WHERE url LIKE 'https://images.example/%'")).toBe(3);
    expect(value("SELECT count(*) FROM media_attachments WHERE status_id IS NULL AND legacy_ap_o IS NOT NULL")).toBe(1);
    // Every id is 18 digits; notifications keep theirs, and the counter continues past the largest.
    expect(value("SELECT count(*) FROM statuses WHERE length(id) <> 18")).toBe(0);
    expect(value("SELECT group_concat(id) FROM (SELECT id FROM notifications ORDER BY id)")).toBe("1,2,3,4,6,7,8,9");
    expect(value("SELECT seq FROM sqlite_sequence WHERE name = 'notifications'")).toBe(9);
    // The DM stays direct, and remote raw is the legacy text byte for byte.
    expect(value("SELECT visibility FROM statuses WHERE content LIKE '%secret direct%'")).toBe("direct");
    expect(value("SELECT count(*) FROM statuses WHERE raw IS NOT NULL")).toBe(4);
    expect(value("SELECT value FROM kopje_state WHERE name = 'last_local_id'")).toMatch(/^\d{18}$/);
    // The language is the primary subtag of the first in contentMap.
    expect(value("SELECT language FROM statuses WHERE content LIKE '%a reply to alice%'")).toBe("pt");
    // Spaced times with a zone are read in that zone; an update at publication is no edit.
    const times = (match: string) =>
      db.prepare(`SELECT published_at, edited_at FROM statuses WHERE content LIKE '%${match}%'`).get();
    expect(times("a DM to alice")).toEqual({
      published_at: "2024-03-01T11:49:00.000Z",
      edited_at: "2024-03-01T11:55:00.000Z",
    });
    expect(times("a reply to alice")).toEqual({ published_at: "2024-03-01T11:59:00.000Z", edited_at: null });
    expect(times("lost its original id")).toMatchObject({ edited_at: "2024-03-01T12:15:00.000Z" });
    // Hashtags as Kopje names them (normalizeTag, Mastodon's HashtagNormalizer to its fixed point), once each: NFKC,
    // lowercase, folded to ASCII, every number sign dropped, and what is left composed, from a received Hashtag's
    // name and from legacy's recorded names alike.
    expect(value("SELECT group_concat(name) FROM (SELECT name FROM status_tags ORDER BY name)")).toBe(
      "bare,cafe,cats,cats,double,foo,full,hash,small,wide,wildebeest,\uAC00,\uAC01",
    );
    // A hashtag is listed on hashtag timelines exactly when its status is public.
    expect(
      db
        .prepare(
          `SELECT s.visibility = 'public' AS public, t.public AS listed, count(*) AS n
					FROM status_tags t JOIN statuses s ON s.id = t.status_id GROUP BY 1, 2 ORDER BY 1, 2`,
        )
        .all(),
    ).toEqual([
      { public: 0, listed: 0, n: expect.any(Number) },
      { public: 1, listed: 1, n: expect.any(Number) },
    ]);
    // A mention is marked as one home's mentions stream reads exactly when its status is direct or limited
    // (REQUIRES_MENTION_SQL in src/domain/audience.ts, which this Node suite does not load), and names the status's
    // author.
    expect(
      value(
        "SELECT count(*) FROM status_mentions m JOIN statuses s ON s.id = m.status_id WHERE m.author_id IS NOT s.account_id",
      ),
    ).toBe(0);
    expect(
      db
        .prepare(
          `SELECT s.visibility IN ('direct', 'limited') AS required, m.requires_mention AS marked, count(*) AS n
					FROM status_mentions m JOIN statuses s ON s.id = m.status_id GROUP BY 1, 2 ORDER BY 1, 2`,
        )
        .all(),
    ).toEqual([
      { required: 0, marked: 0, n: expect.any(Number) },
      { required: 1, marked: 1, n: expect.any(Number) },
    ]);
    // An unset discoverable: false for a local account, as legacy had it, and for a remote one, as the Worker reads an
    // actor that omits it, whose indexable is false too; a local account's indexable is left unset.
    expect(value("SELECT discoverable FROM accounts WHERE uri LIKE '%/users/alice'")).toBe(1);
    expect(value("SELECT discoverable FROM accounts WHERE uri LIKE '%/users/Bob'")).toBe(0);
    expect(value("SELECT count(*) FROM accounts WHERE domain IS NOT NULL")).toBeGreaterThan(0);
    expect(
      value("SELECT count(*) FROM accounts WHERE domain IS NOT NULL AND (discoverable IS NOT 0 OR indexable IS NOT 0)"),
    ).toBe(0);
    expect(value("SELECT count(*) FROM accounts WHERE domain IS NULL AND indexable IS NOT NULL")).toBe(0);
    db.close();
  });

  describe("the check fails on damage (DATA-12)", () => {
    const cases: [string, string, string][] = [
      ["a status is missing", "DELETE FROM statuses WHERE content LIKE '%followers only%'", "statuses"],
      ["content is emptied", "UPDATE statuses SET content = '' WHERE content LIKE '%followers only%'", "statuses"],
      [
        "content is rewritten to the same length",
        "UPDATE statuses SET content = replace(content, 'followers only', 'FOLLOWERS ONLY') WHERE content LIKE '%followers only%'",
        "statuses",
      ],
      [
        "source text is rewritten",
        "UPDATE statuses SET source_text = upper(source_text) WHERE source_text = 'Bob says hi'",
        "statuses",
      ],
      ["a DM is widened", "UPDATE statuses SET visibility = 'public' WHERE visibility = 'direct'", "audience"],
      ["remote raw is changed", "UPDATE statuses SET raw = replace(raw, 'Note', 'Nope') WHERE raw IS NOT NULL", "raw"],
      ["an edit is dropped", "DELETE FROM status_edits WHERE id = (SELECT min(id) FROM status_edits)", "edits"],
      [
        "an attachment moves",
        "UPDATE media_attachments SET url = url || '?' WHERE status_id IS NOT NULL",
        "attachments",
      ],
      ["a profile is changed", "UPDATE accounts SET display_name = 'X' WHERE domain IS NULL", "accounts"],
      ["a wrapped key byte changes", "UPDATE local_accounts SET privkey = zeroblob(length(privkey))", "keys"],
      ["a follow is dropped", "DELETE FROM follows WHERE state = 'pending'", "follows"],
      ["a follow loses its Follow record", "UPDATE follows SET uri = NULL", "follows"],
      [
        "a favourite is added",
        "INSERT INTO favourites (account_id, status_id) SELECT a.id, s.id FROM accounts a, statuses s WHERE a.domain IS NULL AND s.reblog_of_id IS NULL AND NOT EXISTS (SELECT 1 FROM favourites f WHERE f.account_id = a.id AND f.status_id = s.id) LIMIT 1",
        "favourites",
      ],
      ["a boost is dropped", "DELETE FROM statuses WHERE reblog_of_id IS NOT NULL", "boosts"],
      ["a notification is dropped", "DELETE FROM notifications WHERE id = 1", "notifications"],
      ["a list member is dropped", "DELETE FROM list_accounts", "list_accounts"],
      ["a setting changes", "UPDATE instance_settings SET value = '[\"x\"]' WHERE name = 'rules'", "settings"],
      ["a client secret changes", "UPDATE oauth_clients SET secret = 'x'", "clients"],
      ["a legacy id is lost", "UPDATE statuses SET legacy_id = NULL", "legacy_ids"],
      [
        "a DM recipient is removed",
        "DELETE FROM status_mentions WHERE status_id = (SELECT id FROM statuses WHERE content LIKE '%secret direct%')",
        "audience",
      ],
      [
        "a DM recipient is not marked",
        "UPDATE status_mentions SET requires_mention = 0 WHERE status_id = (SELECT id FROM statuses WHERE content LIKE '%secret direct%')",
        "audience",
      ],
      [
        "a public mention is marked",
        "UPDATE status_mentions SET requires_mention = 1 WHERE status_id IN (SELECT id FROM statuses WHERE visibility = 'public' AND reblog_of_id IS NULL)",
        "audience",
      ],
      [
        "a mention names another author",
        "UPDATE status_mentions SET author_id = (SELECT id FROM accounts WHERE uri LIKE '%/users/r4') WHERE status_id = (SELECT id FROM statuses WHERE content LIKE '%secret direct%')",
        "audience",
      ],
      [
        "a DM recipient is added",
        "INSERT INTO status_mentions (status_id, account_id, silent) SELECT s.id, a.id, 1 FROM statuses s, accounts a WHERE s.content LIKE '%secret direct%' AND a.uri LIKE '%/users/r4'",
        "audience",
      ],
      [
        "a followers-only status gets a non-follower recipient",
        "INSERT INTO status_mentions (status_id, account_id, silent) SELECT s.id, a.id, 0 FROM statuses s, accounts a WHERE s.content LIKE '%followers only%' AND a.uri LIKE '%/users/r3'",
        "audience",
      ],
      ["a reply link is dropped", "UPDATE statuses SET in_reply_to_id = NULL", "replies"],
      [
        "an unattached image changes owner",
        "UPDATE media_attachments SET account_id = (SELECT id FROM accounts WHERE uri LIKE '%/users/Bob') WHERE status_id IS NULL AND legacy_ap_o IS NOT NULL",
        "media",
      ],
      [
        "an image moves to another status",
        "UPDATE media_attachments SET status_id = (SELECT id FROM statuses WHERE content LIKE '%Bob says hi%') WHERE legacy_ap_o IS NOT NULL AND status_id IS NOT NULL",
        "media",
      ],
      [
        "a followers-only boost gets a recipient",
        "INSERT INTO status_mentions (status_id, account_id, silent) SELECT s.id, a.id, 1 FROM statuses s, accounts a WHERE s.uri LIKE '%000000000220' AND a.uri LIKE '%/users/r4'",
        "boosts",
      ],
      [
        "a followers-only status names another author",
        "UPDATE statuses SET account_id = (SELECT id FROM accounts WHERE uri LIKE '%/users/Bob') WHERE content LIKE '%followers only%'",
        "audience",
      ],
      ["a remote proxy alias is lost", "UPDATE statuses SET legacy_ap_o = NULL", "aliases"],
      [
        "the notification counter goes back",
        "UPDATE sqlite_sequence SET seq = 1 WHERE name = 'notifications'",
        "counters",
      ],
      ["a follow preference changes", "UPDATE follows SET notify = 1", "follows"],
      ["a mute gets an expiry", "UPDATE mutes SET expires_at = '2026-01-01T00:00:00.000Z'", "mutes"],
      ["a list policy changes", "UPDATE lists SET replies_policy = 'none'", "lists"],
      ["client scopes change", "UPDATE oauth_clients SET scopes = 'read write follow push admin'", "clients"],
      ["a client loses its website", "UPDATE oauth_clients SET website = NULL", "clients"],
      ["a hashtag is dropped", "DELETE FROM status_tags WHERE name = 'wildebeest'", "statuses"],
      ["a hashtag keeps its case", "UPDATE status_tags SET name = 'Cats' WHERE name = 'cats'", "statuses"],
      ["a public hashtag is not listed", "UPDATE status_tags SET public = 0 WHERE public = 1", "statuses"],
      ["a hidden hashtag is listed", "UPDATE status_tags SET public = 1 WHERE public = 0", "statuses"],
      [
        "a boost gets a hashtag",
        "INSERT INTO status_tags (status_id, name) SELECT id, 'cats' FROM statuses WHERE reblog_of_id IS NOT NULL LIMIT 1",
        "statuses",
      ],
      ["a status loses its language", "UPDATE statuses SET language = NULL WHERE language IS NOT NULL", "statuses"],
      ["a language keeps its region", "UPDATE statuses SET language = 'pt-BR' WHERE language = 'pt'", "statuses"],
      [
        "an update at publication becomes an edit",
        "UPDATE statuses SET edited_at = published_at WHERE content LIKE '%a reply to alice%'",
        "statuses",
      ],
      [
        "a time with an offset is read as UTC",
        "UPDATE statuses SET published_at = '2024-03-01T20:59:00.000Z' WHERE content LIKE '%a reply to alice%'",
        "statuses",
      ],
      [
        "an edit time at an offset is dropped",
        "UPDATE statuses SET edited_at = NULL WHERE content LIKE '%a DM to alice%'",
        "statuses",
      ],
      // The names an NFKC and lowercase normalization gave, before Kopje normalized as Mastodon does.
      ["a Hashtag keeps a second #", "UPDATE status_tags SET name = '#double' WHERE name = 'double'", "statuses"],
      ["a recorded name keeps its number sign", "UPDATE status_tags SET name = '#foo' WHERE name = 'foo'", "statuses"],
      ["a hashtag keeps its diacritic", "UPDATE status_tags SET name = 'café' WHERE name = 'cafe'", "statuses"],
      [
        "an unset local discoverable becomes unknown",
        "UPDATE accounts SET discoverable = NULL WHERE uri LIKE '%/users/Bob'",
        "accounts",
      ],
      [
        "an unset remote discoverable becomes unknown",
        "UPDATE accounts SET discoverable = NULL WHERE domain IS NOT NULL",
        "accounts",
      ],
      ["a remote account becomes indexable", "UPDATE accounts SET indexable = 1 WHERE domain IS NOT NULL", "accounts"],
      ["an actor type changes", "UPDATE accounts SET actor_type = 'Person' WHERE actor_type = 'Service'", "accounts"],
      // A URL within its stored bound is kept (src/platform/stored-bounds.ts).
      ["a remote profile loses its URL", "UPDATE accounts SET url = NULL WHERE domain IS NOT NULL", "accounts"],
      [
        "a remote status loses its URL",
        "UPDATE statuses SET url = NULL WHERE url IS NOT NULL AND reblog_of_id IS NULL",
        "statuses",
      ],
      ["an alias is dropped", "UPDATE local_accounts SET also_known_as = '[]'", "keys"],
      ["the default visibility changes", "UPDATE local_accounts SET default_visibility = 'public'", "keys"],
      ["the default sensitivity changes", "UPDATE local_accounts SET default_sensitive = 0", "keys"],
      ["the default language is dropped", "UPDATE local_accounts SET default_language = NULL", "keys"],
      ["a follow loses its languages", "UPDATE follows SET languages = NULL", "follows"],
      ["a favourite loses its Like record", "UPDATE favourites SET uri = NULL", "favourites"],
      ["a block loses its Block record", "UPDATE blocks SET uri = NULL", "blocks"],
      // A focus is shown where focus_given is 1, so an attachment given one shows a focus its server never sent.
      [
        "an attachment gains a focus",
        "UPDATE media_attachments SET focus_given = 1 WHERE status_id IS NOT NULL",
        "attachments",
      ],
      // An image no status shows (image-2, kept by its URL, without sizes) takes one, column by column.
      ...["focus_x = 0.5", "focus_y = -0.5", "focus_given = 1"].map((set): [string, string, string] => [
        `an unattached image takes ${set}`,
        `UPDATE media_attachments SET ${set} WHERE status_id IS NULL AND legacy_ap_o IS NOT NULL`,
        "media_focus",
      ]),
      ["a status takes its own thread", "UPDATE statuses SET thread = uri WHERE in_reply_to_id IS NOT NULL", "threads"],
      ["a conversation is marked unread", "UPDATE conversations SET unread = 1 - unread", "conversations"],
      ["a conversation loses its statuses", "DELETE FROM conversation_statuses", "conversations"],
    ];
    let exportPath: string;
    let dumpPath: string;
    beforeEach(async () => {
      exportPath = await exportOf({ level: 39 });
      dumpPath = (await convert(exportPath)).dumpPath;
    });
    for (const [name, sql, category] of cases) {
      it(`FAILs when ${name}`, async () => {
        const { ok, report } = await verify(exportPath, await tampered(dumpPath, sql));
        expect(ok).toBe(false);
        const result = (report as { categories: Record<string, { missing: number; extra: number; changed: number }> })
          .categories[category];
        expect(result, category).toBeDefined();
        expect((result?.missing ?? 0) + (result?.extra ?? 0) + (result?.changed ?? 0)).toBeGreaterThan(0);
      });
    }

    it("passes on an untouched round trip through the same tamper path", async () => {
      expect((await verify(exportPath, await tampered(dumpPath, "SELECT 1"))).ok).toBe(true);
    });
  });

  it("stops on rows the bridge removes until --accept-deletions, and then still verifies", async () => {
    const exportPath = await exportOf({ level: 5, withDeletions: true });
    const stopped = await convert(exportPath);
    expect(stopped.ok).toBe(false);
    expect(stopped.manifest.stop).toMatchObject({ code: "deletions-not-accepted" });
    const accepted = await convert(exportPath, { acceptDeletions: true, out: "accepted" });
    expect(accepted.ok).toBe(true);
    expect((await verify(exportPath, accepted.dumpPath, true)).ok).toBe(true);
  });

  it("checks that one KEK candidate unwraps every key, naming candidates only (DATA-14)", async () => {
    const mixed = await exportOf({ level: 39, keks: { alice: "", bob: "legacy-kek-value" } });
    const stopped = await convert(mixed);
    expect(stopped.ok).toBe(false);
    expect(stopped.manifest.kek).toMatchObject({ uniform: false });
    expect(JSON.stringify(stopped.manifest)).not.toContain("legacy-kek-value");

    const same = await exportOf({ level: 39, keks: { alice: "legacy-kek-value", bob: "legacy-kek-value" } }, "same");
    const withoutSecret = await convert(same, { out: "no-secret" });
    expect(withoutSecret.manifest.kek).toMatchObject({ uniform: false, users: [{ kek: null }, { kek: null }] });
    const converted = await convert(same, { out: "secret", env: { USER_KEY: "legacy-kek-value" } });
    expect(converted.ok).toBe(true);
    expect(converted.manifest.kek).toMatchObject({ uniform: true, kek: "USER_KEY", emptyKek: false });
  });

  it("keeps wrapped keys byte for byte (DATA-1: no re-wrapping)", async () => {
    const exportPath = await exportOf({ level: 39 });
    const { dumpPath } = await convert(exportPath);
    const legacy = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    for (const table of ["users"]) {
      legacy.exec(await readFile(join(exportPath, `${table}.sql`), "utf8"));
    }
    const db = await opened(dumpPath);
    const hex = (sql: string, d: DatabaseSync) => (d.prepare(sql).all() as { k: string }[]).map((r) => r.k).toSorted();
    expect(
      hex("SELECT hex(privkey) || ':' || hex(privkey_salt) || ':' || pubkey AS k FROM local_accounts", db),
    ).toEqual(hex("SELECT hex(privkey) || ':' || hex(privkey_salt) || ':' || pubkey AS k FROM users", legacy));
  });

  it("runs from the real CLI under Node and prints counts and digests only (DATA-13)", async () => {
    const exportPath = await exportOf({ level: 39 });
    const cli = fileURLToPath(new URL("../cli/kopje-admin.js", import.meta.url));
    const out = join(dir(), "cli-out");
    const run = promisify(execFile);
    const converted = await run(process.execPath, [
      cli,
      "convert",
      exportPath,
      "--out",
      out,
      "--base-time",
      "2026-10-20T00:00:00Z",
    ]);
    const verified = await run(process.execPath, [cli, "verify-conversion", exportPath, join(out, "kopje.dump")]);
    const printed = converted.stdout + converted.stderr + verified.stdout + verified.stderr;
    expect(verified.stdout).toContain('"result": "PASS"');
    for (const secret of [
      "secret direct message",
      "alice@example.com",
      "kopje.test",
      "BEGIN PUBLIC KEY",
      "fixture-client-secret",
      "remote.example",
    ]) {
      expect(printed).not.toContain(secret);
    }
    const manifest = await readFile(join(out, "manifest.json"), "utf8");
    for (const secret of [
      "secret direct message",
      "alice@example.com",
      "kopje.test",
      "BEGIN PUBLIC KEY",
      "fixture-client-secret",
      "remote.example",
    ]) {
      expect(manifest).not.toContain(secret);
    }
  });
});

describe("rows legacy never showed, and outbox rows written before 0016", () => {
  const notificationCount = async (dumpPath: string) => {
    const db = await opened(dumpPath);
    const n = (db.prepare("SELECT count(*) AS n FROM notifications").get() as { n: number }).n;
    db.close();
    return n;
  };

  it("drops notifications owned by a remote account, counted, and only with --accept-deletions", async () => {
    const plain = await convert(await exportOf({ level: 39 }, "plain"), { out: "plain" });
    const exportPath = await exportOf({ level: 39, remoteOwnedNotifications: true });
    const refused = await convert(exportPath);
    expect(refused.ok).toBe(false);
    expect(refused.manifest.stop).toMatchObject({ code: "conversion-refused" });
    expect(refused.manifest.conversion).toMatchObject({
      problems: {},
      dropped: { "notifications:owner-remote": 2 },
    });
    const { ok, dumpPath } = await convert(exportPath, { acceptDeletions: true, out: "accepted" });
    expect(ok).toBe(true);
    expect(await notificationCount(dumpPath)).toBe(await notificationCount(plain.dumpPath));
    // The independent check counts the dropped rows on its own, and passes only with the same consent.
    const refusedCheck = await verifyWith(exportPath, dumpPath);
    expect(refusedCheck.ok).toBe(false);
    expect(failing(refusedCheck.categories)).toEqual([]);
    expect(refusedCheck.report).toMatchObject({
      result: "FAIL",
      dropped: { "notifications:owner-remote": 2, accepted: false },
    });
    const { ok: verified, categories, report } = await verifyWith(exportPath, dumpPath, { acceptDeletions: true });
    expect(failing(categories)).toEqual([]);
    expect(report).toMatchObject({ dropped: { "notifications:owner-remote": 2, accepted: true } });
    expect(verified).toBe(true);
  });

  it("reads a row written before 0016 as its target, which may narrow the audience of its status", async () => {
    const exportPath = await exportOf({ level: 39, before0016: "narrowed" });
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(manifest.stop).toBeUndefined();
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    const row = db.prepare("SELECT visibility FROM statuses WHERE content LIKE '%unlisted, with a CW%'").get();
    db.close();
    expect(row).toEqual({ visibility: "unlisted" });
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
  });

  // RES-3: a local status's Create stays within an outbox page: one addressing more than MAX_LOCAL_ADDRESSED accounts
  // stops the conversion, named by its object id, and no recipient is dropped; one at the bound converts.
  it("stops on a local status that addresses more accounts than its bound", async () => {
    const over = await exportOf({ level: 39, addressed: MAX_LOCAL_ADDRESSED + 1 });
    const refused = await convert(over);
    expect(refused.ok).toBe(false);
    const problems = Object.keys((refused.manifest.conversion as { problems: Record<string, number> }).problems);
    expect(problems).toEqual([expect.stringMatching(/^statuses:local-addressing-over-bound:https:\/\/kopje\.test\//)]);
  }, 300_000);

  it("converts a local status at its addressing bound with every recipient", async () => {
    const at = await exportOf({ level: 39, addressed: MAX_LOCAL_ADDRESSED });
    const converted = await convert(at);
    expect(converted.manifest.stop).toBeUndefined();
    expect(converted.ok).toBe(true);
    const db = await opened(converted.dumpPath);
    const row = db
      .prepare(
        "SELECT count(*) AS n FROM status_mentions m JOIN statuses s ON s.id = m.status_id WHERE s.content LIKE '%to many%' AND m.silent = 0",
      )
      .get();
    db.close();
    expect(row).toEqual({ n: MAX_LOCAL_ADDRESSED });
  }, 300_000);

  // DATA-15: the status keeps its own audience; a target outside it is a conflict, and so is any row while the time of
  // 0016 is unknown.
  for (const [name, options, edit] of [
    ["a target that would widen the audience", { level: 39, before0016: "widened" }, null],
    ["an unusable applied_at of 0016", { level: 39, before0016: "unusable-time" }, null],
    [
      "no applied_at in d1_migrations",
      { level: 39, before0016: "narrowed" },
      (text: string) =>
        text.replaceAll(
          /INSERT INTO "d1_migrations" \("id","name","applied_at"\) VALUES\((\d+),('[^']+'),'[^']+'\);/g,
          'INSERT INTO "d1_migrations" ("id","name") VALUES($1,$2);',
        ),
    ],
  ] as const) {
    it(`stops on ${name}`, async () => {
      const exportPath = await exportOf(options);
      if (edit !== null) {
        const file = join(exportPath, "d1_migrations.sql");
        const text = await readFile(file, "utf8");
        expect(edit(text)).not.toBe(text);
        await writeFile(file, edit(text));
      }
      const { ok, manifest } = await convert(exportPath, { acceptDeletions: true });
      expect(ok).toBe(false);
      expect(manifest.conversion).toMatchObject({ problems: { "statuses:addressing-conflict": 1 } });
    });
  }
});

describe("domain blocks", () => {
  it("stores them as the API does, merges what becomes one block, drops a non-domain counted, and verifies", async () => {
    const exportPath = await exportOf({ level: 39, domainBlockSpellings: true });
    const refused = await convert(exportPath);
    expect(refused.ok).toBe(false);
    expect(refused.manifest.conversion).toMatchObject({ dropped: { "domain_blocks:invalid-domain": 1 } });
    const { ok, manifest, dumpPath } = await convert(exportPath, { acceptDeletions: true, out: "accepted" });
    expect(ok).toBe(true);
    expect((manifest.conversion as { normalized: Record<string, number> }).normalized).toMatchObject({
      "domain_blocks:case-duplicate-merged": 1,
    });
    const db = await opened(dumpPath);
    const domains = db.prepare("SELECT domain FROM domain_blocks ORDER BY domain").all() as { domain: string }[];
    db.close();
    expect(domains.map((row) => row.domain)).toEqual([
      "spam.example",
      "trailing.example",
      "upper.example",
      "xn--bcher-kva.example",
    ]);
    // The check counts the dropped row on its own, and passes only with the same consent.
    const refusedCheck = await verifyWith(exportPath, dumpPath);
    expect(refusedCheck.ok).toBe(false);
    expect(refusedCheck.report).toMatchObject({
      result: "FAIL",
      dropped: { "domain_blocks:invalid-domain": 1, accepted: false },
    });
    const { ok: verified, categories, report } = await verifyWith(exportPath, dumpPath, { acceptDeletions: true });
    expect(failing(categories)).toEqual([]);
    expect(report).toMatchObject({ dropped: { "domain_blocks:invalid-domain": 1, accepted: true } });
    expect(verified).toBe(true);
  });
});

describe("a legacy object without an internal id", () => {
  // Legacy's objects.id is a TEXT PRIMARY KEY, which SQLite lets hold NULL. The row is still read, its addressing and
  // author keyed by String(id) as the converter looks them up.
  it("converts a remote public Note whose id is NULL, with its attachments", async () => {
    const exportPath = await exportOf({ level: 39 });
    const rewritten = await rewriteExport(exportPath, (text) => {
      const line = text.split("\n").find((l) => l.startsWith('INSERT INTO "objects"') && l.includes("こんにちは"));
      return line === undefined ? undefined : text.replace(line, line.replace(/VALUES\('[^']*'/, "VALUES(NULL"));
    });
    expect(rewritten).toBe(1);
    // The boosts, favourite and bookmark of the Note name it by the id it lost, so they are dropped.
    const { ok, dumpPath } = await convert(exportPath, { acceptDeletions: true });
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    const rows = db
      .prepare(
        `SELECT s.visibility, count(m.id) AS media FROM statuses s LEFT JOIN media_attachments m ON m.status_id = s.id
        WHERE s.content LIKE '%こんにちは%' GROUP BY s.id`,
      )
      .all();
    db.close();
    expect(rows).toEqual([{ visibility: "public", media: 2 }]);
  });
});

describe("a focalPoint in legacy media (#1767, #1778)", () => {
  // Legacy kept every object whole, so a focalPoint can be in any media source (an attachment, of an earlier version
  // too, an unattached image, an avatar). A remote attachment's is carried as the inbox reads it; local media keeps
  // none, and the check FAILs on any focus where the conversion writes another.
  it("is carried for a remote attachment only, and the check FAILs on any other focus", async () => {
    const exportPath = await exportOf({ level: 39, focalPoints: true });
    const { ok, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    const rows = db
      .prepare("SELECT url, focus_x, focus_y, focus_given FROM media_attachments WHERE focus_given <> 0 ORDER BY url")
      .all()
      .map((r) => [String(r.url).replace(/.*\//, ""), r.focus_x, r.focus_y, r.focus_given]);
    expect(rows).toEqual([
      ["1.mp4", 1, 0, 1],
      ["2.png", 0.5, -0.25, 1],
    ]);
    expect(db.prepare("SELECT count(*) AS n FROM media_attachments").get()?.n).toBeGreaterThan(rows.length);
    expect(
      db
        .prepare("SELECT count(*) AS n FROM media_attachments WHERE focus_given = 0 AND (focus_x <> 0 OR focus_y <> 0)")
        .get()?.n,
    ).toBe(0);
    // The earlier version of r0's note shows the attachment its edit removed (m/3.png), with its focalPoint.
    const earlierRows = db.prepare("SELECT media_json FROM status_edits WHERE media_json LIKE '%/m/3.png%'").all();
    expect(earlierRows).toHaveLength(1);
    const earlier = JSON.parse(String(earlierRows[0]!.media_json)) as { meta: unknown }[];
    expect(earlier.map((m) => m.meta)).toEqual([
      { focus: { x: 1, y: 0 } },
      { focus: { x: 0.5, y: -0.25 } },
      { focus: { x: 0.5, y: -0.25 } },
    ]);
    db.close();
    const verified = await verify(exportPath, dumpPath);
    expect(failing(verified.categories)).toEqual([]);
    expect(verified.ok).toBe(true);
    for (const [sql, categories] of [
      ["UPDATE media_attachments SET focus_x = 0.25 WHERE url LIKE '%/m/2.png'", ["attachments"]],
      ["UPDATE media_attachments SET focus_given = 0 WHERE url LIKE '%.mp4'", ["attachments"]],
      ["UPDATE media_attachments SET focus_y = -0.25 WHERE url LIKE '%/image-2/%'", ["media_focus"]],
      [
        `UPDATE status_edits SET media_json = json_set(media_json, '$[2].meta.focus.x', 0.25)
          WHERE media_json LIKE '%/m/3.png%'`,
        ["edits"],
      ],
    ] as const) {
      const { ok: tamperedOk, categories: found } = await verify(exportPath, await tampered(dumpPath, sql));
      expect(tamperedOk, sql).toBe(false);
      expect(failing(found), sql).toEqual(categories);
    }
  });
});

// The history reads a version's snapshot with SQLite's JSON functions (editMediaSql in src/domain/status-bounds.ts
// takes `value -> '$.meta'`), which read some forms otherwise than a JSON parser does, so the check takes a snapshot only
// as the conversion writes it (JSON.stringify of attachments holding the conversion's keys) and FAILs `edits` on any
// other.
// r0's note with an earlier version of three attachments, none with a focus or a size.
const UNFOCUSED = {
  remote: {
    current: [
      { type: "Document", mediaType: "video/mp4", url: "https://files.remote.example/m/1.mp4", name: "a clip" },
      { type: "Document", mediaType: "image/png", url: "https://files.remote.example/m/2.png" },
    ],
    versions: [
      {
        attachment: [
          { type: "Document", mediaType: "video/mp4", url: "https://files.remote.example/m/1.mp4", name: "a clip" },
          { type: "Document", mediaType: "image/png", url: "https://files.remote.example/m/2.png" },
          { type: "Document", mediaType: "image/png", url: "https://files.remote.example/m/3.png" },
        ],
      },
    ],
  },
};
describe("a version's snapshot in a form the conversion does not write", () => {
  const focus = '{"focus":{"x":0.5,"y":-0.25}}';
  // The earlier version of r0's note, which shows three attachments, each with no meta.
  const edited = "media_json LIKE '%/m/3.png%'";
  // A version that shows none, given the first of them with a focus.
  const bare = "id = (SELECT min(id) FROM status_edits WHERE media_json = '[]')";
  const given = `(SELECT json_set(media_json, '$[0].meta', json('${focus}')) FROM status_edits WHERE ${edited})`;
  /** Whether every version's snapshot is TEXT spelled as JSON.stringify spells what JSON.parse reads of it. */
  const canonical = (rows: Record<string, unknown>[]) =>
    rows.every((r) => {
      try {
        return r.type === "text" && JSON.stringify(JSON.parse(String(r.media_json))) === r.media_json;
      } catch {
        return false;
      }
    });
  for (const [form, sql, focused, spelled, categories] of [
    ["none (a dump of the conversion's own)", "SELECT 1", 0, true, []],
    // The history reads the first of the two, JSON.parse the last.
    [
      "a key held twice",
      `UPDATE status_edits SET media_json = replace(media_json, '"meta":null', '"meta":${focus},"meta":null') WHERE ${edited}`,
      3,
      false,
      ["edits"],
    ],
    // The history reads the key up to its NUL as `meta`.
    [
      "a key with a NUL",
      `UPDATE status_edits SET media_json = replace(media_json, '"meta":null', '"meta\\u0000x":${focus},"meta":null')
        WHERE ${edited}`,
      3,
      true,
      ["edits"],
    ],
    ["a BLOB", `UPDATE status_edits SET media_json = CAST(${given} AS BLOB) WHERE ${bare}`, 1, false, ["edits"]],
    [
      "text with a NUL and bytes past it",
      `UPDATE status_edits SET media_json = CAST(CAST(${given} AS BLOB) || X'00' || CAST('[]' AS BLOB) AS TEXT) WHERE ${bare}`,
      1,
      false,
      ["edits"],
    ],
    [
      "an object where the conversion writes a value",
      `UPDATE status_edits SET media_json = json_set(media_json, '$[0].blurhash', json('{}')) WHERE ${edited}`,
      0,
      true,
      ["edits"],
    ],
    [
      "a key the conversion does not write",
      `UPDATE status_edits SET media_json = json_set(media_json, '$[0].x', 1) WHERE ${edited}`,
      0,
      true,
      ["edits"],
    ],
  ] as const) {
    it(`${categories.length === 0 ? "passes" : "FAILs edits"} on ${form}`, async () => {
      const exportPath = await exportOf({ level: 39, media: UNFOCUSED });
      const { ok, dumpPath } = await convert(exportPath);
      expect(ok).toBe(true);
      const damaged = await tampered(dumpPath, sql);
      const store = await opened(damaged);
      const shown = store
        .prepare(
          `SELECT count(*) AS n FROM status_edits s, json_each(s.media_json) e
            WHERE e.value -> '$.meta' ->> '$.focus.x' = 0.5`,
        )
        .get();
      const rows = store.prepare("SELECT typeof(media_json) AS type, media_json FROM status_edits").all();
      store.close();
      // What the history shows of a focus, and whether the form is spelled as the conversion spells one (so what
      // refuses a key in such a form is the key).
      expect(shown?.n).toBe(focused);
      expect(canonical(rows)).toBe(spelled);
      const result = await verify(exportPath, damaged);
      expect(failing(result.categories)).toEqual(categories);
      expect(result.ok).toBe(categories.length === 0);
    });
  }
});

describe("text with a lone surrogate", () => {
  it("carries it with U+FFFD in its place, counted, and the independent check agrees", async () => {
    const exportPath = await exportOf({ level: 39, loneSurrogates: true });
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(manifest.stop).toBeUndefined();
    expect(ok).toBe(true);
    // A display name, a bio, a status's content, content warning and attachment description.
    expect((manifest.conversion as { normalized: Record<string, number> }).normalized).toMatchObject({
      "text:lone-surrogate-replaced": 5,
    });
    const db = await opened(dumpPath);
    const value = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
    expect(value("SELECT count(*) FROM accounts WHERE display_name LIKE '%\uFFFD' OR note LIKE '%\uFFFD%'")).toBe(2);
    expect(
      value("SELECT count(*) FROM statuses WHERE content LIKE '%cut \uFFFD%' AND spoiler_text = 'cw \uFFFD'"),
    ).toBe(1);
    expect(value("SELECT count(*) FROM media_attachments WHERE description = 'alt \uFFFD'")).toBe(1);
    db.close();
    const { ok: verified, categories } = await verifyWith(exportPath, dumpPath);
    expect(failing(categories)).toEqual([]);
    expect(verified).toBe(true);
  });
});

describe("remote actors that share an address", () => {
  it("invalidate every handle but the first actor’s, counted, each with its refresh request, and verify", async () => {
    const exportPath = await exportOf({ level: 39, sharedHandles: true });
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(manifest.stop).toBeUndefined();
    expect(ok).toBe(true);
    expect((manifest.conversion as { normalized: Record<string, number> }).normalized).toMatchObject({
      "remote-actor-handle-shared": 2,
    });
    const db = await opened(dumpPath);
    const accounts = db
      .prepare(
        `SELECT uri, username, username = '! ' || id AS invalidated, handle_refreshed_at,
					search_text = lower(display_name) || ' ' || username || '@remote.example' AS searched
				FROM accounts WHERE domain = 'remote.example' ORDER BY rowid`,
      )
      .all();
    // r0 and Remote2 keep their addresses; the later actors of the same addresses (another case each) are invalidated.
    expect(accounts.map(({ uri, invalidated }) => [uri, invalidated])).toEqual([
      ["https://remote.example/users/r0", 0],
      ["https://remote.example/users/r1", 0],
      ["https://remote.example/users/r2", 0],
      ["https://remote.example/users/r3", 0],
      ["https://remote.example/people/R0", 1],
      ["https://remote.example/people/remote2", 1],
    ]);
    expect(accounts.slice(0, 4).map((a) => a.username)).toEqual(["r0", "r1", "Remote2", "r3"]);
    // Found by the invalidated handle, as accountSearchText writes it.
    expect(accounts.slice(4).map((a) => a.searched)).toEqual([1, 1]);
    expect(accounts.map((a) => a.handle_refreshed_at)).toEqual(Array.from({ length: 6 }, () => null));
    expect(
      db
        .prepare(
          `SELECT a.uri, c.refresh, c.due_at FROM collection_syncs c JOIN accounts a ON a.id = c.account_id ORDER BY a.rowid`,
        )
        .all(),
    ).toEqual([
      { uri: "https://remote.example/people/R0", refresh: 1, due_at: 0 },
      { uri: "https://remote.example/people/remote2", refresh: 1, due_at: 0 },
    ]);
    db.close();
    const { ok: verified, categories } = await verifyWith(exportPath, dumpPath);
    expect(failing(categories)).toEqual([]);
    expect(categories.handle_refreshes?.expected).toBe(2);
    expect(verified).toBe(true);
    // A conversion that writes no refresh request (requestHandleRefreshes not called) fails the check.
    const unrequested = await verifyWith(exportPath, await tampered(dumpPath, "DELETE FROM collection_syncs"));
    expect(failing(unrequested.categories)).toEqual(["handle_refreshes"]);
    expect(unrequested.ok).toBe(false);
  });
});

// The read-only query docs/cutover.md gives operators for remote domains with a port or trailing dots, as written there.
function convertedDomainsQuery(): string {
  const doc = readFileSync(fileURLToPath(new URL("../docs/cutover.md", import.meta.url)), "utf8");
  const queries = [...doc.matchAll(/^kopje-admin sql "(SELECT id, uri, domain FROM accounts [^"]*)"$/gm)];
  expect(queries).toHaveLength(1);
  return queries[0]?.[1] ?? "";
}

// RES-2: hostDomain reads an id's host without its trailing dots in one scan. The converter reads a legacy actor id's
// host before its identity bound (convert.js), and the inbox gate an inbound actor id as long as the body
// (INBOX_BODY_LIMIT, test/host-trailing-dots.test.ts). A run of dots followed by another character is the quadratic case
// of a regex such as /\.+$/ (about 10 s at 160,000 in Node); the smaller size fails first under it.
describe("the host key of an id whose host is a run of dots", () => {
  // INBOX_BODY_LIMIT (src/federation/spool.ts), which this project's sources cannot import.
  const INBOX_BODY_BYTES = 1024 * 1024;

  it("is read within a generous time at the size of an inbound activity", () => {
    for (const size of [100_000, INBOX_BODY_BYTES]) {
      const run = ".".repeat(size);
      const started = performance.now();
      const keys = [hostDomain(`https://a${run}b.example/u`), hostDomain(`https://a.example${run}/u`)];
      expect(performance.now() - started, `${size}`).toBeLessThan(1000);
      expect(keys).toEqual([`a${run}b.example`, "a.example"]);
    }
  });
});

describe("remote actors whose ids spell the host otherwise", () => {
  it("store the domain the Worker gives the id's host, address and search text with it, and verify", async () => {
    const exportPath = await exportOf({ level: 39, hostSpellings: true });
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(manifest.stop).toBeUndefined();
    expect(ok).toBe(true);
    // The independent check works the domains and the shared address out on its own.
    const { ok: verified, categories } = await verifyWith(exportPath, dumpPath);
    expect(failing(categories)).toEqual([]);
    expect(categories.handle_refreshes?.expected).toBe(2);
    expect(verified).toBe(true);
    const db = await opened(dumpPath);
    const accounts = db
      .prepare(
        `SELECT uri, domain, username = '! ' || id AS invalidated, search_text, c.refresh
				FROM accounts a LEFT JOIN collection_syncs c ON c.account_id = a.id
				WHERE display_name LIKE 'Spelled %' ORDER BY a.rowid`,
      )
      .all();
    // The port, the capitals and every trailing dot are dropped and a Unicode host is punycode, as hostDomain gives
    // them; h.example:8443's a and h.example's a are then one address, and so are example.com.'s c and example.com..'s
    // c, so the later of each is invalidated (its username the reserved '! <id>') and refreshed. The ids keep their
    // spelling.
    expect(accounts).toEqual([
      {
        uri: "https://Example.COM:8443/users/a",
        domain: "example.com",
        invalidated: 0,
        search_text: "spelled 0 a@example.com",
        refresh: null,
      },
      {
        uri: "https://bücher.example/u/b",
        domain: "xn--bcher-kva.example",
        invalidated: 0,
        search_text: "spelled 1 b@xn--bcher-kva.example",
        refresh: null,
      },
      {
        uri: "https://example.com./u/c",
        domain: "example.com",
        invalidated: 0,
        search_text: "spelled 2 c@example.com",
        refresh: null,
      },
      {
        uri: "https://h.example:8443/u/a",
        domain: "h.example",
        invalidated: 0,
        search_text: "spelled 3 a@h.example",
        refresh: null,
      },
      {
        uri: "https://h.example/u/a",
        domain: "h.example",
        invalidated: 1,
        search_text: expect.any(String),
        refresh: 1,
      },
      {
        uri: "https://example.com../u/c",
        domain: "example.com",
        invalidated: 1,
        search_text: expect.any(String),
        refresh: 1,
      },
      {
        uri: "https://example.com.../u/d",
        domain: "example.com",
        invalidated: 0,
        search_text: "spelled 6 d@example.com",
        refresh: null,
      },
    ]);
    // The operator's query for domains an earlier converter kept (docs/cutover.md, Verification) finds none here. Once
    // each spelled row holds the domain an earlier converter wrote (the id's host whole, or without one trailing dot),
    // it finds exactly the rows with a port or trailing dots; a domain confirmed on another host is not listed.
    const listed = () =>
      db
        .prepare(convertedDomainsQuery())
        .all()
        .map((row) => (row as { uri: string }).uri)
        .toSorted();
    expect(listed()).toEqual([]);
    const earlier = {
      whole: (uri: string) => new URL(uri).host.toLowerCase(),
      // The URL parser's hostname is already lowercase and punycode.
      oneDot: (uri: string) => new URL(uri).hostname.replace(/\.$/, ""),
    };
    const lists = Object.fromEntries(
      Object.entries(earlier).map(([name, domainOf]) => {
        for (const { uri } of accounts as { uri: string }[]) {
          db.prepare("UPDATE accounts SET domain = ? WHERE uri = ?").run(domainOf(uri), uri);
        }
        return [name, listed()];
      }),
    );
    expect(lists).toEqual({
      whole: [
        "https://Example.COM:8443/users/a",
        "https://example.com.../u/d",
        "https://example.com../u/c",
        "https://example.com./u/c",
        "https://h.example:8443/u/a",
      ],
      oneDot: ["https://example.com.../u/d", "https://example.com../u/c"],
    });
    db.prepare("UPDATE accounts SET domain = 'nice.example' WHERE uri = 'https://example.com.../u/d'").run();
    expect(listed()).toEqual(["https://example.com../u/c"]);
    db.close();
    // A stored domain that keeps all but one of the id's trailing dots, as an earlier converter wrote it, is reported:
    // the check reads the stored column as it is.
    const dotted = await verifyWith(
      exportPath,
      await tampered(dumpPath, "UPDATE accounts SET domain = 'example.com..' WHERE uri = 'https://example.com.../u/d'"),
    );
    expect(failing(dotted.categories)).toEqual(["accounts"]);
    expect(dotted.ok).toBe(false);
    // A stored domain that keeps the id's port, as the converter once wrote it, is reported.
    const ported = await verifyWith(
      exportPath,
      await tampered(
        dumpPath,
        "UPDATE accounts SET domain = 'example.com:8443' WHERE uri = 'https://Example.COM:8443/users/a'",
      ),
    );
    expect(failing(ported.categories)).toEqual(["accounts"]);
    expect(ported.ok).toBe(false);
  });

  // The Worker fetches actors over https only, from their id's origin (ID-2), so it never stores an actor whose id has
  // another scheme; and the URL parser keeps such an id's host as spelled (percent escapes, capitals), no domain name.
  for (const actor of [
    { id: "foo://bücher.example/u/a", preferredUsername: "CaSe" },
    { id: "foo://b%63.example/u/a", preferredUsername: "a" },
  ]) {
    it(`refuse the actor id ${actor.id}, as the Worker never stores it, and the check agrees`, async () => {
      expect(isStorableActorId(actor.id)).toBe(true);
      const { texts } = await buildLegacyFixture({ level: 39, extraActors: [actor] });
      const exportPath = await writeExport(dir(), texts);
      // The same export without the actor's row, converted: the dump a conversion that leaves the actor out carries.
      const without = new Map(
        [...texts].map(([table, text]) => [
          table,
          text
            .split("\n")
            .filter((line) => !(line.startsWith('INSERT INTO "actors"') && line.includes(actor.id)))
            .join("\n"),
        ]),
      );
      expect(without.get("actors")?.length).toBeLessThan(texts.get("actors")?.length ?? 0);
      const untouched = await convert(await writeExport(dir(), without, "without"), { out: "untouched" });
      expect(untouched.ok).toBe(true);
      const stopped = await convert(exportPath);
      expect(stopped.ok).toBe(false);
      expect((stopped.manifest.conversion as { problems: Record<string, number> }).problems).toEqual({
        "remote-actor-uri-not-http": 1,
      });
      // The check reports the refused identity, and that dump differs from what it expects only by the actor's own
      // records (a refused identity is still expected, as every identity the converter refuses).
      const checked = await verifyWith(exportPath, untouched.dumpPath);
      expect(
        Object.fromEntries(
          failing(checked.categories).map((name) => {
            const { missing, extra, changed } = checked.categories[name] ?? { missing: 0, extra: 0, changed: 0 };
            return [name, { missing, extra, changed }];
          }),
        ),
      ).toEqual({
        accounts: { missing: 1, extra: 0, changed: 0 },
        raw: { missing: 1, extra: 0, changed: 0 },
        legacy_ids: { missing: 1, extra: 0, changed: 0 },
      });
      expect(checked.report).toMatchObject({ identities: { overBound: 1 } });
      expect(checked.ok).toBe(false);
    });
  }
});

describe("the expected threads", () => {
  it("walk each status once, so a 50,000-status chain is quick, and give a cycle each status’s own", () => {
    const uri = (i: number) => `https://remote.example/objects/${i}`;
    const replies: Record<string, string> = {};
    const statuses: Record<string, string> = {};
    for (let i = 1; i <= 50_000; i++) {
      statuses[uri(i)] = "[]";
      replies[uri(i)] = JSON.stringify([uri(i - 1), i > 1 ? uri(i - 1) : null]);
    }
    for (const [a, b] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      statuses[uri(0) + a] = "[]";
      replies[uri(0) + a] = JSON.stringify([uri(0) + b, uri(0) + b]);
    }
    const started = performance.now();
    const threadOf = threadsOf(replies, statuses);
    const threads = new Set(Array.from({ length: 50_000 }, (_, i) => threadOf(uri(50_000 - i))));
    expect(performance.now() - started).toBeLessThan(2000);
    expect([...threads]).toEqual([uri(0)]);
    expect([threadOf(uri(0) + "a"), threadOf(uri(0) + "b")]).toEqual([uri(0) + "b", uri(0) + "a"]);
  });
});

// A remote actor's manuallyApprovesFollowers, discoverable and indexable are converted as the Worker reads them
// (src/federation/remote-actor.ts remoteActorInput): Rails' boolean cast of `value || false`
// (test/fixtures/actor-booleans.json), an empty string giving no discoverable and a false locked and indexable, as for
// a new account. The independent check casts them on its own (cli/lib/cutover/verify-expect.js).
describe("a remote actor's flags (#1747)", () => {
  const MEMBERS = {
    locked: "manuallyApprovesFollowers",
    discoverable: "discoverable",
    indexable: "indexable",
  } as const;
  // r0 to r3's flags, each member a different value; r4 is locked and r5 states none, as the fixture writes them.
  const FLAGS: Record<number, Record<string, unknown>> = {
    0: { manuallyApprovesFollowers: "true", discoverable: "false", indexable: "1" },
    1: { manuallyApprovesFollowers: "", discoverable: "", indexable: "" },
    2: { manuallyApprovesFollowers: "off", discoverable: "true", indexable: [] },
  };
  // What the Worker stores for a new account from `value`, by Mastodon's cast as captured.
  const stored = (column: keyof typeof MEMBERS, value: unknown): number | null => {
    const text = value === undefined ? null : JSON.stringify(value);
    const row = booleans.rows.find((r) => r.json === text);
    expect(row, text ?? "absent").toBeDefined();
    const nullable = booleans.columns.find((c) => c.column === column)!.null;
    return row!.rails === null ? (nullable ? null : 0) : row!.rails ? 1 : 0;
  };

  it("converts them as the Worker reads them, and the independent check passes", async () => {
    const exportPath = await exportOf({ level: 39, remoteProperties: FLAGS });
    const { ok, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
    const db = await opened(dumpPath);
    const rows = db
      .prepare(
        `SELECT uri, locked, discoverable, indexable FROM accounts
					WHERE uri GLOB 'https://*.example/users/r[0-5]' ORDER BY uri`,
      )
      .all();
    db.close();
    const expected = [0, 1, 2, 3, 4, 5].map((i) => {
      const properties: Record<string, unknown> = {
        ...(i === 4 ? { manuallyApprovesFollowers: true } : {}),
        ...FLAGS[i],
      };
      return {
        uri: `https://${i < 4 ? "remote" : "other"}.example/users/r${i}`,
        locked: stored("locked", properties[MEMBERS.locked]),
        discoverable: stored("discoverable", properties[MEMBERS.discoverable]),
        indexable: stored("indexable", properties[MEMBERS.indexable]),
      };
    });
    expect(rows).toEqual(expected.toSorted((a, b) => (a.uri < b.uri ? -1 : 1)));
    // Each member a different value: a "false" discoverable, a "" locked and an "off" locked, a [] indexable.
    expect(expected.slice(0, 3)).toEqual([
      { uri: "https://remote.example/users/r0", locked: 1, discoverable: 0, indexable: 1 },
      { uri: "https://remote.example/users/r1", locked: 0, discoverable: null, indexable: 0 },
      { uri: "https://remote.example/users/r2", locked: 0, discoverable: 1, indexable: 1 },
    ]);
  });

  it.each([
    ['a "false" discoverable becomes true', "UPDATE accounts SET discoverable = 1 WHERE uri LIKE '%/users/r0'"],
    ["an empty discoverable becomes false", "UPDATE accounts SET discoverable = 0 WHERE uri LIKE '%/users/r1'"],
    ['a "1" indexable becomes false', "UPDATE accounts SET indexable = 0 WHERE uri LIKE '%/users/r0'"],
    ['an "off" locked becomes true', "UPDATE accounts SET locked = 1 WHERE uri LIKE '%/users/r2'"],
  ])("FAILs when %s", async (_, sql) => {
    const exportPath = await exportOf({ level: 39, remoteProperties: FLAGS });
    const { dumpPath } = await convert(exportPath);
    const { ok, report } = await verify(exportPath, await tampered(dumpPath, sql));
    expect(ok).toBe(false);
    expect((report as { categories: Record<string, { changed: number }> }).categories.accounts?.changed).toBe(1);
  });
});

const C = (n: number | string) => `https://files.remote.example/c/${n}.png`;
const LONG = `https://files.remote.example/c/${"l".repeat(2100)}.png`;
// r0's note: five attachments now (the fifth stored, not presented), and an earlier version that shows the first with
// its own description and size, one the note no longer shows, and one whose URL is past its stored bound.
const CRAFTED = {
  remote: {
    current: [
      { type: "Document", mediaType: "image/png", url: C(1), width: 640, height: 480, name: "one" },
      { type: "Document", mediaType: "video/mp4", url: C("2.mp4") },
      ...[4, 5, 6].map((n) => ({ type: "Document", mediaType: "image/png", url: C(n) })),
    ],
    versions: [
      {
        attachment: [
          { type: "Document", mediaType: "image/png", url: C(1), width: 10, height: 20, name: "old" },
          { type: "Document", mediaType: "image/png", url: C(3) },
          { type: "Document", mediaType: "image/png", url: LONG },
        ],
      },
    ],
  },
};
const EARLIER = "media_json LIKE '%/c/3.png%'";
const NOW_SNAPSHOT = "media_json LIKE '%/c/6.png%'";
const snapshot = (path: string, value: string, where = EARLIER) =>
  `UPDATE status_edits SET media_json = json_set(media_json, '${path}', ${value}) WHERE ${where}`;
const ROW = (n: number | string) => `url = '${C(n)}'`;
const UNNAMED_ID = "111111111111111111";
const UNNAMED_ROW = `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, created_at, shown)
  SELECT ${UNNAMED_ID}, account_id, status_id, 0, 'image', '${C("unnamed")}', created_at, 0 FROM media_attachments
  WHERE ${ROW(1)}`;

describe("what the check compares of attachments and versions (#1786)", () => {
  let exportPath: string;
  let dumpPath: string;
  beforeEach(async () => {
    exportPath = await exportOf({ level: 39, media: CRAFTED });
    const converted = await convert(exportPath);
    expect(converted.ok).toBe(true);
    dumpPath = converted.dumpPath;
  });

  it("converts the crafted note as stored, five attachments and the earlier ones' ids by the rows they name", async () => {
    const db = await opened(dumpPath);
    const versions = db
      .prepare(
        `SELECT media_json FROM status_edits WHERE status_id = (SELECT status_id FROM media_attachments WHERE ${ROW(1)})
          ORDER BY id`,
      )
      .all()
      .map((r) => JSON.parse(String(r.media_json)) as Record<string, unknown>[]);
    const rows = db
      .prepare(
        `SELECT CAST(id AS TEXT) AS id, position, type FROM media_attachments WHERE url LIKE '%/c/%' ORDER BY position`,
      )
      .all();
    db.close();
    expect(rows.map((r) => [r.position, r.type])).toEqual([
      [0, "image"],
      [1, "video"],
      [2, "image"],
      [3, "image"],
      [4, "image"],
    ]);
    const [earlier, current] = versions;
    expect(earlier!.map((m) => [m.id === rows[0]!.id, m.url, m.preview_url, m.meta, m.description])).toEqual([
      [true, C(1), C(1), { original: { width: 10, height: 20 } }, "old"],
      [false, C(3), C(3), null, null],
      [false, null, null, null, null],
    ]);
    expect(rows.some((r) => r.id === earlier![1]!.id || r.id === earlier![2]!.id)).toBe(false);
    expect(current!.map((m) => m.id)).toEqual(rows.map((r) => r.id));
    expect(failing((await verify(exportPath, dumpPath)).categories)).toEqual([]);
  });

  // Each changes one value the conversion writes to another the Store accepts.
  const removed = (path: string) =>
    `UPDATE status_edits SET media_json = json_remove(media_json, '${path}') WHERE ${EARLIER}`;
  for (const [name, sql, category] of [
    ["an entry's type", snapshot("$[0].type", "'video'"), "edits"],
    ["an entry gains a BlurHash", snapshot("$[0].blurhash", "'LEHV6nWB2yk8pyo0adR*.7kCMdnj'"), "edits"],
    [
      "an entry names another row of its status",
      snapshot("$[0].id", `(SELECT CAST(id AS TEXT) FROM media_attachments WHERE ${ROW("2.mp4")})`),
      "edits",
    ],
    [
      "an entry naming a row of its status names the row at that position of another status",
      snapshot(
        "$[0].id",
        `(SELECT CAST(id AS TEXT) FROM media_attachments WHERE shown = 1 AND position = 0 AND status_id IS NOT NULL
          AND status_id <> (SELECT status_id FROM media_attachments WHERE ${ROW(1)}) LIMIT 1)`,
      ),
      "edits",
    ],
    [
      "an entry that names no row names a row no status shows, without a file token",
      snapshot(
        "$[1].id",
        "(SELECT CAST(id AS TEXT) FROM media_attachments WHERE status_id IS NULL AND file_token IS NULL LIMIT 1)",
      ),
      "edits",
    ],
    [
      "an entry that names no row names a row of its status no version shows, with neither a token nor a legacy id",
      `${UNNAMED_ROW}; ${snapshot("$[1].id", `'${UNNAMED_ID}'`)}`,
      "edits",
    ],
    ["an entry that names no row is given 17 digits", snapshot("$[1].id", "'12345678901234567'"), "edits"],
    [
      "an entry that names no row names one of another status",
      snapshot("$[1].id", "(SELECT CAST(id AS TEXT) FROM media_attachments WHERE url LIKE '%image-1%')"),
      "edits",
    ],
    ...["remote_url", "preview_remote_url", "text_url"].map((key): [string, string, string] => [
      `an entry's ${key} becomes a URL`,
      snapshot(`$[0].${key}`, "'https://x.example/a.png'"),
      "edits",
    ]),
    ["an entry's description becomes empty", snapshot("$[1].description", "''"), "edits"],
    ["an entry's blurhash key is removed", removed("$[0].blurhash"), "edits"],
    ["an entry's remote_url key is removed", removed("$[0].remote_url"), "edits"],
    ["an entry's url key is removed where it is none", removed("$[2].url"), "edits"],
    ["an entry's preview_url key is removed where it is none", removed("$[2].preview_url"), "edits"],
    [
      "two keys are swapped",
      `UPDATE status_edits SET media_json = replace(media_json, '"remote_url":null,"preview_remote_url":null',
        '"preview_remote_url":null,"remote_url":null') WHERE ${EARLIER}`,
      "edits",
    ],
    ["a meta gains a key", snapshot("$[0].meta.small", "NULL"), "edits"],
    ["the fifth entry's type", snapshot("$[4].type", "'video'", NOW_SNAPSHOT), "edits"],
    ["a version gains a poll", `UPDATE status_edits SET poll_options = '["a","b"]' WHERE ${EARLIER}`, "edits"],
    ["an entry gains a focus", snapshot("$[0].meta.focus", `json('{"x":0.5,"y":0.5}')`), "edits"],
    // The version that shows the row names it by its position too.
    ["a row's position", `UPDATE media_attachments SET position = 7 WHERE ${ROW(6)}`, "edits attachments"],
    [
      "a row's owner",
      `UPDATE media_attachments SET account_id = (SELECT id FROM accounts WHERE uri LIKE '%/users/r4')
        WHERE ${ROW(1)}`,
      "attachments",
    ],
    ["a row's type", `UPDATE media_attachments SET type = 'video' WHERE ${ROW(1)}`, "attachments"],
    ["a row's preview", `UPDATE media_attachments SET preview_url = '${C(9)}' WHERE ${ROW(1)}`, "attachments"],
    [
      "a row's meta",
      `UPDATE media_attachments SET meta = '{"original":{"width":1,"height":1}}' WHERE ${ROW(1)}`,
      "attachments",
    ],
    [
      "a row's BlurHash",
      `UPDATE media_attachments SET blurhash = 'LEHV6nWB2yk8pyo0adR*.7kCMdnj' WHERE ${ROW(1)}`,
      "attachments",
    ],
    ["a row's focus_x", `UPDATE media_attachments SET focus_x = 0.5 WHERE ${ROW(1)}`, "attachments"],
    ["a row's focus_given", `UPDATE media_attachments SET focus_given = 1 WHERE ${ROW(1)}`, "attachments"],
    [
      "an image no status shows takes a focus",
      "UPDATE media_attachments SET focus_x = 0.5 WHERE status_id IS NULL AND legacy_ap_o IS NOT NULL",
      "media_focus",
    ],
  ] as const) {
    it(`FAILs only ${category} when ${name}`, async () => {
      const result = await verify(exportPath, await tampered(dumpPath, sql));
      expect(result.ok).toBe(false);
      expect(failing(result.categories)).toEqual(category.split(" "));
    });
  }

  it("passes an entry naming no row that is given other digits naming none (D2)", async () => {
    const result = await verify(exportPath, await tampered(dumpPath, snapshot("$[1].id", "'123456789012345678'")));
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("passes a row no status shows with neither a file token nor a legacy id, and FAILs media_focus on its focus", async () => {
    const added = await verify(exportPath, await tampered(dumpPath, UNNAMED_ROW));
    expect(failing(added.categories)).toEqual([]);
    expect(added.ok).toBe(true);
    const focused = await verify(
      exportPath,
      await tampered(dumpPath, `${UNNAMED_ROW}; UPDATE media_attachments SET focus_given = 1 WHERE id = ${UNNAMED_ID}`),
    );
    expect(failing(focused.categories)).toEqual(["media_focus"]);
    expect(focused.ok).toBe(false);
  });
});

describe("an attachment's type and the attachments a conversion drops (#1786)", () => {
  it("types a local attachment as the converter does: an image's on its first use, by id or URL", async () => {
    const elsewhere = "https://files.example/elsewhere.png";
    const exportPath = await exportOf({
      level: 39,
      media: {
        local: ([image1]) => [
          { id: { id: image1 }, url: elsewhere },
          { id: image1, url: elsewhere },
        ],
      },
    });
    const { ok, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    const types = db
      .prepare(`SELECT type FROM media_attachments WHERE url = '${elsewhere}' ORDER BY position`)
      .all()
      .map((r) => r.type);
    db.close();
    expect(types).toEqual(["image", "unknown"]);
    const result = await verify(exportPath, dumpPath);
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("refuses dropped attachments of the current version in both commands until --accept-deletions", async () => {
    const exportPath = await exportOf({
      level: 39,
      media: {
        remote: {
          current: ["not an object", { type: "Document", mediaType: "image/png" }, { url: C(1) }],
          versions: [{ attachment: [{ type: "Document", name: "no URL" }, { url: C(1) }] }],
        },
      },
    });
    const stopped = await convert(exportPath);
    expect(stopped.ok).toBe(false);
    const accepted = await convert(exportPath, { acceptDeletions: true, out: "accepted" });
    const dropped = (accepted.manifest.conversion as { dropped: Record<string, number> }).dropped;
    expect(dropped).toEqual({ "attachments:not-an-object": 1, "attachments:without-url": 1 });
    const refused = await verify(exportPath, accepted.dumpPath);
    expect(failing(refused.categories)).toEqual([]);
    expect(refused.ok).toBe(false);
    expect(refused.report.dropped).toEqual({ ...dropped, accepted: false });
    expect((await verify(exportPath, accepted.dumpPath, true)).ok).toBe(true);
    const db = await opened(accepted.dumpPath);
    const versions = db
      .prepare(
        `SELECT media_json FROM status_edits WHERE status_id = (SELECT status_id FROM media_attachments WHERE ${ROW(1)})
          ORDER BY id`,
      )
      .all()
      .map((r) => (JSON.parse(String(r.media_json)) as { url: string }[]).map((m) => m.url));
    expect(db.prepare(`SELECT position FROM media_attachments WHERE ${ROW(1)}`).all()).toEqual([{ position: 2 }]);
    db.close();
    expect(versions).toEqual([["", C(1)], [C(1)]]);
  });

  it("counts an array in the current version's attachments as one without a URL, on both sides", async () => {
    const exportPath = await exportOf({ level: 39, media: { remote: { current: [[], { url: C(1) }] } } });
    const { manifest, dumpPath } = await convert(exportPath, { acceptDeletions: true });
    const dropped = (manifest.conversion as { dropped: Record<string, number> }).dropped;
    expect(dropped).toEqual({ "attachments:without-url": 1 });
    const result = await verify(exportPath, dumpPath, true);
    expect(result.report.dropped).toEqual({ ...dropped, accepted: true });
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // Follow-up: the converter shows the image under its own URL, and the check has no row for it.
  it("counts no deletion for a local attachment without a URL that names an image, and FAILs attachments", async () => {
    const exportPath = await exportOf({ level: 39, media: { local: ([, image2]) => [{ id: image2 }] } });
    const { ok, manifest, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    expect((manifest.conversion as { dropped: Record<string, number> }).dropped).toEqual({});
    const result = await verify(exportPath, dumpPath);
    expect(result.report.dropped).toEqual({ accepted: false });
    expect(failing(result.categories)).toEqual(["attachments"]);
  });

  it("passes a local status whose earlier version shows an image it no longer does, without --images", async () => {
    const exportPath = await exportOf({ level: 39, imagesAccount: "OperatorAccount0123" });
    const { ok, dumpPath } = await convert(exportPath, { acceptDeletions: true });
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    const earlier = db
      .prepare("SELECT media_json FROM status_edits WHERE media_json LIKE '%image-9%'")
      .all()
      .map((r) => JSON.parse(String(r.media_json)) as { id: string; url: string }[]);
    const named = db.prepare("SELECT count(*) AS n FROM media_attachments WHERE url LIKE '%image-9%'").get();
    db.close();
    expect(earlier).toHaveLength(1);
    expect(named?.n).toBe(0);
    const result = await verify(exportPath, dumpPath, true);
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("the two sides of the check", () => {
  const COMPUTED = "(computed)";
  const specifiers = (source: Source) => {
    const found: string[] = [];
    walk(parse(source).program, (node) => {
      const from =
        node.type === "ImportDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ImportExpression"
          ? node.source
          : null;
      if (from === null) {
        return;
      }
      if (from.type === "Literal" && typeof from.value === "string") {
        found.push(from.value);
      } else if (from.type === "TemplateLiteral" && from.expressions.length === 0) {
        found.push(from.quasis[0]!.value.cooked ?? from.quasis[0]!.value.raw);
      } else {
        found.push(COMPUTED);
      }
    });
    return found;
  };
  const file = (name: string) => {
    const path = `cli/lib/cutover/${name}`;
    return { path, text: readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8") };
  };
  const outsideExpected = (sources: Source[]) =>
    sources.flatMap((s) => specifiers(s).filter((x) => !x.startsWith("node:") && x !== "./kopje-runtime.js"));

  it("derives the expected side from node: modules and the Worker's runtime alone", () => {
    expect(specifiers(file("verify-expect.js")).filter((s) => !s.startsWith("node:"))).toEqual(["./kopje-runtime.js"]);
  });

  it("loads the runtime from the Worker's sources or its bundle, never a module of the conversion", () => {
    const loaded = specifiers(file("kopje-runtime.js")).filter((s) => !s.startsWith("node:"));
    expect(loaded.filter((s) => s === COMPUTED)).toHaveLength(1);
    expect(loaded.filter((s) => s !== COMPUTED && !/^\.\.\/\.\.\/\.\.\/src\/[\w/-]+\.ts$/.test(s))).toEqual([]);
  });

  describe("refuses a module the expected side may not import", () => {
    guardFixtures(
      outsideExpected,
      {
        flagged: {
          "a template literal": ["const lazy = () => import(`./convert.js`);", "./convert.js"],
          "a line comment before the specifier": [
            'const lazy = () => import( // load on demand\n  "./convert.js"\n);',
            "./convert.js",
          ],
          "a dynamic import": ['const lazy = async () => await import("./convert.js");', "./convert.js"],
          "a static import": ['import { convertLegacy } from "./convert.js";', "./convert.js"],
          "a re-export": ['export { convertLegacy } from "./convert.js";', "./convert.js"],
          "a computed specifier": ['const name = "./convert.js";\nconst lazy = () => import(name);', COMPUTED],
        },
        passed: {
          "a JSDoc type reference": "/** @typedef {import('./verify-actual.js').Records} Records */\nexport {};",
        },
      },
      { path: "cli/lib/cutover/verify-expect.js" },
    );
  });

  // The Workers suites load the actual side into a Store's isolate (test/cutover-import.test.ts).
  it("reads the actual side without Node or TypeScript modules", () => {
    expect(specifiers(file("verify-actual.js"))).toEqual(["./dump-parse.js"]);
    expect(specifiers(file("dump-parse.js"))).toEqual(["../format.js"]);
    expect(specifiers(file("../format.js"))).toEqual([]);
  });
});

const BH1 = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
const BH2 = "L00000fQfQfQfQfQfQfQfQfQfQfQ";
const SIX_COMPONENTS = "5000000000000000";
const at = (url: string, extra: Record<string, unknown> = {}) => ({
  type: "Document",
  mediaType: "image/png",
  url,
  ...extra,
});
const CARD = (url: string) => at(url, { href: "https://link.example/", blurhash: BH1, focalPoint: [0.9, 0.9] });
// V1 adopts A, B, D and D (the card is not stored, and E is a fifth); the current version adopts A, B, D and D after a
// card, so each sits one past its adopted index.
const CARRIED = {
  remote: {
    versions: [
      {
        attachment: [
          CARD(C("card")),
          at(C("a"), { blurhash: BH1, focalPoint: [0.5, -0.25] }),
          at(C("b"), { focalPoint: "0.5,0.25" }),
          at(C("d"), { focalPoint: [0.1, 0.1] }),
          at(C("d"), { focalPoint: [0.2, 0.2] }),
          at(C("e"), { focalPoint: [0.3, 0.3] }),
        ],
      },
    ],
    current: [
      CARD(C("card2")),
      at(C("a"), { blurhash: BH2 }),
      at(C("b"), { focalPoint: [2, 0] }),
      at(C("d"), { focalPoint: [0.4, 0.4], blurhash: SIX_COMPONENTS }),
      at(C("d")),
    ],
  },
};
// V1 adopts H; V2 adopts F (spelled otherwise) and three more, E a fifth after them and H only as a card.
const ADOPTION = {
  remote: {
    versions: [
      { attachment: [at(C("h"), { focalPoint: [0.9, 0.9] })] },
      {
        attachment: [
          { ...CARD(C("h")), focalPoint: [0.95, 0.95] },
          at("https://FILES.remote.example:443/c/f.png", { focalPoint: [0.6, 0.6] }),
          ...[1, 2, 3].map((n) => at(C(`p${n}`))),
          at(C("e"), { focalPoint: [0.3, 0.3] }),
        ],
      },
    ],
    current: [at(C("e")), at(C("f")), at(C("h"))],
  },
};

type Entry = { id: string; url: string; meta: { focus?: unknown } | null; blurhash: string | null };
type MediaRow = {
  id: string;
  url: string;
  blurhash: string | null;
  focus_x: number;
  focus_y: number;
  focus_given: number;
};

let crafted = 0;
async function carried(media: NonNullable<FixtureOptions["media"]>) {
  const name = `crafted-${++crafted}`;
  const exportPath = await exportOf({ level: 39, media }, name);
  const { ok, manifest, dumpPath } = await convert(exportPath, { out: name });
  expect(ok).toBe(true);
  const db = await opened(dumpPath);
  const status = `(SELECT id FROM statuses WHERE content LIKE '%こんにちは%' AND reblog_of_id IS NULL)`;
  const rows = db
    .prepare(
      `SELECT CAST(id AS TEXT) AS id, url, blurhash, focus_x, focus_y, focus_given FROM media_attachments
        WHERE status_id = ${status} ORDER BY position`,
    )
    .all()
    .map((r) => ({ ...(r as MediaRow), url: String(r.url).replace(/.*\/c\//, "") }));
  const snapshots = db
    .prepare(`SELECT media_json FROM status_edits WHERE status_id = ${status} ORDER BY id`)
    .all()
    .map((r) => String(r.media_json));
  const versions = snapshots.map((r) =>
    (JSON.parse(r) as Entry[]).map((e) => ({ ...e, url: e.url.replace(/.*\/c\//, "") })),
  );
  db.close();
  const normalized = (manifest.conversion as { normalized: Record<string, number> }).normalized;
  return { exportPath, dumpPath, rows, versions, snapshots, normalized };
}
const CARD_SNAPSHOT = "media_json LIKE '%card.png%'";
const focusOfRow = (r: MediaRow) => [r.focus_x, r.focus_y, r.focus_given];
const valuesOf = (e: Entry) => [e.url, e.blurhash, e.meta?.focus ?? null];

describe("a remote attachment's BlurHash and focus (#1778)", () => {
  it("carries each version's values by raw index, an absent focus from the previous version's same URL", async () => {
    const { exportPath, dumpPath, rows, versions } = await carried(CARRIED);
    expect(rows.map((r) => [r.url, r.blurhash, ...focusOfRow(r)])).toEqual([
      ["card2.png", null, 0, 0, 0],
      ["a.png", BH2, 0.5, -0.25, 1],
      ["b.png", null, 1, 0, 1],
      ["d.png", null, 0.4, 0.4, 1],
      ["d.png", null, 0.2, 0.2, 1],
    ]);
    const [earlier, current] = versions;
    expect(earlier!.map(valuesOf)).toEqual([
      ["card.png", null, null],
      ["a.png", BH1, { x: 0.5, y: -0.25 }],
      ["b.png", null, { x: 0.5, y: 0.25 }],
      ["d.png", null, { x: 0.1, y: 0.1 }],
      ["d.png", null, { x: 0.2, y: 0.2 }],
      ["e.png", null, null],
    ]);
    expect(earlier![1]!.id).toBe(rows[1]!.id);
    expect(current!.map(valuesOf)).toEqual(
      rows.map((r) => [r.url, r.blurhash, r.focus_given === 1 ? { x: r.focus_x, y: r.focus_y } : null]),
    );
    const result = await verify(exportPath, dumpPath);
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("carries only between attachments the inbox adopts, by the URL it stores, from the previous version", async () => {
    const { exportPath, dumpPath, rows } = await carried(ADOPTION);
    expect(rows.map((r) => [r.url, ...focusOfRow(r)])).toEqual([
      ["e.png", 0, 0, 0],
      ["f.png", 0.6, 0.6, 1],
      ["h.png", 0, 0, 0],
    ]);
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
  });

  it("looks an earlier version's values up by the attachment's index in the list as received", async () => {
    const { exportPath, dumpPath, versions } = await carried({
      remote: { versions: [{ attachment: ["not an object", at(C("g"), { blurhash: BH1 })] }], current: [] },
    });
    expect(versions[0]!.map(valuesOf)).toEqual([["g.png", BH1, null]]);
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
  });

  it("reads each focalPoint as the inbox does", async () => {
    const { exportPath, dumpPath, versions } = await carried({
      remote: {
        // One version each, each URL its own so nothing is carried.
        versions: READINGS.map(([focalPoint], i) => ({ attachment: [at(C(`r${i}`), { focalPoint })] })),
        current: [],
      },
    });
    expect(versions.slice(0, -1).map((v) => v[0]?.meta?.focus ?? null)).toEqual(READINGS.map(([, focus]) => focus));
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
  });

  it("keeps a focus through a blank and an unreadable focalPoint of the same URL, and writes an explicit 0, 0", async () => {
    const { exportPath, dumpPath, rows, versions } = await carried({
      remote: {
        versions: [
          { attachment: [at(C("k"), { focalPoint: [0.5, -0.25] })] },
          { attachment: [at(C("k"), { focalPoint: "" })] },
        ],
        current: [at(C("k"), { focalPoint: [true, 0] }), at(C("z"), { focalPoint: [0, 0] })],
      },
    });
    expect(rows.map((r) => [r.url, ...focusOfRow(r)])).toEqual([
      ["k.png", 0.5, -0.25, 1],
      ["z.png", 0, 0, 1],
    ]);
    expect(versions.map((v) => v[0]?.meta?.focus)).toEqual(versions.map(() => ({ x: 0.5, y: -0.25 })));
    expect(versions).toHaveLength(3);
    expect(versions[2]![1]!.meta?.focus).toEqual({ x: 0, y: 0 });
    const result = await verify(exportPath, dumpPath);
    expect(failing(result.categories)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("gives local media none, whatever its legacy object holds", async () => {
    const exportPath = await exportOf({
      level: 39,
      media: { local: () => [at("https://files.example/l.png", { blurhash: BH1, focalPoint: [0.5, 0.5] })] },
    });
    const { ok, dumpPath } = await convert(exportPath);
    expect(ok).toBe(true);
    const db = await opened(dumpPath);
    expect(db.prepare("SELECT blurhash, focus_given FROM media_attachments WHERE url LIKE '%/l.png'").all()).toEqual([
      { blurhash: null, focus_given: 0 },
    ]);
    db.close();
    expect((await verify(exportPath, dumpPath)).ok).toBe(true);
  });

  for (const [name, sql, category] of [
    ["an entry's BlurHash becomes another valid one", snapshot("$[1].blurhash", `'${BH2}'`, CARD_SNAPSHOT), "edits"],
    ["a carried entry's focus changes", snapshot("$[1].meta.focus.x", "0.75", CARD_SNAPSHOT), "edits"],
    [
      "two rows of one URL swap their focus",
      `UPDATE media_attachments SET focus_x = CASE focus_x WHEN 0.4 THEN 0.2 ELSE 0.4 END,
        focus_y = CASE focus_y WHEN 0.4 THEN 0.2 ELSE 0.4 END WHERE url LIKE '%/c/d.png'`,
      "attachments",
    ],
    [
      "a carried row's focus_y alone",
      "UPDATE media_attachments SET focus_y = 0.25 WHERE url LIKE '%/c/a.png'",
      "attachments",
    ],
    [
      "a carried row's focus_given",
      "UPDATE media_attachments SET focus_given = 0 WHERE url LIKE '%/c/a.png'",
      "attachments",
    ],
  ] as const) {
    it(`FAILs only ${category} when ${name}`, async () => {
      const { exportPath, dumpPath } = await carried(CARRIED);
      const result = await verify(exportPath, await tampered(dumpPath, sql));
      expect(result.ok).toBe(false);
      expect(failing(result.categories)).toEqual([category]);
    });
  }
});

describe("the history bounds a carried value keeps (#1778)", () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const LEFT_OUT = "edits:media-values-left-out";

  const wide = (descriptions: string[]) => ({
    remote: {
      versions: [
        {
          attachment: descriptions.map((name, i) => at(C(`w${i}`), { blurhash: BH1, focalPoint: [0.5, 0.5], name })),
        },
      ],
      current: [],
    },
  });
  const plain = (entries: Entry[]) => entries.map((e) => ({ ...e, meta: null, blurhash: null }));

  it(
    "keeps a snapshot's values only within EDIT_MEDIA_BYTES, counted where it leaves them out",
    { timeout: 120_000 },
    async () => {
      const base = Array.from({ length: 6 }, () => "\u0001".repeat(8000));
      const first = await carried(wide(base));
      const entries = first.versions[0]!.map((e, i) => ({ ...e, url: C(`w${i}`) }));
      const withValues = entries.map((e, i) =>
        i < MAX_STATUS_MEDIA
          ? { ...e, meta: { focus: { x: 0.5, y: 0.5 } }, blurhash: BH1 }
          : { ...e, meta: null, blurhash: null },
      );
      const added = bytes(withValues) - bytes(plain(entries));
      const extra = EDIT_MEDIA_BYTES - added - bytes(plain(entries));
      const sized = (more: number) => {
        const controls = Math.floor(more / 6);
        return base.map(
          (d, i) =>
            d +
            "\u0001".repeat(Math.floor(controls / 6) + (i < controls % 6 ? 1 : 0)) +
            (i === 5 ? "x".repeat(more % 6) : ""),
        );
      };
      expect(Math.max(...sized(extra + 1).map((d) => [...d].length))).toBeLessThanOrEqual(10_000);
      const fits = await carried(wide(sized(extra)));
      expect(Buffer.byteLength(fits.snapshots[0]!)).toBe(EDIT_MEDIA_BYTES);
      expect(fits.versions[0]!.filter((e) => e.blurhash === BH1)).toHaveLength(MAX_STATUS_MEDIA);
      expect(fits.normalized[LEFT_OUT]).toBeUndefined();
      const past = await carried(wide(sized(extra + 1)));
      expect(Buffer.byteLength(past.snapshots[0]!)).toBe(EDIT_MEDIA_BYTES + 1 - added);
      expect(past.versions[0]!.map((e) => [e.blurhash, e.meta])).toEqual(entries.map(() => [null, null]));
      expect(past.normalized[LEFT_OUT]).toBe(1);
      for (const { exportPath, dumpPath } of [fits, past]) {
        expect(failing((await verify(exportPath, dumpPath)).categories)).toEqual([]);
      }
    },
  );

  const tall = (contents: string[]) => ({
    remote: {
      versions: contents.map((content, i) => ({
        content,
        attachment: [at(C("t"), { blurhash: i % 2 === 0 ? BH1 : BH2 })],
      })),
      current: [at(C("t"), { blurhash: BH1 })],
    },
  });
  const most = async (dumpPath: string) => {
    const db = await opened(dumpPath);
    const versions = db
      .prepare(
        `SELECT content, spoiler_text, json_array_length(media_json) AS n FROM status_edits
          WHERE status_id = (SELECT status_id FROM media_attachments WHERE url = '${C("t")}')`,
      )
      .all();
    db.close();
    return versions.reduce(
      (sum, v) =>
        sum +
        ACCOUNT_OCCURRENCE_JSON_MAX +
        bytes(v.content) +
        bytes(v.spoiler_text) +
        2 +
        Math.min(Number(v.n), MAX_STATUS_MEDIA) * (EDIT_ENTRY_JSON_MAX + 1) +
        EDIT_FRAME_JSON_MAX,
      0,
    );
  };

  it("keeps a history's values only while its bound is within HISTORY_ANSWER_BYTES", { timeout: 180_000 }, async () => {
    const small = Array.from({ length: 35 }, () => "<p>v</p>");
    const first = await carried(tall(small));
    expect(first.versions).toHaveLength(36);
    expect(first.versions.every((v) => v[0]?.blurhash !== null)).toBe(true);
    const delta = HISTORY_ANSWER_BYTES - (await most(first.dumpPath));
    // Within REMOTE_HTML_RAW_LIMIT a version: each "v" replaced by n letters adds n - 1 bytes.
    const grown = (more: number) => {
      let left = more;
      return small.map(() => {
        const letters = Math.min(left + 1, 40_000);
        left -= letters - 1;
        return letters <= 1 ? "<p>v</p>" : `<p>${"x".repeat(letters)}</p>`;
      });
    };
    expect(delta).toBeGreaterThan(0);
    const fits = await carried(tall(grown(delta)));
    expect(await most(fits.dumpPath)).toBe(HISTORY_ANSWER_BYTES);
    expect(fits.versions.every((v) => v[0]?.blurhash !== null)).toBe(true);
    expect(fits.normalized[LEFT_OUT]).toBeUndefined();
    const past = await carried(tall(grown(delta + 1)));
    expect(await most(past.dumpPath)).toBe(HISTORY_ANSWER_BYTES + 1);
    expect(past.versions.map((v) => v[0]?.blurhash)).toEqual(past.versions.map(() => null));
    expect(past.normalized[LEFT_OUT]).toBe(36);
    expect(past.rows.map((r) => r.blurhash)).toEqual([BH1]);
    for (const { exportPath, dumpPath } of [first, fits, past]) {
      expect(failing((await verify(exportPath, dumpPath)).categories)).toEqual([]);
    }
  });
});
